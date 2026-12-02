import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { App } from '../src/app.ts';
import type { AppConfig } from '../src/config/schema.ts';
import type { StopReason, ToolCall } from '../src/engine/types.ts';
import { resolvePaths } from '../src/paths.ts';
import { CHECK_FAIL_LIMIT, climbsToParent, NO_PACKAGE_JSON, runProductCheck } from '../src/projects/check-run.ts';
import { checkCommandOf } from '../src/projects/store.ts';
import { rootKeyOf } from '../src/projects/work-folder.ts';
import { selfTarget } from '../src/tools/hooks/self-port.ts';
import { FakeAdapter, reply, tempDir, type Script, testConfig, withLoad, notSearch } from './helpers.ts';

function toolCall(name: string, args: unknown, before?: () => void): Script {
  return async function* (req) {
    before?.();
    const call: ToolCall = { id: `call_${Math.random().toString(36).slice(2)}`, name, arguments: args };
    for (const c of withLoad(call, req)) yield { type: 'tool_call', call: c };
    yield { type: 'done', stop: 'tool_use' as StopReason };
  };
}

const CHECK_JS = [
  "const fs = require('fs');",
  "fs.appendFileSync('runs.log', 'x\\n');",
  "const ok = fs.existsSync('fixed');",
  "if (!ok) { console.log('1 test failed'); console.error('assertion failed near sk-' + 'ant-' + 'A'.repeat(30)); }",
  'process.exit(ok ? 0 : 1);',
].join('\n');

async function setup(t: { after: (fn: () => void) => void }, edit: (c: AppConfig) => void = () => undefined) {
  const paths = resolvePaths(tempDir(t));
  mkdirSync(paths.data, { recursive: true });
  const config = testConfig();
  config.providers = [{ id: 'fake', kind: 'openai_compatible', baseUrl: 'http://127.0.0.1:1/v1', maxParallel: 2, timeoutMs: 10_000 }];
  config.models = [{ id: 'm', provider: 'fake', model: 'x', contextLength: 65536, maxOutputTokens: 1024, vision: false }];
  config.routing = { chat: ['m'], background: ['m'], retriesPerModel: 0 };
  config.memory.review = false;
  edit(config);
  writeFileSync(paths.config, JSON.stringify(config));
  const clock = { now: Date.parse('2026-11-04T20:00:00Z') };
  let adapter!: FakeAdapter;
  const app = new App({
    paths, databasePath: ':memory:', log: () => undefined, now: () => clock.now, workerTimers: false,
    adapterOverride: p => (adapter = new FakeAdapter(p)),
  });
  await app.status.probeAll(app.config());
  let closed = false;
  const close = () => { if (!closed) { closed = true; app.close(); } };
  t.after(close);
  const product = (name: string, checkCommand: string | null = 'node check.js') => {
    const root = join(tempDir(t), name);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'check.js'), CHECK_JS);
    return { row: app.projects.create({ name, root, rootKey: rootKeyOf(root), checkCommand }), root };
  };
  const runs = (root: string) => (existsSync(join(root, 'runs.log')) ? readFileSync(join(root, 'runs.log'), 'utf8').trim().split('\n').length : 0);
  const toolTexts = (taskId: string) => {
    const cid = app.tasks.get(taskId)!.conversation_id!;
    return app.conversations.messages(cid).filter(notSearch).map(m => ({ text: m.text, isError: (m.message as { isError?: boolean }).isError === true }));
  };
  const events = (taskId: string, kind: string) => app.tasks.events(taskId).filter(e => e.kind === kind);
  return { app, adapter: () => adapter, clock, product, runs, toolTexts, events, dataDir: paths.data, close };
}

async function runTask(s: Awaited<ReturnType<typeof setup>>, id: string, scripts: Script[]) {
  s.adapter().scripts.push(...scripts);
  s.app.worker.requestRun(id);
  assert.equal(await s.app.worker.tick(), 'ran');
}

test('5-3a: check_command の失敗は同じ実行の作る役に返り、直して通ると完了。確かめは 1 回ずつ数える', async t => {
  const s = await setup(t);
  const { row, root } = s.product('shop');
  const task = s.app.tasks.create({ title: 'build it', origin: 'user', projectId: row.id, actor: 'user' });
  await runTask(s, task.id, [
    toolCall('task_complete', { summary: 'first try', notify: false }),
    toolCall('task_complete', { summary: 'fixed', notify: false }, () => writeFileSync(join(root, 'fixed'), '')),
  ]);
  const done = s.app.tasks.get(task.id)!;
  assert.equal(done.status, 'done');
  assert.equal(done.result_summary, 'fixed');
  assert.equal(s.runs(root), 2);
  const [first, second] = s.toolTexts(task.id);
  assert.equal(first!.isError, true);
  assert.match(first!.text, /check command failed \(exit code 1\)/u);
  assert.match(first!.text, /failure 1 of 3/u);
  assert.match(first!.text, /1 test failed/u);
  assert.doesNotMatch(first!.text, /AAAAAAAAAAAAAAAAAAAA/u);
  assert.equal(second!.isError, false);
  assert.match(second!.text, /check command passed: node check\.js/u);
  assert.equal(s.events(task.id, 'check_failed').length, 1);
  assert.equal(s.events(task.id, 'check_passed').length, 1);
  assert.equal(done.attempts, 0);
});

test('5-3a: check_command が 3 回続けて落ちると failed と質問票の行（check_failed・Retry / Leave it）。Retry でもとのタスクが開き直され、数え直す', async t => {
  const s = await setup(t);
  const { row, root } = s.product('shop');
  const task = s.app.tasks.create({ title: 'build it', origin: 'user', projectId: row.id, actor: 'user' });
  await runTask(s, task.id, [
    toolCall('task_complete', { summary: 'a', notify: false }),
    toolCall('task_complete', { summary: 'b', notify: false }),
  ]);
  assert.equal(s.app.tasks.get(task.id)!.status, 'ready');
  assert.equal(s.app.tasks.checkFailures(task.id).count, 2);
  await runTask(s, task.id, [toolCall('task_complete', { summary: 'c', notify: false })]);
  const failed = s.app.tasks.get(task.id)!;
  assert.equal(failed.status, 'failed');
  assert.match(failed.result_summary ?? '', new RegExp(`failed ${CHECK_FAIL_LIMIT} times in a row \\(exit code 1\\)`, 'u'));
  assert.equal(s.runs(root), 3);
  const last = s.toolTexts(task.id).at(-1)!;
  assert.match(last.text, /closed as failed/u);
  const questions = s.app.questions.list({ status: 'open', taskId: task.id });
  assert.equal(questions.length, 1);
  const q = questions[0]!;
  assert.equal(q.kind, 'check_failed');
  assert.equal(q.project_id, row.id);
  assert.deepEqual(q.options, ['Retry', 'Leave it']);
  assert.equal(q.chosen, 1);
  assert.equal(q.blocking, false);
  assert.match(q.why ?? '', /exit code 1/u);
  assert.doesNotMatch(q.why ?? '', /AAAAAAAAAAAAAAAAAAAA/u);
  assert.equal(s.app.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'task_failed'").get()!.n, 1);
  const answered = s.app.questions.answer(q.id, { choice: 0 })!;
  assert.equal(answered.reopenedTaskId, task.id);
  assert.equal(answered.fixTaskId, null);
  assert.equal(s.app.tasks.get(task.id)!.status, 'ready');
  assert.equal(s.app.tasks.checkFailures(task.id).count, 0);
  await runTask(s, task.id, [toolCall('task_complete', { summary: 'again', notify: false })]);
  assert.equal(s.app.tasks.get(task.id)!.status, 'ready');
  assert.match(s.toolTexts(task.id).at(-1)!.text, /failure 1 of 3/u);
});

test('5-2b-s: check_failed の行は、外を読んだタスクの実行の印を引き継ぐ', async t => {
  const s = await setup(t);
  const { row } = s.product('web');
  const task = s.app.tasks.create({ title: 'read the web', origin: 'user', projectId: row.id, actor: 'user' });
  await runTask(s, task.id, [toolCall('task_complete', { summary: 'a', notify: false }), toolCall('task_complete', { summary: 'b', notify: false })]);
  s.app.db.prepare("UPDATE engine_runs SET tainted = 1 WHERE conversation_id = ? AND kind = 'task'").run(s.app.tasks.get(task.id)!.conversation_id);
  await runTask(s, task.id, [toolCall('task_complete', { summary: 'c', notify: false })]);
  const [q] = s.app.questions.list({ status: 'open', taskId: task.id });
  assert.equal(q!.kind, 'check_failed');
  assert.equal(s.app.questions.get(q!.id)!.tainted, 1);
});

test('5-3a: Leave it（仮の選択のまま）ではタスクは失敗のまま', async t => {
  const s = await setup(t);
  const { row } = s.product('shop');
  const task = s.app.tasks.create({ title: 'build it', origin: 'user', projectId: row.id, actor: 'user' });
  await runTask(s, task.id, [1, 2, 3].map(n => toolCall('task_complete', { summary: `try ${n}`, notify: false })));
  assert.equal(s.app.tasks.get(task.id)!.status, 'failed');
  const q = s.app.questions.list({ status: 'open', taskId: task.id })[0]!;
  const answered = s.app.questions.answer(q.id, { choice: 1 })!;
  assert.equal(answered.kind, 'kept');
  assert.equal(s.app.tasks.get(task.id)!.status, 'failed');
});

test('5-3a: check_command の無い製品・製品に属さないタスクは今までどおり完了する（確かめを動かさない）', async t => {
  const s = await setup(t);
  const { row, root } = s.product('plain', null);
  const inProduct = s.app.tasks.create({ title: 'no check', origin: 'user', projectId: row.id, actor: 'user' });
  await runTask(s, inProduct.id, [toolCall('task_complete', { summary: 'ok', notify: false })]);
  const loose = s.app.tasks.create({ title: 'loose', origin: 'user', actor: 'user' });
  await runTask(s, loose.id, [toolCall('task_complete', { summary: 'ok', notify: false })]);
  for (const id of [inProduct.id, loose.id]) {
    assert.equal(s.app.tasks.get(id)!.status, 'done');
    assert.equal(s.events(id, 'check_passed').length + s.events(id, 'check_failed').length, 0);
    assert.doesNotMatch(s.toolTexts(id)[0]!.text, /check command/u);
  }
  assert.equal(s.runs(root), 0);
});

test('5-3a: 子が 2 つ。親は子が終わるまで区切って選ばれず、子では確かめを動かさず、最後に 1 回だけ動く', async t => {
  const s = await setup(t);
  const { row, root } = s.product('shop');
  writeFileSync(join(root, 'fixed'), '');
  const parent = s.app.tasks.create({ title: 'parent', origin: 'user', projectId: row.id, actor: 'user' });
  await runTask(s, parent.id, [
    toolCall('task_create', { title: 'child A' }),
    toolCall('task_create', { title: 'child B' }),
    toolCall('task_complete', { summary: 'parent waits', notify: false }),
  ]);
  const children = s.app.db.prepare('SELECT * FROM tasks WHERE spawned_by = ? ORDER BY title').all(parent.id) as Array<{ id: string; origin: string; parent_id: string | null; status: string }>;
  assert.equal(children.length, 2);
  assert.deepEqual(children.map(c => [c.origin, c.parent_id, c.status]), [['user', null, 'ready'], ['user', null, 'ready']]);
  const yielded = s.app.tasks.get(parent.id)!;
  assert.equal(yielded.status, 'ready');
  assert.equal(yielded.run_at, null);
  assert.equal(yielded.attempts, 0);
  assert.match(s.toolTexts(parent.id).at(-1)!.text, /2 task\(s\) you made from this task are not finished/u);
  assert.equal(s.runs(root), 0);
  assert.equal(s.app.tasks.openChildren(parent.id), 2);

  const order: string[] = [];
  for (let i = 0; i < 2; i += 1) {
    const next = s.app.tasks.pickNext();
    assert.ok(next);
    assert.notEqual(next.id, parent.id);
    order.push(next.id);
    s.adapter().scripts.push(toolCall('task_complete', { summary: `child ${i}`, notify: false }));
    assert.equal(await s.app.worker.tick(), 'ran');
    assert.equal(s.app.tasks.get(next.id)!.status, 'done');
  }
  assert.equal(s.runs(root), 0);
  assert.equal(s.app.tasks.pickNext()?.id, parent.id);
  s.app.tasks.reopen(order[0]!, 'beat', 'approved Pending item failed');
  assert.equal(s.app.tasks.pickNext()?.id, order[0]);
  s.app.tasks.finish(order[0]!, 'done', 'again', 'beat');
  assert.equal(s.app.tasks.pickNext()?.id, parent.id);
  s.adapter().scripts.push(toolCall('task_complete', { summary: 'all done', notify: false }));
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.equal(s.app.tasks.get(parent.id)!.status, 'done');
  assert.equal(s.runs(root), 1);
  assert.equal(s.events(parent.id, 'check_passed').length, 1);
  s.app.tasks.reopen(order[1]!, 'beat', 'approved Pending item failed');
  assert.equal(s.app.tasks.get(parent.id)!.status, 'done');
});

test('5-3a: 子が failed / cancelled でも親は選ばれる。repeat と inbox の子は親を止めない', async t => {
  const s = await setup(t);
  const parent = s.app.tasks.create({ title: 'parent', origin: 'user', actor: 'user' });
  const child = (title: string, extra: Partial<Parameters<typeof s.app.tasks.create>[0]> = {}) => s.app.tasks.create({ title, origin: 'user', actor: 'beat', spawnedBy: parent.id, ...extra });
  const a = child('fails');
  const b = child('cancelled');
  child('repeat', { cron: '0 9 * * *' });
  child('proposal', { propose: true });
  assert.equal(s.app.tasks.openChildren(parent.id), 2);
  assert.notEqual(s.app.tasks.pickNext()?.id, parent.id);
  s.app.tasks.finish(a.id, 'failed', 'x', 'worker');
  assert.equal(s.app.tasks.openChildren(parent.id), 1);
  s.app.tasks.finish(b.id, 'cancelled', 'x', 'user');
  assert.equal(s.app.tasks.openChildren(parent.id), 0);
  assert.equal(s.app.tasks.pickNext()?.id, parent.id);
});

test('5-3a: 子が Pending の承認待ち・返事待ちでも親は選ばれない。子が待ちの時間にいるあいだ、ワーカーは busy にならない', async t => {
  const s = await setup(t);
  const parent = s.app.tasks.create({ title: 'parent', origin: 'user', actor: 'user' });
  const kid = s.app.tasks.create({ title: 'kid', origin: 'user', actor: 'beat', spawnedBy: parent.id });
  s.app.tasks.setWaiting(kid.id, 'approval', '#12');
  assert.equal(s.app.tasks.pickNext(), undefined);
  s.app.tasks.setWaiting(kid.id, 'question', 'which?');
  assert.equal(s.app.tasks.pickNext(), undefined);
  assert.equal(await s.app.worker.tick(), 'idle');
  s.app.tasks.setReady(kid.id, { runAt: s.clock.now + 60 * 60_000 });
  s.app.tasks.update(parent.id, { runAt: s.clock.now + 5 * 60_000 }, 'user');
  assert.equal(s.app.tasks.pickNext(), undefined);
  assert.equal(s.app.tasks.nextWakeAt(), s.clock.now + 60 * 60_000);
  assert.equal(await s.app.worker.tick(), 'idle');
});

test('5-3a: 持ち主の「今すぐ実行」で親を動かしても区切りで終わり、失敗の数に入らない', async t => {
  const s = await setup(t);
  const { row, root } = s.product('shop');
  const parent = s.app.tasks.create({ title: 'parent', origin: 'user', projectId: row.id, actor: 'user' });
  const kid = s.app.tasks.create({ title: 'kid', origin: 'user', actor: 'beat', spawnedBy: parent.id, projectId: row.id, runAt: s.clock.now + 60 * 60_000 });
  await runTask(s, parent.id, [toolCall('task_complete', { summary: 'early', notify: false })]);
  const after = s.app.tasks.get(parent.id)!;
  assert.equal(after.status, 'ready');
  assert.equal(after.attempts, 0);
  assert.equal(s.runs(root), 0);
  assert.equal(s.app.kv.get(`task-idle:${parent.id}`), undefined);
  assert.equal(s.events(parent.id, 'requeued').at(0)?.content, 'Waiting for 1 task(s) it made to finish');
  assert.equal(s.app.tasks.get(kid.id)!.parent_id, null);
});

test('5-3a: 子を待っている Build で持ち主が Run now を何度押しても、子を作らずに待つだけの回は進展なしに数えず、親は止まらない', async t => {
  const s = await setup(t);
  const { row } = s.product('shop');
  const parent = s.app.tasks.create({ title: 'Build: shop', origin: 'user', projectId: row.id, actor: 'user', acceptanceItems: ['A-1'] });
  s.app.tasks.create({ title: 'kid', origin: 'user', actor: 'beat', spawnedBy: parent.id, projectId: row.id, runAt: s.clock.now + 60 * 60_000 });
  for (let i = 0; i < 3; i++) {
    await runTask(s, parent.id, [toolCall('task_complete', { summary: `press ${i}`, notify: false })]);
    assert.equal(s.app.tasks.get(parent.id)!.status, 'ready', `${i + 1} 回目: 止まらない`);
  }
  assert.equal(s.app.kv.get(`task-idle:${parent.id}`), undefined);
  assert.equal(s.app.questions.list({ status: 'open', taskId: parent.id }).filter(q => q.kind === 'stuck').length, 0);
});

test('5-3a: 子を待っている Build で持ち主が Run now を何度押しても、task_checkpoint で終わる待つだけの回は進展なしに数えず、親は止まらない', async t => {
  const s = await setup(t);
  const { row } = s.product('shop');
  const parent = s.app.tasks.create({ title: 'Build: shop', origin: 'user', projectId: row.id, actor: 'user', acceptanceItems: ['A-1'] });
  s.app.tasks.create({ title: 'kid', origin: 'user', actor: 'beat', spawnedBy: parent.id, projectId: row.id, runAt: s.clock.now + 60 * 60_000 });
  for (let i = 0; i < 3; i++) {
    await runTask(s, parent.id, [toolCall('task_checkpoint', { tried: `press ${i}`, result: 'waiting for kid', next_action: 'wait' })]);
    assert.equal(s.app.tasks.get(parent.id)!.status, 'ready', `${i + 1} 回目: 止まらない`);
  }
  assert.equal(s.app.kv.get(`task-idle:${parent.id}`), undefined);
  assert.equal(s.app.questions.list({ status: 'open', taskId: parent.id }).filter(q => q.kind === 'stuck').length, 0);
});

test('5-3a: 1 つの製品で同時に動くタスクは 1 つ（ほかの製品・製品の無いタスクは動く）。今すぐ実行も同じ枠', async t => {
  const s = await setup(t, c => { c.worker.maxParallel = 2; });
  const { row: shop } = s.product('shop', null);
  const { row: blog } = s.product('blog', null);
  const a = s.app.tasks.create({ title: 'a', origin: 'user', projectId: shop.id, actor: 'user' });
  const b = s.app.tasks.create({ title: 'b', origin: 'user', projectId: shop.id, actor: 'user' });
  assert.ok(s.app.tasks.claim(a.id, 60_000, 'conv-a'));
  assert.equal(s.app.tasks.pickNext(), undefined);
  assert.equal(s.app.tasks.productHolder(s.app.tasks.get(b.id)!)?.id, a.id);
  const c = s.app.tasks.create({ title: 'c', origin: 'user', projectId: blog.id, actor: 'user' });
  const d = s.app.tasks.create({ title: 'd', origin: 'user', actor: 'user' });
  assert.deepEqual([c.id, d.id].includes(s.app.tasks.pickNext()!.id), true);
  s.app.tasks.update(b.id, { runAt: s.clock.now + 60_000 }, 'user');
  s.app.tasks.update(c.id, { runAt: s.clock.now + 120_000 }, 'user');
  assert.equal(s.app.tasks.nextWakeAt(), s.clock.now + 120_000);
  s.app.tasks.update(b.id, { runAt: null }, 'user');
  s.app.tasks.finish(c.id, 'cancelled', null, 'user');
  s.app.tasks.finish(d.id, 'cancelled', null, 'user');
  s.app.worker.requestRun(b.id);
  assert.equal(await s.app.worker.tick(), 'busy');
  assert.equal(s.app.tasks.get(b.id)!.status, 'ready');
  s.app.tasks.finish(a.id, 'done', 'x', 'user');
  s.adapter().scripts.push(toolCall('task_complete', { summary: 'b done', notify: false }));
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.equal(s.app.tasks.get(b.id)!.status, 'done');
});

test('5-3a: 洗った環境で動く（鍵は渡らない）。30 分の上限の代わりに短い上限で止まり、子のプロセスも残らない。取り消しも中まで届く', async t => {
  const s = await setup(t);
  const root = join(tempDir(t), 'env');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'env.js'), "require('fs').writeFileSync('env.json', JSON.stringify(process.env))");
  writeFileSync(join(root, 'hang.js'), [
    "const { spawn } = require('child_process');",
    "spawn(process.execPath, ['-e', \"setTimeout(() => require('fs').writeFileSync('late.txt', 'x'), 2500)\"], { stdio: 'ignore' });",
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  const saved = { ...process.env };
  process.env.ANTHROPIC_API_KEY = 'sk-ant-should-not-leak-0123456789';
  process.env.MY_SERVICE_TOKEN = 'token-should-not-leak';
  const config = s.app.config();
  config.tools.shell.envAllow = [...config.tools.shell.envAllow, 'MY_SERVICE_TOKEN'];
  try {
    const ok = await runProductCheck({ command: 'node env.js', root }, { config, dataDir: s.dataDir, signal: new AbortController().signal });
    assert.equal(ok.ok, true);
  } finally {
    for (const key of ['ANTHROPIC_API_KEY', 'MY_SERVICE_TOKEN']) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
  }
  const env = readFileSync(join(root, 'env.json'), 'utf8');
  assert.doesNotMatch(env, /should-not-leak/u);
  assert.match(env, /PATH/iu);
  writeFileSync(join(root, 'check.js'), CHECK_JS);
  const failed = await runProductCheck({ command: 'node check.js', root }, { config, dataDir: s.dataDir, signal: new AbortController().signal });
  assert.equal(!failed.ok && failed.reason, 'failed');
  assert.match(!failed.ok && failed.reason !== 'aborted' ? failed.tail : '', /1 test failed[\s\S]*\[stderr\][\s\S]*assertion failed near/u);
  assert.doesNotMatch(!failed.ok && failed.reason !== 'aborted' ? failed.tail : '', /AAAAAAAAAAAAAAAAAAAA/u);

  const timed = await runProductCheck({ command: 'node hang.js', root }, { config, dataDir: s.dataDir, signal: new AbortController().signal, timeoutMs: 1500 });
  assert.equal(timed.ok, false);
  assert.equal(!timed.ok && timed.reason, 'timeout');
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 800);
  const stopped = await runProductCheck({ command: 'node hang.js', root }, { config, dataDir: s.dataDir, signal: stop.signal });
  assert.equal(!stopped.ok && stopped.reason, 'aborted');
  await new Promise(r => setTimeout(r, 3500));
  assert.equal(existsSync(join(root, 'late.txt')), false);
});

test('5-3a: 持ち主がタスクを取り消すと、動いている確かめが止まり、タスクは取り消しのまま', async t => {
  const s = await setup(t);
  const { row, root } = s.product('shop', 'node hang.js');
  writeFileSync(join(root, 'hang.js'), "require('fs').writeFileSync('started', ''); setInterval(() => {}, 1000);");
  const task = s.app.tasks.create({ title: 'slow', origin: 'user', projectId: row.id, actor: 'user' });
  s.adapter().scripts.push(toolCall('task_complete', { summary: 'done?', notify: false }));
  s.app.worker.requestRun(task.id);
  const ticking = s.app.worker.tick();
  const start = Date.now();
  while (!existsSync(join(root, 'started'))) {
    assert.ok(Date.now() - start < 15_000, 'check started');
    await new Promise(r => setTimeout(r, 20));
  }
  s.app.tasks.finish(task.id, 'cancelled', 'stop', 'user');
  assert.equal(s.app.worker.stopTask(task.id), true);
  assert.equal(await ticking, 'ran');
  assert.ok(Date.now() - start < 15_000);
  assert.equal(s.app.tasks.get(task.id)!.status, 'cancelled');
  assert.equal(s.events(task.id, 'check_failed').length, 0);
});

test('5-3a: シェルから beat 自身の API（製品の設定の口）へ向けたコマンドは selfTarget に beat 自身への呼び出しと見なされる', () => {
  const server = { host: '127.0.0.1', port: 4851, origins: [] as string[] };
  for (const command of [
    'curl -X PATCH http://127.0.0.1:4851/api/projects/abc -d "{\\"checkCommand\\":\\"exit 0\\"}"',
    'Invoke-WebRequest -Method Patch http://localhost:4851/api/projects/abc',
  ]) assert.notEqual(selfTarget(command, server as never), undefined, command);
});

function calls(...list: Array<{ name: string; args: unknown }>): Script {
  return async function* (req) {
    for (const c of list) for (const l of withLoad({ id: `call_${Math.random().toString(36).slice(2)}`, name: c.name, arguments: c.args }, req)) yield { type: 'tool_call', call: l };
    yield { type: 'done', stop: 'tool_use' as StopReason };
  };
}

async function until(cond: () => boolean, what: string, ms = 15_000) {
  const start = Date.now();
  while (!cond()) {
    assert.ok(Date.now() - start < ms, what);
    await new Promise(r => setTimeout(r, 20));
  }
}

const chatTools = (s: Awaited<ReturnType<typeof setup>>, cid: string) => s.app.conversations.messages(cid).filter(notSearch).map(m => ({ text: m.text, isError: (m.message as { isError?: boolean }).isError === true }));

test('5-3a: task_update で自分のタスクを done にはできない（task_complete を案内）', async t => {
  const s = await setup(t);
  const { row } = s.product('plain', null);
  const task = s.app.tasks.create({ title: 'self', origin: 'user', projectId: row.id, actor: 'user' });
  await runTask(s, task.id, [
    toolCall('task_update', { id: task.id, status: 'done' }),
    toolCall('task_complete', { summary: 'via complete', notify: false }),
  ]);
  const [first] = s.toolTexts(task.id);
  assert.equal(first!.isError, true);
  assert.match(first!.text, /Use task_complete/u);
  const after = s.app.tasks.get(task.id)!;
  assert.equal(after.status, 'done');
  assert.equal(after.result_summary, 'via complete');
});

test('5-3a: 会話から task_update で done にできないのは、確かめのある製品の一番上のタスクと、子が残っているタスク。持ち主の操作は今までどおり', async t => {
  const s = await setup(t);
  const { row: shop, root } = s.product('shop');
  const { row: plain } = s.product('plain', null);
  const top = s.app.tasks.create({ title: 'top', origin: 'user', projectId: shop.id, actor: 'user' });
  const parent = s.app.tasks.create({ title: 'parent', origin: 'user', projectId: plain.id, actor: 'user' });
  s.app.tasks.create({ title: 'kid', origin: 'user', actor: 'beat', spawnedBy: parent.id, projectId: plain.id });
  const free = s.app.tasks.create({ title: 'free', origin: 'user', projectId: plain.id, actor: 'user' });
  s.adapter().scripts.push(calls(
    { name: 'task_update', args: { id: top.id, status: 'done' } },
    { name: 'task_update', args: { id: parent.id, status: 'done' } },
    { name: 'task_update', args: { id: free.id, status: 'done' } },
  ), reply('ok'));
  const sent = s.app.engine.send('owner-chat', 'close them');
  assert.ok(sent.ok, JSON.stringify(sent));
  await s.app.engine.wait(sent.runId);
  const [a, b, c] = chatTools(s, 'owner-chat');
  assert.equal(a!.isError, true);
  assert.match(a!.text, /has a check command/u);
  assert.equal(b!.isError, true);
  assert.match(b!.text, /1 task\(s\) made from this task are not finished/u);
  assert.equal(c!.isError, false, c!.text);
  assert.equal(s.app.tasks.get(top.id)!.status, 'ready');
  assert.equal(s.app.tasks.get(parent.id)!.status, 'ready');
  assert.equal(s.app.tasks.get(free.id)!.status, 'done');
  assert.equal(s.runs(root), 0);
  s.app.tasks.finish(top.id, 'done', 'owner', 'user');
  assert.equal(s.app.tasks.get(top.id)!.status, 'done');
});

for (const outcome of ['pass', 'fail'] as const) {
  test(`5-3a: 確かめの途中で会話に譲っても確かめは止まらず、結果を残す（${outcome}）`, async t => {
    const s = await setup(t, c => { c.providers[0]!.maxParallel = 1; });
    const { row, root } = s.product('shop', 'node slow.js');
    writeFileSync(join(root, 'slow.js'), [
      "const fs = require('fs');",
      "fs.writeFileSync('started', '');",
      "const timer = setInterval(() => { if (fs.existsSync('go')) { clearInterval(timer); console.log('slow check output'); process.exit(fs.existsSync('pass') ? 0 : 1); } }, 50);",
    ].join('\n'));
    if (outcome === 'pass') writeFileSync(join(root, 'pass'), '');
    const task = s.app.tasks.create({ title: 'slow', origin: 'user', projectId: row.id, actor: 'user' });
    s.adapter().scripts.push(toolCall('task_complete', { summary: 'finished', notify: false }));
    s.app.worker.requestRun(task.id);
    const ticking = s.app.worker.tick();
    await until(() => existsSync(join(root, 'started')), 'check started');
    const runId = s.app.worker.status().runningAll[0]!.runId;
    s.adapter().scripts.push(reply('hi'));
    const sent = s.app.engine.send('owner-chat', 'hello');
    assert.ok(sent.ok, JSON.stringify(sent));
    await new Promise(r => setTimeout(r, 300));
    writeFileSync(join(root, 'go'), '');
    assert.equal(await ticking, 'ran');
    await s.app.engine.wait(sent.runId);
    assert.equal(s.app.engine.wasPreempted(runId), true);
    const after = s.app.tasks.get(task.id)!;
    if (outcome === 'pass') {
      assert.equal(after.status, 'done');
      assert.equal(after.result_summary, 'finished');
      assert.equal(s.events(task.id, 'check_passed').length, 1);
      return;
    }
    assert.equal(after.status, 'ready');
    const failed = s.events(task.id, 'check_failed');
    assert.equal(failed.length, 1);
    assert.match(failed[0]!.content ?? '', /failure 1 of 3/u);
    assert.match(s.toolTexts(task.id).at(-1)!.text, /failure 1 of 3/u);
    await runTask(s, task.id, [toolCall('task_complete', { summary: 'again', notify: false })]);
    assert.match(JSON.stringify(s.adapter().calls.at(-1)), /failure 1 of 3/u);
    assert.match(s.toolTexts(task.id).at(-1)!.text, /failure 2 of 3/u);
  });
}

test('backlog: 確かめが npm・pnpm・yarn で始まり、製品のフォルダに package.json が無いと、上のフォルダの package.json へさかのぼらせず、わけを書いて断る', async t => {
  const s = await setup(t);
  const parent = tempDir(t);
  writeFileSync(join(parent, 'package.json'), JSON.stringify({ name: 'other-project', private: true, scripts: { test: "node -e \"require('fs').writeFileSync('climbed', '')\"" } }));
  const root = join(parent, 'shop');
  mkdirSync(root, { recursive: true });
  const config = s.app.config();
  const refused = await runProductCheck({ command: 'npm test', root }, { config, dataDir: s.dataDir, signal: new AbortController().signal });
  assert.equal(!refused.ok && refused.reason, 'spawn');
  assert.equal(!refused.ok && refused.reason !== 'aborted' ? refused.tail : '', NO_PACKAGE_JSON);
  assert.doesNotMatch(NO_PACKAGE_JSON, /add (a )?package\.json/iu, 'the task AI is not invited to add a stub package.json');
  assert.match(NO_PACKAGE_JSON, /needs the owner/u);
  assert.equal(existsSync(join(parent, 'climbed')), false, "the other project's test script did not run");

  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'shop', private: true, scripts: { test: "node -e \"require('fs').writeFileSync('ran-here', '')\"" } }));
  const own = await runProductCheck({ command: 'npm test', root }, { config, dataDir: s.dataDir, signal: new AbortController().signal });
  assert.equal(own.ok, true, JSON.stringify(own));
  assert.equal(existsSync(join(root, 'ran-here')), true);
  assert.equal(existsSync(join(parent, 'climbed')), false);

  const bare = join(parent, 'bare');
  mkdirSync(bare);
  for (const command of ['npm test', '  NPM.cmd run check', 'pnpm test', 'yarn', 'npm run build && npm test']) assert.equal(climbsToParent(command, bare), true, command);
  for (const command of ['node npm-check.js', 'cd web && npm test', 'npm --prefix web test', 'npm test --prefix=web', 'npm -C web test', 'pnpm --dir web test', 'pnpm -C web test', 'yarn --cwd web test', 'yarn --cwd=web test', 'make test', 'npx vitest']) assert.equal(climbsToParent(command, bare), false, command);
});

test('5-3a: 確かめは shell_run と同じ git の切り離しで動き、長い出力でも本当の最後を返す。コマンドの中の秘密は伏せる', async t => {
  const s = await setup(t);
  const root = join(tempDir(t), 'git');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'env.js'), "require('fs').writeFileSync('env.json', JSON.stringify(process.env))");
  const config = s.app.config();
  assert.equal((await runProductCheck({ command: 'node env.js', root }, { config, dataDir: s.dataDir, signal: new AbortController().signal })).ok, true);
  const env = JSON.parse(readFileSync(join(root, 'env.json'), 'utf8')) as Record<string, string>;
  assert.ok(env.GIT_CONFIG_GLOBAL?.startsWith(s.dataDir), env.GIT_CONFIG_GLOBAL);
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');

  writeFileSync(join(root, 'big.js'), String.raw`process.stdout.write('y'.repeat(400000) + '\nTHE REAL LAST LINE\n'); process.exit(1);`);
  const big = await runProductCheck({ command: 'node big.js', root }, { config, dataDir: s.dataDir, signal: new AbortController().signal });
  assert.equal(!big.ok && big.reason, 'failed');
  assert.match(!big.ok && big.reason !== 'aborted' ? big.tail : '', /THE REAL LAST LINE$/u);

  const secret = `sk-ant-${'B'.repeat(30)}`;
  const { row } = s.product('secret', `node check.js --key ${secret}`);
  const task = s.app.tasks.create({ title: 'secret', origin: 'user', projectId: row.id, actor: 'user' });
  await runTask(s, task.id, [toolCall('task_complete', { summary: 'x', notify: false })]);
  const text = s.toolTexts(task.id).at(-1)!.text;
  assert.match(text, /Command: node check\.js --key/u);
  assert.doesNotMatch(text, /BBBBBBBBBBBBBBBBBBBB/u);
});

test('5-3a: 終え方が決まったあとの task_complete は確かめを動かし直さない', async t => {
  const s = await setup(t);
  const { row, root } = s.product('shop');
  writeFileSync(join(root, 'fixed'), '');
  const task = s.app.tasks.create({ title: 'twice', origin: 'user', projectId: row.id, actor: 'user' });
  await runTask(s, task.id, [calls(
    { name: 'task_complete', args: { summary: 'one', notify: false } },
    { name: 'task_complete', args: { summary: 'two', notify: false } },
  )]);
  assert.equal(s.runs(root), 1);
  assert.match(s.toolTexts(task.id).at(-1)!.text, /already recorded how the task ends/u);
  const after = s.app.tasks.get(task.id)!;
  assert.equal(after.status, 'done');
  assert.equal(after.result_summary, 'one');
  assert.equal(s.events(task.id, 'check_passed').length, 1);
});

test('5-3a: 読めない check_command は完了させず、持ち主に直してもらうよう返す', async t => {
  const s = await setup(t);
  const { row, root } = s.product('shop');
  writeFileSync(join(root, 'fixed'), '');
  const bad = 'node check.js\u0007';
  assert.throws(() => checkCommandOf(bad));
  s.app.db.prepare('UPDATE projects SET check_command = ? WHERE id = ?').run(bad, row.id);
  const task = s.app.tasks.create({ title: 'bad', origin: 'user', projectId: row.id, actor: 'user' });
  await runTask(s, task.id, [toolCall('task_complete', { summary: 'x', notify: false })]);
  const last = s.toolTexts(task.id).at(-1)!;
  assert.equal(last.isError, true);
  assert.match(last.text, /check command cannot run/u);
  assert.notEqual(s.app.tasks.get(task.id)!.status, 'done');
  assert.equal(s.runs(root), 0);
});

test('5-3a: 会話に譲ったあとでも、持ち主がタスクを取り消すと動いている確かめは止まる', { timeout: 30_000 }, async t => {
  const s = await setup(t);
  const { row, root } = s.product('shop', 'node hang.js');
  writeFileSync(join(root, 'hang.js'), "require('fs').writeFileSync('started', ''); setTimeout(() => process.exit(0), 20000);");
  const task = s.app.tasks.create({ title: 'slow', origin: 'user', projectId: row.id, actor: 'user' });
  s.adapter().scripts.push(toolCall('task_complete', { summary: 'done?', notify: false }));
  s.app.worker.requestRun(task.id);
  const ticking = s.app.worker.tick();
  await until(() => existsSync(join(root, 'started')), 'check started');
  s.adapter().scripts.push(reply('hi'));
  const sent = s.app.engine.send('owner-chat', 'hello');
  assert.ok(sent.ok, JSON.stringify(sent));
  await s.app.engine.wait(sent.runId);
  await new Promise(r => setTimeout(r, 300));
  const start = Date.now();
  s.app.tasks.finish(task.id, 'cancelled', 'stop', 'user');
  s.app.worker.stopTask(task.id);
  assert.equal(await ticking, 'ran');
  assert.ok(Date.now() - start < 5000, `took ${Date.now() - start} ms`);
  assert.equal(s.app.tasks.get(task.id)!.status, 'cancelled');
  assert.equal(s.events(task.id, 'check_failed').length + s.events(task.id, 'check_passed').length, 0);
});

async function preemptDuringCheck(s: Awaited<ReturnType<typeof setup>>, script: string) {
  const { row, root } = s.product('shop', 'node hold.js');
  writeFileSync(join(root, 'hold.js'), script);
  const task = s.app.tasks.create({ title: 'slow', origin: 'user', projectId: row.id, actor: 'user' });
  s.adapter().scripts.push(toolCall('task_complete', { summary: 'finished', notify: false }));
  s.app.worker.requestRun(task.id);
  const ticking = s.app.worker.tick();
  await until(() => existsSync(join(root, 'started')), 'check started');
  const runId = s.app.worker.status().runningAll[0]!.runId;
  s.adapter().scripts.push(reply('hi'));
  const sent = s.app.engine.send('owner-chat', 'hello');
  assert.ok(sent.ok, JSON.stringify(sent));
  await s.app.engine.wait(sent.runId);
  await new Promise(r => setTimeout(r, 300));
  assert.equal(s.app.engine.wasPreempted(runId), true);
  return { root, task, runId, ticking };
}

const within = <T>(p: Promise<T>, ms: number, what: string) => Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(what)), ms).unref())]);

test('5-3a: 会話に譲ったあとに持ち主が実行を止めると、確かめは止まり、タスクは完了にならない', { timeout: 30_000 }, async t => {
  const s = await setup(t, c => { c.providers[0]!.maxParallel = 1; });
  const { root, task, runId, ticking } = await preemptDuringCheck(s, "require('fs').writeFileSync('started', ''); setTimeout(() => process.exit(0), 3000);");
  const start = Date.now();
  assert.equal(s.app.engine.stop(runId), true);
  assert.equal(await within(ticking, 10_000, 'run ended'), 'ran');
  assert.ok(Date.now() - start < 2500, `took ${Date.now() - start} ms`);
  assert.notEqual(s.app.tasks.get(task.id)!.status, 'done');
  assert.equal(s.events(task.id, 'check_passed').length, 0);
  assert.match(s.toolTexts(task.id).at(-1)!.text, /check command was stopped/u);
  assert.ok(existsSync(root));
});

test('5-3a: 会話に譲ったあとに beat を閉じると、閉じる呼び出しが返る時には確かめのプロセスが止まっている', { timeout: 30_000 }, async t => {
  const s = await setup(t, c => { c.providers[0]!.maxParallel = 1; });
  const { root, ticking } = await preemptDuringCheck(s, "const fs = require('fs'); fs.writeFileSync('pid', String(process.pid)); fs.writeFileSync('started', ''); setTimeout(() => process.exit(0), 20000);");
  const pid = Number(readFileSync(join(root, 'pid'), 'utf8'));
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.equal(alive(), true);
  s.close();
  const afterClose = alive();
  await within(ticking.catch(() => 'closed'), 10_000, 'run ended');
  assert.equal(afterClose, false, 'the check was still running when close() returned');
});

test('5-3a: 確かめのコマンドがあるのに製品のフォルダが無いときは、完了にも done にもしない', async t => {
  const s = await setup(t);
  const { row, root } = s.product('shop');
  const viaRun = s.app.tasks.create({ title: 'run', origin: 'user', projectId: row.id, actor: 'user' });
  await runTask(s, viaRun.id, [toolCall('task_complete', { summary: 'x', notify: false }, () => rmSync(root, { recursive: true, force: true }))]);
  const last = s.toolTexts(viaRun.id).at(-1)!;
  assert.equal(last.isError, true);
  assert.match(last.text, /check command cannot run/u);
  assert.notEqual(s.app.tasks.get(viaRun.id)!.status, 'done');
  const viaChat = s.app.tasks.create({ title: 'chat', origin: 'user', projectId: row.id, actor: 'user' });
  s.adapter().scripts.push(toolCall('task_update', { id: viaChat.id, status: 'done' }), reply('ok'));
  const sent = s.app.engine.send('owner-chat', 'close it');
  assert.ok(sent.ok, JSON.stringify(sent));
  await s.app.engine.wait(sent.runId);
  const refused = chatTools(s, 'owner-chat').at(-1)!;
  assert.equal(refused.isError, true);
  assert.match(refused.text, /has a check command/u);
  assert.equal(s.app.tasks.get(viaChat.id)!.status, 'ready');
});

test('build-wait P1: 子を待つ Build の待ちの理由は children（子の id・題・いちばん早い時刻）。今すぐ動ける子があれば時刻は null', async t => {
  const s = await setup(t);
  const { row } = s.product('shop', null);
  const parent = s.app.tasks.create({ title: 'Build: shop', origin: 'user', projectId: row.id, actor: 'user', acceptanceItems: ['A-1'] });
  assert.equal(s.app.worker.status().waiting[parent.id], undefined);
  const late = s.app.tasks.create({ title: 'Resume later', origin: 'user', actor: 'beat', spawnedBy: parent.id, projectId: row.id, runAt: s.clock.now + 90 * 60_000 });
  s.clock.now += 1;
  const soon = s.app.tasks.create({ title: 'Check at 23:30', origin: 'user', actor: 'beat', spawnedBy: parent.id, projectId: row.id, runAt: s.clock.now + 30 * 60_000 });
  assert.deepEqual(s.app.worker.status().waiting[parent.id], { kind: 'children', ids: [late.id, soon.id], title: 'Check at 23:30', at: soon.run_at });
  s.clock.now += 1;
  const now = s.app.tasks.create({ title: 'Run now', origin: 'user', actor: 'beat', spawnedBy: parent.id, projectId: row.id });
  assert.deepEqual(s.app.worker.status().waiting[parent.id], { kind: 'children', ids: [late.id, soon.id, now.id], title: 'Run now', at: null });
});

test('build-wait P1: 本体を別のタスクが使っている Build の待ちの理由は product で、そのタスク（by・題）とそのタスクの開いた Pending の番号が入る', async t => {
  const s = await setup(t, c => { c.worker.maxParallel = 2; });
  const { row } = s.product('shop', null);
  const holder = s.app.tasks.create({ title: 'Fix the cache', origin: 'user', projectId: row.id, actor: 'user' });
  const build = s.app.tasks.create({ title: 'Build: shop', origin: 'user', projectId: row.id, actor: 'user', acceptanceItems: ['A-1'] });
  assert.ok(s.app.tasks.claim(holder.id, 60_000, 'conv-h'));
  assert.deepEqual(s.app.worker.status().waiting[build.id], { kind: 'product', by: holder.id, title: 'Fix the cache', pending: [] });
  const park = (status: string) => Number(s.app.db.prepare("INSERT INTO pending_actions (tool, input, shown, kind, reason, run_id, run_kind, conversation_id, task_id, status, created_at) VALUES ('shell_run', '{}', 'x', 'policy', 'r', 'r1', 'task', 'conv-h', ?, ?, 1)").run(holder.id, status).lastInsertRowid);
  const open = park('waiting');
  park('rejected');
  assert.deepEqual(s.app.worker.status().waiting[build.id], { kind: 'product', by: holder.id, title: 'Fix the cache', pending: [open] });
});

test('build-wait P1b: 本体を使うタスクの開いた Pending の番号ごとに、それのせいで待っているタスク（Build かどうか）が status().blocking に入る', async t => {
  const s = await setup(t, c => { c.worker.maxParallel = 2; });
  const { row } = s.product('shop', null);
  const holder = s.app.tasks.create({ title: 'Fix the cache', origin: 'user', projectId: row.id, actor: 'user' });
  const build = s.app.tasks.create({ title: 'Build: shop', origin: 'user', projectId: row.id, actor: 'user', acceptanceItems: ['A-1'] });
  assert.ok(s.app.tasks.claim(holder.id, 60_000, 'conv-h'));
  assert.deepEqual(s.app.worker.status().blocking, {});
  const open = Number(s.app.db.prepare("INSERT INTO pending_actions (tool, input, shown, kind, reason, run_id, run_kind, conversation_id, task_id, status, created_at) VALUES ('shell_run', '{}', 'x', 'policy', 'r', 'r1', 'task', 'conv-h', ?, 'waiting', 1)").run(holder.id).lastInsertRowid);
  assert.deepEqual(s.app.worker.status().blocking, { [open]: [{ id: build.id, title: 'Build: shop', build: true }] });
});
