import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { PermissionResult, PermissionUpdate } from '@anthropic-ai/claude-agent-sdk';
import type { RuntimeConfig } from '../src/config/schema.ts';
import type { AppPaths } from '../src/paths.ts';
import { ClaudeCodeError, createClaudeCodeRuntime, type ClaudeCodeOptions } from '../src/runtimes/claude-code/adapter.ts';
import { findClaudeExecutable } from '../src/runtimes/claude-code/executable.ts';
import { KEPT_TOOLS } from '../src/runtimes/claude-code/permissions.ts';
import { ProcessManager } from '../src/runtimes/process-manager.ts';
import { RuntimeRegistry } from '../src/runtimes/registry.ts';
import type { RuntimeEvent, RuntimePermission, RuntimeRequest } from '../src/runtimes/types.ts';
import { SECRET_GLOBS } from '../src/tools/hooks/scope.ts';
import { echoScript, FakeClaudeSdk, initMessage, resultMessage, sdkMessage, textMessage, type FakeScript, type FakeSdkConfig } from './helpers/fake-claude-sdk.ts';
import { tempDir } from './helpers.ts';

const WINDOWS = process.platform === 'win32';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const BASICS = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'SystemDrive', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles'];
const basics = (): NodeJS.ProcessEnv => Object.fromEntries(BASICS.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));

// 親の環境に入れる、子に渡ってはいけない名前（値は、漏れたらすぐ分かる目印）
const DROPPED: Record<string, string> = {
  ANTHROPIC_API_KEY: 'sentinel-anthropic-key', ANTHROPIC_BASE_URL: 'sentinel-anthropic-url', CLAUDECODE: 'sentinel-claudecode', CLAUDE_CODE_ENTRYPOINT: 'sentinel-entrypoint',
  OPENAI_API_KEY: 'sentinel-openai', CODEX_API_KEY: 'sentinel-codex', GITHUB_TOKEN: 'sentinel-github',
};

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

async function until<T>(probe: () => T | undefined | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

async function gone(pid: number, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return !alive(pid);
}

interface Report { answers: Array<PermissionResult | null>; pid?: number; grand?: number }

interface SetupOptions { script?: FakeScript; sdkConfig?: FakeSdkConfig; env?: Record<string, string>; runtime?: Partial<RuntimeConfig>; options?: Partial<ClaudeCodeOptions> }

function setup(t: TestContext, opts: SetupOptions = {}) {
  // 後始末は、一時のフォルダを消す（tempDir）より前に登録する（子が動いているあいだは消せない。後始末は登録の順に動く）
  const cleanup: Array<() => Promise<void>> = [];
  t.after(async () => { for (const step of cleanup) await step(); });
  const root = tempDir(t);
  const app = join(root, 'app');
  const data = join(root, 'data');
  const work = join(root, 'work');
  for (const folder of [join(app, 'templates'), data, work]) mkdirSync(folder, { recursive: true });
  const lines: string[] = [];
  const processes = new ProcessManager({ log: line => lines.push(line), graceMs: 1500 });
  const sdk = new FakeClaudeSdk(opts.script, opts.sdkConfig);
  const loads = { count: 0 };
  const config: RuntimeConfig = { id: 'cc', kind: 'claude-code', enabled: true, executablePath: process.execPath, ...opts.runtime };
  const runtime = createClaudeCodeRuntime(config, { processes, log: line => lines.push(line) }, {
    loadSdk: async () => { loads.count += 1; return sdk; },
    paths: () => ({ data, templates: join(app, 'templates') }) as AppPaths,
    env: { ...basics(), ...opts.env },
    initTimeoutMs: 10_000,
    ...opts.options,
  });
  const started: string[] = [];
  cleanup.push(async () => { for (const id of started) await runtime.close(id); await processes.closeAll(); });
  const request = (over: Partial<RuntimeRequest> = {}): RuntimeRequest => ({ conversationId: 'c1', cwd: work, permission: 'default', signal: new AbortController().signal, ...over });
  const start = async (over: Partial<RuntimeRequest> = {}) => {
    const session = await runtime.start(request(over));
    started.push(session.id);
    return session;
  };
  return { root, app, data, work, lines, processes, sdk, loads, runtime, config, request, start };
}

type Runtime = ReturnType<typeof setup>['runtime'];

async function collect(runtime: Runtime, id: string, onEvent?: (event: RuntimeEvent) => Promise<void> | void, ms = 20_000): Promise<RuntimeEvent[]> {
  const events: RuntimeEvent[] = [];
  const reading = (async () => { for await (const event of runtime.events(id)) { events.push(event); await onEvent?.(event); } })();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out; events so far: ${JSON.stringify(events)}`)), ms); });
  await Promise.race([reading, timeout]).finally(() => clearTimeout(timer));
  return events;
}

const refused = (reason: ClaudeCodeError['reason']) => (error: unknown): boolean => {
  assert.ok(error instanceof ClaudeCodeError, `expected a ClaudeCodeError, got ${String(error)}`);
  assert.equal(error.reason, reason, error.message);
  return true;
};

const bash = (command: string): Record<string, unknown> => ({ command });

// 求めを順に出し、答えを控える流れ
function approvalScript(report: Report, requests: Array<{ tool?: string; input?: Record<string, unknown>; toolUseID?: string; suggestions?: PermissionUpdate[]; suppress?: boolean }>): FakeScript {
  return async function* (ctx) {
    yield initMessage();
    await ctx.nextUser();
    for (const item of requests) {
      report.answers.push(await ctx.requestPermission(item.tool ?? 'Bash', item.input ?? bash('echo hi'), {
        ...(item.toolUseID !== undefined ? { toolUseID: item.toolUseID } : {}),
        ...(item.suggestions ? { suggestions: item.suggestions } : {}),
        ...(item.suppress ? { suppressAlwaysAllowRule: true } : {}),
      }));
    }
    yield resultMessage();
  };
}

// ---------------------------------------------------------------- 起こし方（SDK に渡るもの）

test('start asks for the default permission mode, user settings only, a fresh session id, the secret-path deny rules, and nothing that skips permission checks', async t => {
  const s = setup(t);
  const session = await s.start();
  const options = s.sdk.last.ctx.options;
  assert.equal(options.permissionMode, 'default');
  assert.deepEqual(options.settingSources, ['user'], 'the product folder settings.json and .mcp.json are not read');
  assert.equal(options.cwd, s.work);
  assert.equal(options.pathToClaudeCodeExecutable, process.execPath);
  assert.equal(options.includePartialMessages, true);
  assert.match(options.sessionId ?? '', UUID);
  assert.equal(session.runtimeSession, options.sessionId);
  assert.equal('resume' in options, false);
  assert.equal('allowDangerouslySkipPermissions' in options, false);
  assert.equal('permissionPromptToolName' in options, false);
  assert.equal(typeof options.canUseTool, 'function');
  assert.equal(typeof options.spawnClaudeCodeProcess, 'function');
  assert.ok(options.disallowedTools?.includes('AskUserQuestion'));
  assert.deepEqual(options.tools, [...KEPT_TOOLS], 'the base set of built-in tools is fixed to the reviewed list, not the preset that grows with each Claude Code update');
  const toolsArg = (s.runtime.launchOf(session.id)?.record?.args ?? []).filter(arg => arg.startsWith('--tools='));
  assert.deepEqual(toolsArg, [`--tools=${KEPT_TOOLS.join(',')}`], 'the child command line carries exactly that list');
  assert.deepEqual(s.runtime.launchOf(session.id)?.settingSources, ['user']);
});

test('the permission value is narrowed again inside the adapter: a wide-open value or nothing becomes default; acceptEdits stays', async t => {
  const s = setup(t);
  const cases: Array<[string | undefined, string]> = [
    ['default', 'default'], ['acceptEdits', 'acceptEdits'], ['bypassPermissions', 'default'],
    ['plan', 'default'], ['auto', 'default'], ['dontAsk', 'default'], ['ACCEPTEDITS', 'default'], [undefined, 'default'],
  ];
  for (const [given, expected] of cases) {
    const session = await s.start({ permission: given as RuntimePermission });
    assert.equal(s.sdk.last.ctx.options.permissionMode, expected, `${String(given)} must start in ${expected}`);
    assert.equal(s.runtime.launchOf(session.id)?.permission, expected);
    await s.runtime.close(session.id);
  }
});

test('a permission value of the other runtime (Codex) is refused before anything starts, not turned into default', async t => {
  const s = setup(t);
  for (const given of ['workspace-write', 'read-only']) {
    await assert.rejects(s.start({ permission: given as RuntimePermission }), refused('permission'), given);
  }
  assert.equal(s.loads.count, 0, 'the SDK was not even loaded');
  assert.equal(s.sdk.queries.length, 0);
  assert.equal(s.lines.some(line => line.includes('runtime process started')), false, 'no process was started');
  await s.start({ permission: 'default' });
  assert.equal(s.sdk.queries.length, 1);
});

test('the thinking depth is passed to the SDK only when it is one of the levels the SDK knows; anything else is left out', async t => {
  const s = setup(t);
  for (const given of ['low', 'medium', 'high', 'xhigh', 'max']) {
    await s.start({ effort: given });
    assert.equal(s.sdk.last.ctx.options.effort, given);
  }
  for (const given of [undefined, '', 'ultra', 'HIGH', 'high\nlow']) {
    await s.start(given === undefined ? {} : { effort: given });
    assert.equal('effort' in s.sdk.last.ctx.options, false, JSON.stringify(given));
  }
});

test('a session continues with the saved id (resume, no sessionId); a bad id or model name is refused before the SDK is called', async t => {
  const s = setup(t);
  const saved = '99999999-8888-4777-8666-555555555555';
  const session = await s.start({ resume: saved, model: 'sonnet' });
  const options = s.sdk.last.ctx.options;
  assert.equal(options.resume, saved);
  assert.equal('sessionId' in options, false, 'the SDK refuses a sessionId together with resume');
  assert.equal(options.model, 'sonnet');
  assert.equal(session.runtimeSession, saved);
  assert.equal(s.runtime.launchOf(session.id)?.resumed, true);
  const before = s.sdk.queries.length;
  await assert.rejects(s.start({ resume: 'not-a-uuid' }), refused('resume'));
  await assert.rejects(s.start({ resume: '--dangerously-skip-permissions' }), refused('resume'));
  await assert.rejects(s.start({ model: '--dangerously-skip-permissions' }), refused('model'));
  await assert.rejects(s.start({ model: 'a b' }), refused('model'));
  assert.equal(s.sdk.queries.length, before, 'nothing reached the SDK');
});

test('the working folder must be an existing absolute folder that does not overlap beat itself or its data folder, links included', async t => {
  const s = setup(t);
  mkdirSync(join(s.app, 'sub'), { recursive: true });
  mkdirSync(join(s.data, 'deep'), { recursive: true });
  writeFileSync(join(s.root, 'a-file.txt'), 'x');
  symlinkSync(s.app, join(s.root, 'link-to-app'), 'junction');
  const overlapping = [s.app, join(s.app, 'sub'), s.root, s.data, join(s.data, 'deep'), join(s.root, 'link-to-app')];
  for (const cwd of overlapping) {
    await assert.rejects(s.start({ cwd }), (error: unknown) => refused('cwd')(error) && /overlaps/u.test((error as Error).message), `${cwd} must be refused`);
  }
  for (const cwd of ['work', join(s.root, 'missing'), join(s.root, 'a-file.txt')]) await assert.rejects(s.start({ cwd }), refused('cwd'), `${cwd} must be refused`);
  assert.equal(s.sdk.queries.length, 0, 'the SDK was never called');
  assert.equal(s.lines.some(line => line.includes('runtime process started')), false, 'no process was started');
  await s.start();
  assert.equal(s.sdk.queries.length, 1, 'a folder of its own is accepted');
});

test('the working folder cannot be a device path, a network path, or a data-stream path, even when it points at an ordinary folder', async t => {
  const s = setup(t);
  const hazards = [`\\\\?\\${s.work}`, `\\\\.\\${s.work}`, `${s.work}:stream`, ...(WINDOWS ? ['\\\\server\\share\\work', '//server/share/work', `\\??\\${s.work}`] : [])];
  for (const cwd of hazards) {
    await assert.rejects(s.start({ cwd }), (error: unknown) => refused('cwd')(error) && /network path or a device path/u.test((error as Error).message), `${cwd} must be refused as a hazard`);
  }
  assert.equal(s.sdk.queries.length, 0, 'the SDK was never called');
  assert.equal(s.lines.some(line => line.includes('runtime process started')), false, 'no process was started');
});

test('a reply that was already stopped does not start; a missing or relative Claude Code path is refused', async t => {
  const s = setup(t);
  const stopped = new AbortController();
  stopped.abort();
  await assert.rejects(s.start({ signal: stopped.signal }), refused('aborted'));
  for (const executablePath of [join(s.root, 'nope', 'claude.exe'), 'claude.exe']) {
    const other = setup(t, { runtime: { executablePath } });
    await assert.rejects(other.start(), refused('executable'));
    assert.equal(other.sdk.queries.length, 0);
  }
});

test('a stop that arrives while Claude Code is still starting is not lost: the start is refused as stopped and the process is stopped', async t => {
  const s = setup(t, { sdkConfig: { initDelayMs: 400 } });
  const controller = new AbortController();
  const starting = s.runtime.start(s.request({ signal: controller.signal }));
  const outcome = assert.rejects(starting, refused('aborted'));
  await until(() => s.sdk.queries.length === 1);
  controller.abort();
  await outcome;
  const child = s.sdk.last.ctx.child!;
  await until(() => child.killed);
  assert.ok(s.sdk.last.closed);
  await until(() => child.exitCode !== null);
  const later = await s.start();
  assert.ok(later.id, 'a start that is not stopped still works');
});

test('the Claude Code body is found beside an npm launcher (.cmd), and a launcher without it is refused (Windows)', { skip: !WINDOWS }, t => {
  const root = tempDir(t);
  const bin = join(root, 'bin');
  const real = join(bin, 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
  mkdirSync(real, { recursive: true });
  writeFileSync(join(bin, 'claude.cmd'), '@echo off');
  assert.ok('reason' in findClaudeExecutable(join(bin, 'claude.cmd'), {}), 'no body beside the launcher');
  writeFileSync(join(real, 'claude.exe'), 'x');
  assert.deepEqual(findClaudeExecutable(join(bin, 'claude.cmd'), {}), { path: join(real, 'claude.exe') });
  assert.deepEqual(findClaudeExecutable(undefined, { PATH: bin, PATHEXT: '.COM;.EXE;.CMD' }), { path: join(real, 'claude.exe') });
});

test('the PATH search uses only absolute entries: "." and empty entries do not look in the temp folder, relative entries do not look in the current folder', t => {
  const root = tempDir(t);
  const fakeTemp = join(root, 'temp');
  const bin = join(root, 'bin');
  mkdirSync(fakeTemp, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const name = WINDOWS ? 'claude.exe' : 'claude';
  writeFileSync(join(fakeTemp, name), 'planted');
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  process.env.TEMP = fakeTemp;
  process.env.TMP = fakeTemp;
  process.env.TMPDIR = fakeTemp;
  const planted = join(fakeTemp, name);
  const env = (path: string): NodeJS.ProcessEnv => ({ PATH: path, PATHEXT: '.COM;.EXE;.CMD' });
  for (const path of [`.${delimiter}`, `${delimiter}.${delimiter}`, delimiter, '.', 'temp']) {
    const found = findClaudeExecutable(undefined, env(path));
    assert.ok(!('path' in found) || found.path !== planted, `PATH=${path} must not find a program in the temp folder`);
  }
  writeFileSync(join(bin, name), 'real');
  assert.deepEqual(findClaudeExecutable(undefined, env(`.${delimiter}${delimiter}${bin}`)), { path: join(bin, name) }, 'the absolute entry is used, the "." and empty ones are skipped');
  for (const both of [{ PATH: '', Path: bin }, { Path: bin, PATH: '' }, { PATH: `.${delimiter}`, Path: bin }, { PATH: bin, Path: '' }]) {
    assert.deepEqual(findClaudeExecutable(undefined, { ...both, PATHEXT: '.COM;.EXE;.CMD' }), { path: join(bin, name) }, `PATH and Path together: ${JSON.stringify(both)}`);
  }
  const none = findClaudeExecutable(undefined, { PATH: '', Path: `.${delimiter}`, PATHEXT: '.COM;.EXE;.CMD' });
  assert.ok(!('path' in none) || none.path !== planted, 'no absolute entry in either key: the temp folder is not searched');
});

test('every optional program package of the SDK (its own copy of the Claude Code body) is turned into nothing by an override in package.json', () => {
  const root = new URL('..', import.meta.url);
  const read = (file: string): { optionalDependencies?: Record<string, string>; overrides?: Record<string, unknown> } => JSON.parse(readFileSync(new URL(file, root), 'utf8'));
  const sdk = read('node_modules/@anthropic-ai/claude-agent-sdk/package.json');
  const mine = read('package.json');
  const optional = Object.keys(sdk.optionalDependencies ?? {});
  assert.ok(optional.length > 0, 'the SDK lists its body packages as optional dependencies');
  for (const name of optional) assert.equal(mine.overrides?.[name], '0.0.0-none', `${name} must be overridden so the SDK's own ~400 MB body is not installed`);
});

test('the SDK is loaded when the first reply starts, not when the runtime is made; a failed load is reported and tried again next time', async t => {
  let attempts = 0;
  const s = setup(t, { options: { loadSdk: async () => { attempts += 1; if (attempts === 1) throw new Error('boom'); return s.sdk; } } });
  await s.runtime.probe();
  assert.equal(attempts, 0, 'probing does not load the SDK');
  await assert.rejects(s.start(), (error: unknown) => refused('startup')(error) && /could not be loaded/u.test((error as Error).message));
  await s.start();
  assert.equal(attempts, 2);
});

// ---------------------------------------------------------------- 始まりの確かめ

test('start refuses before any message when the SDK reports an API key as the login source, and stops the process', async t => {
  const s = setup(t, { sdkConfig: { apiKeySource: 'ANTHROPIC_API_KEY' } });
  await assert.rejects(s.start(), refused('auth'));
  const child = s.sdk.last.ctx.child!;
  assert.ok(s.sdk.last.closed);
  await until(() => child.killed);
  await setup(t, { sdkConfig: { apiKeySource: 'none' } }).start();
  await setup(t).start();
});

test('start refuses a Claude Code older than the minimum, an unreadable version, a failing start, and one that never answers', async t => {
  for (const version of ['2.1.295', '2.0.999', '1.9.9', 'garbage']) {
    const s = setup(t, { sdkConfig: { version } });
    await assert.rejects(s.start(), refused('version'), version);
    await until(() => s.sdk.last.ctx.child!.killed);
  }
  for (const version of ['2.1.296', '2.2.0', '3.0.0']) await setup(t, { sdkConfig: { version } }).start();
  const failing = setup(t, { sdkConfig: { initError: new Error('spawn exploded with sk-ant-api03-ABCDEFGHIJKLMNOP') } });
  await assert.rejects(failing.start(), (error: unknown) => refused('startup')(error) && !(error as Error).message.includes('ABCDEFGHIJKLMNOP'));
  const hanging = setup(t, { sdkConfig: { initHangs: true }, options: { initTimeoutMs: 100 } });
  await assert.rejects(hanging.start(), refused('startup'));
  await until(() => hanging.sdk.last.ctx.child!.killed);
});

// ---------------------------------------------------------------- 1 回の返事

test('a reply streams text once (no double text from the finished message), shows the tool, asks for approval, and ends with done', async t => {
  const report: Report = { answers: [] };
  const script: FakeScript = async function* (ctx) {
    yield initMessage();
    const user = await ctx.nextUser();
    assert.equal((user?.message.content as Array<{ text: string }>)[0]?.text, 'please run it');
    yield sdkMessage({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'm1' } } });
    yield sdkMessage({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } } });
    yield sdkMessage({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } } });
    yield textMessage('m1', 'Hello');
    yield sdkMessage({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm2', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: bash('echo hi') }] } });
    report.answers.push(await ctx.requestPermission('Bash', bash('echo hi'), { toolUseID: 'toolu_1' }));
    yield sdkMessage({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'hi', is_error: false }] } });
    yield resultMessage();
  };
  const s = setup(t, { script });
  const session = await s.start();
  await s.runtime.send(session.id, { text: 'please run it' });
  const events = await collect(s.runtime, session.id, event => event.type === 'approval' ? s.runtime.approve(session.id, event.requestId, 'accept') : undefined);
  assert.deepEqual(events, [
    { type: 'text', delta: 'Hel' }, { type: 'text', delta: 'lo' },
    { type: 'tool_start', id: 'toolu_1', name: 'Bash', input: bash('echo hi') },
    { type: 'approval', requestId: 'toolu_1', tool: 'Bash', input: bash('echo hi') },
    { type: 'tool_end', id: 'toolu_1', output: 'hi', isError: false },
    { type: 'done' },
  ]);
  assert.deepEqual(report.answers, [{ behavior: 'allow', updatedInput: bash('echo hi') }]);
});

test('a tool result that holds a key reaches the screen with the key removed', async t => {
  const script: FakeScript = async function* (ctx) {
    yield initMessage();
    await ctx.nextUser();
    yield sdkMessage({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'bad sk-ant-api03-ABCDEFGHIJKLMNOP', is_error: false }] } });
    yield resultMessage();
  };
  const s = setup(t, { script });
  const session = await s.start();
  await s.runtime.send(session.id, { text: 'go' });
  const events = await collect(s.runtime, session.id);
  const end = events.find(event => event.type === 'tool_end');
  assert.ok(end?.type === 'tool_end' && end.output.startsWith('bad ') && !end.output.includes('ABCDEFGHIJKLMNOP'), JSON.stringify(end));
});

test('a session takes one message: a second or empty message is refused', async t => {
  const s = setup(t);
  const session = await s.start();
  await assert.rejects(s.runtime.send(session.id, { text: '   ' }), refused('input'));
  await s.runtime.send(session.id, { text: 'one' });
  await assert.rejects(s.runtime.send(session.id, { text: 'two' }), refused('busy'));
  assert.deepEqual((await collect(s.runtime, session.id)).map(event => event.type), ['text', 'done']);
  await s.runtime.close(session.id);
  await assert.rejects(s.runtime.send(session.id, { text: 'again' }), refused('closed'));
  assert.throws(() => s.runtime.events(session.id), refused('closed'));
  await s.runtime.close(session.id);
});

test('a stream that ends without a result, or that throws, is reported as a failure (once)', async t => {
  const ends = setup(t, { script: async function* () { yield initMessage(); } });
  const a = await ends.start();
  await ends.runtime.send(a.id, { text: 'go' });
  assert.deepEqual(await collect(ends.runtime, a.id), [{ type: 'failed', kind: 'process', message: 'Claude Code ended without finishing the reply' }]);
  const throws = setup(t, { script: async function* () { yield initMessage(); throw new Error('stream broke sk-ant-api03-ABCDEFGHIJKLMNOP'); } });
  const b = await throws.start();
  await throws.runtime.send(b.id, { text: 'go' });
  const events = await collect(throws.runtime, b.id);
  assert.equal(events.length, 1);
  assert.ok(events[0]?.type === 'failed' && events[0].message.includes('stream broke') && !events[0].message.includes('ABCDEFGHIJKLMNOP'));
});

test('if the first message says an API key is in use, or a different permission mode, the reply stops at once and the process is killed', async t => {
  const key = setup(t, { script: async function* () { yield initMessage({ apiKeySource: 'ANTHROPIC_API_KEY' }); yield textMessage('m1', 'should never be shown'); yield resultMessage(); } });
  const a = await key.start();
  await key.runtime.send(a.id, { text: 'go' });
  const keyEvents = await collect(key.runtime, a.id);
  assert.deepEqual(keyEvents.map(event => event.type), ['failed']);
  assert.ok(keyEvents[0]?.type === 'failed' && keyEvents[0].kind === 'auth');
  await until(() => key.sdk.last.ctx.child!.killed);
  const silent = setup(t, { script: async function* () { yield initMessage({ apiKeySource: undefined }); yield textMessage('m1', 'should never be shown'); yield resultMessage(); } });
  const d = await silent.start();
  await silent.runtime.send(d.id, { text: 'go' });
  const silentEvents = await collect(silent.runtime, d.id);
  assert.deepEqual(silentEvents.map(event => event.type), ['failed'], 'a first message that does not say where the key comes from is not trusted');
  assert.ok(silentEvents[0]?.type === 'failed' && silentEvents[0].kind === 'auth');
  await until(() => silent.sdk.last.ctx.child!.killed);
  const grown = setup(t, { script: async function* () { yield initMessage({ tools: ['Read', 'BrandNewTool', 'mcp__server__tool'] }); yield textMessage('m1', 'should never be shown'); yield resultMessage(); } });
  const g = await grown.start();
  await grown.runtime.send(g.id, { text: 'go' });
  const grownEvents = await collect(grown.runtime, g.id);
  assert.deepEqual(grownEvents.map(event => event.type), ['failed'], 'a built-in tool that was not reviewed stops the reply before any text');
  assert.ok(grownEvents[0]?.type === 'failed' && grownEvents[0].kind === 'process' && grownEvents[0].message.includes('BrandNewTool'));
  await until(() => grown.sdk.last.ctx.child!.killed);
  const mode = setup(t, { script: async function* () { yield initMessage({ permissionMode: 'bypassPermissions' }); yield textMessage('m1', 'nope'); yield resultMessage(); } });
  const b = await mode.start();
  await mode.runtime.send(b.id, { text: 'go' });
  const modeEvents = await collect(mode.runtime, b.id);
  assert.deepEqual(modeEvents.map(event => event.type), ['failed']);
  assert.ok(modeEvents[0]?.type === 'failed' && modeEvents[0].kind === 'process' && /permission mode/u.test(modeEvents[0].message));
  await until(() => mode.sdk.last.ctx.child!.killed);
  const acceptEdits = setup(t, { script: async function* () { yield initMessage({ permissionMode: 'acceptEdits' }); yield resultMessage(); } });
  const c = await acceptEdits.start({ permission: 'acceptEdits' });
  await acceptEdits.runtime.send(c.id, { text: 'go' });
  assert.deepEqual(await collect(acceptEdits.runtime, c.id), [{ type: 'done' }], 'the mode that was asked for is accepted');
});

// ---------------------------------------------------------------- 承認

test('decline, a decline by beat and cancel are answered as denials (cancel also stops the reply; a decline by beat says beat did it, not the owner); an unknown decision is a denial too', async t => {
  const report: Report = { answers: [] };
  const s = setup(t, { script: approvalScript(report, [{ toolUseID: 'a' }, { toolUseID: 'b' }, { toolUseID: 'c' }, { toolUseID: 'd' }]) });
  const session = await s.start();
  await s.runtime.send(session.id, { text: 'go' });
  const decisions: Record<string, string> = { a: 'decline', b: 'cancel', c: 'allow-everything', d: 'decline_by_beat' };
  await collect(s.runtime, session.id, event => event.type === 'approval' ? s.runtime.approve(session.id, event.requestId, decisions[event.requestId] as 'decline') : undefined);
  assert.deepEqual(report.answers, [
    { behavior: 'deny', message: 'The owner declined this request. Do not try to do the same thing another way; go on with other work, or ask the owner what they want instead.' },
    { behavior: 'deny', message: 'The owner stopped the reply.', interrupt: true },
    { behavior: 'deny', message: 'The owner declined this request. Do not try to do the same thing another way; go on with other work, or ask the owner what they want instead.' },
    { behavior: 'deny', message: "beat declined this request without asking the owner (one of beat's own guards, or plan mode). Do not look for another way around this; tell the owner if the work needs it." },
  ]);
});

test('accept_for_reply returns only allow rules that stay inside this reply; user, project and local settings, directories and every mode change (acceptEdits too) are never returned', async t => {
  const dir = '/some/dir';
  const sessionRule: PermissionUpdate = { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'echo *' }], behavior: 'allow', destination: 'session' };
  const sessionMode: PermissionUpdate = { type: 'setMode', mode: 'acceptEdits', destination: 'session' };
  const suggestions: PermissionUpdate[] = [
    { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'echo *' }], behavior: 'allow', destination: 'localSettings' },
    { type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'userSettings' },
    { type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'projectSettings' },
    { type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'cliArg' },
    { type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'deny', destination: 'session' },
    { type: 'addDirectories', directories: [dir], destination: 'session' },
    { type: 'setMode', mode: 'bypassPermissions', destination: 'session' },
    { type: 'setMode', mode: 'acceptEdits', destination: 'userSettings' },
    { type: 'replaceRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session' },
    { type: 'removeRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session' },
    sessionRule, sessionMode,
  ];
  const report: Report = { answers: [] };
  const s = setup(t, { script: approvalScript(report, [{ toolUseID: 'a', suggestions }, { toolUseID: 'b', suggestions: suggestions.slice(0, 5) }, { toolUseID: 'c', suggestions, suppress: true }, { toolUseID: 'd', suggestions: [sessionMode] }]) });
  const session = await s.start();
  await s.runtime.send(session.id, { text: 'go' });
  await collect(s.runtime, session.id, event => event.type === 'approval' ? s.runtime.approve(session.id, event.requestId, 'accept_for_reply') : undefined);
  assert.deepEqual(report.answers[0], { behavior: 'allow', updatedInput: bash('echo hi'), updatedPermissions: [sessionRule] }, 'the session mode change (acceptEdits for the rest of the reply) is wider than one approval and is dropped');
  assert.deepEqual(report.answers[1], { behavior: 'allow', updatedInput: bash('echo hi') }, 'nothing session-only to return: no updatedPermissions at all');
  assert.deepEqual(report.answers[2], { behavior: 'allow', updatedInput: bash('echo hi') }, 'a rule wider than the ask (suppressAlwaysAllowRule) is not returned');
  assert.deepEqual(report.answers[3], { behavior: 'allow', updatedInput: bash('echo hi') }, 'only a mode change on offer: a plain accept');
});

test('the approval event says it can be answered "do not ask again in this reply" only when a session-only rule is on offer (user, project and local settings never count)', async t => {
  const sessionRule: PermissionUpdate = { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'echo *' }], behavior: 'allow', destination: 'session' };
  const local: PermissionUpdate = { type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'localSettings' };
  const user: PermissionUpdate = { type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'userSettings' };
  const mode: PermissionUpdate = { type: 'setMode', mode: 'acceptEdits', destination: 'session' };
  const report: Report = { answers: [] };
  const s = setup(t, { script: approvalScript(report, [
    { toolUseID: 'with-rule', suggestions: [local, sessionRule] }, { toolUseID: 'settings-only', suggestions: [local, user] },
    { toolUseID: 'mode-only', suggestions: [mode] }, { toolUseID: 'none' }, { toolUseID: 'too-wide', suggestions: [sessionRule], suppress: true },
  ]) });
  const session = await s.start();
  await s.runtime.send(session.id, { text: 'go' });
  const flags: Record<string, boolean> = {};
  await collect(s.runtime, session.id, async event => {
    if (event.type !== 'approval') return;
    flags[event.requestId] = event.forReply === true;
    await s.runtime.approve(session.id, event.requestId, 'accept');
  });
  assert.deepEqual(flags, { 'with-rule': true, 'settings-only': false, 'mode-only': false, none: false, 'too-wide': false });
});

test('an approval is answered once; an unknown or already answered id, and a second ask with the same id while one waits, are refused', async t => {
  const report: Report = { answers: [] };
  const script: FakeScript = async function* (ctx) {
    yield initMessage();
    await ctx.nextUser();
    const first = ctx.requestPermission('Bash', bash('a'), { toolUseID: 'dup' });
    report.answers.push(await ctx.requestPermission('Bash', bash('b'), { toolUseID: 'dup' }));
    report.answers.push(await first);
    yield resultMessage();
  };
  const s = setup(t, { script });
  const session = await s.start();
  await s.runtime.send(session.id, { text: 'go' });
  let approvals = 0;
  await collect(s.runtime, session.id, async event => {
    if (event.type !== 'approval') return;
    approvals += 1;
    await assert.rejects(s.runtime.approve(session.id, 'no-such-id', 'accept'), refused('busy'));
    await s.runtime.approve(session.id, event.requestId, 'accept');
    await assert.rejects(s.runtime.approve(session.id, event.requestId, 'decline'), refused('busy'), 'the second answer for the same id');
  });
  assert.equal(approvals, 1, 'only one approval was shown');
  assert.deepEqual(report.answers[0], { behavior: 'deny', message: 'The owner stopped the reply.', interrupt: true }, 'the duplicate is closed');
  assert.deepEqual(report.answers[1], { behavior: 'allow', updatedInput: bash('a') });
});

test('when the SDK withdraws an ask (its signal aborts), the ask is closed and can no longer be approved', async t => {
  const report: Report = { answers: [] };
  const s = setup(t, { script: approvalScript(report, [{ toolUseID: 'x' }]) });
  const session = await s.start();
  await s.runtime.send(session.id, { text: 'go' });
  await collect(s.runtime, session.id, async event => {
    if (event.type !== 'approval') return;
    s.sdk.last.ctx.permissionAbort.abort();
    await until(() => report.answers.length > 0);
    await assert.rejects(s.runtime.approve(session.id, event.requestId, 'accept'), refused('busy'));
  });
  assert.deepEqual(report.answers, [{ behavior: 'deny', message: 'The owner stopped the reply.', interrupt: true }]);
});

// ---------------------------------------------------------------- 止める

test('interrupt answers waiting approvals with a stop, calls the SDK once, and a result that follows counts as done, not failed', async t => {
  const report: Report = { answers: [] };
  const script: FakeScript = async function* (ctx) {
    yield initMessage();
    await ctx.nextUser();
    const waiting = ctx.requestPermission('Bash', bash('sleep 100'), { toolUseID: 'w' });
    await ctx.interrupted;
    report.answers.push(await waiting);
    yield resultMessage({ subtype: 'error_during_execution', is_error: true, errors: [], result: '' });
  };
  const s = setup(t, { script });
  const session = await s.start();
  await s.runtime.send(session.id, { text: 'go' });
  const events = await collect(s.runtime, session.id, event => event.type === 'approval' ? s.runtime.interrupt(session.id) : undefined);
  assert.deepEqual(events.map(event => event.type), ['approval', 'done']);
  assert.equal(s.sdk.last.interrupts, 1);
  assert.deepEqual(report.answers, [{ behavior: 'deny', message: 'The owner stopped the reply.', interrupt: true }]);
  await s.runtime.interrupt(session.id);
  assert.equal(s.sdk.last.interrupts, 1, 'a finished reply is not interrupted again');
});

test('the same error result without an interrupt is a failure', async t => {
  const s = setup(t, { script: async function* () { yield initMessage(); yield resultMessage({ subtype: 'error_during_execution', is_error: true, errors: ['it broke'], result: '' }); } });
  const session = await s.start();
  await s.runtime.send(session.id, { text: 'go' });
  assert.deepEqual(await collect(s.runtime, session.id), [{ type: 'failed', kind: 'process', message: 'it broke' }]);
});

test('aborting the request signal interrupts the reply', async t => {
  const s = setup(t, { script: async function* (ctx) { yield initMessage(); await ctx.nextUser(); await ctx.interrupted; yield resultMessage({ is_error: true, subtype: 'error_during_execution', errors: [] }); } });
  const stop = new AbortController();
  const session = await s.start({ signal: stop.signal });
  await s.runtime.send(session.id, { text: 'go' });
  stop.abort();
  await until(() => s.sdk.last.interrupts === 1);
  assert.deepEqual(await collect(s.runtime, session.id), [{ type: 'done' }]);
});

test('closing after a finished reply lets the process see the end of its input; closing in the middle kills it, and a close is safe to repeat', async t => {
  const dir = tempDir(t);
  const done = join(dir, 'eof-done');
  const a = setup(t, { sdkConfig: { childArgs: ['--eof-marker', done] } });
  const session = await a.start();
  await a.runtime.send(session.id, { text: 'go' });
  await collect(a.runtime, session.id);
  await a.runtime.close(session.id);
  assert.ok(existsSync(done), 'the process saw the end of its input (a graceful stop)');
  assert.ok(a.sdk.last.closed);
  await a.runtime.close(session.id);
  assert.equal(a.runtime.launchOf(session.id), undefined);

  const mid = join(dir, 'eof-mid');
  const report: Report = { answers: [] };
  const b = setup(t, {
    sdkConfig: { childArgs: ['--eof-marker', mid] },
    script: async function* (ctx) { yield initMessage(); await ctx.nextUser(); report.pid = (await ctx.ask({ type: 'env' })).pid; await new Promise(() => undefined); },
  });
  const running = await b.start();
  await b.runtime.send(running.id, { text: 'go' });
  await until(() => report.pid);
  await b.runtime.close(running.id);
  assert.ok(await gone(report.pid!), 'the process is gone');
  assert.equal(existsSync(mid), false, 'it was killed, not asked to finish');
});

test('closing in the middle of a reply stops the whole process tree and answers the waiting approval', async t => {
  const dir = tempDir(t);
  const report: Report = { answers: [] };
  const script: FakeScript = async function* (ctx) {
    yield initMessage();
    await ctx.nextUser();
    report.pid = (await ctx.ask({ type: 'env' })).pid;
    // 子が入れ物（ジョブ）に入ってから孫を起こさせる
    await new Promise(resolve => setTimeout(resolve, 1500));
    report.grand = (await ctx.ask({ type: 'grandchild', file: join(dir, 'grand.pid'), exit: false })).pid;
    report.answers.push(await ctx.requestPermission('Bash', bash('ping -n 60 127.0.0.1'), { toolUseID: 'p' }));
    await new Promise(() => undefined);
  };
  const s = setup(t, { script });
  const session = await s.start();
  await s.runtime.send(session.id, { text: 'go' });
  const seen: RuntimeEvent[] = [];
  const reading = collect(s.runtime, session.id, event => { seen.push(event); });
  await until(() => seen.some(event => event.type === 'approval'));
  assert.ok(alive(report.pid!) && alive(report.grand!), 'both are running before the close');
  await s.runtime.close(session.id);
  await reading;
  assert.ok(await gone(report.pid!), 'the process is gone');
  assert.ok(await gone(report.grand!), 'its child process is gone too');
  await until(() => report.answers.length === 1);
  assert.deepEqual(report.answers[0], { behavior: 'deny', message: 'The owner stopped the reply.', interrupt: true });
});

// ---------------------------------------------------------------- 子が受け取るもの・記録

test('the child sees none of the API-key or other-runtime names from the parent, keeps CLAUDE_CONFIG_DIR, and the record names what was dropped without values', async t => {
  const seen: { env?: Record<string, string> } = {};
  const script: FakeScript = async function* (ctx) {
    yield initMessage();
    await ctx.nextUser();
    seen.env = (await ctx.ask({ type: 'env' })).env;
    yield resultMessage();
  };
  const s = setup(t, { script, env: { ...DROPPED, CLAUDE_CONFIG_DIR: 'C:/Users/someone/.claude' } });
  const session = await s.start();
  const options = s.sdk.last.ctx.options;
  for (const name of Object.keys(DROPPED)) assert.equal(name in (options.env ?? {}), false, `${name} was not given to the SDK`);
  await s.runtime.send(session.id, { text: 'go' });
  await collect(s.runtime, session.id);
  for (const name of Object.keys(DROPPED)) assert.equal(Object.keys(seen.env ?? {}).some(key => key.toUpperCase() === name), false, `${name} reached the child`);
  assert.equal(seen.env?.CLAUDE_CONFIG_DIR, 'C:/Users/someone/.claude');
  const launch = s.runtime.launchOf(session.id);
  assert.equal(launch?.record?.executable, process.execPath);
  assert.equal(launch?.record?.cwd, s.work);
  for (const name of Object.keys(DROPPED)) assert.ok(launch?.record?.droppedEnv.includes(name), `${name} is named in the record`);
  assert.ok(launch?.record?.keptEnv.includes('CLAUDE_CONFIG_DIR'));
  assert.equal(JSON.stringify(launch).includes('sentinel-'), false, 'no value is recorded');
  assert.equal(s.lines.some(line => line.includes('sentinel-')), false, 'no value is logged');
  assert.equal(launch?.claudeCodeVersion, '2.1.331');
});

test('a Build child gets CLAUDE_CODE_DISABLE_FILE_MENTIONS=1 (an @file mention would put raw contents past beat), even though CLAUDE* names from the parent are dropped; a chat child does not', async t => {
  const kept: string[][] = [];
  const envOf = async (build: boolean): Promise<Record<string, string> | undefined> => {
    const seen: { env?: Record<string, string> } = {};
    const s = setup(t, {
      env: { CLAUDE_CODE_DISABLE_FILE_MENTIONS: '0' },
      script: async function* (ctx) { yield initMessage(build ? BUILD_INIT : undefined); await ctx.nextUser(); seen.env = (await ctx.ask({ type: 'env' })).env; yield resultMessage(); },
    });
    const session = await s.start(build ? { build: buildTools() } : {});
    await s.runtime.send(session.id, { text: 'go' });
    await collect(s.runtime, session.id);
    kept.push(s.runtime.launchOf(session.id)?.record?.keptEnv ?? []);
    return seen.env;
  };
  assert.equal((await envOf(true))?.CLAUDE_CODE_DISABLE_FILE_MENTIONS, '1');
  assert.equal((await envOf(false))?.CLAUDE_CODE_DISABLE_FILE_MENTIONS, undefined, 'a chat child keeps @file mentions, and the parent value is still dropped');
  assert.deepEqual(kept.map(names => names.includes('CLAUDE_CODE_DISABLE_FILE_MENTIONS')), [true, false], 'the launch record names the switch for a Build only');
});

test('every secret-path deny rule goes through the command line check of the process manager and into the record', async t => {
  const s = setup(t);
  const session = await s.start();
  const rules = s.sdk.last.ctx.options.disallowedTools ?? [];
  for (const glob of SECRET_GLOBS) {
    assert.ok(rules.includes(`Read(${glob})`), `Read(${glob})`);
    assert.ok(rules.includes(`Edit(${glob})`), `Edit(${glob})`);
  }
  assert.deepEqual(commandLineRules(s.runtime.launchOf(session.id)?.record?.args ?? []), rules, 'the child received exactly the rules, in one comma-joined argument like the real SDK (nothing was redacted or split)');
});

test('beat の待ち受けのポートが渡されたとき、そのポートへの接続を含む Bash・PowerShell・Monitor の命令は deny の決まりで断る（使う人の allow より先に効く）。渡されなければ決まりを足さない', async t => {
  const port = 47811;
  const s = setup(t);
  const session = await s.start({ beatPort: port });
  const rules = s.sdk.last.ctx.options.disallowedTools ?? [];
  const expected = ['Bash', 'PowerShell', 'Monitor'].flatMap(tool => ['127.0.0.1', 'localhost', '[::1]'].map(host => `${tool}(*${host}:${port}*)`));
  assert.equal(expected.length, 9);
  for (const rule of expected) assert.ok(rules.includes(rule), rule);
  assert.ok(rules.every(rule => !/[,\s]/u.test(rule)), 'no rule holds a comma or a space, so the comma-joined argument stays whole');
  assert.deepEqual(commandLineRules(s.runtime.launchOf(session.id)?.record?.args ?? []), rules, 'the child received exactly the rules');
  for (const rule of expected) assert.ok(commandLineRules(s.runtime.launchOf(session.id)?.record?.args ?? []).includes(rule), `${rule} reached the child command line`);
  const plain = setup(t);
  await plain.start();
  assert.ok((plain.sdk.last.ctx.options.disallowedTools ?? []).every(rule => !rule.includes('127.0.0.1') && !rule.includes('localhost')), 'no port, no rule');
});

// 本物の SDK は、外す道具と決まりを 1 つの引数 `--disallowedTools=a,b,c`（コンマでつなぐ）で渡す
function commandLineRules(args: readonly string[]): string[] {
  const joined = args.filter(arg => arg.startsWith('--disallowedTools='));
  assert.equal(joined.length, 1, 'exactly one --disallowedTools argument');
  return joined[0]!.slice('--disallowedTools='.length).split(',');
}

test('the tools that ask a question, schedule later work, start remote work, publish, notify or make worktrees are turned off for a reply, for the model list, and on the child command line', async t => {
  const turnedOff = [
    'AskUserQuestion', 'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup', 'RemoteTrigger', 'Artifact', 'ClaudeDesign', 'PushNotification', 'SendUserMessage', 'SendUserFile', 'SendMessage', 'SendFeedback',
    'ShareOnboardingGuide', 'EnterWorktree', 'ExitWorktree', 'Workflow', 'Projects',
  ];
  const s = setup(t);
  const session = await s.start();
  const reply = s.sdk.last.ctx.options.disallowedTools ?? [];
  const onCommandLine = commandLineRules(s.runtime.launchOf(session.id)?.record?.args ?? []);
  for (const name of turnedOff) {
    assert.ok(reply.includes(name), `${name} is turned off for a reply`);
    assert.ok(onCommandLine.includes(name), `${name} reached the child command line`);
  }
  assert.ok(reply.every(rule => !/[,\s]/u.test(rule)), 'no rule holds a comma or a space, so the comma-joined argument stays whole');
  await s.runtime.models();
  const listing = s.sdk.last.ctx.options.disallowedTools ?? [];
  for (const name of turnedOff) assert.ok(listing.includes(name), `${name} is turned off for the model list`);
});

// 本物の SDK は、PreToolUse のフックを、道具が動く前に名前の合う分だけ呼ぶ
async function callHooks(options: { hooks?: Record<string, Array<{ matcher?: string; hooks: Array<(input: never, id: string | undefined, extra: { signal: AbortSignal }) => Promise<unknown>>; onFailure?: string }>> }, toolName: string, toolInput: unknown): Promise<unknown[]> {
  const results: unknown[] = [];
  for (const matcher of options.hooks?.PreToolUse ?? []) {
    if (matcher.matcher !== undefined && !new RegExp(`^(?:${matcher.matcher})$`, 'u').test(toolName)) continue;
    for (const hook of matcher.hooks) {
      results.push(await hook({ hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput, tool_use_id: 'toolu_1', session_id: 's', transcript_path: 't', cwd: 'c' } as never, 'toolu_1', { signal: new AbortController().signal }));
    }
  }
  return results;
}

const denied = (reason: RegExp) => (results: unknown[]): boolean => {
  assert.equal(results.length, 1, 'the hook ran once');
  const output = (results[0] as { hookSpecificOutput?: { hookEventName?: string; permissionDecision?: string; permissionDecisionReason?: string } }).hookSpecificOutput;
  assert.equal(output?.hookEventName, 'PreToolUse');
  assert.equal(output?.permissionDecision, 'deny');
  assert.match(output?.permissionDecisionReason ?? '', reason);
  return true;
};

test('an agent that asks for its own worktree or a remote run is refused by a hook that blocks the call if the hook itself fails; an agent without that option goes through', async t => {
  const s = setup(t);
  await s.start();
  const options = s.sdk.last.ctx.options as unknown as Parameters<typeof callHooks>[0];
  const matchers = options.hooks?.PreToolUse ?? [];
  assert.equal(matchers.length, 1, 'one PreToolUse matcher');
  assert.equal(matchers[0]?.onFailure, 'block', 'a failing hook blocks the call instead of letting it through');
  assert.deepEqual(Object.keys(options.hooks ?? {}), ['PreToolUse']);
  for (const tool of ['Agent', 'Task']) {
    for (const isolation of ['worktree', 'remote', 'anything', '', null]) {
      assert.ok(denied(/worktree or remotely/u)(await callHooks(options, tool, { description: 'x', prompt: 'y', isolation })), `${tool} with isolation ${String(isolation)}`);
    }
    assert.deepEqual(await callHooks(options, tool, { description: 'x', prompt: 'y' }), [{}], `${tool} without isolation goes through`);
    assert.deepEqual(await callHooks(options, tool, { description: 'x', prompt: 'y', subagent_type: 'general-purpose', run_in_background: false }), [{}]);
  }
  for (const unreadable of [undefined, null, 'isolation', ['isolation']]) {
    assert.ok(denied(/could not read/u)(await callHooks(options, 'Agent', unreadable)), `an unreadable input (${JSON.stringify(unreadable)}) is refused`);
  }
  assert.deepEqual(await callHooks(options, 'Bash', { command: 'echo hi', isolation: 'worktree' }), [], 'other tools do not even reach the hook');
  assert.deepEqual(await callHooks(options, 'AgentX', { isolation: 'worktree' }), [], 'only the agent tool names match');
});

test('the hook function itself does not look at the tool name (the matcher picks the calls, so a renamed tool that keeps the matcher alias is still refused) and ignores other events', async () => {
  const { refuseIsolation } = await import('../src/runtimes/claude-code/permissions.ts');
  const signal = new AbortController().signal;
  const call = (over: object) => refuseIsolation({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: {}, tool_use_id: 't', session_id: 's', transcript_path: 'p', cwd: 'c', ...over } as never, 't', { signal });
  assert.equal(((await call({ tool_name: 'SomeNewAgentName', tool_input: { isolation: 'worktree' } })) as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision, 'deny', 'a call that reached the hook is judged by its isolation, whatever its tool name');
  assert.deepEqual(await call({ tool_name: 'SomeNewAgentName', tool_input: { prompt: 'x' } }), {});
  assert.deepEqual(await call({ hook_event_name: 'PostToolUse', tool_input: { isolation: 'worktree' } }), {});
  assert.deepEqual(await call({ tool_input: { isolation: undefined } }), {});
  assert.equal(((await call({ tool_name: 'Task', tool_input: { isolation: 'remote' } })) as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision, 'deny');
});

test('the model list process answers any permission ask with a stop, so nothing it does can be approved', async t => {
  const s = setup(t);
  await s.runtime.models();
  const canUseTool = s.sdk.last.ctx.options.canUseTool;
  assert.equal(typeof canUseTool, 'function');
  const answer = await canUseTool!('Bash', { command: 'echo hi' }, { signal: new AbortController().signal, toolUseID: 'toolu_1', requestId: 'req_1' });
  assert.deepEqual(answer, { behavior: 'deny', message: 'The owner stopped the reply.', interrupt: true });
});

// ---------------------------------------------------------------- 状態・一覧

test('probe reads the version and only the logged-in flag, and never returns the account details', async t => {
  const asks: string[][] = [];
  let status = '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"someone@example.com","orgName":"Example Org"}';
  let version: string[] | undefined = ['2.1.331 (Claude Code)'];
  const s = setup(t, { options: { ask: async (file, args) => { asks.push([file, ...args]); return args[0] === '--version' ? version : [status]; } } });
  assert.deepEqual(await s.runtime.probe(), { installed: true, version: '2.1.331', verified: true, auth: 'ok', login: 'subscription' });
  assert.deepEqual(asks, [[process.execPath, '--version'], [process.execPath, 'auth', 'status', '--json']]);
  status = '{"loggedIn":true,"authMethod":"console","apiProvider":"firstParty","email":"someone@example.com"}';
  const consoleLogin = await s.runtime.probe();
  assert.equal(consoleLogin.login, 'other', 'firstParty names the API host, so a Console sign-in is not a subscription');
  assert.ok(!JSON.stringify(consoleLogin).includes('someone@example.com'));
  status = '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"bedrock"}';
  assert.equal((await s.runtime.probe()).login, 'other', 'a cloud provider is not the subscription');
  status = '{"loggedIn":true,"apiProvider":"firstParty"}';
  assert.equal((await s.runtime.probe()).login, 'other', 'firstParty alone proves no subscription');
  status = '{"loggedIn":true,"authMethod":"claude.ai"}';
  assert.equal((await s.runtime.probe()).login, 'other', 'claude.ai alone, without the provider, proves no subscription');
  status = '{"loggedIn":true,"apiKeySource":"none"}';
  assert.equal((await s.runtime.probe()).login, 'other', 'signed in, but nothing says it is a subscription');
  status = '{"loggedIn":false,"authMethod":"claude.ai","apiProvider":"firstParty"}';
  assert.equal((await s.runtime.probe()).login, undefined, 'not signed in: no kind of login is said');
  version = ['2.1.400 (Claude Code)'];
  assert.equal((await s.runtime.probe()).verified, false, 'a newer body is not one beat has checked');
  version = ['2.1.331 (Claude Code)'];
  status = '{"loggedIn":false}';
  const out = await s.runtime.probe();
  assert.equal(out.auth, 'login_required');
  assert.match(out.reason ?? '', /claude auth login/u);
  status = 'not json';
  assert.equal((await s.runtime.probe()).auth, 'unknown');
  status = '{"loggedIn":"yes"}';
  assert.equal((await s.runtime.probe()).auth, 'unknown', 'only a real true counts as logged in');
  version = ['2.1.295 (Claude Code)'];
  asks.length = 0;
  const old = await s.runtime.probe();
  assert.deepEqual([old.installed, old.version, old.auth], [true, '2.1.295', 'unknown']);
  assert.equal(asks.length, 1, 'the login state is not asked of a body that is too old');
  assert.deepEqual(old.issues, [{ code: 'too_old', detail: '2.1.296' }]);
  assert.equal(old.verified, false);
  version = undefined;
  assert.deepEqual(await s.runtime.probe(), { installed: true, auth: 'unknown', reason: 'The Claude Code version could not be read' });
  const missing = setup(t, { runtime: { executablePath: join(s.root, 'none', 'claude.exe') } });
  const absent = await missing.runtime.probe();
  assert.deepEqual([absent.installed, absent.auth], [false, 'unknown']);
});

test('probe starts the program through the process manager', async t => {
  const s = setup(t);
  const status = await s.runtime.probe();
  assert.equal(status.installed, true);
  assert.equal(status.auth, 'unknown', 'a program that is not Claude Code does not tell a login state');
  assert.ok(s.lines.some(line => line.includes('runtime process started')), s.lines.join('\n'));
});

test('models lists what the SDK reports from a process that reads no settings or MCP servers, then stops it', async t => {
  const s = setup(t);
  assert.deepEqual(await s.runtime.models(), [{ id: 'sonnet', label: 'Sonnet', efforts: ['low', 'high'] }, { id: 'haiku', label: 'Haiku' }]);
  const options = s.sdk.last.ctx.options;
  assert.equal(options.permissionMode, 'default');
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.strictMcpConfig, true);
  assert.ok(options.disallowedTools?.includes('AskUserQuestion'));
  await until(() => s.sdk.last.ctx.child!.killed);
  const missing = setup(t, { runtime: { executablePath: join(s.root, 'none', 'claude.exe') } });
  await assert.rejects(missing.runtime.models(), refused('executable'));
});

// ---------------------------------------------------------------- 登録

test('the registry hands out a Claude Code runtime built from the settings: off by default, and a wide-open value falls back to default', () => {
  const registry = new RuntimeRegistry({ processes: new ProcessManager(), log: () => undefined });
  const off = registry.find({ runtimes: [{ id: 'cc', kind: 'claude-code', enabled: false }] }, 'cc');
  assert.equal(off.ok ? undefined : off.reason, 'disabled');
  const on = registry.find({ runtimes: [{ id: 'cc', kind: 'claude-code', enabled: true, permission: 'bypassPermissions' }] }, 'cc');
  assert.ok(on.ok);
  assert.equal(on.runtime.kind, 'claude-code');
  assert.equal(on.permission, 'default');
  assert.deepEqual(on.runtime.capabilities.permissions, ['default', 'acceptEdits']);
  const edits = registry.find({ runtimes: [{ id: 'cc', kind: 'claude-code', enabled: true, permission: 'acceptEdits' }] }, 'cc');
  assert.equal(edits.ok ? edits.permission : undefined, 'acceptEdits');
});

test('a reply started through the registry carries the permission mode chosen from the settings', async t => {
  const s = setup(t);
  const registry = new RuntimeRegistry({ processes: s.processes, log: () => undefined }, { 'claude-code': () => s.runtime, codex: undefined });
  const config = (permission?: string) => ({ runtimes: [{ ...s.config, ...(permission !== undefined ? { permission } : {}) }] });
  const request = { conversationId: 'c1', cwd: s.work, signal: new AbortController().signal };
  for (const [permission, expected] of [['acceptEdits', 'acceptEdits'], ['workspace-write', 'default'], [undefined, 'default']] as const) {
    const session = await registry.start(config(permission), 'cc', request);
    assert.equal(s.sdk.last.ctx.options.permissionMode, expected);
    await s.runtime.close(session.id);
  }
});

test('the system prompt is the Claude Code preset; the product instructions are appended to it, never replace it, and an empty text appends nothing', async t => {
  const plain = setup(t);
  await plain.start();
  assert.deepEqual(plain.sdk.last.ctx.options.systemPrompt, { type: 'preset', preset: 'claude_code' });
  const withText = setup(t);
  await withText.start({ instructions: 'Always run the tests.' });
  assert.deepEqual(withText.sdk.last.ctx.options.systemPrompt, { type: 'preset', preset: 'claude_code', append: 'Always run the tests.' });
  const empty = setup(t);
  await empty.start({ instructions: '' });
  assert.deepEqual(empty.sdk.last.ctx.options.systemPrompt, { type: 'preset', preset: 'claude_code' });
});

test('start refuses before any message when Claude Code says the conversation goes to a provider other than Anthropic (Bedrock, Vertex, a gateway); "firstParty" and no answer pass', async t => {
  const other = setup(t, { sdkConfig: { apiProvider: 'bedrock' } });
  await assert.rejects(other.start(), refused('auth'));
  assert.ok(other.sdk.last.closed);
  await until(() => other.sdk.last.ctx.child!.killed);
  await setup(t, { sdkConfig: { apiProvider: 'firstParty' } }).start();
  await setup(t).start();
});

test('a process that could not be put in a job is told to the caller with its reason cut at 300 characters, and a contained one says nothing', async t => {
  const s = setup(t);
  const open = s.processes.open.bind(s.processes);
  s.processes.open = async () => {
    const scope = await open();
    Object.defineProperty(scope, 'containReason', { value: `the job could not be made ${'x'.repeat(1000)}` });
    return scope;
  };
  const session = await s.start();
  assert.match(session.containReason!, /^the job could not be made/u);
  assert.equal(session.containReason!.length, 301, 'cut at 300 characters, plus the mark that it was cut');
  assert.equal((await setup(t).start()).containReason, undefined);
});

// ---------------------------------------------------------------- beat の計画の道具（AR-9b）

const planTools = (calls: Array<[string, unknown]> = [], reply: { text: string; isError: boolean } = { text: 'saved', isError: false }) => ({
  specs: [{ name: 'plan_write', description: 'Write the plan.' }, { name: 'acceptance_write', description: 'Write the acceptance items.' }],
  call: async (name: string, input: unknown) => { calls.push([name, input]); return reply; },
});

test('start with plan tools gives Claude Code beat\'s own in-process MCP server, and leaves the built-in tool list and the turned-off rules exactly as they are', async t => {
  const plain = setup(t);
  await plain.start();
  const s = setup(t);
  await s.start({ planTools: planTools() });
  const options = s.sdk.last.ctx.options;
  assert.deepEqual(Object.keys(options.mcpServers ?? {}), ['beat']);
  assert.equal(options.mcpServers!.beat!.type, 'sdk');
  assert.deepEqual(options.tools, [...KEPT_TOOLS]);
  assert.deepEqual(options.tools, plain.sdk.last.ctx.options.tools);
  assert.deepEqual(options.disallowedTools, plain.sdk.last.ctx.options.disallowedTools);
  assert.equal('mcpServers' in plain.sdk.last.ctx.options, false, 'without plan tools nothing is added');
  const none = setup(t);
  await none.start({ planTools: { specs: [], call: async () => ({ text: '', isError: false }) } });
  assert.equal('mcpServers' in none.sdk.last.ctx.options, false, 'a list with no tool adds no server');
});

test('the beat MCP server lists the offered plan tools and runs a call through planTools.call; an error result and a bad input are not both treated as success', async t => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { buildBeatServer } = await import('../src/runtimes/claude-code/beat-tools.ts');
  const calls: Array<[string, unknown]> = [];
  const tools = planTools(calls);
  const server = await buildBeatServer({ ...tools, specs: [...tools.specs, { name: 'not_a_beat_tool', description: 'x' }] });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'probe', version: '1' });
  await Promise.all([server.instance.connect(serverSide), client.connect(clientSide)]);
  t.after(async () => { await client.close(); });
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map(tool => tool.name).sort(), ['acceptance_write', 'plan_write'], 'a name beat has no shape for is not shown');
  assert.equal(listed.tools.find(tool => tool.name === 'plan_write')!.description, 'Write the plan.');
  const ok = await client.callTool({ name: 'plan_write', arguments: { content: '# Plan', language: 'en' } });
  assert.deepEqual(calls, [['plan_write', { content: '# Plan', language: 'en' }]]);
  assert.deepEqual(ok.content, [{ type: 'text', text: 'saved' }]);
  assert.equal(ok.isError, undefined);
  const bad = await client.callTool({ name: 'plan_write', arguments: { content: '' } }).catch(error => ({ isError: true, content: [{ type: 'text', text: String(error) }] }));
  assert.equal(bad.isError, true, 'an empty plan is refused before it reaches beat\'s tool');
  assert.equal(calls.length, 1);
  const failing = await buildBeatServer(planTools([], { text: 'The plan has a secret in it', isError: true }));
  const [c2, s2] = InMemoryTransport.createLinkedPair();
  const client2 = new Client({ name: 'probe2', version: '1' });
  await Promise.all([failing.instance.connect(s2), client2.connect(c2)]);
  t.after(async () => { await client2.close(); });
  const refusedCall = await client2.callTool({ name: 'plan_write', arguments: { content: '# Plan' } });
  assert.equal(refusedCall.isError, true);
  assert.deepEqual(refusedCall.content, [{ type: 'text', text: 'The plan has a secret in it' }]);
});

test('an approval request carries the beatTool mark only when the SDK says the tool comes from the in-process server beat registered, under that name, and beat offered the tool', async t => {
  const report: Report = { answers: [] };
  const asked = [
    { tool: 'mcp__beat__plan_write', mcpServer: { name: 'beat', source: 'sdk' } },
    { tool: 'mcp__beat__acceptance_write', mcpServer: { name: 'beat', source: 'sdk' } },
    { tool: 'mcp__beat__plan_write', mcpServer: { name: 'beat', source: 'user' } },
    { tool: 'mcp__beat__plan_write', mcpServer: { name: 'beat', source: 'project' } },
    { tool: 'mcp__other__plan_write', mcpServer: { name: 'other', source: 'sdk' } },
    { tool: 'mcp__beat__acceptance_change', mcpServer: { name: 'beat', source: 'sdk' } },
    { tool: 'mcp__beat__plan_write' },
  ];
  const s = setup(t, {
    script: async function* (ctx) {
      yield initMessage();
      await ctx.nextUser();
      for (const [i, item] of asked.entries()) report.answers.push(await ctx.requestPermission(item.tool, { content: 'x' }, { toolUseID: `t${i}`, ...(item.mcpServer ? { mcpServer: item.mcpServer } : {}) }));
      yield resultMessage();
    },
  });
  const session = await s.start({ planTools: planTools() });
  await s.runtime.send(session.id, { text: 'go' });
  const approvals: Array<Extract<RuntimeEvent, { type: 'approval' }>> = [];
  await collect(s.runtime, session.id, event => { if (event.type === 'approval') { approvals.push(event); return s.runtime.approve(session.id, event.requestId, 'decline'); } return undefined; });
  assert.deepEqual(approvals.map(event => event.beatTool), ['plan_write', 'acceptance_write', undefined, undefined, undefined, undefined, undefined]);
});

test('a decline by beat gives the runtime the reason beat sent; a blank reason falls back to the general one; other answers ignore the reason', async t => {
  const report: Report = { answers: [] };
  const s = setup(t, { script: approvalScript(report, [{ toolUseID: 'a' }, { toolUseID: 'b' }, { toolUseID: 'c' }]) });
  const session = await s.start();
  await s.runtime.send(session.id, { text: 'go' });
  const sent: Record<string, [string, string | undefined]> = { a: ['decline_by_beat', 'beat declined this request: this conversation is in plan mode.'], b: ['decline_by_beat', '   '], c: ['accept', 'ignored'] };
  await collect(s.runtime, session.id, event => event.type === 'approval' ? s.runtime.approve(session.id, event.requestId, sent[event.requestId]![0] as 'accept', sent[event.requestId]![1]) : undefined);
  assert.deepEqual(report.answers, [
    { behavior: 'deny', message: 'beat declined this request: this conversation is in plan mode.' },
    { behavior: 'deny', message: "beat declined this request without asking the owner (one of beat's own guards, or plan mode). Do not look for another way around this; tell the owner if the work needs it." },
    { behavior: 'allow', updatedInput: bash('echo hi') },
  ]);
});

test('Claude Code lists beat\'s plan tools in its init message without the reply being stopped as an unreviewed tool', async t => {
  const s = setup(t, { script: async function* (ctx) { yield initMessage({ tools: ['Read', 'mcp__beat__plan_write', 'mcp__beat__acceptance_write'] }); await ctx.nextUser(); yield textMessage('m1', 'ok'); yield resultMessage(); } });
  const session = await s.start({ planTools: planTools() });
  await s.runtime.send(session.id, { text: 'go' });
  assert.deepEqual((await collect(s.runtime, session.id)).map(event => event.type), ['text', 'done']);
});

// ---------------------------------------------------------------- Build のタスクの回（AR-11b-1）

const buildTools = (calls: Array<[string, unknown]> = []) => ({
  specs: [
    { name: 'file_write', description: 'Write a file.', inputSchema: { type: 'object', properties: { path: { type: 'string', minLength: 1 }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false } },
    { name: 'task_complete', description: 'Finish the task.', inputSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] } },
  ],
  call: async (name: string, input: unknown) => { calls.push([name, input]); return name === 'file_write' ? { text: 'written\n[E-1]', isError: false } : { text: 'refused', isError: true }; },
});
const BUILD_INIT = { tools: ['Glob', 'TodoWrite', 'mcp__beat__file_write', 'mcp__beat__task_complete'], mcp_servers: [{ name: 'beat', status: 'connected', source: 'sdk' }] };

test('a Build turn gets only Glob and TodoWrite as built-in tools (contents go through beat, which masks keys), the owner read rules as deny rules, beat\'s server only (strict MCP config), no user settings, and the default mode whatever the chat permission is', async t => {
  const s = setup(t);
  const session = await s.start({ build: buildTools(), permission: 'acceptEdits', planTools: planTools(), readDeny: { all: false, paths: ['C:\\Users\\o\\.ssh', '/home/o/private/*.key'] } });
  const options = s.sdk.last.ctx.options;
  assert.deepEqual(options.tools, ['Glob', 'TodoWrite']);
  for (const rule of ['Read(//c/Users/o/.ssh)', 'Read(//c/Users/o/.ssh/**)', 'Read(//home/o/private/*.key)']) assert.ok(options.disallowedTools?.includes(rule), `the owner read rule ${rule} is a Claude Code deny rule (it also covers Glob)`);
  assert.equal(options.strictMcpConfig, true);
  assert.deepEqual(options.settingSources, [], 'no user hooks, allow rules, agents, skills or MCP servers');
  assert.equal(options.permissionMode, 'default', 'the chat permission (acceptEdits) is not used for a Build');
  assert.deepEqual(Object.keys(options.mcpServers ?? {}), ['beat']);
  assert.deepEqual((options.mcpServers!.beat as { tools?: unknown }).tools, [{ name: 'file_write', permission_policy: 'always_ask' }, { name: 'task_complete', permission_policy: 'always_ask' }], 'every beat tool call asks beat first');
  assert.ok(options.disallowedTools?.some(rule => rule.startsWith('Read(')), 'the secret-path deny rules stay');
  assert.deepEqual(s.runtime.launchOf(session.id)?.settingSources, []);
  const toolsArg = (s.runtime.launchOf(session.id)?.record?.args ?? []).filter(arg => arg.startsWith('--tools='));
  assert.deepEqual(toolsArg, ['--tools=Glob,TodoWrite'], 'the child command line carries the Build list');
  const all = setup(t);
  await all.start({ build: buildTools(), readDeny: { all: true, paths: [] } });
  assert.ok(all.sdk.last.ctx.options.disallowedTools?.includes('Read'), 'a read rule with no path denies the read tools outright');
  const chat = setup(t);
  await chat.start({ permission: 'acceptEdits', readDeny: { all: true, paths: ['C:\\x'] } });
  assert.ok(!chat.sdk.last.ctx.options.disallowedTools?.includes('Read'), 'a chat turn does not take the Build read rules');
  assert.equal('strictMcpConfig' in chat.sdk.last.ctx.options, false, 'a chat turn is unchanged');
  assert.deepEqual(chat.sdk.last.ctx.options.settingSources, ['user']);
});

test('a Build turn stops before the model works when the init message lists a built-in outside the Build list, an MCP server other than beat, or no lists at all; the exact Build lists go on', async t => {
  const cases: Array<[Record<string, unknown>, RegExp | null]> = [
    [BUILD_INIT, null],
    [{ ...BUILD_INIT, tools: [...BUILD_INIT.tools, 'Bash'] }, /tools beat does not allow in a Build \(Bash\)/u],
    [{ ...BUILD_INIT, tools: [...BUILD_INIT.tools, 'Monitor'] }, /\(Monitor\)/u],
    [{ ...BUILD_INIT, tools: [...BUILD_INIT.tools, 'Read'] }, /\(Read\)/u],
    [{ ...BUILD_INIT, tools: [...BUILD_INIT.tools, 'Grep'] }, /\(Grep\)/u],
    [{ ...BUILD_INIT, mcp_servers: [{ name: 'beat', status: 'pending', source: 'sdk' }] }, /beat's tool server is not connected in Claude Code \(pending\)/u],
    [{ ...BUILD_INIT, mcp_servers: [] }, /not connected in Claude Code \(missing\)/u],
    [{ ...BUILD_INIT, tools: BUILD_INIT.tools.filter(name => name !== 'mcp__beat__task_complete') }, /did not list beat's task_complete tool/u],
    [{ ...BUILD_INIT, tools: [...BUILD_INIT.tools, 'WebFetch', 'Agent', 'Task', 'LSP'] }, /WebFetch, Agent, Task, LSP/u],
    [{ ...BUILD_INIT, tools: [...BUILD_INIT.tools, 'mcp__github__create_issue'] }, /mcp__github__create_issue/u],
    [{ ...BUILD_INIT, mcp_servers: [...BUILD_INIT.mcp_servers, { name: 'node_repl', status: 'pending' }] }, /MCP servers other than beat's \(node_repl\)/u],
    [{ tools: BUILD_INIT.tools }, /did not report its list of MCP servers/u],
    [{ mcp_servers: BUILD_INIT.mcp_servers, tools: undefined }, /did not report its list of tools/u],
  ];
  for (const [init, refusal] of cases) {
    const s = setup(t, { script: async function* (ctx) { yield initMessage(init); await ctx.nextUser(); yield textMessage('m1', 'working'); yield resultMessage(); } });
    const session = await s.start({ build: buildTools() });
    await s.runtime.send(session.id, { text: 'go' });
    const events = await collect(s.runtime, session.id);
    if (refusal === null) { assert.deepEqual(events.map(event => event.type), ['text', 'done']); continue; }
    assert.deepEqual(events.map(event => event.type), ['failed'], JSON.stringify(init));
    assert.match((events[0] as { message: string }).message, refusal);
    assert.match((events[0] as { message: string }).message, /the Build was not started/u);
  }
});

test('the beat Build server lists the tools with the JSON Schema it was given and runs a call through build.call; an unknown name is an error, not a call', async t => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { buildBeatTaskServer } = await import('../src/runtimes/claude-code/beat-tools.ts');
  const calls: Array<[string, unknown]> = [];
  const tools = buildTools(calls);
  const server = await buildBeatTaskServer(tools);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'probe', version: '1' });
  await Promise.all([server.instance.connect(serverSide), client.connect(clientSide)]);
  t.after(async () => { await client.close(); });
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map(tool => [tool.name, tool.description, tool.inputSchema]), tools.specs.map(spec => [spec.name, spec.description, spec.inputSchema]));
  assert.deepEqual(listed.tools.map(tool => tool._meta), [{ 'anthropic/alwaysLoad': true }, { 'anthropic/alwaysLoad': true }], 'never hidden behind the tool search');
  const ok = await client.callTool({ name: 'file_write', arguments: { path: 'a.txt', content: 'x' } });
  assert.deepEqual(ok.content, [{ type: 'text', text: 'written\n[E-1]' }]);
  assert.equal(ok.isError, undefined);
  const refusedCall = await client.callTool({ name: 'task_complete', arguments: { summary: 'done' } });
  assert.equal(refusedCall.isError, true);
  const unknown = await client.callTool({ name: 'shell_run', arguments: { command: 'ls' } });
  assert.equal(unknown.isError, true);
  assert.match(JSON.stringify(unknown.content), /beat has no tool named shell_run/u);
  assert.deepEqual(calls, [['file_write', { path: 'a.txt', content: 'x' }], ['task_complete', { summary: 'done' }]]);
});

test('in a Build turn the beatTool mark is given to beat\'s Build tools from beat\'s own in-process server only', async t => {
  const asked = [
    { tool: 'mcp__beat__file_write', mcpServer: { name: 'beat', source: 'sdk' } },
    { tool: 'mcp__beat__file_write', mcpServer: { name: 'beat', source: 'user' } },
    { tool: 'mcp__beat__plan_write', mcpServer: { name: 'beat', source: 'sdk' } },
    { tool: 'Read', mcpServer: undefined },
  ];
  const s = setup(t, {
    script: async function* (ctx) {
      yield initMessage(BUILD_INIT);
      await ctx.nextUser();
      for (const [i, item] of asked.entries()) await ctx.requestPermission(item.tool, { path: 'x' }, { toolUseID: `b${i}`, ...(item.mcpServer ? { mcpServer: item.mcpServer } : {}) });
      yield resultMessage();
    },
  });
  const session = await s.start({ build: buildTools(), planTools: planTools() });
  await s.runtime.send(session.id, { text: 'go' });
  const approvals: Array<Extract<RuntimeEvent, { type: 'approval' }>> = [];
  await collect(s.runtime, session.id, event => { if (event.type === 'approval') { approvals.push(event); return s.runtime.approve(session.id, event.requestId, 'decline_by_beat'); } return undefined; });
  assert.deepEqual(approvals.map(event => event.beatTool), ['file_write', undefined, undefined, undefined], 'a plan tool is not offered in a Build');
});
