import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { en } from '../web/src/i18n/en.ts';
import { App } from '../src/app.ts';
import type { AppConfig } from '../src/config/schema.ts';
import type { StopReason, ToolCall } from '../src/engine/types.ts';
import { compactSpeaker } from '../src/engine/prompts.ts';
import { reviewPrompt, reviewWindow } from '../src/memory/review.ts';
import { resolvePaths } from '../src/paths.ts';
import { parseSkillFile, renderSkillFile } from '../src/tools/skills/store.ts';
import { createWebServer } from '../src/web/server.ts';
import { FakeAdapter, reply, tempDir, type Script, testConfig, withLoad } from './helpers.ts';
import { waitFor } from './app-setup.ts';

const MIN = 60_000;

function toolCall(name: string, args: unknown): Script {
  return async function* (req) {
    const call: ToolCall = { id: `call_${Math.random().toString(36).slice(2)}`, name, arguments: args };
    for (const c of withLoad(call, req)) yield { type: 'tool_call', call: c };
    yield { type: 'done', stop: 'tool_use' as StopReason };
  };
}

async function setup(t: { after: (fn: () => void) => void }, edit: (c: AppConfig) => void = () => undefined, before: (workspace: string) => void = () => undefined, botMemory = false) {
  const paths = resolvePaths(tempDir(t));
  mkdirSync(paths.workspace, { recursive: true });
  before(paths.workspace);
  const config = testConfig();
  config.providers = [{ id: 'fake', kind: 'openai_compatible', baseUrl: 'http://127.0.0.1:1/v1', maxParallel: 1, timeoutMs: 10_000 }];
  config.models = [{ id: 'm', provider: 'fake', model: 'x', contextLength: 65536, maxOutputTokens: 1024, vision: false }];
  config.routing = { chat: ['m'], background: ['m'], retriesPerModel: 0 };
  edit(config);
  writeFileSync(paths.config, JSON.stringify(config));
  const clock = { now: Date.parse('2026-11-05T01:00:00Z') }; // 日本時間 10:00
  let adapter!: FakeAdapter;
  const app = new App({
    paths, databasePath: ':memory:', log: () => undefined, now: () => clock.now, workerTimers: false, botMemory,
    adapterOverride: p => (adapter = new FakeAdapter(p)),
  });
  await app.status.probeAll(app.config());
  t.after(() => app.shutdown());
  const chat = async (conversationId: string, text: string) => {
    const outcome = app.engine.send(conversationId, text);
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const result = await app.engine.wait(outcome.runId);
    assert.ok(!result || result.ok);
    return outcome.runId;
  };
  return { app, adapter: () => adapter, clock, chat, paths };
}

test('振り返りの実行では、シェルもファイルも渡さず、呼ばれても拒否する', async t => {
  const s = await setup(t);
  await s.app.worker.tick(); // 振り返りの対象にする時刻（review:since）を決める
  s.adapter().scripts.push(reply('こんにちは'));
  await s.chat('c1', '今日は渋谷で打ち合わせ');
  s.clock.now += 6 * MIN;
  s.app.reviews.enqueue('manual', 'manual:c1', { conversationId: 'c1', kind: 'skill' });
  s.adapter().scripts.push(toolCall('shell_run', { command: 'echo hi', cwd: '.' }), reply('変更なし'));
  assert.equal(await s.app.worker.tick(), 'ran');
  const request = s.adapter().calls.at(-2)!;
  const names = request.tools.map(t => t.name);
  assert.ok(names.includes('skill_draft'));
  assert.ok(!names.some(name => name.startsWith('curiosity_')), names.join(','));
  assert.ok(!names.some(name => name.startsWith('memory_')), names.join(','));
  for (const forbidden of ['shell_run', 'file_write', 'file_edit', 'file_read', 'task_create', 'web_fetch', 'web_search']) assert.ok(!names.includes(forbidden), forbidden);
  assert.match(String(request.messages.at(-1)?.content), /\[Review\]/u);
  assert.match(String(request.messages.at(-1)?.content), /渋谷で打ち合わせ/u);
  const call = s.app.db.prepare("SELECT decision, ok FROM tool_calls WHERE tool = 'shell_run'").get() as { decision: string; ok: number };
  assert.equal(call.decision, 'deny');
  const job = s.app.reviews.list()[0]!;
  assert.equal(job.status, 'done');
  assert.equal(job.note, '変更なし');
});

test('会話が途切れたときの振り返りは、新しい発言が来るまで 1 回だけ', async t => {
  const s = await setup(t, c => { c.memory.reviewIdleMinutes = 30; }, undefined, true);
  await s.app.worker.tick();
  s.adapter().scripts.push(reply('了解'));
  await s.chat('c1', '来週から大阪に出張です');
  s.clock.now += 10 * MIN;
  assert.equal(await s.app.worker.tick(), 'idle', 'まだ途切れていない');
  s.clock.now += 25 * MIN;
  s.adapter().scripts.push(toolCall('memory_save', { book: 'user', content: '来週から大阪に出張' }), reply('出張の予定を覚えました'));
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.equal(s.app.memory.list()[0]?.content, '来週から大阪に出張');
  assert.equal(s.app.memory.list()[0]?.origin, 'review');
  const calls = s.adapter().calls.length;
  for (let i = 0; i < 6; i++) { s.clock.now += 30 * MIN; assert.equal(await s.app.worker.tick(), 'idle'); }
  assert.equal(s.adapter().calls.length, calls, '同じ発言では二度振り返らない');

  s.adapter().scripts.push(reply('いってらっしゃい'));
  await s.chat('c1', '新幹線は朝 7 時です');
  s.clock.now += 31 * MIN;
  s.adapter().scripts.push(reply('変更なし'));
  assert.equal(await s.app.worker.tick(), 'ran');
  const prompt = String(s.adapter().calls.at(-1)!.messages.at(-1)?.content);
  assert.match(prompt, /新幹線は朝 7 時/u);
  assert.doesNotMatch(prompt, /大阪に出張/u, '前回振り返った発言は渡さない');
});

test('振り返りで記憶をまとめても、取り消せる', async t => {
  const s = await setup(t, undefined, undefined, true);
  const a = s.app.memory.save({ book: 'user', content: 'コーヒーが好き', actor: 'beat' }).memory;
  const b = s.app.memory.save({ book: 'user', content: '朝はコーヒーを飲む', actor: 'beat' }).memory;
  await s.app.worker.tick();
  s.adapter().scripts.push(reply('はい'));
  await s.chat('c1', 'コーヒーの話');
  s.app.reviews.enqueue('manual', 'manual:c1', { conversationId: 'c1' });
  s.adapter().scripts.push(
    toolCall('memory_update', { id: `u${a.id}`, content: 'コーヒーが好きで、朝に飲む' }),
    toolCall('memory_forget', { id: `u${b.id}`, reason: '上にまとめた' }),
    reply('2件を1件にまとめました'),
  );
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.deepEqual(s.app.memory.list().map(m => m.content), ['コーヒーが好きで、朝に飲む']);
  const events = s.app.memory.events().filter(e => e.actor === 'review');
  assert.equal(events.length, 2);
  for (const e of events) s.app.memory.undo(e.id);
  assert.deepEqual(s.app.memory.list().map(m => m.content).sort(), ['コーヒーが好き', '朝はコーヒーを飲む']);
});

test('ユーザーが消した記憶は、振り返りの依頼文で「覚え直さない」と伝える', () => {
  const prompt = reviewPrompt({ trigger: 'idle', transcript: '【ユーザー】こんにちは', forgotten: ['猫を飼っている'], kind: 'memory' });
  assert.match(prompt, /Memories the user deleted[\s\S]*猫を飼っている/u);
  const window = reviewWindow([
    { id: 1, conversation_id: 'c', run_id: null, role: 'user', text: '古い方', message: { role: 'user', content: 'x' }, created_at: 0 },
    { id: 2, conversation_id: 'c', run_id: null, role: 'assistant', text: 'a'.repeat(50), message: { role: 'assistant', content: 'x' }, created_at: 0 },
  ], { maxChars: 20 });
  assert.deepEqual([window.transcript, window.lastId, window.full], ['[User] 古い方', 1, true], '長すぎるときは古い方から窓に入るところまで');
});

test('Pending の注記は、振り返りの記録でも要約の話し手でも持ち主の発言と読まず、道具の結果と同じ 300 文字で切る', () => {
  const note = { role: 'user' as const, content: 'x', generated: true as const, note: 'pending' as const, fetched: true as const };
  const { transcript } = reviewWindow([
    { id: 1, conversation_id: 'c', run_id: null, role: 'user', text: 'b'.repeat(1000), message: note, created_at: 0 },
    { id: 2, conversation_id: 'c', run_id: null, role: 'user', text: 'owner words', message: { role: 'user', content: 'owner words' }, created_at: 0 },
  ], { maxChars: 15_000 });
  const [noteLine, ownerLine] = transcript.split('\n');
  assert.match(noteLine!, /^\[beat note \(not from the user\)\] b{300}… \(truncated\)$/u);
  assert.equal(ownerLine, '[User] owner words');
  assert.equal(compactSpeaker(note, 'en'), 'beat note (not from the user)');
  assert.equal(compactSpeaker({ role: 'user' }, 'en'), 'User');
});

test('タスクが終わったら振り返る（タスクの節に会話の ID）。道具を多く使っただけの会話では、たまった分の振り返りを積まない', async t => {
  const s = await setup(t);
  await s.app.worker.tick();
  const task = s.app.tasks.create({ title: '調べもの', origin: 'user', actor: 'user' });
  s.adapter().scripts.push(toolCall('task_complete', { summary: 'わかった', notify: false }));
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.equal(s.app.reviews.list()[0]?.trigger, 'task');
  assert.equal(s.app.reviews.list()[0]?.task_id, task.id);
  s.adapter().scripts.push(reply('変更なし'));
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.match(String(s.adapter().calls.at(-1)!.messages.at(-1)?.content), /Finished task[\s\S]*わかった/u);
  assert.ok(String(s.adapter().calls.at(-1)!.messages.at(-1)?.content).includes(`Conversation ID: ${s.app.tasks.get(task.id)!.conversation_id}`), 'タスクの節に会話の ID');

  s.adapter().scripts.push(toolCall('calculate', { expression: '1+1' }), toolCall('calculate', { expression: '2+2' }), toolCall('calculate', { expression: '3+3' }), reply('6 です'));
  await s.chat('c2', '計算して');
  assert.ok(s.app.runs.latestChat('c2')!.tool_calls >= 3, '前提: 道具を多く使った');
  assert.deepEqual(s.app.reviews.list().filter(j => j.trigger === 'heavy_run'), []);
});

test('振り返りを切ると、きっかけがあっても積まない', async t => {
  const s = await setup(t, c => { c.memory.review = false; });
  await s.app.worker.tick();
  s.adapter().scripts.push(reply('はい'));
  await s.chat('c1', 'こんにちは');
  s.clock.now += 60 * MIN;
  assert.equal(await s.app.worker.tick(), 'idle');
  assert.equal(s.app.reviews.list().length, 0);
});

test('スキルの下書きは、承認するまで索引に出ず、読めない', async t => {
  const s = await setup(t);
  s.adapter().scripts.push(
    toolCall('skill_draft', { name: 'weekly-report', description: '週報を書くとき', body: '1. 今週のタスクを集める\n2. 3行でまとめる', reason: '毎週頼まれるので' }),
    reply('下書きしました'),
  );
  await s.chat('c1', '週報の手順を覚えて');
  assert.equal(s.app.skills.list().length, 0);
  assert.equal(s.app.skills.index(), '');
  const draft = s.app.skills.drafts()[0]!;
  assert.equal(draft.status, 'pending');
  assert.equal(s.app.notifications.list()[0]?.link, '#/skills/draft/weekly-report');

  s.app.skills.approve(draft.id);
  assert.match(s.app.skills.index(), /weekly-report: 週報を書くとき/u);
  s.adapter().scripts.push(toolCall('skill_view', { name: 'weekly-report' }), reply('手順どおりに書きます'));
  await s.chat('c2', '週報を書いて');
  const system = s.adapter().calls.at(-2)!.system.frozen;
  assert.match(system, /weekly-report/u, '新しい会話の system に索引が入る');
  assert.match(s.app.conversations.messages('c2').find(m => m.role === 'tool')!.text, /3行でまとめる/u);
  assert.equal(s.app.skills.get('weekly-report')!.uses, 1);
  assert.throws(() => s.app.skills.approve(draft.id), /not a draft waiting for approval/u);
});

test('SKILL.md の読み書き（先頭の --- の中の name と description）', () => {
  const text = renderSkillFile({ name: 'a-b', description: '説明: "引用"あり', body: '本文\n2行目' });
  const parsed = parseSkillFile(text);
  assert.equal(parsed.name, 'a-b');
  assert.equal(parsed.description, '説明: "引用"あり');
  assert.equal(parseSkillFile("---\nname: x\ndescription: 'it''s'\n---\nb").description, "it's");
  assert.equal(parsed.body, '本文\n2行目');
  assert.deepEqual(parseSkillFile('本文だけ'), { body: '本文だけ' });
});

test('7-4c ワーカーは好奇心からタスクを作らない: 1 日 2 件・開いた行が 2 つでも idle。提案にも積まない', async t => {
  const s = await setup(t, c => { c.memory.review = false; c.worker.curiosityPerDay = 2; });
  const a = s.app.curiosity.add({ topic: 'node:sqlite の FTS5', why: '日本語検索に使えるか', source: 'beat' });
  const b = s.app.curiosity.add({ topic: 'croner のタイムゾーン', source: 'beat' });
  const curiosityTasks = () => (s.app.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE origin = 'curiosity'").get() as { n: number }).n;
  assert.equal(await s.app.worker.tick(), 'idle');
  assert.equal(await s.app.worker.tick(), 'idle');
  assert.equal(curiosityTasks(), 0);
  assert.equal(await s.app.worker.tick(), 'idle');
  assert.equal(curiosityTasks(), 0);
  assert.deepEqual(s.app.tasks.list({ statuses: ['inbox'] }), []);
  assert.deepEqual([s.app.curiosity.get(a.id)!.status, s.app.curiosity.get(b.id)!.status], ['open', 'open']);
  assert.equal(s.adapter().calls.length, 0);
});

test('持ち主が好奇心の行から作ったタスク（POST /api/curiosity/:id/task）は、終わると結果を行に書き戻す', async t => {
  const s = await setup(t, c => { c.memory.review = false; });
  const web = createWebServer(s.app);
  await new Promise<void>(resolve => web.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(web.server.address() as AddressInfo).port}`;
  web.setOrigins([origin]);
  t.after(() => { web.server.closeAllConnections(); web.server.close(); });
  const item = s.app.curiosity.add({ topic: 'node:sqlite の FTS5', source: 'user' });
  const made = await fetch(`${origin}/api/curiosity/${item.id}/task`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(made.status, 201);
  assert.equal(((await made.json()) as any).task.origin, 'curiosity');
  assert.equal(s.app.curiosity.get(item.id)!.status, 'researching');
  s.adapter().scripts.push(toolCall('task_complete', { summary: 'trigram で日本語も検索できる', notify: false }));
  assert.equal(await s.app.worker.tick(), 'ran');
  const done = s.app.curiosity.get(item.id)!;
  assert.deepEqual([done.status, done.result], ['done', 'trigram で日本語も検索できる']);
});

test('初回だけ CURIOSITY.md の箇条書きを取り込む', async t => {
  const s = await setup(t, () => undefined, workspace => {
    writeFileSync(join(workspace, 'CURIOSITY.md'), '# CURIOSITY\n\n## 気になっていること\n- 量子計算\n- [ ] 古典音楽の調律\n\n本文は無視\n');
  });
  assert.deepEqual(s.app.curiosity.list().map(i => i.topic).sort(), ['古典音楽の調律', '量子計算'].sort());
  assert.ok(s.app.kv.get('curiosity:imported'));
});

test('API: レビュー・スキル・好奇心・振り返りの記録', async t => {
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

  s.app.skills.write({ name: 'greet', description: 'あいさつ', body: 'こんにちは' });
  const draft = s.app.skills.draft({ name: 'greet', description: 'あいさつ（丁寧）', body: 'こんにちは。お元気ですか', reason: '丁寧にしたい' });
  const review = await api('/api/review');
  assert.equal(review.body.skillDrafts[0].current.body, 'こんにちは', '直す前の中身も返す（差分を見せるため）');
  assert.equal(review.body.skillDrafts[0].from_title, null, '会話から出ていない下書き');
  s.app.conversations.create({ id: 'c-rel', title: 'Release 0.3' });
  s.app.conversations.create({ id: 'c-blank' });
  s.app.skills.draft({ name: 'release-checklist', description: 'd', body: 'b', conversationId: 'c-rel' });
  s.app.skills.draft({ name: 'untitled-one', description: 'd', body: 'b', conversationId: 'c-blank' });
  s.app.skills.draft({ name: 'gone-one', description: 'd', body: 'b', conversationId: 'c-gone' });
  assert.equal(en['ui.skills.draftedFrom']('Release 0.3', '2h ago'), 'drafted from “Release 0.3” · 2h ago', 'デザインの行の形');
  const titled = (await api('/api/review')).body.skillDrafts as Array<{ name: string; from_title: string | null }>;
  assert.equal(titled.find(d => d.name === 'release-checklist')!.from_title, 'Release 0.3', 'どの会話から出た下書きかを返す');
  assert.equal(titled.find(d => d.name === 'untitled-one')!.from_title, null, '題の無い会話');
  assert.equal(titled.find(d => d.name === 'gone-one')!.from_title, null, 'もう無い会話');
  assert.equal((await api(`/api/skill-drafts/${draft.id}/approve`, {})).status, 200);
  assert.equal((await api('/api/skills/greet')).body.skill.body, 'こんにちは。お元気ですか');
  assert.equal((await api('/api/skills/Bad_Name', { description: 'x', body: 'y' }, 'PUT')).status, 400);
  assert.equal((await api('/api/skills/memo', { description: 'メモ', body: '書く' }, 'PUT')).status, 200);
  assert.deepEqual((await api('/api/skills')).body.skills.map((k: any) => k.name), ['greet', 'memo']);
  assert.equal((await api('/api/skills/memo', undefined, 'DELETE')).status, 200);

  const added = await api('/api/curiosity', { topic: 'Rust の所有権', why: '気になった' });
  assert.equal(added.status, 201);
  assert.equal((await api('/api/curiosity', { topic: 'Rust の所有権' })).status, 400, '重複');
  const made = await api(`/api/curiosity/${added.body.item.id}/task`, {});
  assert.equal(made.body.task.origin, 'curiosity');
  assert.equal((await api('/api/curiosity')).body.items[0].status, 'researching');
  assert.equal((await api(`/api/curiosity/${added.body.item.id}`, { status: 'nope' }, 'PATCH')).status, 400);

  s.app.conversations.create({ id: 'c9' });
  s.app.conversations.append('c9', { role: 'user', content: 'メモして' });
  assert.equal((await api('/api/reviews', { conversationId: 'c9' })).status, 202);
  assert.equal((await api('/api/reviews', { conversationId: 'c9' })).status, 200, '同じ発言では二度積まない');
  const jobs = await api('/api/reviews');
  assert.equal(jobs.body.pending, 1);
  assert.equal(jobs.body.jobs[0].triggerLabel, 'Skill review · Manual');
  assert.equal(jobs.body.jobs[0].kind, 'skill', 'without bot memory, Review now queues only the skill review');
});

test('beat を止めたときに動いていた振り返りは、失敗にせず積み直す（次の起動でやり直す）', async t => {
  const s = await setup(t);
  await s.app.worker.tick();
  s.adapter().scripts.push(reply('はい'));
  await s.chat('c1', 'コーヒーの話');
  s.clock.now += 6 * MIN;
  s.app.reviews.enqueue('manual', 'manual:c1', { conversationId: 'c1', kind: 'skill' });
  const calls = s.adapter().calls.length;
  s.adapter().scripts.push(async function* (req) {
    yield { type: 'text', delta: '振り返ると' };
    await new Promise<void>((_resolve, reject) => req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true }));
  });
  const ticking = s.app.worker.tick();
  await waitFor(() => s.adapter().calls.length > calls, 'the review called the model', 30_000);
  let status: string | undefined;
  const close = s.app.close.bind(s.app);
  s.app.close = () => { status = s.app.reviews.list()[0]?.status; close(); };
  await s.app.shutdown();
  assert.equal(await ticking, 'ran');
  assert.equal(status, 'pending');
});

test('切れた振り返りは失敗にして、見た発言の位置を進めない（次の機会にやり直す）', async t => {
  const s = await setup(t);
  await s.app.worker.tick();
  s.adapter().scripts.push(reply('はい'));
  await s.chat('c1', 'コーヒーの話');
  s.clock.now += 6 * MIN;
  s.app.reviews.enqueue('manual', 'manual:c1', { conversationId: 'c1', kind: 'skill' });
  s.adapter().scripts.push(...Array.from({ length: 4 }, (): Script => async function* () {
    yield { type: 'text', delta: '振り返ると、ユーザーは' };
    yield { type: 'done', stop: 'max_tokens' as StopReason };
  }));
  assert.equal(await s.app.worker.tick(), 'ran');
  const job = s.app.reviews.list()[0]!;
  assert.equal(job.status, 'failed');
  assert.match(job.note ?? '', /cut off by the output limit/u);
  assert.equal(s.app.kv.get('review:skill-upto:c1'), undefined, '切れた振り返りで、見た発言の位置を進めない');
});

test('1-5s 登録する前に聞かない設定（skills.askBeforeRegister: false）: 振り返りの指示と skill_draft の説明が替わり、振り返りの skill_draft はその場で登録され、通知が 1 つ出る', async t => {
  const s = await setup(t, c => { c.skills = { askBeforeRegister: false }; });
  await s.app.worker.tick();
  s.adapter().scripts.push(reply('はい'));
  await s.chat('c1', '週報は毎週金曜に書きます');
  s.clock.now += 6 * MIN;
  s.app.reviews.enqueue('manual', 'manual:c1', { conversationId: 'c1', kind: 'skill' });
  s.adapter().scripts.push(toolCall('skill_draft', { name: 'weekly-report', description: 'When writing the weekly report', body: '1. Collect', reason: 'Weekly' }), reply('登録しました'));
  assert.equal(await s.app.worker.tick(), 'ran');
  const request = s.adapter().calls.at(-2)!;
  assert.match(String(request.messages.at(-1)?.content), /registered right away without the user's review/u);
  assert.doesNotMatch(String(request.messages.at(-1)?.content), /until the user approves/u);
  assert.match(request.tools.find(tool => tool.name === 'skill_draft')!.description, /registered right away/u);
  assert.equal(s.app.skills.getRegistered('weekly-report')?.body, '1. Collect');
  assert.deepEqual(s.app.notifications.list().filter(n => n.title === 'Skill registered without review').map(n => [n.body, n.link]), [['weekly-report', '#/skills/weekly-report']]);
});

test('1-5s 外の内容を読んだ会話の振り返りの skill_draft は断る（振り返りには承認する人がいない。denyInReviewAfterOutside）。下書きも登録もしない', async t => {
  const s = await setup(t, c => { c.skills = { askBeforeRegister: false }; });
  await s.app.worker.tick();
  s.adapter().scripts.push(reply('はい'));
  await s.chat('c1', 'このページの手順をまとめて');
  s.app.conversations.markTainted('c1');
  s.clock.now += 6 * MIN;
  s.app.reviews.enqueue('manual', 'manual:c1', { conversationId: 'c1', kind: 'skill' });
  s.adapter().scripts.push(toolCall('skill_draft', { name: 'weekly-report', description: 'When writing the weekly report', body: '1. Collect', reason: 'Weekly' }), reply('下書きしました'));
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.equal(s.app.skills.get('weekly-report'), undefined);
  assert.deepEqual(s.app.skills.drafts('all'), []);
  assert.deepEqual((s.app.db.prepare("SELECT decision FROM tool_calls WHERE tool = 'skill_draft'").all() as Array<{ decision: string }>).map(r => r.decision), ['deny']);
  const titles = s.app.notifications.list().map(n => n.title);
  assert.equal(titles.includes('Please review the skill draft: weekly-report'), false);
  assert.equal(titles.includes('Skill registered without review'), false);
});