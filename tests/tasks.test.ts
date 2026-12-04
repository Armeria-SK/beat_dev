import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { App } from '../src/app.ts';
import type { AppConfig } from '../src/config/schema.ts';
import type { RunEvent, StopReason, ToolCall } from '../src/engine/types.ts';
import { DEDUP_MS } from '../src/notify/notifications.ts';
import { resolvePaths } from '../src/paths.ts';
import { classifyHttpFailure } from '../src/providers/http.ts';
import { ProviderError } from '../src/providers/types.ts';
import { OWNER_FIX } from '../src/tasks/store.ts';
import { taskPrompt } from '../src/tasks/worker.ts';
import { createWebServer } from '../src/web/server.ts';
import { fail, FakeAdapter, reply, tempDir, type Script, testConfig, withLoad } from './helpers.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;

function toolCall(name: string, args: unknown): Script {
  return async function* (req) {
    const call: ToolCall = { id: `call_${Math.random().toString(36).slice(2)}`, name, arguments: args };
    for (const c of withLoad(call, req)) yield { type: 'tool_call', call: c };
    yield { type: 'done', stop: 'tool_use' as StopReason };
  };
}

function hang(): Script {
  return async function* (req) {
    yield { type: 'text', delta: '調べています…' };
    await new Promise((_, reject) => {
      if (req.signal.aborted) reject(req.signal.reason);
      req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true });
    });
  };
}

async function waitFor(condition: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > until) throw new Error(`待ちきれませんでした: ${label}`);
    await new Promise(r => setTimeout(r, 5));
  }
}

async function setup(t: { after: (fn: () => void) => void }, edit: (c: AppConfig) => void = () => undefined) {
  const paths = resolvePaths(tempDir(t));
  mkdirSync(paths.data, { recursive: true });
  const config = testConfig();
  config.providers = [{ id: 'fake', kind: 'openai_compatible', baseUrl: 'http://127.0.0.1:1/v1', maxParallel: 1, timeoutMs: 10_000 }];
  config.models = [{ id: 'm', provider: 'fake', model: 'x', contextLength: 65536, maxOutputTokens: 1024, vision: false }];
  config.routing = { chat: ['m'], background: ['m'], retriesPerModel: 0, judgeMode: 'on' };
  // 振り返りは tests/review.test.ts で確かめる（ここではタスクの実行回数を数えたいので止める）
  config.memory.review = false;
  edit(config);
  writeFileSync(paths.config, JSON.stringify(config));
  const clock = { now: Date.parse('2026-11-04T20:00:00Z') }; // 日本時間 11/5 05:00
  let adapter!: FakeAdapter;
  const app = new App({
    paths, databasePath: ':memory:', log: () => undefined, now: () => clock.now, workerTimers: false,
    adapterOverride: p => (adapter = new FakeAdapter(p)),
  });
  await app.status.probeAll(app.config());
  const events: RunEvent[] = [];
  app.bus.subscribe(e => events.push(e.event));
  t.after(() => app.shutdown());
  const userTask = (title: string, extra: Partial<Parameters<typeof app.tasks.create>[0]> = {}) =>
    app.tasks.create({ title, origin: 'user', actor: 'user', ...extra });
  return { app, adapter: () => adapter, clock, events, userTask };
}

async function serve(t: { after: (fn: () => void) => void }, s: Awaited<ReturnType<typeof setup>>) {
  const web = createWebServer(s.app);
  await new Promise<void>(resolve => web.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(web.server.address() as AddressInfo).port}`;
  web.setOrigins([origin]);
  t.after(() => { web.server.closeAllConnections(); web.server.close(); });
  return async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
    const res = await fetch(`${origin}${path}`, { method, headers: { Origin: origin, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() as any };
  };
}

// ── 予定と precheck ──

test('偽の時計で 24 時間進めても、やることが無ければモデルを 1 回も呼ばない', async t => {
  const s = await setup(t);
  const results = new Set<string>();
  for (let i = 0; i < 24 * 12; i++) {
    results.add(await s.app.worker.tick());
    s.clock.now += 5 * MIN;
  }
  assert.deepEqual([...results], ['idle']);
  assert.equal(s.adapter().calls.length, 0);
});

test('Asia/Tokyo の毎日 9 時の予定が、UTC の 0 時に 1 回だけ動く', async t => {
  const s = await setup(t);
  const template = s.userTask('朝のまとめ', { cron: '0 9 * * *', timezone: 'Asia/Tokyo' });
  assert.equal(template.status, 'scheduled');
  assert.equal(template.run_at, Date.parse('2026-11-05T00:00:00Z'));
  s.adapter().scripts.push(toolCall('task_complete', { summary: 'まとめました', notify: false }));
  const ranAt: number[] = [];
  for (let i = 0; i < 24 * 12; i++) {
    if (await s.app.worker.tick() === 'ran') ranAt.push(s.clock.now);
    s.clock.now += 5 * MIN;
  }
  assert.deepEqual(ranAt.map(ms => new Date(ms).toISOString()), ['2026-11-05T00:00:00.000Z']);
  assert.equal(s.adapter().calls.length, 1, '完了の道具を呼んだら、モデルを呼び直さずに終える');
  const child = s.app.tasks.recentlyFinished()[0]!;
  assert.equal(child.parent_id, template.id);
  assert.equal(child.status, 'done');
  assert.equal(s.app.tasks.get(template.id)!.run_at, Date.parse('2026-11-06T00:00:00Z'), '次回は翌日');
  assert.equal(s.app.notifications.list().length, 0, 'notify=false なら知らせない');
});

test('前回分が終わっていなければ、予定から重ねて作らない', async t => {
  const s = await setup(t);
  const template = s.userTask('毎時の確認', { cron: '0 * * * *', timezone: 'UTC' });
  s.clock.now = template.run_at!;
  assert.equal(s.app.tasks.spawnDueSchedules().length, 1);
  s.clock.now += HOUR;
  assert.equal(s.app.tasks.spawnDueSchedules().length, 0);
  assert.ok(s.app.tasks.events(template.id).some(e => e.kind === 'skipped'));
});

test('7-4: 設定ファイルに古い worker.autonomy: true と idleMinutes: 0 を書いても、自分で決めたタスク（self・curiosity）は選ばれず、起きる時刻にも入らない。持ち主が「今すぐ実行」したものだけ動く', async t => {
  const s = await setup(t, c => { Object.assign(c.worker, { autonomy: true, idleMinutes: 0 }); });
  assert.equal('autonomy' in s.app.config().worker, false, '古い鍵は読んだ設定に残らない');
  assert.equal('idleMinutes' in s.app.config().worker, false);
  s.clock.now = Date.parse('2026-11-05T00:00:00Z');
  s.app.engine.lastUserActivity = 0;
  const mine = s.app.tasks.create({ title: '気になったことを調べる', origin: 'self', actor: 'beat' });
  const curious = s.app.tasks.create({ title: '好奇心から', origin: 'curiosity', actor: 'beat' });
  s.app.tasks.create({ title: 'あとで', origin: 'self', actor: 'beat', runAt: s.clock.now + HOUR });
  s.adapter().scripts.push(toolCall('task_complete', { summary: '調べました', notify: false }));
  for (let i = 0; i < 3; i++) {
    assert.equal(await s.app.worker.tick(), 'idle', String(i));
    s.clock.now += 10 * MIN;
  }
  assert.equal(s.app.tasks.pickNext(), undefined);
  assert.equal(s.app.tasks.nextWakeAt(), undefined, '自分で決めたタスクの時刻では起きない');
  assert.equal(s.adapter().calls.length, 0);
  s.app.worker.requestRun(mine.id);
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.equal(s.app.tasks.get(mine.id)!.status, 'done');
  assert.equal(s.app.tasks.get(curious.id)!.status, 'ready', '押していないものは動かない');
});

test('「今すぐ実行」は自発行動がオフでも動く', async t => {
  const s = await setup(t);
  const task = s.app.tasks.create({ title: '自分のメモ', origin: 'self', actor: 'beat' });
  s.adapter().scripts.push(toolCall('task_complete', { summary: 'やりました' }));
  assert.equal(await s.app.worker.tick(), 'idle');
  s.app.worker.requestRun(task.id);
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.equal(s.app.tasks.get(task.id)!.status, 'done');
});

test('一時停止中と、1 時間あたりの上限を超えたときは動かない', async t => {
  const s = await setup(t, c => { c.worker.maxRunsPerHour = 2; });
  for (let i = 0; i < 3; i++) s.userTask(`仕事${i}`);
  s.app.worker.setPaused(true);
  assert.equal(await s.app.worker.tick(), 'paused');
  s.app.worker.setPaused(false);
  s.adapter().scripts.push(toolCall('task_complete', { summary: '1' }), toolCall('task_complete', { summary: '2' }));
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.equal(await s.app.worker.tick(), 'budget');
  assert.match(s.app.notifications.list()[0]?.title ?? '', /run limit was reached/u, '上限で待たせていることを知らせる');
  // 「今すぐ実行」を頼まれたものは、上限に関係なく先に動く
  const urgent = s.userTask('急ぎ');
  s.app.worker.requestRun(urgent.id);
  s.adapter().scripts.push(toolCall('task_complete', { summary: '急ぎ' }));
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.equal(s.app.tasks.get(urgent.id)!.status, 'done');
  assert.equal(await s.app.worker.tick(), 'budget');
  s.clock.now += HOUR + MIN;
  s.adapter().scripts.push(toolCall('task_complete', { summary: '3' }));
  assert.equal(await s.app.worker.tick(), 'ran');
});

// ── 実行の結果 ──

test('チャットが来るとタスクの実行を中断し、あとで続きから再開する（試行回数は数えない）', async t => {
  const s = await setup(t);
  const task = s.userTask('長い調べもの');
  s.adapter().scripts.push(hang(), reply('はい、どうぞ'));
  const ticking = s.app.worker.tick();
  await waitFor(() => s.adapter().calls.length === 1, 'タスクの実行が始まる');
  assert.equal(s.app.tasks.get(task.id)!.status, 'running');
  const chat = s.app.engine.send('c1', 'ちょっといい？');
  assert.ok(chat.ok);
  assert.equal(await ticking, 'ran');
  const after = s.app.tasks.get(task.id)!;
  assert.equal(after.status, 'ready');
  assert.equal(after.attempts, 0);
  assert.equal(after.run_at, s.clock.now + 2 * MIN);
  assert.match(s.app.tasks.events(task.id)[0]!.content ?? '', /give priority to the conversation/u);
  const chatResult = await s.app.engine.wait(chat.runId);
  assert.ok(!chatResult || chatResult.ok);

  s.clock.now += 3 * MIN;
  s.adapter().scripts.push(toolCall('task_complete', { summary: '調べ終えました' }));
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.equal(s.app.tasks.get(task.id)!.status, 'done');
  const resumed = s.adapter().calls[2]!.messages.filter(m => m.role === 'user');
  assert.equal(resumed.length, 2, '同じタスクの会話に続けて依頼文を足す（前の経過が見える）');
});

test('急ぐ質問（question_add の blocking）で返事待ちになり、知らせは質問の 1 つだけ。長く待っても知らせ直さない', async t => {
  const s = await setup(t);
  const task = s.userTask('資料を作る');
  s.adapter().scripts.push(toolCall('question_add', { question: 'PDF と Markdown のどちらにしますか？', why: '形式で作り方が変わる', options: ['PDF', 'Markdown'], blocking: true }));
  assert.equal(await s.app.worker.tick(), 'ran');
  const waiting = s.app.tasks.get(task.id)!;
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.waiting_text, 'PDF と Markdown のどちらにしますか？');
  assert.deepEqual(s.app.notifications.list().map(n => n.kind), ['question_new']);
  assert.equal(await s.app.worker.tick(), 'idle', '返事が来るまで動かない');
  s.clock.now += 13 * HOUR;
  await s.app.worker.tick();
  assert.deepEqual(s.app.notifications.list().map(n => n.kind), ['question_new'], '知らせ直しは無い');
});

const work = () => toolCall('history_search', { query: 'zzqq-none' });

test('A-1 途中経過（task_checkpoint）を残すと、休まずにすぐ実行待ちに戻る', async t => {
  const s = await setup(t);
  const task = s.userTask('ビルドの確認');
  s.app.kv.setJson(`task-idle:${task.id}`, 2);
  s.adapter().scripts.push(work(), toolCall('task_checkpoint', { tried: 'ビルドした', result: '待ち', next_action: '結果を見る' }));
  assert.equal(await s.app.worker.tick(), 'ran');
  const rested = s.app.tasks.get(task.id)!;
  assert.equal(rested.status, 'ready');
  assert.equal(rested.next_action, '結果を見る');
  assert.equal(rested.run_at, s.clock.now, '休まない');
  assert.match(rested.body, /Tried: ビルドした/u);
  assert.equal(s.app.tasks.events(task.id).find(e => e.kind === 'requeued')?.content, 'Saved its progress, so it continues now in a new run');
  assert.equal(s.app.kv.get(`task-idle:${task.id}`), undefined, '道具を使った区切りは進展なしの数を消す');
  s.adapter().scripts.push(toolCall('task_complete', { summary: '成功' }));
  assert.equal(await s.app.worker.tick(), 'ran', '時間を進めずに次の回が動く');
  assert.equal(s.app.tasks.get(task.id)!.status, 'done');
  assert.match(taskPrompt(s.app.tasks.get(task.id)!, s.app.tasks.events(task.id), 'Asia/Tokyo'), /結果を見る/u);
});

test('A-2 古い呼び方（resume_after_minutes つき）の task_checkpoint は入力の誤りで断られ、終わり方は決まらない', async t => {
  const s = await setup(t);
  const task = s.userTask('古い呼び方');
  s.adapter().scripts.push(toolCall('task_checkpoint', { tried: 'a', result: 'b', next_action: 'c', resume_after_minutes: 30 }), reply('おしまい'));
  assert.equal(await s.app.worker.tick(), 'ran');
  const result = s.app.conversations.messages(s.app.tasks.get(task.id)!.conversation_id!).map(m => m.message).find(m => m.role === 'tool' && m.name === 'task_checkpoint');
  assert.equal(result?.role === 'tool' && result.isError, true, JSON.stringify(result));
  assert.equal(s.app.tasks.get(task.id)!.next_action, null, '区切りとしては保存しない');
  assert.equal(s.app.kv.getJson<number>(`task-idle:${task.id}`), 1, '返事だけの終わりとして数える');
});

test('A-3 道具を使わない task_checkpoint が 3 回続くと行き詰まり（failed + stuck の質問 + 知らせ）。間に道具を使った区切りが入れば数え直す', async t => {
  const s = await setup(t, c => { c.worker.maxRunsPerHour = 20; });
  const task = s.userTask('空回り');
  const idle = () => toolCall('task_checkpoint', { tried: 'a', result: 'b', next_action: 'c' });
  s.adapter().scripts.push(idle(), idle());
  await s.app.worker.tick(); await s.app.worker.tick();
  assert.equal(s.app.kv.getJson<number>(`task-idle:${task.id}`), 2);
  assert.equal(s.app.tasks.get(task.id)!.run_at, s.clock.now, '休まない');
  assert.equal(s.app.tasks.events(task.id).find(e => e.kind === 'requeued')?.content, 'The run ended without progress, so it continues now in a new run (it stops after 3 such runs in a row)');
  s.adapter().scripts.push(work(), idle());
  await s.app.worker.tick();
  assert.equal(s.app.kv.get(`task-idle:${task.id}`), undefined, '道具を使った区切りで数え直す');
  s.adapter().scripts.push(idle(), idle(), idle());
  for (let i = 0; i < 3; i++) assert.equal(await s.app.worker.tick(), 'ran', `${i + 1} 回目`);
  const stuck = s.app.tasks.get(task.id)!;
  assert.equal(stuck.status, 'failed');
  assert.match(stuck.result_summary ?? '', /3 runs in a row without progress/u);
  assert.equal(s.app.questions.list({ status: 'open', taskId: task.id }).filter(q => q.kind === 'stuck').length, 1);
  assert.ok(s.app.notifications.list().some(n => n.kind === 'task_failed'));
  assert.equal(await s.app.worker.tick(), 'idle', 'もう動かない');
});

test('仕事は結果で数える: 引数の誤りで動かなかった呼び出しだけの task_checkpoint は進展なしに数える（動いて誤りなく終わった呼び出しは数え直す）', async t => {
  const s = await setup(t, c => { c.worker.maxRunsPerHour = 20; });
  const task = s.userTask('引数を間違える');
  s.adapter().scripts.push(toolCall('history_search', { wrong: 1 }), toolCall('task_checkpoint', { tried: 'a', result: 'b', next_action: 'c' }));
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.equal(s.app.kv.getJson<number>(`task-idle:${task.id}`), 1, '動かなかった呼び出しは仕事でない');
  s.adapter().scripts.push(work(), toolCall('task_checkpoint', { tried: 'a', result: 'b', next_action: 'c' }));
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.equal(s.app.kv.get(`task-idle:${task.id}`), undefined, '動いた呼び出しは仕事');
});

test('A-3 道具を使わない区切り（100 往復）も進展なしに数え、3 回で行き詰まる', async t => {
  const s = await setup(t, c => { c.worker.maxRunsPerHour = 20; });
  const task = s.userTask('task の道具だけ');
  for (let i = 0; i < 3; i++) {
    s.adapter().scripts.push(...Array.from({ length: 100 }, () => toolCall('task_list', {})));
    assert.equal(await s.app.worker.tick(), 'ran', `${i + 1} 回目`);
  }
  assert.equal(s.app.tasks.get(task.id)!.status, 'failed');
  assert.equal(s.app.questions.list({ status: 'open', taskId: task.id }).filter(q => q.kind === 'stuck').length, 1);
});

test('A-7 定期実行のひな形の回は、今までどおり cron の時刻で作られる', async t => {
  const s = await setup(t);
  const template = s.userTask('朝のまとめ', { cron: '0 9 * * *', timezone: 'Asia/Tokyo' });
  assert.equal(await s.app.worker.tick(), 'idle', '時刻の前は作らない');
  s.clock.now = template.run_at!;
  s.adapter().scripts.push(work(), toolCall('task_checkpoint', { tried: 'a', result: 'b', next_action: 'c' }), toolCall('task_complete', { summary: 'まとめました', notify: false }));
  assert.equal(await s.app.worker.tick(), 'ran');
  const child = s.app.db.prepare('SELECT id FROM tasks WHERE parent_id = ?').get(template.id) as { id: string };
  assert.equal(s.app.tasks.get(child.id)!.run_at, s.clock.now, '回の区切りは休まない');
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.equal(s.app.tasks.get(child.id)!.status, 'done');
  assert.equal(await s.app.worker.tick(), 'idle');
  assert.equal(s.app.tasks.get(template.id)!.run_at, Date.parse('2026-11-06T00:00:00Z'), 'ひな形は自分の時刻表のまま（次回は翌日）');
});

test('失敗は時間をおいて再試行し、上限を超えたら失敗にして知らせる', async t => {
  const s = await setup(t);
  const task = s.userTask('壊れた仕事');
  const boom = () => fail(new ProviderError('provider_error', 'サーバーが落ちています', { retryable: false }));
  s.adapter().scripts.push(boom(), boom(), boom());
  assert.equal(await s.app.worker.tick(), 'ran');
  let now = s.app.tasks.get(task.id)!;
  assert.equal(now.attempts, 1); assert.equal(now.run_at, s.clock.now + MIN);
  s.clock.now += MIN;
  assert.equal(await s.app.worker.tick(), 'ran');
  now = s.app.tasks.get(task.id)!;
  assert.equal(now.attempts, 2); assert.equal(now.run_at, s.clock.now + 5 * MIN);
  s.clock.now += 5 * MIN;
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.equal(s.app.tasks.get(task.id)!.status, 'failed');
  assert.equal(s.app.notifications.list()[0]?.kind, 'task_failed');
});

test('build-wait P2: 提供元のクレジット切れで断られたタスクは試行に数えず 30 分待つ。理由の行は同じ文なら足さず、知らせは 1 回だけ', async t => {
  const s = await setup(t);
  const task = s.userTask('クレジットの切れた仕事');
  const credit = () => fail(classifyHttpFailure(400, 'Your credit balance is too low to access the Anthropic API.'));
  s.adapter().scripts.push(credit(), credit(), credit(), credit());
  for (let i = 0; i < 4; i++) {
    assert.equal(await s.app.worker.tick(), 'ran');
    const now = s.app.tasks.get(task.id)!;
    assert.deepEqual([now.status, now.attempts, now.run_at], ['ready', 0, s.clock.now + 30 * MIN], `${i + 1} 回目: 失敗にせず、試行も数えない`);
    s.clock.now += 30 * MIN;
  }
  const reasons = s.app.tasks.events(task.id).filter(e => e.kind === 'requeued').map(e => e.content);
  assert.deepEqual(reasons, ['The model provider refused because the account is out of credit (The provider account has run out of credit (HTTP 400). Check the account with the provider; the model is in Settings › Models). This does not use up a try; beat tries again in 30 min']);
  const alerts = s.app.notifications.list().filter(n => n.kind === 'health_alert' && n.title.includes('out of credit'));
  assert.equal(alerts.length, 1);
  assert.equal(s.app.notifications.list().some(n => /keeps failing/u.test(n.title)), false, 'モデルの不調の知らせは出さない');
  assert.equal(s.app.notifications.list().some(n => n.kind === 'task_failed'), false);
  assert.equal(s.app.worker.runsLastHour(), 0, 'クレジット切れで断られた実行は、1 時間の回数に数えない');
  const logged = s.app.db.prepare('SELECT error_kind, error_message FROM engine_runs ORDER BY started_at DESC LIMIT 1').get() as { error_kind: string; error_message: string };
  assert.equal(logged.error_kind, 'billing');
  assert.match(logged.error_message, /credit balance is too low/u, '相手の本文は実行ログに残る');
});

test('クレジット切れでも、道具を 1 回でも呼んだあとの実行は、試行にも 1 時間の回数にも数える（billing かつ tool_calls = 0 だけを外す）', async t => {
  const s = await setup(t);
  const task = s.userTask('途中で切れた仕事');
  s.adapter().scripts.push(work(), fail(classifyHttpFailure(400, 'Your credit balance is too low to access the Anthropic API.')));
  assert.equal(await s.app.worker.tick(), 'ran');
  const logged = s.app.db.prepare('SELECT error_kind, tool_calls FROM engine_runs ORDER BY started_at DESC LIMIT 1').get() as { error_kind: string; tool_calls: number };
  assert.deepEqual([logged.error_kind, logged.tool_calls > 0], ['billing', true]);
  assert.equal(s.app.tasks.get(task.id)!.attempts, 1, '試行に数える');
  assert.equal(s.app.worker.runsLastHour(), 1, '1 時間の回数に数える');
  const after = s.app.tasks.get(task.id)!;
  assert.deepEqual([after.status, after.run_at], ['ready', s.clock.now + MIN], '通常の再試行（1 分後）');
  assert.equal(s.app.notifications.list().filter(n => n.kind === 'health_alert' && n.title.includes('out of credit')).length, 1, '残高切れの知らせは出す');
});

test('A-4 道具で終え方を決めないまま 3 回続いたら、理由つきの failed にして質問票に stuck の行を足す（間は休まない。2 回目の指示にその旨の 1 行）', async t => {
  const s = await setup(t);
  const task = s.userTask('ふわっとした仕事');
  const repliedLine = 'The previous run ended with a reply only, without task_complete or task_checkpoint';
  for (let i = 0; i < 3; i++) s.adapter().scripts.push(reply(`考えました ${i}`));
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.equal(s.app.tasks.get(task.id)!.run_at, s.clock.now, '休まない');
  assert.doesNotMatch(JSON.stringify(s.adapter().calls[0]!.messages), new RegExp(repliedLine, 'u'), '1 回目の指示には無い');
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.equal(s.app.tasks.get(task.id)!.run_at, s.clock.now, '2 回目のあとも休まない');
  const second = s.adapter().calls[1]!.messages.filter(m => m.role === 'user').at(-1)!;
  assert.match(String(second.content), new RegExp(repliedLine, 'u'), '2 回目の指示に 1 行');
  assert.equal(await s.app.worker.tick(), 'ran');
  const stuck = s.app.tasks.get(task.id)!;
  assert.equal(stuck.status, 'failed');
  assert.match(stuck.result_summary ?? '', /3 runs in a row without progress/u);
  assert.equal(stuck.waiting_kind, null);
  assert.match(stuck.body, /考えました 0/u, '返事はメモとして残す');
  const [row] = s.app.questions.list({ status: 'open', taskId: task.id });
  assert.deepEqual([row?.kind, row?.blocking, row?.options, row?.chosen], ['stuck', false, ['Retry', 'Leave it'], 1]);
  assert.equal(s.app.kv.get(`task-idle:${task.id}`), undefined);
});

// ── 人のいない実行の 100 往復の区切り（M1 の持ち主の決定 B: 止めずに続け、3 回続いたら 1 回だけ知らせる） ──

const SPLIT_REASON = 'Reached 100 rounds of tool calls in one run, so it continues in a new run';
const splitRun = (s: Awaited<ReturnType<typeof setup>>) => s.adapter().scripts.push(...Array.from({ length: 100 }, () => work()));
const longNotes = (s: Awaited<ReturnType<typeof setup>>) => s.app.notifications.list().filter(n => n.kind === 'info');
const lastRun = (s: Awaited<ReturnType<typeof setup>>) => s.app.db.prepare("SELECT * FROM engine_runs WHERE kind = 'task' ORDER BY rowid DESC LIMIT 1").get() as { flags: string; iterations: number };

test('タスクの実行が 100 往復で区切られたら、すぐ実行待ちに戻す（進展なしとは数えない）', async t => {
  const s = await setup(t, c => { c.worker.maxRunsPerHour = 20; });
  const task = s.userTask('延々と調べるタスク');
  s.app.kv.setJson(`task-idle:${task.id}`, 2);
  splitRun(s);
  s.adapter().scripts.push(reply('届かない'));
  assert.equal(await s.app.worker.tick(), 'ran');
  const calls = s.adapter().calls;
  assert.equal(calls.length, 100, '101 回目の呼び出しは無い');
  assert.ok(calls.every(c => c.tools.length > 0), '道具を渡さないまとめの呼び出しは無い');
  const run = lastRun(s);
  assert.deepEqual(JSON.parse(run.flags), ['max_iterations']);
  assert.equal(run.iterations, 100);
  const after = s.app.tasks.get(task.id)!;
  assert.equal(after.status, 'ready');
  assert.ok(after.run_at !== null && after.run_at <= s.clock.now, `すぐ続ける（run_at ${after.run_at}）`);
  assert.equal(s.app.tasks.events(task.id).find(e => e.kind === 'requeued')?.content, SPLIT_REASON);
  assert.equal(s.app.kv.getJson<number>(`task-idle:${task.id}`), 2, '進展なしの数は増やしも消しもしない');
  assert.equal(s.app.kv.getJson<number>(`task-split:${task.id}`), 1);
  assert.deepEqual(s.events.filter(e => e.type === 'warning'), [], '人のいない実行にお知らせは出さない');
});

test('区切りが 10 回続いても止めず、題つきで 1 回だけ知らせる（11 回目も知らせない）', async t => {
  const s = await setup(t, c => { c.worker.maxRunsPerHour = 20; });
  const task = s.userTask('終わらない調べもの');
  // 前に 7 回続いていた形から始める（100 往復の実行を 10 回動かさずに、10 回目で知らせることを見る）
  s.app.kv.setJson(`task-split:${task.id}`, 7);
  for (let i = 1; i <= 4; i++) {
    // 4 回目は、同じ知らせを重ねない 24 時間を過ぎてから動かす（数がちょうど 3 のときだけ知らせることを、重ねない仕組みに頼らずに見る）
    if (i === 4) s.clock.now += 25 * HOUR;
    const before = s.adapter().calls.length;
    splitRun(s);
    assert.equal(await s.app.worker.tick(), 'ran', `${i} 回目`);
    const calls = s.adapter().calls.slice(before);
    assert.equal(calls.length, 100, `${i} 回目: 100 回の呼び出し`);
    assert.ok(calls.every(c => c.tools.length > 0), `${i} 回目: どの呼び出しにも道具を渡す`);
    assert.equal(s.app.tasks.get(task.id)!.status, 'ready', `${i} 回目: 返事待ちにしない`);
    const notes = longNotes(s);
    if (i < 3) assert.equal(notes.length, 0, `${i} 回目: まだ知らせない`);
    else {
      assert.equal(notes.length, 1, `${i} 回目: 知らせはちょうど 1 つ`);
      assert.equal(notes[0]!.title, 'Taking a long time: 終わらない調べもの');
      assert.equal(notes[0]!.body, '"終わらない調べもの" has run 10 times in a row without finishing (each run ended at a checkpoint or was split). It keeps going; cancel it if it is stuck');
      assert.equal(notes[0]!.link, `#/tasks/${task.id}`);
    }
  }
  assert.equal(s.app.kv.getJson<number>(`task-split:${task.id}`), 11);
});

test('R3 仕事をした task_checkpoint も区切りと同じに続けて数え、区切りと混ざっても 10 回目に 1 回だけ知らせる（止めない）', async t => {
  const s = await setup(t, c => { c.worker.maxRunsPerHour = 30; });
  const task = s.userTask('区切りながら進む');
  const saved = () => s.adapter().scripts.push(work(), toolCall('task_checkpoint', { tried: 'a', result: 'b', next_action: 'c' }));
  for (let i = 1; i <= 9; i++) {
    if (i === 5) splitRun(s); else saved();
    assert.equal(await s.app.worker.tick(), 'ran', `${i} 回目`);
  }
  assert.equal(s.app.kv.getJson<number>(`task-split:${task.id}`), 9);
  assert.equal(longNotes(s).length, 0, '9 回目まではまだ知らせない（健康な Build は区切りを重ねる）');
  saved();
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.equal(s.app.tasks.get(task.id)!.status, 'ready', '止めない');
  assert.equal(longNotes(s).length, 1, '10 回目に知らせる');
  assert.equal(longNotes(s)[0]!.title, 'Taking a long time: 区切りながら進む');
  s.clock.now += 25 * HOUR;
  saved();
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.equal(longNotes(s).length, 1, '11 回目は知らせない');
  assert.equal(s.app.kv.get(`task-idle:${task.id}`), undefined, '仕事をした区切りは進展なしに数えない');
});

// 子に仕事を任せて区切る親: 親の回は task_ の道具だけでも、子が仕事をすれば親の進展なしの数は消える（conductor ruling round 2）
const delegateCycle = (s: Awaited<ReturnType<typeof setup>>, i: number, childWorks: boolean) => s.adapter().scripts.push(
  toolCall('task_create', { title: `部分 ${i}` }), toolCall('task_checkpoint', { tried: 'a', result: 'b', next_action: 'c' }),
  ...(childWorks ? [work()] : []), toolCall('task_complete', { summary: `部分 ${i} 済み`, notify: false }),
);

test('子に仕事を任せて区切る親は、子が仕事をしている限り、仕事の道具を使わない task_checkpoint が続いても止まらない', async t => {
  const s = await setup(t, c => { c.worker.maxRunsPerHour = 1; });
  const parent = s.userTask('Build: 任せる', { acceptanceItems: ['A-1'] });
  for (let i = 0; i < 4; i++) {
    delegateCycle(s, i, true);
    assert.equal(await s.app.worker.tick(), 'ran', `${i + 1} 回目の親`);
    assert.equal(s.app.kv.getJson<number>(`task-idle:${parent.id}`), 1, `${i + 1} 回目: 親の回は進展なしに 1 回数える`);
    assert.equal(await s.app.worker.tick(), 'ran', `${i + 1} 回目の子`);
    assert.equal(s.app.kv.get(`task-idle:${parent.id}`), undefined, `${i + 1} 回目: 子の仕事で親の数が消える`);
    assert.equal(s.app.tasks.get(parent.id)!.status, 'ready', `${i + 1} 回目: 止めない`);
  }
  assert.equal(s.app.questions.list({ status: 'open', taskId: parent.id }).filter(q => q.kind === 'stuck').length, 0);
});

test('すぐ終わる何もしない子を作って区切るだけの親（上限 1 の Build）は、3 回で止まる（回りっぱなしにならない）', async t => {
  const s = await setup(t, c => { c.worker.maxRunsPerHour = 1; });
  const parent = s.userTask('Build: 空回り', { acceptanceItems: ['A-1'] });
  let runs = 0;
  for (let i = 0; i < 6 && s.app.tasks.get(parent.id)!.status !== 'failed'; i++) {
    delegateCycle(s, i, false);
    if (await s.app.worker.tick() === 'ran') runs++;
    if (await s.app.worker.tick() === 'ran') runs++;
  }
  assert.equal(s.app.tasks.get(parent.id)!.status, 'failed', `止まる（${runs} 回動いた）`);
  assert.ok(runs <= 6, `親 3 回・子 2 回のあたりで止まる: ${runs}`);
  assert.equal(s.app.questions.list({ status: 'open', taskId: parent.id }).filter(q => q.kind === 'stuck').length, 1);
});

// 子を作って task_complete で子を待つ（yield）親（conductor ruling round 3）
const yieldCycle = (s: Awaited<ReturnType<typeof setup>>, i: number, childWorks: boolean) => s.adapter().scripts.push(
  toolCall('task_create', { title: `部分 ${i}` }), toolCall('task_complete', { summary: `部分 ${i} を待つ`, notify: false }),
  ...(childWorks ? [work()] : []), toolCall('task_complete', { summary: `部分 ${i} 済み`, notify: false }),
);
const ranTicks = async (s: Awaited<ReturnType<typeof setup>>, n: number) => { let ran = 0; for (let i = 0; i < n; i++) if (await s.app.worker.tick() === 'ran') ran++; return ran; };

test('すぐ終わる何もしない子を作って task_complete で待つだけの親（上限 1 の Build）は、3 回で止まる', async t => {
  const s = await setup(t, c => { c.worker.maxRunsPerHour = 1; });
  const parent = s.userTask('Build: 待つだけ', { acceptanceItems: ['A-1'] });
  for (let i = 0; i < 6 && s.app.tasks.get(parent.id)!.status !== 'failed'; i++) {
    yieldCycle(s, i, false);
    await ranTicks(s, 2);
  }
  assert.equal(s.app.tasks.get(parent.id)!.status, 'failed', '止まる');
  assert.equal(s.app.questions.list({ status: 'open', taskId: parent.id }).filter(q => q.kind === 'stuck').length, 1);
});

test('子が仕事をする、task_complete で待つ親は止めず、親の 10 回目で 1 回だけ長く続いている知らせを出す', async t => {
  const s = await setup(t, c => { c.worker.maxRunsPerHour = 1; });
  const parent = s.userTask('Build: 任せて待つ', { acceptanceItems: ['A-1'] });
  for (let i = 1; i <= 11; i++) {
    yieldCycle(s, i, true);
    assert.equal(await ranTicks(s, 2), 2, `${i} 回目: 親と子が動く`);
    assert.equal(s.app.tasks.get(parent.id)!.status, 'ready', `${i} 回目: 止めない`);
    assert.equal(longNotes(s).length, i < 10 ? 0 : 1, `${i} 回目の知らせの数`);
  }
});

test('孫が仕事をすれば、子を待つ根と子の両方の進展なしの数が消え、根は止まらない（spawned_by の先祖すべて）', async t => {
  const s = await setup(t, c => { c.worker.maxRunsPerHour = 1; });
  const root = s.userTask('Build: 3 段', { acceptanceItems: ['A-1'] });
  for (let i = 0; i < 4; i++) {
    s.adapter().scripts.push(
      toolCall('task_create', { title: `子 ${i}` }), toolCall('task_complete', { summary: '子を待つ', notify: false }),
      toolCall('task_create', { title: `孫 ${i}` }), toolCall('task_complete', { summary: '孫を待つ', notify: false }),
      work(), toolCall('task_complete', { summary: '孫 済み', notify: false }),
      toolCall('task_complete', { summary: '子 済み', notify: false }),
    );
    assert.equal(await ranTicks(s, 4), 4, `${i + 1} 回目: 根・子・孫・子が動く`);
    assert.equal(s.app.tasks.get(root.id)!.status, 'ready', `${i + 1} 回目: 根は止まらない`);
    assert.equal(s.app.kv.get(`task-idle:${root.id}`), undefined, `${i + 1} 回目: 孫の仕事で根の数も消える`);
  }
});

test('保険: 1 時間の上限で止まった Build の仲間も、持ち主の Run now（今すぐ実行）なら動く。作った子は上限待ち', async t => {
  const s = await setup(t, c => { c.worker.maxRunsPerHour = 1; });
  const root = s.userTask('Build: 押して動かす', { acceptanceItems: ['A-1'] });
  for (let i = 0; i < 60; i++) s.app.tasks.event(root.id, 'run', 'worker', null, `old-${i}`);
  assert.equal(s.app.worker.waitReason(s.app.tasks.get(root.id)!)?.kind, 'budget', '前提: 仲間は 60 回で止まっている');
  s.app.worker.requestRun(root.id);
  assert.equal(s.app.worker.waitReason(s.app.tasks.get(root.id)!), null, 'Run now したものは待たない');
  s.adapter().scripts.push(toolCall('task_create', { title: '部分' }), toolCall('task_complete', { summary: '待つ', notify: false }));
  assert.equal(await s.app.worker.tick(), 'ran');
  const child = s.app.db.prepare('SELECT * FROM tasks WHERE spawned_by = ?').get(root.id) as unknown as Parameters<typeof s.app.worker.waitReason>[0];
  assert.equal(s.app.worker.waitReason(child)?.kind, 'budget', '作った子は上限を待つ');
});

test('保険: Build の仲間は、進展なしの数に掛からない回り方でも、1 時間に 60 回動いたら止まって 1 回知らせ、枠が空けばまた動く', async t => {
  const s = await setup(t, c => { c.worker.maxRunsPerHour = 1; });
  const parent = s.userTask('Build: 回り続ける', { acceptanceItems: ['A-1'] });
  let ran = 0;
  for (let i = 0; i < 40; i++) {
    yieldCycle(s, i, true);
    const n = await ranTicks(s, 2);
    ran += n;
    if (n < 2) break;
  }
  assert.equal(ran, 60, '仲間の回数は 60 で止まる');
  assert.equal(s.app.tasks.get(parent.id)!.status, 'ready', '失敗にはしない（待つだけ）');
  assert.equal(await ranTicks(s, 3), 0, 'それ以上は動かない');
  const capped = s.app.notifications.list(100).filter(n => n.title.startsWith('Paused for a while'));
  assert.equal(capped.length, 1, '知らせは 1 回');
  assert.equal(capped[0]!.title, 'Paused for a while: Build: 回り続ける ran too many times this hour');
  assert.equal(s.app.worker.status().waiting[parent.id]?.kind, 'budget', '画面には上限待ちと出る');
  s.adapter().scripts.length = 0;
  s.clock.now += HOUR + MIN;
  yieldCycle(s, 99, true);
  assert.ok(await ranTicks(s, 2) >= 1, '1 時間の枠が空けばまた動く');
});

test('区切りでない終わり・持ち主の操作（run-now・PATCH・answer・取り消し・取り消しを戻す・完了）で、続けての区切りの数は 0 に戻る', async t => {
  const s = await setup(t, c => { c.worker.maxRunsPerHour = 50; });
  const request = await serve(t, s);
  const task = s.userTask('長い作業');
  const splitKey = `task-split:${task.id}`;
  for (let i = 0; i < 2; i++) { splitRun(s); await s.app.worker.tick(); }
  assert.equal(s.app.kv.getJson<number>(splitKey), 2);
  s.adapter().scripts.push(reply('考え中'));
  await s.app.worker.tick();
  assert.equal(s.app.kv.get(splitKey), undefined, '区切りでない終わり（返事だけ）は数を消す');
  s.clock.now += MIN;
  for (let i = 0; i < 2; i++) { splitRun(s); await s.app.worker.tick(); }
  assert.equal(s.app.tasks.get(task.id)!.status, 'ready');
  assert.equal(s.app.kv.getJson<number>(splitKey), 2, '数え直した');
  assert.equal(longNotes(s).length, 0, '続けて 3 回になっていないので知らせない');

  assert.equal((await request(`/api/tasks/${task.id}/run-now`, {})).status, 202);
  assert.equal(s.app.kv.get(splitKey), undefined, 'run-now で消える');
  s.app.kv.setJson(splitKey, 2);
  assert.equal((await request(`/api/tasks/${task.id}`, { priority: 1 }, 'PATCH')).status, 200);
  assert.equal(s.app.kv.get(splitKey), undefined, 'PATCH で消える');
  s.app.kv.setJson(splitKey, 2);
  s.app.questions.add({ taskId: task.id, question: 'どうする？', options: ['a', 'b'], blocking: true });
  s.app.tasks.setWaiting(task.id, 'question', 'どうする？');
  assert.equal((await request(`/api/tasks/${task.id}/answer`, { text: '続けて' })).status, 200);
  assert.equal(s.app.kv.get(splitKey), undefined, 'answer で消える');

  s.app.kv.setJson(splitKey, 2);
  assert.equal((await request(`/api/tasks/${task.id}/cancel`, {})).status, 200);
  assert.equal(s.app.kv.get(splitKey), undefined, '取り消しで消える');
  s.app.kv.setJson(splitKey, 2);
  assert.equal((await request(`/api/tasks/${task.id}/uncancel`, {})).status, 200);
  assert.equal(s.app.kv.get(splitKey), undefined, '取り消しを戻すと消える');
  s.app.kv.setJson(splitKey, 2);
  assert.equal((await request(`/api/tasks/${task.id}/done`, {})).status, 200);
  assert.equal(s.app.kv.get(splitKey), undefined, '完了にすると消える');
});

test('区切りと返事だけの終わりが交互に続くタスクは、今までどおり進展なし 3 回で質問票に届く（長く続いているの知らせは出ない）', async t => {
  const s = await setup(t, c => { c.worker.maxRunsPerHour = 50; });
  const task = s.userTask('行ったり来たり');
  for (let i = 0; i < 3; i++) {
    splitRun(s);
    assert.equal(await s.app.worker.tick(), 'ran', `${i + 1} 回目の区切り`);
    assert.equal(s.app.tasks.get(task.id)!.status, 'ready');
    s.adapter().scripts.push(reply(`考えました ${i}`));
    assert.equal(await s.app.worker.tick(), 'ran', `${i + 1} 回目の返事だけの終わり`);
    if (i < 2) {
      assert.equal(s.app.kv.getJson<number>(`task-idle:${task.id}`), i + 1, '進展なしの数は区切りをまたいで続く');
      s.clock.now = s.app.tasks.get(task.id)!.run_at!;
    }
  }
  const stuck = s.app.tasks.get(task.id)!;
  assert.equal(stuck.status, 'failed');
  assert.equal(s.app.questions.list({ status: 'open', taskId: task.id }).filter(q => q.kind === 'stuck').length, 1, '質問票の行');
  assert.equal(s.app.notifications.list().filter(n => n.kind === 'task_waiting').length, 0);
  assert.equal(longNotes(s).length, 0);
});

test('実行中にタスクが終わった（API を通らずに取り消された）ときも、続けての区切りの数を残さない', async t => {
  const s = await setup(t, c => { c.worker.maxRunsPerHour = 50; });
  const task = s.userTask('途中で取り消す');
  for (let i = 0; i < 2; i++) { splitRun(s); await s.app.worker.tick(); }
  s.adapter().scripts.push(hang());
  const ticking = s.app.worker.tick();
  await waitFor(() => s.app.tasks.get(task.id)?.status === 'running' && s.adapter().calls.length === 201, '実行が始まる');
  s.app.tasks.finish(task.id, 'cancelled', '取り消した', 'user');
  s.app.worker.stopTask(task.id);
  await ticking;
  assert.equal(s.app.tasks.get(task.id)!.status, 'cancelled');
  assert.equal(s.app.kv.get(`task-split:${task.id}`), undefined);
});

test('区切りのあいだに会話の割り込みで止められても、続けての区切りの数は消えず、10 回目で知らせる', async t => {
  const s = await setup(t, c => { c.worker.maxRunsPerHour = 50; });
  const task = s.userTask('長い調べもの');
  for (let i = 0; i < 2; i++) { splitRun(s); await s.app.worker.tick(); }
  assert.equal(s.app.kv.getJson<number>(`task-split:${task.id}`), 2);
  // 10 回目の手前まで進めた形にする（100 往復の実行を 9 回動かさない）
  s.app.kv.setJson(`task-split:${task.id}`, 9);
  s.adapter().scripts.push(hang());
  const ticking = s.app.worker.tick();
  await waitFor(() => s.app.tasks.get(task.id)?.status === 'running' && s.adapter().calls.length === 201, '割り込まれる実行が始まる');
  s.adapter().scripts.push(reply('こんにちは'));
  const sent = s.app.engine.send('c1', 'hi');
  assert.ok(sent.ok);
  await s.app.engine.wait(sent.runId);
  await ticking;
  assert.equal(s.app.tasks.events(task.id).find(e => e.kind === 'requeued')?.content, 'Paused to give priority to the conversation with the user (it will resume from where it left off)', '前提: 割り込みで止められた');
  assert.equal(s.app.kv.getJson<number>(`task-split:${task.id}`), 9, '割り込みは消しも増やしもしない');
  s.clock.now = s.app.tasks.get(task.id)!.run_at!;
  splitRun(s);
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.equal(s.app.kv.getJson<number>(`task-split:${task.id}`), 10);
  assert.equal(longNotes(s).length, 1, '割り込みをまたいで 10 回目に知らせる');
});

test('使えるモデルが無ければ実行せず、待ってから試す', async t => {
  const s = await setup(t);
  const task = s.userTask('仕事');
  s.adapter().probeResult = { status: 'unreachable', message: 'つながりません' };
  await s.app.status.probeAll(s.app.config());
  assert.equal(await s.app.worker.tick(), 'no_model');
  assert.equal(s.app.tasks.get(task.id)!.status, 'ready');
  assert.equal(s.app.notifications.list()[0]?.kind, 'health_alert');
  assert.equal(s.adapter().calls.length, 0);
});

test('強制終了で running のまま残ったタスクは、起動時に ready に戻る', async t => {
  const s = await setup(t);
  const task = s.userTask('途中の仕事');
  const conv = s.app.conversations.create({ kind: 'task' });
  assert.ok(s.app.tasks.claim(task.id, 30 * MIN, conv.id));
  s.app.worker.start(); // リースが残っていても、前のプロセスの実行は続いていない
  s.app.worker.stop();
  assert.equal(s.app.tasks.get(task.id)!.status, 'ready');
  assert.ok(s.app.tasks.events(task.id).some(e => e.kind === 'requeued'));
});

test('実行中に画面から取り消したら、その状態を尊重する', async t => {
  const s = await setup(t);
  const task = s.userTask('取り消される仕事');
  s.adapter().scripts.push(hang());
  const ticking = s.app.worker.tick();
  await waitFor(() => s.adapter().calls.length === 1, '実行が始まる');
  s.app.tasks.finish(task.id, 'cancelled', '取り消し', 'user');
  assert.ok(s.app.worker.stopTask(task.id));
  await ticking;
  assert.equal(s.app.tasks.get(task.id)!.status, 'cancelled');
});

test('画面の「止める」で止めたタスクは、20 秒ほど休んで実行待ちに戻る（取り消しではない）', async t => {
  const s = await setup(t);
  const task = s.userTask('止められる仕事');
  s.adapter().scripts.push(hang());
  const ticking = s.app.worker.tick();
  await waitFor(() => s.adapter().calls.length === 1, '実行が始まる');
  const stoppedAt = s.clock.now;
  assert.ok(s.app.engine.stop(s.app.worker.status().running!.runId));
  assert.equal(await ticking, 'ran');
  const after = s.app.tasks.get(task.id)!;
  assert.equal(after.status, 'ready');
  assert.equal(after.run_at, stoppedAt + 20_000);
  assert.equal(after.attempts, 0, '失敗として数えない');
  const requeued = s.app.tasks.events(task.id).find(e => e.kind === 'requeued');
  assert.match(requeued?.content ?? '', /It was stopped/u);
  assert.doesNotMatch(requeued?.content ?? '', /\bhours?\b/u);
  assert.equal(await s.app.worker.tick(), 'idle', '20 秒たつまでは動かない');
  s.adapter().scripts.push(toolCall('task_complete', { summary: '終わりました', notify: false }));
  s.clock.now = stoppedAt + 20_000;
  assert.equal(await s.app.worker.tick(), 'ran', '20 秒たてば動き出す');
  assert.equal(s.app.tasks.get(task.id)!.status, 'done');
});

// ── 道具・通知・画面 ──

test('会話の中で task_create を呼ぶと、メモ帳にタスクが増える（自発のものは提案）', async t => {
  const s = await setup(t);
  s.adapter().scripts.push(
    toolCall('task_create', { title: '請求書をまとめる', requested_by_user: true, priority: 1 }),
    toolCall('task_create', { title: '気になった論文を読む' }),
    reply('メモしました'),
  );
  const outcome = s.app.engine.send('c1', '請求書をまとめておいて');
  assert.ok(outcome.ok);
  assert.ok((await s.app.engine.wait(outcome.runId))?.ok);
  const tasks = s.app.tasks.list();
  assert.deepEqual(tasks.map(t => [t.title, t.origin, t.status]), [['請求書をまとめる', 'user', 'ready'], ['気になった論文を読む', 'self', 'inbox']]);
  assert.ok(s.events.some(e => e.type === 'task.changed'));
  assert.ok(!s.adapter().calls[0]!.tools.some(t => t.name === 'task_complete'), '終え方の道具は会話では渡さない');
});

test('会話で作ったタスクは、作った会話の ID で探す（経過の文に会話の ID が入っていても、別の言語の文でも、作った会話でなければ見つけない）', async t => {
  const s = await setup(t);
  s.adapter().scripts.push(toolCall('task_create', { title: '洗濯', requested_by_user: true }), reply('作りました'));
  const outcome = s.app.engine.send('conv-a', '洗濯をタスクにして');
  assert.ok(outcome.ok);
  await s.app.engine.wait(outcome.runId);
  const mine = s.app.tasks.list().find(task => task.title === '洗濯')!;
  assert.equal(mine.created_in_conversation, 'conv-a');
  const text = s.app.tasks.create({ title: '経過の文に会話の ID がある', origin: 'user', actor: 'user' });
  s.app.tasks.event(text.id, 'context', 'beat', 'この会話（conv-a）で作りました / Created in conv-a');
  const manual = s.app.tasks.create({ title: '画面から作った', origin: 'user', actor: 'user' });
  assert.equal(manual.created_in_conversation, null);
});

test('通知は同じ dedupKey なら 24 時間出さない', async t => {
  const s = await setup(t);
  assert.ok(s.app.notifications.notify({ kind: 'info', title: 'A', dedupKey: 'k' }));
  assert.equal(s.app.notifications.notify({ kind: 'info', title: 'A', dedupKey: 'k' }), undefined);
  s.clock.now += DEDUP_MS + 1;
  assert.ok(s.app.notifications.notify({ kind: 'info', title: 'A', dedupKey: 'k' }));
  assert.equal(s.app.notifications.unread(), 2);
  s.app.notifications.markRead();
  assert.equal(s.app.notifications.unread(), 0);
  assert.ok(s.events.some(e => e.type === 'notification'));
});

test('API: タスク・ワーカー・通知・プロフィール', async t => {
  const s = await setup(t);
  const web = createWebServer(s.app);
  await new Promise<void>(resolve => web.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(web.server.address() as AddressInfo).port}`;
  web.setOrigins([origin]);
  t.after(() => { web.server.closeAllConnections(); web.server.close(); });
  const api = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
    const res = await fetch(`${origin}${path}`, { method, headers: { Origin: origin, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() as any };
  };

  const created = await api('/api/tasks', { title: '週報', repeat: { freq: 'weekly', values: { day: '金', time: '17:00' } } });
  assert.equal(created.status, 201);
  assert.equal(created.body.task.status, 'scheduled');
  assert.equal(created.body.task.cron_text, 'Every Friday at 17:00');
  assert.equal((await api('/api/tasks', { title: '変な予定', repeat: { freq: 'weekly', values: { day: 'X' } } })).status, 400);

  const plain = await api('/api/tasks', { title: '本を返す', priority: 1, when: '2026-11-06T09:00:00+09:00' });
  assert.equal(plain.body.task.run_at, Date.parse('2026-11-06T00:00:00Z'));
  const id = plain.body.task.id as string;
  assert.equal((await api(`/api/tasks/${id}`, { nextAction: '図書館へ', when: null }, 'PATCH')).body.task.next_action, '図書館へ');
  const list = await api('/api/tasks');
  assert.equal(list.body.active.length, 2);
  assert.equal((await api(`/api/tasks/${id}/answer`, { text: 'はい' })).status, 409, '返事待ちではない');

  // 返事待ち → 回答 → 再開
  s.adapter().scripts.push(toolCall('question_add', { question: 'いつ行く？', why: 'w', options: ['朝', '夜'], blocking: true }));
  await s.app.worker.tick();
  assert.equal((await api(`/api/tasks/${id}`)).body.task.status, 'waiting');
  const answered = await api(`/api/tasks/${id}/answer`, { text: '明日の朝' });
  assert.equal(answered.body.task.status, 'ready');
  s.adapter().scripts.push(toolCall('task_complete', { summary: '返しました' }));
  assert.equal(await s.app.worker.tick(), 'ran');
  const detail = await api(`/api/tasks/${id}`);
  assert.equal(detail.body.task.status, 'done');
  assert.ok(detail.body.events.some((e: any) => e.kind === 'answer' && /明日の朝/u.test(e.content)));
  assert.match(JSON.stringify(s.adapter().calls.at(-1)!.messages), /明日の朝/u, '回答は次の依頼文に入る');

  // 予定の「今すぐ実行」は、実行用のタスクを作る
  const now = await api(`/api/tasks/${created.body.task.id}/run-now`, {});
  assert.equal(now.status, 202);
  assert.equal(now.body.task.origin, 'schedule');
  assert.equal((await api(`/api/tasks/${now.body.task.id}/cancel`, {})).body.task.status, 'cancelled');
  assert.equal((await api(`/api/tasks/${now.body.task.id}/cancel`, {})).status, 409);

  const worker = await api('/api/worker', { paused: true });
  assert.equal(worker.body.paused, true);
  assert.equal('autonomy' in (await api('/api/worker', { autonomy: true })).body, false, '7-4: 自分から動くの切り替えはもう無い');
  assert.equal('autonomy' in s.app.config().worker, false);

  const notes = await api('/api/notifications');
  assert.ok(notes.body.unread >= 1);
  assert.equal((await api('/api/notifications/read', {})).body.unread, 0);

  const profile = await api('/api/profile', { shape: 'droplet', color: '#112233', motion: 'sway', name: 'クライヴ' }, 'PATCH');
  assert.equal(profile.status, 200);
  assert.deepEqual([profile.body.name, profile.body.shape, profile.body.color, profile.body.motion], ['クライヴ', 'droplet', '#112233', 'sway']);
  assert.equal((await api('/api/profile', { shape: 'dragon' }, 'PATCH')).status, 400);
  assert.equal((await api('/api/profile', { color: 'red' }, 'PATCH')).status, 400);
  assert.equal(s.app.config().profile.shape, 'droplet');
});

test('API: 完了の条件を PATCH で直せる。空文字と null で「未設定」に戻り、501 文字は断る', async t => {
  const s = await setup(t);
  const api = await serve(t, s);
  const id = s.userTask('本を返す', { doneCriteria: '返却の印をもらう' }).id;
  assert.equal((await api(`/api/tasks/${id}`)).body.task.done_criteria, '返却の印をもらう');

  const set = await api(`/api/tasks/${id}`, { doneCriteria: '  図書館の窓口で返却済みの印をもらった  ' }, 'PATCH');
  assert.equal(set.status, 200);
  assert.equal(set.body.task.done_criteria, '図書館の窓口で返却済みの印をもらった', '前後の空白は落とす');
  assert.equal(s.app.tasks.get(id)!.done_criteria, '図書館の窓口で返却済みの印をもらった');
  assert.equal(s.app.tasks.events(id)[0]!.kind, 'edited', '経過に「編集した」が残る');
  assert.equal(set.body.task.title, '本を返す', 'ほかの項目は触らない');

  const longest = 'あ'.repeat(500);
  assert.equal((await api(`/api/tasks/${id}`, { doneCriteria: longest }, 'PATCH')).body.task.done_criteria, longest, '500 文字までは通る');
  const tooLong = await api(`/api/tasks/${id}`, { doneCriteria: 'あ'.repeat(501) }, 'PATCH');
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.body.field, 'doneCriteria');
  assert.equal(tooLong.body.code, 'http.too_long');
  assert.equal(s.app.tasks.get(id)!.done_criteria, longest, '断ったら今の値のまま');
  assert.equal((await api(`/api/tasks/${id}`, { doneCriteria: 5 }, 'PATCH')).status, 400, '文字列と null 以外は断る');

  assert.equal((await api(`/api/tasks/${id}`, { doneCriteria: '   ' }, 'PATCH')).body.task.done_criteria, null, '空白だけは未設定に戻す');
  await api(`/api/tasks/${id}`, { doneCriteria: 'また決めた' }, 'PATCH');
  assert.equal((await api(`/api/tasks/${id}`, { doneCriteria: null }, 'PATCH')).body.task.done_criteria, null, 'null でも未設定に戻す');
  assert.equal(s.app.tasks.get(id)!.done_criteria, null);

  await api(`/api/tasks/${id}`, { doneCriteria: '残す' }, 'PATCH');
  assert.equal((await api(`/api/tasks/${id}`, { nextAction: '図書館へ' }, 'PATCH')).body.task.done_criteria, '残す', '送らなければ変えない');
});

// ── 取り消しを元に戻す（A11） ──

function cancel(s: Awaited<ReturnType<typeof setup>>, id: string, actor = 'user') {
  return s.app.tasks.finish(id, 'cancelled', '取り消しました', actor);
}

test('取り消しを戻すと、取り消す前の状態に返る（提案・実行待ち・返事待ち）。実行中だったものはすぐ選ばれる実行待ちに戻る', async t => {
  const s = await setup(t);
  const events = (id: string) => s.app.tasks.events(id);

  const proposal = s.app.tasks.create({ title: '提案', origin: 'self', actor: 'beat', propose: true });
  assert.equal(cancel(s, proposal.id).cancelled_from, 'inbox', '取り消す前の状態を覚える');
  const backProposal = s.app.tasks.uncancel(proposal.id, 'user');
  assert.deepEqual([backProposal.status, backProposal.cancelled_from, backProposal.completed_at, backProposal.result_summary], ['inbox', null, null, null], '承認なしでは動かない提案のまま');
  assert.deepEqual([events(proposal.id)[0]!.kind, events(proposal.id)[0]!.actor], ['uncancelled', 'user']);

  const later = s.clock.now + 3 * HOUR;
  const ready = s.userTask('夕方の用事', { runAt: later });
  cancel(s, ready.id);
  const backReady = s.app.tasks.uncancel(ready.id, 'user');
  assert.deepEqual([backReady.status, backReady.run_at], ['ready', later], '日時はそのまま');

  const running = s.userTask('実行中だったもの', { runAt: s.clock.now - HOUR });
  const conversation = s.app.conversations.create({ kind: 'task' }).id;
  assert.equal(s.app.tasks.claim(running.id, 60_000, conversation), true);
  assert.equal(cancel(s, running.id).cancelled_from, 'running');
  const backRunning = s.app.tasks.uncancel(running.id, 'user');
  assert.deepEqual([backRunning.status, backRunning.run_at, backRunning.lease_until, backRunning.attempts], ['ready', null, null, 0], '実行中だったものは、すぐ次に選ばれる');
  assert.equal(s.app.tasks.pickNext()?.id, running.id);

  const waiting = s.userTask('返事待ちだったもの');
  s.app.tasks.setWaiting(waiting.id, 'question', 'いつ行く？');
  cancel(s, waiting.id);
  assert.equal(s.app.tasks.get(waiting.id)!.waiting_text, 'いつ行く？', '取り消しでは質問の文を消さない');
  const backWaiting = s.app.tasks.uncancel(waiting.id, 'user');
  assert.deepEqual([backWaiting.status, backWaiting.waiting_kind, backWaiting.waiting_text], ['waiting', 'question', 'いつ行く？'], '質問を残したまま返事待ちに戻る');
});

test('取り消した繰り返しの予定を戻すと予定に戻り、過ぎた回は後からまとめて動かさず、次の回にする', async t => {
  const s = await setup(t);
  const template = s.userTask('朝のまとめ', { cron: '0 9 * * *', timezone: 'Asia/Tokyo' });
  const firstRun = template.run_at!;
  assert.equal(firstRun, Date.parse('2026-11-05T00:00:00Z'));
  assert.equal(cancel(s, template.id).cancelled_from, 'scheduled');
  const soon = s.app.tasks.uncancel(template.id, 'user');
  assert.deepEqual([soon.status, soon.run_at], ['scheduled', firstRun], '次の回がまだ先なら、そのまま');

  cancel(s, template.id);
  s.clock.now = Date.parse('2026-11-07T03:00:00Z');
  const late = s.app.tasks.uncancel(template.id, 'user');
  assert.equal(late.status, 'scheduled');
  assert.equal(late.run_at, Date.parse('2026-11-08T00:00:00Z'), '取り消していたあいだの回は飛ばして、次の回にする');
  assert.equal(s.app.tasks.spawnDueSchedules().length, 0, '戻した途端に実行が作られない');
});

test('戻せないとき: 取り消した状態でない・取り消す前の記録が無い・同じ予定の別の実行が動いている', async t => {
  const s = await setup(t);
  const plain = s.userTask('ふつう');
  assert.throws(() => s.app.tasks.uncancel(plain.id, 'user'), (e: any) => e.code === 'error.not_cancelled');
  assert.throws(() => s.app.tasks.uncancel('missing', 'user'), (e: any) => e.code === 'error.not_found');

  cancel(s, plain.id);
  s.app.db.prepare('UPDATE tasks SET cancelled_from = NULL WHERE id = ?').run(plain.id);
  assert.throws(() => s.app.tasks.uncancel(plain.id, 'user'), (e: any) => e.code === 'error.no_cancel_record', '記録の無い古い取り消しは戻せない');
  assert.equal(s.app.tasks.get(plain.id)!.status, 'cancelled', '断ったら何も変えない');

  const done = s.userTask('終わったもの');
  s.app.tasks.finish(done.id, 'done', '済み', 'beat');
  assert.throws(() => s.app.tasks.uncancel(done.id, 'user'), (e: any) => e.code === 'error.not_cancelled', '完了は戻せない');

  const template = s.userTask('毎時の確認', { cron: '0 * * * *', timezone: 'UTC' });
  const first = s.app.tasks.spawnNow(template.id)!;
  cancel(s, first.id);
  const second = s.app.tasks.spawnNow(template.id)!;
  assert.ok(second, '取り消した前の実行は「動いている」に数えないので、次の実行が作れる');
  assert.throws(() => s.app.tasks.uncancel(first.id, 'user'), (e: any) => e.code === 'error.sibling_open', '別の実行が動いているあいだは戻せない（重ねて動かさない）');
  assert.equal(s.app.tasks.get(first.id)!.status, 'cancelled');
  cancel(s, second.id);
  assert.equal(s.app.tasks.uncancel(first.id, 'user').status, 'ready', '別の実行が片づけば戻せる');
});

test('取り消しの記録は、取り消した人が誰でも残る。二重に取り消しても、終わったものを取り消しても、記録を壊さない', async t => {
  const s = await setup(t);
  const byBeat = s.userTask('beat が取り消す');
  assert.equal(cancel(s, byBeat.id, 'beat').cancelled_from, 'ready', '道具からの取り消しも同じ finish を通る');
  assert.equal(cancel(s, byBeat.id, 'beat').cancelled_from, 'ready', '二重に取り消しても、前の記録を消さない');
  assert.equal(s.app.tasks.uncancel(byBeat.id, 'user').status, 'ready');

  const finished = s.userTask('終わっていたもの');
  s.app.tasks.finish(finished.id, 'done', '済み', 'beat');
  assert.equal(cancel(s, finished.id, 'beat').cancelled_from, null, '終わったものを取り消した場合は、戻す先が決められない');

  const failed = s.userTask('失敗するもの');
  const afterFail = s.app.tasks.finish(failed.id, 'failed', 'だめでした', 'worker');
  assert.equal(afterFail.cancelled_from, null);
});

test('取り消した好奇心のタスクを戻すと、まだ下ろしたままの興味は調べ中に戻る。別の操作で変わっていれば触らない', async t => {
  const s = await setup(t);
  const researchTask = (topic: string) => {
    const item = s.app.curiosity.add({ topic, source: 'user' });
    const task = s.app.tasks.create({ title: `調べる: ${topic}`, origin: 'curiosity', curiosityId: item.id, actor: 'user' });
    s.app.curiosity.update(item.id, { status: 'researching', taskId: task.id });
    return { item, task };
  };
  const a = researchTask('量子コンピュータ');
  cancel(s, a.task.id);
  assert.deepEqual([s.app.curiosity.get(a.item.id)!.status, s.app.curiosity.get(a.item.id)!.task_id], ['dropped', null], '取り消しで興味は下ろされる');
  s.app.tasks.uncancel(a.task.id, 'user');
  assert.deepEqual([s.app.curiosity.get(a.item.id)!.status, s.app.curiosity.get(a.item.id)!.task_id], ['researching', a.task.id]);

  const b = researchTask('海の色');
  cancel(s, b.task.id);
  s.app.curiosity.update(b.item.id, { status: 'open' });
  s.app.tasks.uncancel(b.task.id, 'user');
  assert.deepEqual([s.app.curiosity.get(b.item.id)!.status, s.app.curiosity.get(b.item.id)!.task_id], ['open', null], '持ち主が気になることを戻していたら、触らない');

  const c = researchTask('星の数');
  cancel(s, c.task.id);
  const other = s.app.tasks.create({ title: '別のタスク', origin: 'curiosity', curiosityId: c.item.id, actor: 'user' });
  s.app.curiosity.update(c.item.id, { status: 'researching', taskId: other.id });
  s.app.tasks.uncancel(c.task.id, 'user');
  assert.deepEqual([s.app.curiosity.get(c.item.id)!.status, s.app.curiosity.get(c.item.id)!.task_id], ['researching', other.id], '別のタスクが引き継いでいたら、奪わない');
});

test('戻す書き換えはまとめて 1 つ: 途中で失敗したらタスクも興味も経過も元のまま。通知（task.changed）は書き終えてから 1 回', async t => {
  const s = await setup(t);
  const item = s.app.curiosity.add({ topic: '雲の形', source: 'user' });
  const task = s.app.tasks.create({ title: '調べる', origin: 'curiosity', curiosityId: item.id, actor: 'user' });
  s.app.curiosity.update(item.id, { status: 'researching', taskId: task.id });
  cancel(s, task.id);
  const eventsBefore = s.app.tasks.events(task.id).length;

  const original = s.app.curiosity.onTaskRestored.bind(s.app.curiosity);
  s.app.curiosity.onTaskRestored = () => { throw new Error('興味の書き込みに失敗'); };
  assert.throws(() => s.app.tasks.uncancel(task.id, 'user'), /興味の書き込みに失敗/u);
  assert.deepEqual([s.app.tasks.get(task.id)!.status, s.app.tasks.events(task.id).length], ['cancelled', eventsBefore], '失敗したらタスクも経過も元のまま');
  s.app.curiosity.onTaskRestored = original;

  const changes: Array<{ status: string }> = [];
  s.app.bus.subscribe(e => { if (e.event.type === 'task.changed') changes.push({ status: e.event.task.status }); });
  s.app.tasks.uncancel(task.id, 'user');
  assert.deepEqual(changes, [{ status: 'ready' }], '知らせは 1 回で、書き終えた状態を伝える');
  assert.equal(s.app.curiosity.get(item.id)!.status, 'researching');
});

test('API: POST /api/tasks/:id/uncancel は戻したタスクを返し、戻せないときは 409 と理由のコード', async t => {
  const s = await setup(t);
  const api = await serve(t, s);
  const id = s.userTask('本を返す').id;
  const early = await api(`/api/tasks/${id}/uncancel`, {});
  assert.equal(early.status, 409);
  assert.equal(early.body.code, 'task.error.not_cancelled');
  assert.equal((await api(`/api/tasks/${id}/cancel`, {})).body.task.status, 'cancelled');
  const back = await api(`/api/tasks/${id}/uncancel`, {});
  assert.equal(back.status, 200);
  assert.equal(back.body.task.status, 'ready');
  const detail = await api(`/api/tasks/${id}`);
  assert.deepEqual(detail.body.events.slice(0, 2).map((e: any) => [e.kind, e.actor]), [['uncancelled', 'user'], ['cancelled', 'user']]);

  assert.equal((await api(`/api/tasks/${id}/cancel`, {})).status, 200, '戻したあとにまた取り消せる');
  s.app.db.prepare('UPDATE tasks SET cancelled_from = NULL WHERE id = ?').run(id);
  const old = await api(`/api/tasks/${id}/uncancel`, {});
  assert.equal(old.status, 409);
  assert.equal(old.body.code, 'task.error.no_cancel_record');
  assert.equal((await api('/api/tasks/nothing/uncancel', {})).status, 404);
});

test('取り消した繰り返しの予定の「もう一度」は、予定に戻したうえで今回の実行を 1 つ作ってワーカーに頼む。前の実行が残っていれば何も変えず 409', async t => {
  const s = await setup(t);
  const api = await serve(t, s);
  const template = s.userTask('朝のまとめ', { cron: '0 9 * * *', timezone: 'Asia/Tokyo' });
  assert.equal((await api(`/api/tasks/${template.id}/cancel`, {})).body.task.status, 'cancelled');

  const again = await api(`/api/tasks/${template.id}/run-now`, {});
  assert.equal(again.status, 202);
  assert.deepEqual([again.body.task.origin, again.body.task.status, again.body.task.parent_id], ['schedule', 'ready', template.id], '今回の実行が 1 つできる');
  const parent = s.app.tasks.get(template.id)!;
  assert.deepEqual([parent.status, parent.cron === '0 9 * * *', parent.run_at! > s.clock.now], ['scheduled', true, true], '親は予定に戻り、以後も予定どおり動く');
  s.adapter().scripts.push(toolCall('task_complete', { summary: 'まとめました', notify: false }));
  assert.equal(await s.app.worker.tick(), 'ran', 'ワーカーが今回の実行を動かす');
  assert.equal(s.app.tasks.get(again.body.task.id)!.status, 'done');
});

test('取り消した予定の「もう一度」: 前の実行がまだ動いていれば、予定を戻さずに 409', async t => {
  const s = await setup(t);
  const api = await serve(t, s);
  const template = s.userTask('毎時の確認', { cron: '0 * * * *', timezone: 'UTC' });
  const open = s.app.tasks.spawnNow(template.id)!;
  assert.equal((await api(`/api/tasks/${template.id}/cancel`, {})).body.task.status, 'cancelled');
  const refused = await api(`/api/tasks/${template.id}/run-now`, {});
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'task.error.previous_unfinished');
  assert.equal(s.app.tasks.get(template.id)!.status, 'cancelled', '断ったら予定も戻さない');
  assert.equal(s.app.tasks.get(open.id)!.status, 'ready');
});

test('実行中に取り消して戻しても、止めた実行の後始末は戻した状態を上書きしない', async t => {
  const s = await setup(t);
  const task = s.userTask('長い仕事');
  s.adapter().scripts.push(hang());
  const ticking = s.app.worker.tick();
  await waitFor(() => s.app.tasks.get(task.id)?.status === 'running', 'タスクが実行中になる');
  assert.equal(cancel(s, task.id).cancelled_from, 'running');
  s.app.tasks.uncancel(task.id, 'user');
  assert.equal(s.app.worker.stopTask(task.id), true, '止められた実行は、戻したあとに終わる');
  assert.equal(await ticking, 'ran');
  const after = s.app.tasks.get(task.id)!;
  assert.deepEqual([after.status, after.run_at, after.attempts], ['ready', null, 0], '後始末は、実行中でなくなったタスクに何もしない');
  s.adapter().scripts.push(toolCall('task_complete', { summary: '終わりました', notify: false }));
  assert.equal(await s.app.worker.tick(), 'ran', '戻したタスクは、そのまま次に動く');
  assert.equal(s.app.tasks.get(task.id)!.status, 'done');
});

test('「もう一度」で終わった一回きりのタスクを戻す動きは今までどおり（取り消しの記録は消える）', async t => {
  const s = await setup(t);
  const task = s.userTask('一回きり');
  cancel(s, task.id);
  const reopened = s.app.tasks.reopen(task.id, 'user');
  assert.deepEqual([reopened.status, reopened.run_at, reopened.attempts, reopened.cancelled_from], ['ready', null, 0, null]);
  const template = s.userTask('予定', { cron: '0 9 * * *', timezone: 'Asia/Tokyo' });
  cancel(s, template.id);
  const reopenedTemplate = s.app.tasks.reopen(template.id, 'user');
  assert.deepEqual([reopenedTemplate.status, reopenedTemplate.cron, reopenedTemplate.cancelled_from], ['scheduled', '0 9 * * *', null], '予定のひな形は、一回きりの実行待ちではなく予定に戻る');
  assert.ok(reopenedTemplate.run_at! > s.clock.now, '次の回が決まっている');
});

test('モデルが 0 個のあいだは、タスクも振り返りも選ばず、会話も通知も作らずに休む。モデルを足せば動く', async t => {
  const s = await setup(t, c => { c.memory.review = true; c.models = []; c.routing = { chat: [], background: [], retriesPerModel: 0, judgeMode: 'on' }; });
  const task = s.userTask('仕事');
  s.app.reviews.enqueue('manual', 'manual:1');
  const taskConversations = () => (s.app.db.prepare("SELECT COUNT(*) AS n FROM conversations WHERE kind = 'task'").get() as { n: number }).n;
  for (let i = 0; i < 3; i++) assert.equal(await s.app.worker.tick(), 'no_model');
  assert.equal(taskConversations(), 0, '振り返りやタスクの空の会話を、tick のたびに作らない');
  assert.equal(s.app.notifications.list().length, 0, '0 個は「まだ設定していない」で、不調の知らせは出さない');
  const waiting = s.app.tasks.get(task.id)!;
  assert.equal(waiting.status, 'ready');
  assert.equal(waiting.attempts, 0);
  assert.equal(s.app.reviews.pendingCount(), 1);
  assert.equal(s.app.runs.recent(10).length, 0);

  const next = s.app.config();
  next.models = [{ id: 'm', provider: 'fake', model: 'x', contextLength: 65536, maxOutputTokens: 1024, vision: false }];
  next.routing = { chat: ['m'], background: ['m'], retriesPerModel: 0, judgeMode: 'on' };
  await s.app.applyConfig(next);
  s.adapter().scripts.push(toolCall('task_complete', { summary: '済み', notify: false }));
  assert.equal(await s.app.worker.tick(), 'ran', 'モデルを足したら、待っていたタスクが動く');
  assert.equal(s.app.tasks.get(task.id)!.status, 'done');
});

test('切れた返事だけで終わったタスクは、メモに「切れた」と書く（普通の返事と区別する）', async t => {
  const s = await setup(t);
  const task = s.userTask('資料を作る');
  s.adapter().scripts.push(...Array.from({ length: 4 }, (): Script => async function* () {
    yield { type: 'text', delta: '資料の骨子は次のとおりです。第一に' };
    yield { type: 'done', stop: 'max_tokens' as StopReason };
  }));
  assert.equal(await s.app.worker.tick(), 'ran');
  const after = s.app.tasks.get(task.id)!;
  assert.match(after.body, /the reply was cut off by the output limit/u);
  assert.match(after.body, /資料の骨子は次のとおりです/u);
  assert.equal(after.status, 'ready', '進展なしの扱いは普通の返事と同じ');
});
// ── 取り消した Build を戻す・開き直すとき、同じ製品の別の Build が動いていれば断る（backlog T1） ──

test('取り消した Build を戻す・開き直すとき、同じ製品に別の開いた Build があれば error.build_open で断る。断ったら何も変えない', async t => {
  const s = await setup(t);
  const build = (title: string, projectId: string) => s.userTask(title, { acceptanceItems: ['A-1'], projectId });
  const old = build('Build: 古い', 'shop');
  cancel(s, old.id);
  const current = build('Build: 新しい', 'shop');
  for (const state of ['ready', 'running', 'waiting'] as const) {
    s.app.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(state, current.id);
    assert.throws(() => s.app.tasks.uncancel(old.id, 'user'), (e: any) => e.code === 'error.build_open', `${state} の Build があるあいだは戻せない`);
    assert.throws(() => s.app.tasks.reopen(old.id, 'user'), (e: any) => e.code === 'error.build_open', `${state} の Build があるあいだは開き直せない`);
  }
  const refused = s.app.tasks.get(old.id)!;
  assert.deepEqual([refused.status, refused.cancelled_from], ['cancelled', 'ready'], '断ったら何も変えない');
  assert.equal(s.app.tasks.events(old.id).some(e => e.kind === 'uncancelled' || e.kind === 'reopened'), false);

  cancel(s, current.id);
  assert.equal(s.app.tasks.uncancel(old.id, 'user').status, 'ready', '別の Build が片づけば戻せる');
  s.app.tasks.finish(old.id, 'failed', '失敗', 'worker');
  assert.equal(s.app.tasks.reopen(old.id, 'user').status, 'ready', '別の Build が無ければ、失敗した Build も開き直せる');
});

test('Build の戻し・開き直しの断りは、別の製品の Build・自分自身・持ち主の直し・Build でないタスクには出ない', async t => {
  const s = await setup(t);
  const build = (title: string, projectId: string) => s.userTask(title, { acceptanceItems: ['A-1'], projectId });
  const old = build('Build: 古い', 'shop');
  cancel(s, old.id);

  const elsewhere = build('Build: 別の製品', 'cafe');
  const fix = s.userTask('持ち主の直し', { acceptanceItems: ['A-2'], projectId: 'shop' });
  s.app.tasks.event(fix.id, OWNER_FIX, 'user', '{}');
  const plain = s.userTask('ふつうのタスク', { projectId: 'shop' });
  assert.equal(s.app.tasks.uncancel(old.id, 'user').status, 'ready', '別の製品の Build・動いている持ち主の直し・ふつうのタスクは数えない');
  cancel(s, old.id);
  assert.equal(s.app.tasks.reopen(old.id, 'user').status, 'ready', '開き直しも同じ');

  const current = s.app.tasks.get(old.id)!;
  assert.equal(current.status, 'ready');
  s.app.tasks.setWaiting(current.id, 'question', 'どちらにしますか');
  assert.equal(s.app.tasks.reopen(current.id, 'user').status, 'ready', '自分自身（動いている Build）は数えない');

  cancel(s, fix.id);
  const other = build('Build: 同じ製品の別の Build', 'shop');
  assert.equal(s.app.tasks.uncancel(fix.id, 'user').status, 'ready', '取り消した持ち主の直しは Build ではないので、別の Build が動いていても戻せる');
  cancel(s, plain.id);
  assert.equal(s.app.tasks.uncancel(plain.id, 'user').status, 'ready', '製品の中のふつうのタスクも同じ');
  const child = s.userTask('Build から分かれた子', { acceptanceItems: ['A-1'], projectId: 'shop', spawnedBy: other.id });
  cancel(s, child.id);
  assert.equal(s.app.tasks.uncancel(child.id, 'user').status, 'ready', 'Build から分かれた子（spawned_by あり）は Build ではないので、別の Build が動いていても戻せる');
  cancel(s, child.id);
  assert.equal(s.app.tasks.reopen(child.id, 'user').status, 'ready', '開き直しも同じ');
  assert.ok(elsewhere && other);
});

test('API: POST /api/tasks/:id/uncancel は、同じ製品に別の Build が動いていれば 409 と task.error.build_open', async t => {
  const s = await setup(t);
  const api = await serve(t, s);
  const old = s.userTask('Build: 古い', { acceptanceItems: ['A-1'], projectId: 'shop' });
  cancel(s, old.id);
  s.userTask('Build: 新しい', { acceptanceItems: ['A-1'], projectId: 'shop' });
  const refused = await api(`/api/tasks/${old.id}/uncancel`, {});
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'task.error.build_open');
  assert.match(refused.body.message, /Another Build for this product is still open/u);
  assert.equal(s.app.tasks.get(old.id)!.status, 'cancelled');
});
