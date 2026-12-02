// AR-11p: Codex の Build に beat の道具を渡す口（beat-mcp.ts）と、Build の起こし方・止め方（codex/adapter.ts）。
// 本物の Codex 0.172.0 で確かめた形（protocol-notes.md §9）を、にせの app-server で固める。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BUILD_DECLINE_LIMIT, CodexRuntime } from '../src/runtimes/codex/adapter.ts';
import { CodexRefused } from '../src/runtimes/codex/app-server.ts';
import { openBeatMcp, type CodexBuildTools, type CodexToolSpec } from '../src/runtimes/codex/beat-mcp.ts';
import { BEAT_MCP_TOKEN_ENV, BUILD_LOCKDOWN, BUILD_TOOL_TIMEOUT_SEC } from '../src/runtimes/codex/protocol.ts';
import { ProcessManager, ProcessRefused } from '../src/runtimes/process-manager.ts';
import type { RuntimeEvent, RuntimeRequest } from '../src/runtimes/types.ts';
import { tempDir } from './helpers.ts';

const FAKE = fileURLToPath(new URL('./helpers/fake-codex-app-server.mjs', import.meta.url));
// redactSecrets が消さない形（消される形だと、値を残しても試験が気づかない）
const CANARY = 'canary-config-value-q7';
const SPEC: CodexToolSpec = { name: 'file_read', description: 'Read a file', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } };

interface Raw { status: number; body: string }
function raw(port: number, options: { method?: string; path?: string; headers?: Record<string, string>; body?: string }): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method: options.method ?? 'POST', path: options.path ?? '/mcp', headers: options.headers ?? {} }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

function endpointRig(t: { after: (fn: () => void | Promise<void>) => void }, call: CodexBuildTools['call'] = async (_name, input) => ({ text: `read ${JSON.stringify(input)}`, isError: false })) {
  const seen: Array<{ name: string; input: unknown }> = [];
  const lines: string[] = [];
  const tools: CodexBuildTools = { specs: [SPEC], call: async (name, input, signal) => { seen.push({ name, input }); return call(name, input, signal); } };
  return { seen, lines, open: async () => { const endpoint = await openBeatMcp(tools, line => lines.push(line)); t.after(() => endpoint.close()); return endpoint; } };
}

const rpc = (id: number, method: string, params: unknown = {}) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
const good = (endpoint: { port: number; token: string }, extra: Record<string, string> = {}) => ({ host: `127.0.0.1:${endpoint.port}`, authorization: `Bearer ${endpoint.token}`, 'content-type': 'application/json', ...extra });

test('endpoint: 127.0.0.1 only, a fresh port and a 32-byte token per open', async t => {
  const r = endpointRig(t);
  const a = await r.open();
  const b = await r.open();
  assert.match(a.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/u);
  assert.equal(a.address, '127.0.0.1', 'bound to loopback only, not to every address');
  assert.notEqual(a.port, b.port);
  assert.notEqual(a.token, b.token);
  assert.equal(Buffer.from(a.token, 'base64url').length, 32);
});

test('endpoint: refuses a missing or wrong token, any Origin, a different Host, another path, GET and non-JSON, before running anything', async t => {
  const r = endpointRig(t);
  const e = await r.open();
  const call = rpc(1, 'tools/call', { name: 'file_read', arguments: { path: 'a' } });
  const { authorization: _drop, ...noToken } = good(e);
  assert.equal((await raw(e.port, { headers: noToken, body: call })).status, 401);
  assert.equal((await raw(e.port, { headers: good(e, { authorization: `Bearer ${e.token}x` }), body: call })).status, 401);
  assert.equal((await raw(e.port, { headers: good(e, { origin: 'http://127.0.0.1:4777' }), body: call })).status, 403, 'a request from a page (any Origin) is refused');
  assert.equal((await raw(e.port, { headers: good(e, { host: `localhost:${e.port}` }), body: call })).status, 403, 'the Host must be exactly 127.0.0.1:<port>');
  assert.equal((await raw(e.port, { path: '/other', headers: good(e), body: call })).status, 404);
  assert.equal((await raw(e.port, { method: 'GET', headers: good(e) })).status, 405);
  assert.equal((await raw(e.port, { headers: good(e, { 'content-type': 'text/plain' }), body: call })).status, 415);
  assert.equal((await raw(e.port, { headers: good(e), body: 'x'.repeat(1024 * 1024 + 10) }).catch(() => ({ status: 413, body: '' }))).status, 413);
  assert.deepEqual(r.seen, [], 'no refused request reached a tool');
  assert.equal(e.refused, 7, 'every request refused before reading it is counted (GET with the token is not an outside knock)');
  assert.equal(r.lines.length, 0, 'no log line per refused request');
  await e.close();
  assert.equal(r.lines.length, 1, 'one summary line at close');
  assert.match(r.lines[0] as string, /refused 7 request/u);
  assert.ok(r.lines.every(line => !line.includes(e.token) && !line.includes('"path"')), 'refusals are logged without the token or the request body');
});

test('endpoint: lists only the given tools; a call passes just the name and the arguments; an unlisted tool never runs', async t => {
  const r = endpointRig(t);
  const e = await r.open();
  const list = JSON.parse((await raw(e.port, { headers: good(e), body: rpc(1, 'tools/list') })).body);
  assert.deepEqual(list.result.tools, [{ name: SPEC.name, description: SPEC.description, inputSchema: SPEC.inputSchema }]);
  const ok = JSON.parse((await raw(e.port, { headers: good(e), body: rpc(2, 'tools/call', { name: 'file_read', arguments: { path: 'a.txt' }, _meta: { kind: 'chat', projectId: 'other' } }) })).body);
  assert.deepEqual(ok.result, { content: [{ type: 'text', text: 'read {"path":"a.txt"}' }], isError: false });
  assert.deepEqual(r.seen, [{ name: 'file_read', input: { path: 'a.txt' } }], 'the request cannot pass its own context; only the name and the arguments reach beat');
  const unknown = JSON.parse((await raw(e.port, { headers: good(e), body: rpc(3, 'tools/call', { name: 'shell_run', arguments: { command: 'x' } }) })).body);
  assert.equal(unknown.error.code, -32602);
  const other = JSON.parse((await raw(e.port, { headers: good(e), body: rpc(4, 'resources/list') })).body);
  assert.equal(other.error.code, -32601);
  const batch = JSON.parse((await raw(e.port, { headers: good(e), body: `[${rpc(5, 'tools/list')}]` })).body);
  assert.equal(batch.error.code, -32600);
  assert.equal((await raw(e.port, { headers: good(e), body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })).status, 202);
  assert.equal(r.seen.length, 1);
  assert.equal(e.calls, 1);
});

test('endpoint: calls run one at a time, and the port is gone after close', async t => {
  let running = 0;
  let most = 0;
  const r = endpointRig(t, async () => { running += 1; most = Math.max(most, running); await new Promise(resolve => setTimeout(resolve, 80)); running -= 1; return { text: 'ok', isError: false }; });
  const e = await r.open();
  const body = (id: number) => rpc(id, 'tools/call', { name: 'file_read', arguments: { path: `${id}` } });
  await Promise.all([1, 2, 3].map(id => raw(e.port, { headers: good(e), body: body(id) })));
  assert.equal(most, 1);
  await e.close();
  await assert.rejects(raw(e.port, { headers: good(e), body: body(4) }), 'nothing listens after close');
});

test('endpoint: calls still queued when the run ends never run, and the running one is told to stop', async t => {
  let signal: AbortSignal | undefined;
  let firstStarted!: () => void;
  const started = new Promise<void>(resolve => { firstStarted = resolve; });
  const seen: string[] = [];
  const tools: CodexBuildTools = {
    specs: [SPEC],
    call: async (_name, input, s) => { seen.push(JSON.stringify(input)); signal ??= s; firstStarted(); await new Promise(resolve => setTimeout(resolve, 80)); return { text: 'ok', isError: false }; },
  };
  const e = await openBeatMcp(tools);
  t.after(() => e.close());
  const body = (id: number) => rpc(id, 'tools/call', { name: 'file_read', arguments: { path: `${id}` } });
  const replies = [1, 2, 3].map(id => raw(e.port, { headers: good(e), body: body(id) }).catch(() => undefined));
  await started;
  while (e.calls < 3) await new Promise(resolve => setTimeout(resolve, 5));
  await e.close();
  await Promise.all(replies);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(seen.length, 1, 'only the call already running when the run ended reached the tool');
  assert.equal(signal?.aborted, true, 'the running call got the stop signal');
});

test('process-manager: a per-run value reaches the child by environment only, under a BEAT_RUN_ name, and only its name is recorded', async t => {
  const processes = new ProcessManager();
  t.after(() => processes.closeAll());
  const scope = await processes.open();
  const dir = tempDir(t);
  assert.throws(() => scope.spawn({ file: process.execPath, args: ['-e', ''], cwd: dir, runEnv: { OTHER_TOKEN: 'x' } }), (error: unknown) => error instanceof ProcessRefused && error.reason === 'args');
  const proc = scope.spawn({ file: process.execPath, args: ['-e', `process.stdout.write(process.env.${BEAT_MCP_TOKEN_ENV} ?? 'none')`], cwd: dir, runEnv: { [BEAT_MCP_TOKEN_ENV]: 'per-run-value' } });
  const out: string[] = [];
  for await (const line of proc.lines()) out.push(line);
  assert.deepEqual(out, ['per-run-value']);
  assert.ok(proc.record.keptEnv.includes(BEAT_MCP_TOKEN_ENV));
  assert.ok(!JSON.stringify(proc.record).includes('per-run-value'));
  await scope.finish();
});

test('process-manager: besides BEAT_RUN_ names, a per-run value may only be the fixed switch CLAUDE_CODE_DISABLE_FILE_MENTIONS; PATH, API-key and look-alike names are refused before anything starts', async t => {
  const processes = new ProcessManager();
  t.after(() => processes.closeAll());
  const scope = await processes.open();
  const dir = tempDir(t);
  for (const name of ['PATH', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_GIT_BASH_PATH', 'claude_code_disable_file_mentions', 'CLAUDE_CODE_DISABLE_FILE_MENTIONS_X', 'NODE_OPTIONS']) {
    assert.throws(() => scope.spawn({ file: process.execPath, args: ['-e', ''], cwd: dir, runEnv: { [name]: 'x' } }), (error: unknown) => error instanceof ProcessRefused && error.reason === 'args', `${name} is refused`);
  }
  const proc = scope.spawn({ file: process.execPath, args: ['-e', `process.stdout.write(process.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS ?? 'none')`], cwd: dir, runEnv: { CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1' } });
  const out: string[] = [];
  for await (const line of proc.lines()) out.push(line);
  assert.deepEqual(out, ['1']);
  assert.ok(proc.record.keptEnv.includes('CLAUDE_CODE_DISABLE_FILE_MENTIONS'));
  await scope.finish();
});

function buildRig(t: { after: (fn: () => void | Promise<void>) => void }, scenario: string, extra: string[] = []) {
  const lines: string[] = [];
  const processes = new ProcessManager({ log: line => lines.push(line), graceMs: 3000 });
  t.after(() => processes.closeAll());
  const dir = tempDir(t);
  const logFile = join(dir, 'client.jsonl');
  const work = join(dir, 'work');
  mkdirSync(work);
  const runtime = new CodexRuntime({ id: 'cx', kind: 'codex', enabled: true }, { processes, log: line => lines.push(line) }, { launch: { file: process.execPath, args: [FAKE, '--log', logFile, '--scenario', scenario, ...extra] } });
  const log = (): any[] => (existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []);
  const requests = (): any[] => log().filter(entry => entry.dir === 'in' && entry.message.method !== undefined).map(entry => entry.message);
  const answers = (): any[] => log().filter(entry => entry.dir === 'answer').map(entry => entry.message);
  const calls: Array<{ name: string; input: unknown }> = [];
  const tools: CodexBuildTools = { specs: [SPEC], call: async (name, input) => { calls.push({ name, input }); return { text: 'file body', isError: false }; } };
  const request = (over: Partial<RuntimeRequest> = {}): RuntimeRequest => ({ conversationId: 'c1', cwd: work, permission: 'workspace-write', signal: new AbortController().signal, ...over });
  return { runtime, lines, log, requests, answers, calls, tools, request, work };
}

async function collect(runtime: CodexRuntime, id: string): Promise<RuntimeEvent[]> {
  const events: RuntimeEvent[] = [];
  for await (const event of runtime.events(id)) events.push(event);
  return events;
}

test('Build: read-only whatever the chat setting, Codex\'s own tools and the owner\'s MCP servers off for that thread, beat\'s tools on a token from the environment', { timeout: 60_000 }, async t => {
  const r = buildRig(t, 'build');
  const session = await r.runtime.start(r.request(), { buildTools: r.tools });
  await r.runtime.send(session.id, { text: 'build it' });
  const events = await collect(r.runtime, session.id);
  await r.runtime.close(session.id);
  const start = r.requests().find(message => message.method === 'thread/start');
  assert.equal(start.params.sandbox, 'read-only', 'a Build ignores the chat permission (workspace-write here)');
  assert.equal(r.requests().find(message => message.method === 'turn/start').params.sandboxPolicy.type, 'readOnly');
  const { mcp_servers: servers, ...lockdown } = start.params.config;
  assert.deepEqual(lockdown, BUILD_LOCKDOWN);
  assert.equal(lockdown['features.shell_tool'], false);
  assert.equal(lockdown.web_search, 'disabled');
  assert.deepEqual(servers.userOne, { enabled: false }, 'the owner\'s MCP servers are switched off for this thread only');
  assert.deepEqual(servers.node_repl, { enabled: false });
  assert.equal(servers.beat.bearer_token_env_var, BEAT_MCP_TOKEN_ENV);
  assert.equal(servers.beat.default_tools_approval_mode, 'approve');
  assert.equal(servers.beat.tool_timeout_sec, BUILD_TOOL_TIMEOUT_SEC);
  assert.ok(BUILD_TOOL_TIMEOUT_SEC > 3600, 'longer than beat\'s longest shell_run');
  assert.deepEqual(servers.beat.enabled_tools, ['file_read']);
  assert.match(servers.beat.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/u);
  const env = r.log().find(entry => entry.dir === 'env');
  assert.deepEqual(env, { dir: 'env', hasToken: true, tokenInArgs: false }, 'Codex gets the token from its environment, not its command line');
  assert.equal(session.record.permission, 'read-only');
  assert.deepEqual(session.record.build, { tools: ['file_read'], userMcpOff: 2 });
  assert.deepEqual(r.calls, [{ name: 'file_read', input: { path: 'a.txt' } }], 'Codex\'s call reached beat\'s tool');
  assert.equal(r.log().find(entry => entry.dir === 'bad-tool').res.error.code, -32602, 'a tool beat did not offer is not run');
  const fileAnswer = r.answers().find(message => message.id === 110);
  assert.equal(fileAnswer.result.decision, 'decline', 'Codex\'s own file change is declined by beat');
  assert.equal(events.filter(event => event.type === 'approval').length, 0, 'nothing is parked for the owner');
  assert.ok(events.some(event => event.type === 'tool_end' && event.isError && event.output.includes('only through beat\'s tools')));
  assert.equal(events.at(-1)?.type, 'done');
  const all = `${r.lines.join('\n')}\n${JSON.stringify(session.record)}`;
  assert.ok(!all.includes(CANARY), 'the values in the owner\'s Codex config are not kept');
  const url = r.log().find(entry => entry.dir === 'tools').url as string;
  await assert.rejects(fetch(url, { method: 'POST' }), 'the endpoint is closed at the end of the run');
});

test('Build: an owner MCP server already named beat stops the start before any thread', { timeout: 60_000 }, async t => {
  const r = buildRig(t, 'build', ['--user-beat']);
  await assert.rejects(r.runtime.start(r.request(), { buildTools: r.tools }), (error: unknown) => error instanceof CodexRefused && error.reason === 'config_mismatch');
  assert.equal(r.requests().filter(message => message.method === 'thread/start').length, 0);
});

test('Build: a Codex version beat has not checked is refused before any thread', { timeout: 60_000 }, async t => {
  const r = buildRig(t, 'build', ['--version', '0.173.0']);
  await assert.rejects(r.runtime.start(r.request(), { buildTools: r.tools }), (error: unknown) => error instanceof CodexRefused && error.reason === 'build_unverified' && error.message.includes('0.173.0'));
  assert.equal(r.requests().filter(message => message.method === 'thread/start').length, 0);
  assert.equal(r.log().find(entry => entry.dir === 'env'), undefined, 'Codex never connected to beat\'s tools');
});

test('Build: Codex saying it ignored a setting beat gave the thread stops the Build; an ignored setting in the owner\'s own file does not', { timeout: 60_000 }, async t => {
  const refused = buildRig(t, 'build', ['--override-warning', 'session']);
  await assert.rejects(refused.runtime.start(refused.request(), { buildTools: refused.tools }), (error: unknown) => error instanceof CodexRefused && error.reason === 'build_unverified');
  assert.equal(refused.requests().filter(message => message.method === 'turn/start').length, 0);
  const allowed = buildRig(t, 'build', ['--override-warning', 'user']);
  const session = await allowed.runtime.start(allowed.request(), { buildTools: allowed.tools });
  await allowed.runtime.send(session.id, { text: 'x' });
  const events = await collect(allowed.runtime, session.id);
  await allowed.runtime.close(session.id);
  assert.equal(events.at(-1)?.type, 'done');
});

test('Build: Codex saying it ignored a Build setting while beat waits for its tools still stops the Build before the turn', { timeout: 60_000 }, async t => {
  const r = buildRig(t, 'build', ['--late-override-warning']);
  const session = await r.runtime.start(r.request(), { buildTools: r.tools });
  await assert.rejects(r.runtime.send(session.id, { text: 'x' }), (error: unknown) => error instanceof CodexRefused && error.reason === 'build_unverified');
  assert.equal(r.requests().filter(message => message.method === 'turn/start').length, 0);
  await r.runtime.close(session.id);
});

test('Build: when Codex ends while beat waits for its tools to connect, the wait ends at once', { timeout: 60_000 }, async t => {
  const r = buildRig(t, 'build', ['--beat-silent-exit']);
  const session = await r.runtime.start(r.request(), { buildTools: r.tools });
  const began = Date.now();
  await assert.rejects(r.runtime.send(session.id, { text: 'x' }), (error: unknown) => error instanceof CodexRefused && error.reason === 'config_mismatch');
  assert.ok(Date.now() - began < 10_000, `waited ${Date.now() - began} ms`);
  await r.runtime.close(session.id);
});

test('Build: another MCP server starting, or beat\'s failing, keeps the turn from starting', { timeout: 60_000 }, async t => {
  for (const flag of ['--foreign-mcp', '--beat-fails']) {
    const r = buildRig(t, 'build', [flag]);
    const session = await r.runtime.start(r.request(), { buildTools: r.tools }).catch((error: unknown) => error);
    if (session instanceof CodexRefused) { assert.equal(session.reason, 'config_mismatch', flag); continue; }
    await assert.rejects(r.runtime.send((session as { id: string }).id, { text: 'x' }), (error: unknown) => error instanceof CodexRefused && error.reason === 'config_mismatch', flag);
    assert.equal(r.requests().filter(message => message.method === 'turn/start').length, 0, flag);
    await r.runtime.close((session as { id: string }).id);
  }
});

test('Build: Codex using its own shell, writing with its own tool, another MCP server\'s tool, or a late MCP server stops the reply', { timeout: 60_000 }, async t => {
  for (const scenario of ['build-shell', 'build-own-write', 'build-other-mcp', 'build-late-foreign', 'build-late-warning']) {
    const r = buildRig(t, scenario);
    const session = await r.runtime.start(r.request(), { buildTools: r.tools });
    await r.runtime.send(session.id, { text: 'x' });
    const events = await collect(r.runtime, session.id);
    await r.runtime.close(session.id);
    const last = events.at(-1);
    assert.equal(last?.type, 'failed', scenario);
    assert.ok(r.lines.some(line => line.includes('beat stopped the Codex reply')), scenario);
    if (scenario === 'build-own-write') assert.match(last?.type === 'failed' ? last.message : '', /own\.txt/u, 'the stop says which files Codex changed');
  }
});

test(`Build: Codex's own requests are declined without asking, and ${BUILD_DECLINE_LIMIT} in one reply stop it`, { timeout: 60_000 }, async t => {
  const r = buildRig(t, 'build-declines');
  const session = await r.runtime.start(r.request(), { buildTools: r.tools });
  await r.runtime.send(session.id, { text: 'x' });
  const events = await collect(r.runtime, session.id);
  await r.runtime.close(session.id);
  assert.equal(events.filter(event => event.type === 'approval').length, 0);
  assert.equal(events.filter(event => event.type === 'tool_end' && event.isError).length, BUILD_DECLINE_LIMIT);
  const answers = r.answers();
  assert.ok(answers.length > 0 && answers.every(message => message.result?.decision === 'decline'), 'every answer Codex got is a decline (the process is stopped right after the last one)');
  assert.equal(events.at(-1)?.type, 'failed');
});

test('Build: only a beat tool check from beat\'s own server is accepted', { timeout: 60_000 }, async t => {
  const r = buildRig(t, 'build-elicit');
  const session = await r.runtime.start(r.request(), { buildTools: r.tools });
  await r.runtime.send(session.id, { text: 'x' });
  await collect(r.runtime, session.id);
  await r.runtime.close(session.id);
  const action = (id: number) => r.answers().find(message => message.id === id)?.result?.action;
  assert.equal(action(300), 'accept');
  assert.equal(action(301), 'decline', 'another server is never accepted');
  assert.equal(action(302), 'decline', 'only a tool-call check is accepted');
});

test('a chat (no build tools) is unchanged: no config, no config/read, no endpoint', { timeout: 60_000 }, async t => {
  const r = buildRig(t, 'text');
  const session = await r.runtime.start(r.request({ permission: 'read-only' }));
  await r.runtime.send(session.id, { text: 'x' });
  await collect(r.runtime, session.id);
  await r.runtime.close(session.id);
  assert.equal(r.requests().find(message => message.method === 'thread/start').params.config, undefined);
  assert.equal(r.requests().filter(message => message.method === 'config/read').length, 0);
  assert.equal(session.record.build, undefined);
  assert.equal(r.log().find(entry => entry.dir === 'env'), undefined);
});
