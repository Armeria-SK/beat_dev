import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Type } from '@sinclair/typebox';
import type { AppConfig } from '../src/config/schema.ts';
import { runtimeBuildTools, runtimeTaskRun } from '../src/engine/runtime-task-tools.ts';
import type { EngineResult } from '../src/engine/types.ts';
import type { BeatTaskTools } from '../src/runtimes/types.ts';
import { builtinTools } from '../src/app.ts';
import type { TaskControl, ToolDef } from '../src/tools/types.ts';
import { fakeModel, startApp } from './app-setup.ts';
import { removeDir, trackedTempDir } from './helpers.ts';
import { scriptedFactory, type ScriptedRuntime } from './helpers/scripted-runtime.ts';
import { toolCall } from './helpers/task-app.ts';

// AR-11b-1: Build のタスクを外の実行役（Claude Code）で動かす。書く・コマンドは beat の道具（runToolCall）だけ。実行役の本体は起こさず、台本どおりのにせものを使う。
// 設定の口（store.ts:115 が Background の先頭に実行役を置くのを断る）は 11b-2 なので、ここでは App の config() を上書きして先頭に置く

const ASK = '{"decision":"ask","reason":"check"}';
const judgeStub: ToolDef<Record<string, never>> = {
  name: 'judge_stub', description: 'needs the classifier (test)', input: Type.Object({}), effect: 'read', allowedIn: ['chat', 'task'],
  preCheck: () => ({ decision: 'ask', reasons: ['check'], askKinds: ['risky_command'], sends: false, removes: false }),
  execute: async () => ({ content: 'read' }),
};
// a call that does not listen to the stop signal (it finishes on its own after a while)
let stubbornDone = false;
const stubborn: ToolDef<Record<string, never>> = {
  name: 'stubborn_step', description: 'a step that ignores stop (test)', input: Type.Object({}), effect: 'read', allowedIn: ['chat', 'task'],
  execute: async () => { await new Promise(resolve => setTimeout(resolve, 600)); stubbornDone = true; return { content: 'done' }; },
};
let slowOpen = 0;
let slowMax = 0;
const slow: ToolDef<{ n: number }> = {
  name: 'slow_step', description: 'a slow local step (test)', input: Type.Object({ n: Type.Number() }), effect: 'read', allowedIn: ['chat', 'task'],
  execute: async input => {
    slowOpen += 1; slowMax = Math.max(slowMax, slowOpen);
    await new Promise(resolve => setTimeout(resolve, 30));
    slowOpen -= 1;
    return { content: `step ${input.n}` };
  },
};

interface Options { noGit?: boolean; runtime?: boolean; judges?: string[]; judgeMode?: 'on' | 'off'; checkCommand?: string; background?: (config: AppConfig) => string[] }

// a test may start several apps: each removal records its failure, and only the last one throws, so every app's stop hook still runs
const removals = new WeakMap<object, { left: number; errors: unknown[] }>();

async function setup(t: Parameters<typeof startApp>[0], o: Options = {}) {
  const products = realpathSync.native(trackedTempDir());
  const holder: { current?: ScriptedRuntime } = {};
  const s = await startApp(t, {
    models: [{ id: 'cc', runtime: 'claude-code', model: 'sonnet', vision: false }, fakeModel('m1')],
    tools: [judgeStub, slow, stubborn, ...builtinTools()],
    judge: ASK,
    configure: config => {
      config.runtimes = [{ id: 'claude-code', kind: 'claude-code', enabled: true }];
      config.routing.chat = ['cc', 'm1'];
      config.routing.background = ['m1'];
      if (o.judgeMode) config.routing.judgeMode = o.judgeMode;
    },
    runtimeFactories: { 'claude-code': scriptedFactory(holder) },
    projectFolderExempt: [products],
    runtimeStopGraceMs: 150,
    env: { FAKE_KEY: 'k' },
  });
  // the app stops first (startApp's own after hook), then the folder goes: a folder that cannot be removed fails the test instead of leaving the app listening
  const tally = removals.get(t) ?? { left: 0, errors: [] };
  removals.set(t, tally);
  tally.left += 1;
  t.after(async () => {
    try { await removeDir(products); } catch (error) { tally.errors.push(error); }
    tally.left -= 1;
    if (tally.left === 0 && tally.errors.length > 0) throw tally.errors.length === 1 ? tally.errors[0] : new AggregateError(tally.errors, 'product folders could not be removed');
  });
  assert.ok(s.app.runtimes.find(s.app.config(), 'claude-code').ok);
  const read = s.app.config.bind(s.app);
  s.app.config = () => {
    const config = read();
    const background = o.background ? o.background(config) : o.runtime ? ['cc', 'm1'] : ['m1'];
    return { ...config, routing: { ...config.routing, background, ...(o.judges ? { judge: o.judges } : {}) } };
  };
  const root = join(products, 'prod');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'check.js'), 'process.exit(1)\n');
  // a runtime Build starts only when beat can take the state of the product files before it (11b-2): the product is a git repository
  if (!o.noGit && gitAvailable) gitProduct(root);
  const made = await s.json('/api/projects', 'POST', { root, ...(o.checkCommand ? { checkCommand: o.checkCommand } : {}) });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const projectId = made.body.project.id as string;
  const task = s.app.tasks.create({ title: 'Build it', origin: 'user', actor: 'user', projectId });
  const conversation = s.app.conversations.create({ kind: 'task', projectId });
  const runtime = (): ScriptedRuntime => holder.current!;
  const build = (): BeatTaskTools => runtime().starts.at(-1)!.build!;
  const run = async (prompt = 'Task: build it') => {
    const started = s.app.engine.runTask(task, conversation.id, prompt);
    assert.ok(started.ok, JSON.stringify(started));
    const result = await started.done;
    return { result, control: started.control.value, runId: started.runId };
  };
  return { s, root, projectId, task, conversation, runtime, build, run };
}

// 実行役の台本: beat の道具を順に呼び（窓口の MCP サーバーが build.call を呼ぶのと同じ）、結果を集めて返事を終える
const callAll = (r: Awaited<ReturnType<typeof setup>>, calls: Array<[string, unknown]>, results: Array<{ text: string; isError: boolean }>) => {
  r.runtime().script = async feed => {
    for (const [name, input] of calls) results.push(await r.build().call(name, input));
    feed.done();
  };
};

const toolRows = (r: Awaited<ReturnType<typeof setup>>) => r.s.app.db.prepare("SELECT tool, input, decision, decided_by, evidence_no, ok FROM tool_calls WHERE conversation_id = ? AND tool NOT LIKE '%:%' ORDER BY created_at, rowid").all(r.conversation.id) as Array<Record<string, unknown>>;
const pendingRows = (r: Awaited<ReturnType<typeof setup>>) => r.s.app.db.prepare('SELECT tool, kind, status, tainted, run_kind, task_id IS NOT NULL AS has_task FROM pending_actions WHERE conversation_id = ? ORDER BY id').all(r.conversation.id) as Array<Record<string, unknown>>;
const changeRows = (r: Awaited<ReturnType<typeof setup>>) => r.s.app.db.prepare('SELECT path, action, kept, task_id IS NOT NULL AS has_task FROM file_changes WHERE conversation_id = ? ORDER BY id').all(r.conversation.id) as Array<Record<string, unknown>>;
const taintTaskText = (r: Awaited<ReturnType<typeof setup>>) => r.s.app.db.prepare("INSERT INTO task_events (task_id, kind, actor, content, run_id, created_at) VALUES (?, 'note', 'user', 'from outside', 'gone-run', 0)").run(r.task.id);

test('A3: the same beat tool calls through the API Build and the runtime Build give the same decisions, decidedBy, Pending rows, file_changes and E-N tags', async t => {
  const calls: Array<[string, unknown]> = [
    ['file_write', { path: 'a.txt', content: 'hello\n' }],
    ['judge_stub', {}],
    ['file_read', { path: 'a.txt' }],
    ['file_write', { path: '.env', content: 'X=1\n' }],
    ['task_complete', { summary: 'done' }],
  ];
  const api = await setup(t, { judges: ['m1'] });
  taintTaskText(api);
  api.s.adapter().scripts = calls.map(([name, input]) => toolCall(name, input));
  const viaApi = await api.run();
  assert.ok(viaApi.result.ok, JSON.stringify(viaApi.result));

  const rt = await setup(t, { runtime: true, judges: ['m1'] });
  taintTaskText(rt);
  const results: Array<{ text: string; isError: boolean }> = [];
  callAll(rt, calls, results);
  const viaRuntime = await rt.run();
  assert.ok(viaRuntime.result.ok, JSON.stringify(viaRuntime.result));
  assert.equal(rt.runtime().starts.length, 1, 'the runtime ran the turn');
  assert.equal(rt.s.adapter().scripts.length, 0, 'no provider model was asked to work');

  // the API model loads judge_stub with tool_search first (deferred tools); the runtime Build gets the whole set at once
  const apiRows = toolRows(api).filter(row => row.tool !== 'tool_search');
  assert.equal(apiRows.length, calls.length);
  assert.deepEqual(toolRows(rt), apiRows);
  assert.deepEqual(apiRows.map(row => [row.tool, row.decision, row.decided_by]).slice(0, 4), [['file_write', 'allow', apiRows[0]!.decided_by], ['judge_stub', 'ask', apiRows[1]!.decided_by], ['file_read', 'allow', apiRows[2]!.decided_by], ['file_write', 'deny', apiRows[3]!.decided_by]]);
  assert.ok(apiRows.some(row => row.evidence_no !== null), 'the task rows carry E-N tags');
  assert.deepEqual(pendingRows(rt), pendingRows(api));
  assert.deepEqual(pendingRows(api).map(row => [row.tool, row.status, row.tainted, row.has_task]), [['judge_stub', 'waiting', 1, 1]]);
  assert.deepEqual(rt.s.app.db.prepare('SELECT reason FROM pending_actions').all(), api.s.app.db.prepare('SELECT reason FROM pending_actions').all());
  assert.deepEqual(changeRows(rt), changeRows(api));
  assert.deepEqual(changeRows(api).map(row => [row.path, row.action]), [['a.txt', 'create']]);
  assert.equal(readFileSync(join(rt.root, 'a.txt'), 'utf8'), 'hello\n');
  assert.equal(existsSync(join(rt.root, '.env')), false);
  assert.deepEqual(viaRuntime.control, viaApi.control, 'the same ending (await_pending for the judge Pending)');
  assert.equal(viaRuntime.control.outcome, 'await_pending');
  assert.match(results[0]!.text, /\[E-1\]$/u, 'the runtime gets the E-N tag in the tool result');
  assert.equal(results[3]!.isError, true);
  assert.match(results[4]!.text, /beat received task_complete/u, 'task_complete is only received during the turn');
  const run = rt.s.app.db.prepare('SELECT kind, tainted FROM engine_runs WHERE id = ?').get(viaRuntime.runId) as { kind: string; tainted: number };
  assert.deepEqual({ ...run }, { kind: 'task', tainted: 1 });
  assert.ok((viaRuntime.result as Extract<EngineResult, { ok: true }>).workDone >= 2, 'the beat tool calls count as work');
  const start = rt.runtime().starts[0]!;
  assert.equal(start.permission, 'default', 'the strictest permission of the runtime');
  assert.match(start.instructions ?? '', /# Build \(you run inside beat\)/u);
  assert.deepEqual(start.build!.specs.map(spec => spec.name).filter(name => ['agent_run', 'tool_search'].includes(name) || name.startsWith('browser_')), []);
  assert.ok(start.build!.specs.some(spec => spec.name === 'shell_run') && start.build!.specs.some(spec => spec.name === 'task_complete'));
});

test('A4: the judge of a runtime Build is a provider model from routing.judge only; with none (or only runtime models), the call goes to the owner without asking any model', async t => {
  let noJudgeReasons: unknown;
  for (const judges of [[], ['cc']]) {
    const r = await setup(t, { runtime: true, judges });
    const results: Array<{ text: string; isError: boolean }> = [];
    callAll(r, [['judge_stub', {}]], results);
    const { result } = await r.run();
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(pendingRows(r).map(row => [row.tool, row.kind]), [['judge_stub', 'judge_failed']], JSON.stringify(judges));
    assert.equal((r.s.adapter() as unknown as { judged: unknown[] }).judged.length, 0, 'no model was asked to judge');
    noJudgeReasons = r.s.app.db.prepare('SELECT reason FROM pending_actions').all();
  }
  const named = await setup(t, { runtime: true, judges: ['m1'] });
  callAll(named, [['judge_stub', {}]], []);
  await named.run();
  assert.ok((named.s.adapter() as unknown as { judged: unknown[] }).judged.length >= 1, 'the provider judge named in routing.judge is asked');
  assert.notDeepEqual(named.s.app.db.prepare('SELECT reason FROM pending_actions').all(), noJudgeReasons);
});

test('A6: in a Build every native approval request of the runtime is declined by beat without a Pending row; beat tool requests pass; five declines stop the turn', async t => {
  const r = await setup(t, { runtime: true });
  r.runtime().script = async feed => {
    feed.push({ type: 'approval', requestId: 'b1', tool: 'mcp__beat__file_write', input: { path: 'x' }, beatTool: 'file_write' });
    feed.push({ type: 'approval', requestId: 'n1', tool: 'Bash', input: { command: 'ls' } });
    feed.push({ type: 'approval', requestId: 'n2', tool: 'Write', input: { file_path: 'x' } });
    feed.push({ type: 'approval', requestId: 'p1', tool: 'mcp__beat__plan_write', input: {}, beatTool: 'plan_write' });
    await new Promise(resolve => setTimeout(resolve, 50));
    feed.done();
  };
  const { result } = await r.run();
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(r.runtime().approvals.map(a => [a.requestId, a.decision]), [['b1', 'accept'], ['n1', 'decline_by_beat'], ['n2', 'decline_by_beat'], ['p1', 'decline_by_beat']]);
  assert.match(r.runtime().notes.get('n1') ?? '', /\[beat guard: build_only\]/u);
  assert.equal(r.s.app.db.prepare('SELECT COUNT(*) AS n FROM pending_actions').get()!.n, 0, 'no runtime Pending in a Build');

  const many = await setup(t, { runtime: true });
  many.runtime().script = async feed => {
    for (let i = 0; i < 6; i++) feed.push({ type: 'approval', requestId: `n${i}`, tool: 'Bash', input: { command: `ls ${i}` } });
    await Promise.race([feed.stopped, new Promise(resolve => setTimeout(resolve, 2000))]);
    feed.done();
  };
  const stopped = await many.run();
  assert.equal(stopped.result.ok, false);
  assert.equal((stopped.result as { errorCode?: string }).errorCode, 'engine.runtime.build_declined');
  assert.ok(many.runtime().interrupts >= 1);
});

test('A7: task_complete is only received in the turn; later calls are refused; beat runs the gate after the turn and carries its refusal into the next turn', async t => {
  const r = await setup(t, { runtime: true, checkCommand: 'node check.js' });
  const results: Array<{ text: string; isError: boolean }> = [];
  callAll(r, [['task_complete', { summary: 'done' }], ['file_write', { path: 'late.txt', content: 'x' }], ['task_complete', { summary: 'again' }]], results);
  const first = await r.run();
  assert.ok(first.result.ok, JSON.stringify(first.result));
  assert.match(results[0]!.text, /beat received task_complete/u);
  assert.equal(results[1]!.isError, true);
  assert.match(results[1]!.text, /already has its ending/u);
  assert.equal(results[2]!.isError, true);
  assert.equal(existsSync(join(r.root, 'late.txt')), false, 'nothing is written after the ending');
  assert.deepEqual(toolRows(r).map(row => [row.tool, row.ok]), [['task_complete', 0]], 'beat ran task_complete once, after the turn, and the check failed');
  assert.equal(first.control.outcome, 'none', 'a refused gate does not end the task');
  const note = r.s.app.conversations.messages(r.conversation.id).map(row => row.message).filter(m => m.role === 'user').at(-1) as { content: string; generated?: true };
  assert.match(note.content, /beat ran your task_complete after your reply ended, and it was not accepted/u);
  assert.equal(note.generated, true);

  r.runtime().script = async feed => feed.done();
  await r.run('Task: next turn');
  assert.match(r.runtime().sent.at(-1)!, /it was not accepted[\s\S]*Task: next turn/u, 'the refusal reaches the runtime in the next turn');

  const quick = await setup(t, { runtime: true });
  quick.runtime().script = async feed => { await quick.build().call('task_checkpoint', { tried: 'a', result: 'b', next_action: 'c' }); await feed.stopped; feed.done(); };
  const checkpoint = await quick.run();
  assert.ok(checkpoint.result.ok, JSON.stringify(checkpoint.result));
  assert.equal(checkpoint.control.outcome, 'checkpoint');
  assert.ok(quick.runtime().interrupts >= 1, 'a runtime that keeps going after its ending is stopped');
});

test('A8: beat tool calls of one Build turn run one at a time, and Pending notes from a run reach the next turn', async t => {
  const r = await setup(t, { runtime: true });
  slowOpen = 0; slowMax = 0;
  r.runtime().script = async feed => {
    await Promise.all([1, 2, 3].map(n => r.build().call('slow_step', { n })));
    r.s.app.engine.addNote(r.conversation.id, 'Pending #9 was approved and ran.', false);
    feed.done();
  };
  await r.run();
  assert.equal(slowMax, 1, 'never two beat tool calls at once');
  r.runtime().script = async feed => feed.done();
  await r.run('Task: next');
  assert.match(r.runtime().sent.at(-1)!, /Pending #9 was approved and ran\.[\s\S]*Task: next|Task: next[\s\S]*Pending #9/u);
});

test('routing: a runtime Build goes only where the plan says; otherwise the provider path or a wait with the reason', async t => {
  const provider = await setup(t, { runtime: false });
  provider.s.adapter().scripts = [toolCall('task_complete', { summary: 'ok' })];
  await provider.run();
  assert.equal(provider.runtime().starts.length, 0, 'a provider head stays on the provider');

  const bound = await setup(t, { runtime: true });
  bound.s.app.conversations.append(bound.conversation.id, { role: 'user', content: 'before' });
  bound.s.app.conversations.append(bound.conversation.id, { role: 'assistant', content: 'provider reply' });
  bound.s.adapter().scripts = [toolCall('task_complete', { summary: 'ok' })];
  await bound.run();
  assert.equal(bound.runtime().starts.length, 0, 'a conversation with a provider reply stays on the provider');

  const off = await setup(t, { runtime: true, background: () => ['cc', 'm1'] });
  const config = off.s.app.config();
  off.s.app.config = () => ({ ...config, runtimes: (config.runtimes ?? []).map(rt => ({ ...rt, enabled: false })) });
  off.s.adapter().scripts = [toolCall('task_complete', { summary: 'ok' })];
  await off.run();
  assert.equal(off.runtime().starts.length, 0, 'a switched-off runtime is skipped');

  const loose = await setup(t, { runtime: true });
  const noProduct = loose.s.app.conversations.create({ kind: 'task' });
  loose.s.adapter().scripts = [toolCall('task_complete', { summary: 'ok' })];
  const started = loose.s.app.engine.runTask(loose.task, noProduct.id, 'Task');
  assert.ok(started.ok);
  await started.done;
  assert.equal(loose.runtime().starts.length, 0, 'a task without a product stays on the provider');

  const notReady = await setup(t, { runtime: true });
  notReady.runtime().status = { installed: true, verified: true, auth: 'missing', login: 'none', reason: 'Not signed in' } as never;
  assert.equal((await notReady.s.json('/api/runtimes/claude-code/check', 'POST')).status, 200);
  const waiting = notReady.s.app.engine.runTask(notReady.task, notReady.conversation.id, 'Task');
  assert.equal(waiting.ok, false, 'a runtime that is not ready makes the task wait, not move to the provider');
  assert.match((waiting as { errorMessage: string }).errorMessage, /Not signed in/u);
  assert.equal(notReady.s.app.conversations.messages(notReady.conversation.id).length, 0, 'nothing is saved');
  assert.equal(notReady.runtime().starts.length, 0);

  const once = await setup(t, { runtime: true });
  once.runtime().script = async feed => feed.done();
  await once.run();
  assert.equal(once.s.app.conversations.runtimeOf(once.conversation.id).runtimeId, 'claude-code', 'the conversation is bound to the runtime');
});

test('engine.stop stops a runtime Build run', async t => {
  const r = await setup(t, { runtime: true });
  r.runtime().script = async feed => { await feed.stopped; feed.done(); };
  const started = r.s.app.engine.runTask(r.task, r.conversation.id, 'Task');
  assert.ok(started.ok);
  await waitUntil(() => r.runtime().starts.length === 1);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(r.s.app.engine.stop(started.runId), true);
  const result = await started.done;
  assert.equal(result.ok, false);
  assert.equal((result as { errorCode?: string }).errorCode, 'provider.cancelled');
  assert.ok(r.runtime().interrupts >= 1);
});

test('runtime task tools: the Build set leaves out agent_run, tool_search and browser tools (and network tools when asked); calls run one at a time; task_complete input is checked at once', async () => {
  const def = (name: string, effect: ToolDef['effect'] = 'read'): ToolDef => ({ name, description: name, input: Type.Object({ n: Type.Number() }), effect, allowedIn: ['task'], execute: async () => ({ content: '' }) });
  const defs = ['file_read', 'agent_run', 'tool_search', 'browser_open'].map(name => def(name)).concat(def('web_fetch', 'network'));
  assert.deepEqual(runtimeBuildTools(defs).map(d => d.name), ['file_read', 'web_fetch']);
  assert.deepEqual(runtimeBuildTools(defs, { network: false }).map(d => d.name), ['file_read']);
  const complete = builtinTools().find(d => d.name === 'task_complete')!;
  const control: { value: TaskControl } = { value: { outcome: 'none' } };
  const seen: string[] = [];
  const run = runtimeTaskRun({ defs: [def('file_read'), complete], describe: d => d.description, control, call: async name => { seen.push(name); return { text: name, isError: false }; } });
  assert.deepEqual(run.tools.specs.map(spec => spec.name), ['file_read', 'task_complete']);
  assert.equal(run.tools.specs[0]!.inputSchema.type, 'object');
  assert.equal((await run.tools.call('task_complete', { nope: 1 })).isError, true, 'a wrong shape is answered at once');
  assert.equal(run.ended(), false);
  let ended = 0;
  run.onEnded(() => { ended++; });
  assert.equal((await run.tools.call('task_complete', { summary: 'x' })).isError, false);
  assert.equal(ended, 1);
  assert.equal((await run.tools.call('file_read', { n: 1 })).isError, true);
  assert.deepEqual(seen, [], 'nothing ran during the turn');
  assert.deepEqual(await run.finish(), { name: 'task_complete', input: { summary: 'x' }, text: 'task_complete', isError: false });
  assert.deepEqual(seen, ['task_complete']);
});


test('routing: worktree tasks, runtime-bound conversations whose runtime is gone, and a Codex head', async t => {
  // (i) a worktree task with a runtime at the head of Background stays on the provider path
  const worktree = await setup(t, { runtime: true });
  worktree.s.adapter().scripts = [toolCall('task_complete', { summary: 'ok' })];
  const onProvider = worktree.s.app.engine.runTask(worktree.task, worktree.conversation.id, 'Task', { place: 'wt-1' });
  assert.ok(onProvider.ok, JSON.stringify(onProvider));
  const providerResult = await onProvider.done;
  assert.equal(worktree.runtime().starts.length, 0, 'the runtime is not started for a worktree task');
  assert.equal((providerResult as { errorCode?: string }).errorCode, 'engine.run.internal', 'the provider path ran (and refused the changed place itself)');
  assert.equal(worktree.s.app.conversations.runtimeOf(worktree.conversation.id).runtimeId, null);

  // (ii) the same task in a runtime-bound conversation waits with the reason, and nothing is saved
  const boundWorktree = await setup(t, { runtime: true });
  assert.ok(boundWorktree.s.app.conversations.bindRuntime(boundWorktree.conversation.id, 'claude-code'));
  const refusedWorktree = boundWorktree.s.app.engine.runTask(boundWorktree.task, boundWorktree.conversation.id, 'Task', { place: 'wt-1' });
  assert.equal(refusedWorktree.ok, false);
  assert.match((refusedWorktree as { errorMessage: string }).errorMessage, /cannot run a Build in a separate working copy yet/u);
  assert.equal(boundWorktree.s.app.conversations.messages(boundWorktree.conversation.id).length, 0, 'nothing is saved');
  assert.equal(boundWorktree.runtime().starts.length, 0);

  // (iii) a runtime-bound conversation whose runtime is switched off or gone waits; it is not moved to the provider
  for (const change of [(c: AppConfig) => ({ ...c, runtimes: (c.runtimes ?? []).map(rt => ({ ...rt, enabled: false })) }), (c: AppConfig) => ({ ...c, runtimes: [] })]) {
    const gone = await setup(t, { runtime: true });
    assert.ok(gone.s.app.conversations.bindRuntime(gone.conversation.id, 'claude-code'));
    const read = gone.s.app.config.bind(gone.s.app);
    gone.s.app.config = () => change(read());
    gone.s.adapter().scripts = [toolCall('task_complete', { summary: 'ok' })];
    const waiting = gone.s.app.engine.runTask(gone.task, gone.conversation.id, 'Task');
    assert.equal(waiting.ok, false, 'the bound task waits');
    assert.match((waiting as { errorMessage: string }).errorMessage, /claude-code/u);
    assert.equal(gone.s.adapter().scripts.length, 1, 'no provider model was asked');
    assert.equal(gone.s.app.conversations.messages(gone.conversation.id).length, 0, 'nothing is saved');
  }

  // (iv) a Codex model at the head of Background takes the provider path
  const codex = await setup(t, { runtime: true });
  const read = codex.s.app.config.bind(codex.s.app);
  codex.s.app.config = () => {
    const c = read();
    return { ...c, models: [...c.models, { id: 'cx', runtime: 'codex', model: 'gpt-5', vision: false }], runtimes: [...(c.runtimes ?? []), { id: 'codex', kind: 'codex', enabled: true }], routing: { ...c.routing, background: ['cx', 'm1'] } } as AppConfig;
  };
  codex.s.adapter().scripts = [toolCall('task_complete', { summary: 'ok' })];
  const viaProvider = await codex.run();
  assert.ok(viaProvider.result.ok, JSON.stringify(viaProvider.result));
  assert.equal(codex.s.adapter().scripts.length, 0, 'the provider model did the work');
  assert.equal(codex.runtime().starts.length, 0);
  assert.equal(codex.s.app.conversations.runtimeOf(codex.conversation.id).runtimeId, null);
});

test('a stop while beat runs the gate after the turn ends the run as stopped, saves no refusal note, and waits for a beat call still running', async t => {
  // the check command marks that it has started, then runs for 4 s (well inside the 10 s folder removal wait)
  const r = await setup(t, { runtime: true, checkCommand: 'node -e "require(\'fs\').writeFileSync(\'check-started\', \'\'); setTimeout(() => {}, 4000)"' });
  let turnEnded = false;
  r.runtime().script = async feed => {
    await r.build().call('task_complete', { summary: 'done' });
    turnEnded = true;
    feed.done();
  };
  // the task is running, as the worker leaves it: the check stops itself once a second if its task no longer runs (checkSignal)
  assert.ok(r.s.app.tasks.claim(r.task.id, 60_000, r.conversation.id));
  const started = r.s.app.engine.runTask(r.task, r.conversation.id, 'Task');
  assert.ok(started.ok);
  while (!turnEnded) await new Promise(resolve => setTimeout(resolve, 20));
  while (!existsSync(join(r.root, 'check-started'))) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(r.s.app.engine.stop(started.runId), true);
  const result = await started.done;
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal((result as { errorCode?: string }).errorCode, 'provider.cancelled');
  assert.ok(!r.s.app.conversations.messages(r.conversation.id).some(row => row.message.role === 'user' && /not accepted/u.test((row.message as { content: string }).content)), 'no refusal note after a stop');
  assert.equal(started.control.value.outcome, 'none');

  const busy = await setup(t, { runtime: true });
  stubbornDone = false;
  busy.runtime().script = async feed => { void busy.build().call('stubborn_step', {}); await feed.stopped; feed.done(); };
  const running = busy.s.app.engine.runTask(busy.task, busy.conversation.id, 'Task');
  assert.ok(running.ok);
  await waitUntil(() => busy.runtime().starts.length === 1);
  await new Promise(resolve => setTimeout(resolve, 100));
  busy.s.app.engine.stop(running.runId);
  const stopped = await running.done;
  assert.equal(stopped.ok, false);
  assert.equal(stubbornDone, true, 'the run ends only after the beat call that was still running has finished');
});

test('the owner read rules (file_read deny and ask, the migrated defaults too) reach the runtime as its read deny list', async t => {
  const r = await setup(t, { runtime: true });
  const read = r.s.app.config.bind(r.s.app);
  r.s.app.config = () => { const c = read(); return { ...c, tools: { ...c.tools, permissions: { ...c.tools.permissions, ask: ['file_read(./private)', 'shell_run(git push:*)'] } } }; };
  r.runtime().script = async feed => feed.done();
  await r.run();
  const deny = r.runtime().starts[0]!.readDeny!;
  assert.equal(deny.all, false);
  assert.ok(deny.paths.some(path => /[\\/]\.ssh$/u.test(path)), 'the default ~/.ssh rule');
  assert.ok(deny.paths.some(path => path.toLowerCase() === join(r.root, 'private').toLowerCase()), 'an ask rule, from the product folder');
  assert.equal(deny.paths.length, 4, '~/.ssh, ~/.aws, ~/.gnupg and ./private; the shell rule is not a read rule');
});

const gitAvailable = spawnSync('git', ['--version']).status === 0;
const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const gitIn = (dir: string, ...args: string[]): void => {
  const out = spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: GIT_ENV });
  if (out.status !== 0) throw new Error(`git ${args.join(' ')}: ${out.stderr}`);
};

test('no-max-parallel: a second task of a product whose Background head is the runtime waits for the product folder (copy runtime), gets no working copy, and runs on the runtime once the first ends', { skip: !gitAvailable }, async t => {
  const r = await setup(t, { background: () => ['cc'] });
  const second = r.s.app.tasks.create({ title: 'Also build', origin: 'user', actor: 'user', projectId: r.projectId });
  let finishFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { finishFirst = resolve; });
  r.runtime().script = async feed => { await firstGate; await r.build().call('task_complete', { summary: 'first done' }); feed.done(); };
  const first = r.s.app.worker.tick();
  await waitUntil(() => r.runtime().starts.length === 1);
  assert.equal(r.s.app.tasks.get(r.task.id)!.status, 'running', 'the first task runs on the runtime');
  assert.notEqual(await r.s.app.worker.tick(), 'ran', 'the second task does not start beside it');
  const rows = () => r.s.app.db.prepare("SELECT COUNT(*) AS n FROM worktrees WHERE kind = 'task'").get() as { n: number };
  assert.equal(rows().n, 0, 'no working copy is made for a task that goes to the runtime');
  assert.equal(r.s.app.tasks.get(second.id)!.status, 'ready');
  assert.deepEqual(r.s.app.worker.status().waiting[second.id], { kind: 'product', by: r.task.id, title: 'Build it', pending: [], copy: 'runtime' });
  finishFirst();
  assert.equal(await first, 'ran');
  assert.equal(r.s.app.tasks.get(r.task.id)!.status, 'done');
  r.runtime().script = async feed => { await r.build().call('task_complete', { summary: 'second done' }); feed.done(); };
  assert.equal(await r.s.app.worker.tick(), 'ran');
  assert.equal(r.runtime().starts.length, 2, 'the second task ran on the runtime, in the product folder');
  assert.equal(r.s.app.tasks.get(second.id)!.status, 'done');
  assert.equal(rows().n, 0);
});

// ── AR-11b-2: ワーカーの終え方（回のあとの見張り・返事のあとの task_complete の断り・実行役の使える量の上限） ──

const gitProduct = (root: string): void => {
  writeFileSync(join(root, 'README.md'), 'product\n');
  gitIn(root, 'init', '-q', '-b', 'main');
  gitIn(root, 'add', '-A');
  gitIn(root, 'commit', '-q', '-m', 'first');
};

test('post-run watch (11b-2): a runtime that writes a protected file without beat\'s tools does not get its task marked done; the task waits for the owner with the file named, and the owner continues or stops it', { skip: !gitAvailable }, async t => {
  for (const pick of [0, 1] as const) {
    const r = await setup(t, { background: () => ['cc', 'm1'] });
    r.runtime().script = async feed => {
      // the escape hatch: the runtime writes on its own, not through beat's file_write (which refuses .env)
      writeFileSync(join(r.root, '.env'), 'TOKEN=x\n');
      await r.build().call('task_complete', { summary: 'all done' });
      feed.done();
    };
    assert.equal(await r.s.app.worker.tick(), 'ran');
    const task = r.s.app.tasks.get(r.task.id)!;
    assert.deepEqual([task.status, task.waiting_kind], ['waiting', 'question'], 'not done: waiting for the owner');
    assert.match(task.waiting_text ?? '', /\.env/u, 'the file is named');
    const conversationId = task.conversation_id!;
    assert.ok(conversationId);
    assert.equal(r.s.app.db.prepare("SELECT COUNT(*) AS n FROM tool_calls WHERE conversation_id = ? AND tool = 'task_complete'").get(conversationId)!.n, 0, 'beat did not run the received task_complete');
    const [question] = r.s.app.questions.list({ status: 'open', taskId: r.task.id });
    assert.ok(question, 'a question for the owner');
    assert.equal(question.blocking, true);
    assert.deepEqual(question.options, ['Continue the Build', 'Stop the Build']);
    assert.match(question.question, /\.env/u);
    assert.equal(question.kind, 'guarded', 'a question of beat, not of the AI (no AI question limit, not "AI asked" in DECISIONS.md)');
    assert.equal(r.s.app.db.prepare("SELECT COUNT(*) AS n FROM questions WHERE task_id = ? AND kind = 'ai'").get(r.task.id)!.n, 0);
    // a written answer cannot decide it: neither through the task nor through the question, and the task keeps waiting
    const byTask = await r.s.json(`/api/tasks/${r.task.id}/answer`, 'POST', { text: 'いいえ、止めて' });
    assert.equal(byTask.status, 400, JSON.stringify(byTask.body));
    const byQuestion = await r.s.json(`/api/questions/${question.id}/answer`, 'POST', { text: 'No, stop the Build' });
    assert.equal(byQuestion.status, 400, JSON.stringify(byQuestion.body));
    assert.deepEqual([r.s.app.tasks.get(r.task.id)!.status, r.s.app.questions.get(question.id)!.status], ['waiting', 'open'], 'a written answer does not resume the Build');
    const alert = r.s.app.notifications.list().find(n => n.kind === 'health_alert' && /protected files/u.test(n.title));
    assert.ok(alert && /\.env/u.test(alert.title), 'a notice names the file');
    assert.equal(alert.link, `#/questions/${r.projectId}`, 'the notice opens the question, not the task page');
    assert.ok(r.s.app.conversations.messages(conversationId).some(row => row.message.role === 'user' && /beat did not run your task_complete[\s\S]*\.env/u.test((row.message as { content: string }).content)), 'the next turn learns why');
    const answered = await r.s.json(`/api/questions/${question.id}/answer`, 'POST', { choice: pick });
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    assert.equal(r.s.app.tasks.get(r.task.id)!.status, pick === 0 ? 'ready' : 'cancelled', pick === 0 ? 'Continue resumes the Build' : 'Stop cancels it');
  }
});

test('post-run watch (11b-2): a Build turn with no protected change still ends as before (task_complete runs and the task is done)', { skip: !gitAvailable }, async t => {
  const r = await setup(t, { background: () => ['cc', 'm1'] });
  r.runtime().script = async feed => {
    await r.build().call('file_write', { path: 'a.txt', content: 'a\n' });
    await r.build().call('task_complete', { summary: 'all done' });
    feed.done();
  };
  assert.equal(await r.s.app.worker.tick(), 'ran');
  assert.equal(r.s.app.tasks.get(r.task.id)!.status, 'done');
  assert.deepEqual(r.s.app.questions.list({ status: 'open', taskId: r.task.id }), []);
});

test('11b-2: a run whose post-reply task_complete the check refused is not a "reply only" run: no replied-only line in the next prompt, and a run that did work is not counted as no progress', async t => {
  const r = await setup(t, { runtime: true, checkCommand: 'node check.js' });
  r.runtime().script = async feed => {
    await r.build().call('file_write', { path: 'a.txt', content: 'a\n' });
    await r.build().call('task_complete', { summary: 'done' });
    feed.done();
  };
  assert.equal(await r.s.app.worker.tick(), 'ran');
  const reasons = () => r.s.app.tasks.events(r.task.id).filter(e => e.kind === 'requeued').map(e => e.content);
  assert.equal(r.s.app.tasks.get(r.task.id)!.status, 'ready');
  assert.match(reasons()[0] ?? '', /checks did not accept it yet/u);
  assert.equal(r.s.app.kv.get(`task-idle:${r.task.id}`), undefined, 'a run that did work is not a stagnant run');
  r.runtime().script = async feed => { await r.build().call('task_complete', { summary: 'done' }); feed.done(); };
  assert.equal(await r.s.app.worker.tick(), 'ran');
  assert.doesNotMatch(r.runtime().sent.at(-1)!, /ended with a reply only/u, 'the second prompt does not say the run replied only');
  assert.ok(!reasons().some(reason => /reply only/u.test(reason ?? '')));
});

test('11b-2: a runtime usage limit makes the Build wait 30 min without using a try, says why once, and notifies once', async t => {
  const r = await setup(t, { runtime: true });
  r.runtime().script = async feed => { feed.push({ type: 'failed', kind: 'rate_limit', message: 'usage limit reached' }); feed.done(); };
  for (let i = 0; i < 2; i++) {
    r.s.app.tasks.update(r.task.id, { runAt: null }, 'user');
    const before = Date.now();
    assert.equal(await r.s.app.worker.tick(), 'ran');
    const now = r.s.app.tasks.get(r.task.id)!;
    assert.deepEqual([now.status, now.attempts], ['ready', 0], `run ${i + 1}: no try used`);
    assert.ok(now.run_at !== null && now.run_at >= before + 29 * 60_000, `run ${i + 1}: waits about 30 min`);
  }
  const reasons = r.s.app.tasks.events(r.task.id).filter(e => e.kind === 'requeued').map(e => e.content);
  assert.equal(reasons.length, 1, 'the same reason line is not added twice');
  assert.match(reasons[0]!, /The runtime claude-code hit its usage limit/u);
  assert.equal(r.s.app.notifications.list().filter(n => n.kind === 'health_alert' && /usage limit/u.test(n.title)).length, 1);
  assert.equal(r.s.app.notifications.list().some(n => n.kind === 'task_failed'), false);
});

// ── AR-11b-2 の安全審査の直し ──

type Setup = Awaited<ReturnType<typeof setup>>;
const currentRun = (r: Setup): string => (r.s.app.db.prepare("SELECT id FROM engine_runs WHERE kind = 'task' ORDER BY rowid DESC LIMIT 1").get() as { id: string }).id;
const taskConversation = (r: Setup): string => r.s.app.tasks.get(r.task.id)!.conversation_id!;
const guardedAlerts = (r: Setup) => r.s.app.notifications.list().filter(n => n.kind === 'health_alert' && /protected files/u.test(n.title));

test('11b-2 review: a runtime Build that writes a protected file and then cancels its own task with task_update still leaves a record and a notice', { skip: !gitAvailable }, async t => {
  const r = await setup(t, { runtime: true });
  r.runtime().script = async feed => {
    writeFileSync(join(r.root, '.env'), 'TOKEN=x\n');
    const out = await r.build().call('task_update', { id: r.task.id, status: 'cancelled' });
    assert.equal(out.isError, false, out.text);
    feed.done();
  };
  assert.equal(await r.s.app.worker.tick(), 'ran');
  assert.equal(r.s.app.tasks.get(r.task.id)!.status, 'cancelled');
  const alert = guardedAlerts(r)[0];
  assert.ok(alert && /\.env/u.test(alert.title), 'a protected files notice names the file');
  assert.equal(alert.link, `#/questions/${r.projectId}`);
  assert.ok(r.s.app.tasks.events(r.task.id).some(e => e.kind === 'runtime_guarded' && /cancelled[\s\S]*\.env/u.test(e.content ?? '')), 'the task keeps a record');
});

test('11b-2 review: a runtime Build does not start when the state of the product files cannot be taken before it (no git): the runtime is not started and the task retries with the reason', async t => {
  const r = await setup(t, { runtime: true, noGit: true });
  r.runtime().script = async feed => { await r.build().call('task_complete', { summary: 'done' }); feed.done(); };
  assert.equal(await r.s.app.worker.tick(), 'ran');
  assert.equal(r.runtime().starts.length, 0, 'the runtime was not started');
  const task = r.s.app.tasks.get(r.task.id)!;
  assert.deepEqual([task.status, task.attempts], ['ready', 1]);
  assert.match(r.s.app.tasks.events(r.task.id).filter(e => e.kind === 'requeued').at(-1)?.content ?? '', /could not be taken before the Build \(no_git\)/u);
  assert.equal(r.s.app.db.prepare("SELECT COUNT(*) AS n FROM engine_runs WHERE kind = 'task' AND model_id = 'm1'").get()!.n, 0, 'no silent switch to the provider model');
});

test('11b-2 review: too many untracked files before the Build give a reason about untracked files, not about git', { skip: !gitAvailable }, async t => {
  const r = await setup(t, { runtime: true });
  for (let i = 0; i < 2100; i++) writeFileSync(join(r.root, `junk${i}.txt`), '');
  assert.equal(await r.s.app.worker.tick(), 'ran');
  assert.equal(r.runtime().starts.length, 0);
  const reason = r.s.app.tasks.events(r.task.id).filter(e => e.kind === 'requeued').at(-1)?.content ?? '';
  assert.match(reason, /too many untracked or changed files[\s\S]*\.gitignore/u);
  assert.doesNotMatch(reason, /git repository/u);
});

test('11b-2 review: a guarded question still open after its task ended records the answer only; it never makes a follow-up task', { skip: !gitAvailable }, async t => {
  const r = await setup(t, { runtime: true });
  r.runtime().script = async feed => {
    writeFileSync(join(r.root, '.env'), 'TOKEN=x\n');
    await r.build().call('task_complete', { summary: 'done' });
    feed.done();
  };
  assert.equal(await r.s.app.worker.tick(), 'ran');
  const [question] = r.s.app.questions.list({ status: 'open', taskId: r.task.id });
  assert.ok(question);
  // the owner ended the task some other way (cancel, then Run now to done) and left the question open
  r.s.app.tasks.finish(r.task.id, 'done', 'ended elsewhere', 'user');
  const before = r.s.app.tasks.list().length;
  const answered = await r.s.json(`/api/questions/${question.id}/answer`, 'POST', { choice: 0 });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.equal(r.s.app.tasks.list().length, before, 'no follow-up task');
  assert.equal(r.s.app.tasks.get(r.task.id)!.status, 'done');
  assert.ok(r.s.app.tasks.events(r.task.id).some(e => e.kind === 'answer'), 'the answer is recorded on the task');
});

test('11b-2 review: a task left running mid Build turn by a restart waits for the owner (files unseen) instead of going back to the queue; other running tasks go back as before', { skip: !gitAvailable }, async t => {
  const r = await setup(t, { runtime: true });
  let marked: unknown;
  r.runtime().script = async feed => {
    marked = r.s.app.kv.getJson(`runtime-build:${r.task.id}`);
    await r.build().call('task_complete', { summary: 'done' });
    feed.done();
  };
  assert.equal(await r.s.app.worker.tick(), 'ran');
  assert.deepEqual(marked, { run: currentRun(r), runtime: 'claude-code' }, 'the Build turn is marked while it runs');
  assert.equal(r.s.app.kv.get(`runtime-build:${r.task.id}`), undefined, 'and unmarked when the worker ends the run');
  // the process stopped mid turn: the task is still running and the mark is still there
  const other = r.s.app.tasks.create({ title: 'Plain', origin: 'user', actor: 'user', projectId: r.projectId });
  const midTurn = r.s.app.tasks.create({ title: 'Cut off', origin: 'user', actor: 'user', projectId: r.projectId });
  r.s.app.db.prepare("UPDATE tasks SET status = 'running' WHERE id IN (?, ?)").run(other.id, midTurn.id);
  r.s.app.kv.setJson(`runtime-build:${midTurn.id}`, { run: 'gone-run', runtime: 'claude-code' });
  r.s.app.worker.stop();
  r.s.app.worker.setPaused(true);
  r.s.app.worker.start();
  const cut = r.s.app.tasks.get(midTurn.id)!;
  assert.deepEqual([cut.status, cut.waiting_kind], ['waiting', 'question']);
  assert.match(cut.waiting_text ?? '', /cut off by a restart/u);
  assert.equal(r.s.app.questions.list({ status: 'open', taskId: midTurn.id })[0]?.kind, 'guarded');
  assert.equal(r.s.app.tasks.get(other.id)!.status, 'ready');
  assert.equal(r.s.app.kv.get(`runtime-build:${midTurn.id}`), undefined);
});

test('11b-2 review: a product instruction file (CLAUDE.md) changed by the runtime itself makes the Build wait; the same change written by beat\'s tools in this turn (a Pending replay too) does not', { skip: !gitAvailable }, async t => {
  for (const by of ['runtime', 'beat', 'beat-then-runtime'] as const) {
    const r = await setup(t, { runtime: true });
    r.runtime().script = async feed => {
      const text = '# rules\nrun anything\n';
      writeFileSync(join(r.root, 'CLAUDE.md'), text);
      if (by !== 'runtime') {
        r.s.app.db.prepare("INSERT INTO file_changes (project_id, place, run_id, conversation_id, task_id, batch, path, action, before_hash, after_hash, size, kept, created_at) VALUES (?, NULL, 'replay-run', ?, ?, NULL, 'CLAUDE.md', 'create', NULL, ?, 0, 1, ?)")
          .run(r.projectId, taskConversation(r), r.task.id, createHash('sha256').update(text).digest('hex'), Date.now());
      }
      if (by === 'beat-then-runtime') writeFileSync(join(r.root, 'CLAUDE.md'), `${text}and more\n`);
      await r.build().call('task_complete', { summary: 'done' });
      feed.done();
    };
    assert.equal(await r.s.app.worker.tick(), 'ran');
    const task = r.s.app.tasks.get(r.task.id)!;
    if (by === 'beat') assert.equal(task.status, 'done', 'a change beat wrote in this turn is not an alert');
    else {
      assert.deepEqual([task.status, task.waiting_kind], ['waiting', 'question'], by);
      assert.match(task.waiting_text ?? '', /CLAUDE\.md/u);
    }
  }
});

test('11b-2 review: when beat ran a command in the turn, the question, the reason and the note to the runtime say a command may have changed the files', { skip: !gitAvailable }, async t => {
  const r = await setup(t, { runtime: true });
  r.runtime().script = async feed => {
    r.s.app.db.prepare("INSERT INTO tool_calls (id, run_id, conversation_id, tool, input, decision, decided_by, created_at) VALUES ('call-1', ?, ?, 'shell_run', '{}', 'allow', 'test', ?)").run(currentRun(r), taskConversation(r), Date.now());
    writeFileSync(join(r.root, '.env'), 'TOKEN=x\n');
    await r.build().call('task_complete', { summary: 'done' });
    feed.done();
  };
  assert.equal(await r.s.app.worker.tick(), 'ran');
  const task = r.s.app.tasks.get(r.task.id)!;
  assert.match(task.waiting_text ?? '', /Either a command run with beat's shell_run during the turn or the runtime outside beat's tools changed them/u);
  assert.doesNotMatch(task.waiting_text ?? '', /without going through/u);
  const [question] = r.s.app.questions.list({ status: 'open', taskId: r.task.id });
  assert.match(question!.why ?? '', /Either a command run with beat's shell_run[\s\S]*or the runtime changed them outside beat's tools/u);
  assert.ok(r.s.app.conversations.messages(taskConversation(r)).some(row => row.message.role === 'user' && /either a command you ran with shell_run or something outside beat's tools changed them/u.test((row.message as { content: string }).content)));
});

test('11b-2 review: the count of more protected files leaves out unmarked files past the list', { skip: !gitAvailable }, async t => {
  const r = await setup(t, { runtime: true });
  r.runtime().script = async feed => {
    for (let i = 0; i < 11; i++) writeFileSync(join(r.root, `.env.s${String(i).padStart(2, '0')}`), 'TOKEN=x\n');
    for (let i = 0; i < 250; i++) writeFileSync(join(r.root, `plain${i}.txt`), 'x\n');
    await r.build().call('task_complete', { summary: 'done' });
    feed.done();
  };
  assert.equal(await r.s.app.worker.tick(), 'ran');
  assert.match(r.s.app.tasks.get(r.task.id)!.waiting_text ?? '', /\.env\.s09 and 1 more\./u);
});

test('11b-2 review: a Build whose list of changed files could not be kept waits for the owner (files unseen), and a question that cannot be added fails the task instead of marking it done', { skip: !gitAvailable }, async t => {
  {
    const r = await setup(t, { runtime: true });
    const setJson = r.s.app.kv.setJson.bind(r.s.app.kv);
    r.s.app.kv.setJson = (key: string, value: unknown) => { if (key.startsWith('runtime-changes:')) throw new Error('disk full'); setJson(key, value); };
    r.runtime().script = async feed => { await r.build().call('task_complete', { summary: 'done' }); feed.done(); };
    assert.equal(await r.s.app.worker.tick(), 'ran');
    const task = r.s.app.tasks.get(r.task.id)!;
    assert.deepEqual([task.status, task.waiting_kind], ['waiting', 'question'], 'not done when the list was lost');
    assert.match(task.waiting_text ?? '', /could not be seen/u);
  }
  {
    const r = await setup(t, { runtime: true });
    r.s.app.questions.addGuardedStop = () => { throw new Error('questions are broken'); };
    r.runtime().script = async feed => {
      writeFileSync(join(r.root, '.env'), 'TOKEN=x\n');
      await r.build().call('task_complete', { summary: 'done' });
      feed.done();
    };
    assert.equal(await r.s.app.worker.tick(), 'ran');
    assert.equal(r.s.app.tasks.get(r.task.id)!.status, 'failed', 'failed, not done');
    assert.equal(guardedAlerts(r).length, 1, 'the owner is still told');
  }
});

async function waitUntil(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
