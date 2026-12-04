import assert from 'node:assert/strict';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { Type } from '@sinclair/typebox';
import { App } from '../src/app.ts';
import { parseConfig } from '../src/config/store.ts';
import { openDatabase } from '../src/db/database.ts';
import { MIGRATIONS } from '../src/db/migrations.ts';
import { resolvePaths } from '../src/paths.ts';
import { PendingStore } from '../src/pending/store.ts';
import { ApprovalBroker } from '../src/tools/approvals.ts';
import type { JudgeReply } from '../src/tools/auto-approve.ts';
import { judgeFailingStreak, judgeStats, recordJudgeCall } from '../src/tools/judge-stats.ts';
import { runToolCall, type PipelineDeps } from '../src/tools/pipeline.ts';
import { buildPolicy } from '../src/tools/policy.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import type { PreCheck, ToolContext, ToolDef } from '../src/tools/types.ts';
import { createWebServer } from '../src/web/server.ts';
import { openReadOnly, readStats, renderStats } from '../scripts/judge-stats.ts';
import type { StopReason } from '../src/engine/types.ts';
import type { ModelRequest } from '../src/providers/types.ts';
import { fakeModel, settled, startApp, uuid } from './app-setup.ts';
import { FakeAdapter, isJudgeRequest, tempDir, testConfig, type Script } from './helpers.ts';

const SECRET_INPUT = 'INPUT-MARK-7f3a';
const REQUEST_TEXT = 'REQUEST-MARK-91bc';
const REASON_TEXT = 'REASON-MARK-c40d';

const asking = (name: string, check: PreCheck): ToolDef<{ command: string }> => ({
  name, description: `${name} (test)`, input: Type.Object({ command: Type.String() }), effect: 'exec', allowedIn: ['chat', 'task', 'agent', 'review'],
  preCheck: () => check,
  execute: async () => ({ content: 'ran' }),
});

const TOOLS: Array<ToolDef<{ command: string }>> = [
  asking('judged_tool', { decision: 'ask', reasons: [REASON_TEXT], askKinds: ['risky_command'], reasonKeys: ['list.flag', 'list.form', `rm -rf ${SECRET_INPUT}`] }),
  asking('refused_tool', { decision: 'ask', reasons: [REASON_TEXT], askKinds: ['risky_command'], reasonKeys: ['lex.denied'] }),
  asking('owner_tool', { decision: 'ask', reasons: [REASON_TEXT], askKinds: ['code'], reasonKeys: ['file.git'] }),
  asking('plain_tool', { decision: 'allow', reasons: [] }),
  asking('shell_run', { decision: 'ask', reasons: [REASON_TEXT], askKinds: ['code'], reasonKeys: ['list.npm_script'], productRun: 'product-code' }),
];

function rig(t: { after: (fn: () => void) => void }) {
  const paths = resolvePaths(tempDir(t));
  mkdirSync(paths.workspace, { recursive: true });
  const config = parseConfig(testConfig());
  const db = openDatabase(':memory:', MIGRATIONS);
  t.after(() => db.close());
  const registry = new ToolRegistry();
  for (const tool of TOOLS) registry.register(tool as unknown as ToolDef);
  const pending = new PendingStore(db, { tools: registry, dataDir: paths.data });
  const root = join(paths.workspace, 'prod');
  mkdirSync(root, { recursive: true });
  const project = { id: 'p1', root };
  const ctx: ToolContext = {
    runId: 'run-1', conversationId: 'conv-1', kind: 'chat', signal: new AbortController().signal, config, paths, policy: buildPolicy(config, paths, { root }, [root]),
    workspace: root, taint: { tainted: false, sources: [] }, log: () => undefined, project, permissionMode: 'auto',
  };
  const judge: { answer: string | JudgeReply | Error } = { answer: '{"decision":"allow","reason":"fits"}' };
  const deps = (extra: Partial<PipelineDeps> = {}): PipelineDeps => ({
    registry, approvals: new ApprovalBroker(db), pending, db, emit: () => undefined, conversationTainted: () => false,
    lastUserRequest: () => `please run it ${REQUEST_TEXT}`,
    autoClassify: async () => { if (judge.answer instanceof Error) throw judge.answer; return judge.answer; },
    ...extra,
  });
  const call = (name: string, c: Partial<ToolContext> = {}, extra: Partial<PipelineDeps> = {}) =>
    runToolCall({ id: `call-${Math.random()}`, name, arguments: { command: `do ${SECRET_INPUT}` } }, { ...ctx, ...c }, deps(extra));
  const rows = () => db.prepare('SELECT * FROM judge_calls ORDER BY id').all().map(r => ({ ...r })) as Array<Record<string, unknown>>;
  return { db, call, judge, rows };
}

test('5-J1: 判定役を呼ぶ道（許す・聞きたい・答えられない・判定役が無い）は 1 件ずつ記録し、実行・種類・製品・道具・キー・答え・トークン・モデル・時間が入る', async t => {
  const r = rig(t);
  r.judge.answer = { text: '{"decision":"allow","reason":"fits"}', model: 'judge-model-a', usage: { inputTokens: 812, outputTokens: 19 } };
  assert.equal((await r.call('judged_tool')).decidedBy, 'auto-mode');
  r.judge.answer = '{"decision":"ask","reason":"not sure"}';
  assert.equal((await r.call('judged_tool', { kind: 'task', runId: 'run-2', task: { id: 't1', control: { outcome: 'none' } } })).decidedBy, 'pending');
  r.judge.answer = 'no idea';
  assert.equal((await r.call('judged_tool', { kind: 'agent', runId: 'run-3', parent: { runId: 'run-1', conversationId: 'conv-1', kind: 'chat', title: 'child' } })).decidedBy, 'pending');
  assert.equal((await r.call('judged_tool', {}, { autoClassify: undefined })).decidedBy, 'pending');
  const rows = r.rows();
  assert.deepEqual(rows.map(row => [row.run_id, row.run_kind, row.project_id, row.tool, row.outcome, row.failed, row.judge_model, row.input_tokens, row.output_tokens]), [
    ['run-1', 'chat', 'p1', 'judged_tool', 'allow', null, 'judge-model-a', 812, 19],
    ['run-2', 'task', 'p1', 'judged_tool', 'ask', null, null, null, null],
    ['run-3', 'agent', 'p1', 'judged_tool', 'failed', 'unparsable', null, null, null],
    ['run-1', 'chat', 'p1', 'judged_tool', 'failed', 'no_judge', null, null, null],
  ]);
  for (const row of rows) {
    assert.deepEqual(JSON.parse(String(row.reason_keys)), ['list.flag', 'list.form'], 'キーの形でない文字はキーに入れない');
    assert.deepEqual(JSON.parse(String(row.ask_kinds)), ['risky_command']);
    assert.ok(Number.isInteger(row.duration_ms) && Number(row.duration_ms) >= 0);
  }
});

test('5-J1: 記録に命令の文・入力・頼みの文・理由の文が入らない', async t => {
  const r = rig(t);
  r.judge.answer = { text: '{"decision":"allow","reason":"fits"}', model: 'judge-model-a', usage: { inputTokens: 1, outputTokens: 1 } };
  await r.call('judged_tool');
  r.judge.answer = '{"decision":"ask","reason":"no"}';
  await r.call('judged_tool');
  const rows = r.rows();
  assert.equal(rows.length, 2);
  for (const row of rows) for (const [column, value] of Object.entries(row)) {
    for (const mark of [SECRET_INPUT, REQUEST_TEXT, REASON_TEXT, 'do ', 'please']) assert.ok(!String(value).toLowerCase().includes(mark.toLowerCase()), `${column} に ${mark}`);
  }
  assert.deepEqual(Object.keys(rows[0]!).sort(), ['ask_kinds', 'created_at', 'detail', 'duration_ms', 'failed', 'id', 'input_tokens', 'judge_model', 'outcome', 'output_tokens', 'project_id', 'reason_keys', 'run_id', 'run_kind', 'tool']);
});

test('5-J1: 記録の表が無い・書けないときも、道具の呼び出しは同じ結果になる', async t => {
  const run = async (dropTable: boolean) => {
    const r = rig(t);
    if (dropTable) r.db.exec('DROP TABLE judge_calls');
    const outcomes: unknown[] = [];
    for (const answer of ['{"decision":"allow","reason":"fits"}', '{"decision":"ask","reason":"no"}']) {
      r.judge.answer = answer;
      const outcome = await r.call('judged_tool');
      outcomes.push([outcome.decision, outcome.decidedBy, outcome.output.content.replace(/\d+/gu, 'N'), outcome.output.isError ?? false]);
    }
    return outcomes;
  };
  const withTable = await run(false);
  assert.deepEqual(withTable.map(o => (o as unknown[])[1]), ['auto-mode', 'pending']);
  assert.deepEqual(await run(true), withTable);
});

test('5-J1: 判定役を呼ばない道（順 1 で断る・順 3 で持ち主へ積む・順 4 で動かす・確かめの要らない呼び出し）は記録しない', async t => {
  const r = rig(t);
  assert.equal((await r.call('refused_tool')).decision, 'deny');
  assert.equal((await r.call('owner_tool')).decidedBy, 'pending');
  assert.equal((await r.call('shell_run')).decidedBy, 'product-code');
  assert.equal((await r.call('plain_tool')).decision, 'allow');
  assert.deepEqual(r.rows(), []);
});

test('5-J1: 集計は日・実行・キー・種類・モデルごとの数とトークンと時間を返し、製品で絞れる', t => {
  const db = openDatabase(':memory:', MIGRATIONS);
  t.after(() => db.close());
  const day1 = Date.UTC(2026, 10, 10, 12);
  const day2 = Date.UTC(2026, 10, 11, 12);
  const base = { runKind: 'chat' as const, tool: 'shell_run', askKinds: ['taint'] };
  recordJudgeCall(db, { ...base, runId: 'a', projectId: 'p1', reasonKeys: ['list.flag'], outcome: 'allow', spend: { ms: 100, model: 'm1', inputTokens: 500, outputTokens: 10 } }, day1);
  recordJudgeCall(db, { ...base, runId: 'a', projectId: 'p1', reasonKeys: ['list.flag', 'ask.curl'], askKinds: ['taint', 'egress'], outcome: 'ask', spend: { ms: 200, model: 'm1', inputTokens: 600, outputTokens: 20 } }, day1);
  recordJudgeCall(db, { ...base, runId: 'b', runKind: 'task', projectId: null, reasonKeys: ['ask.curl'], outcome: 'failed', failed: 'timeout', spend: { ms: 300 } }, day2);
  recordJudgeCall(db, { ...base, runId: 'c', runKind: 'task', projectId: 'p2', reasonKeys: ['ask.curl'], outcome: 'failed', failed: 'no_request', spend: { ms: 0 } }, day2 + 3_600_000);
  recordJudgeCall(db, { ...base, runId: 'c', runKind: 'task', projectId: 'p2', reasonKeys: ['ask.curl'], outcome: 'failed', failed: 'no_request', spend: { ms: 0 } }, day2 + 3_600_000);
  assert.deepEqual(judgeStats(db, { since: 0, project: 'p2' }).failures.map(f => [f.reason, f.beforeModel, f.calls]), [['no_request', true, 2]]);
  db.prepare("DELETE FROM judge_calls WHERE run_id = 'c'").run();
  const all = judgeStats(db, { since: day1 - 86_400_000, until: day2 + 1, timezone: 'UTC' });
  assert.deepEqual(all.failures.map(f => [f.reason, f.beforeModel, f.calls, f.ms]), [['timeout', false, 1, 300]]);
  assert.deepEqual(all.totals, { calls: 3, allow: 1, ask: 1, failed: 1, inputTokens: 1100, outputTokens: 30, ms: 600 });
  assert.deepEqual(all.keys.map(k => [k.key, k.calls, k.inputTokens]), [['ask.curl', 2, 600], ['list.flag', 2, 1100]]);
  assert.deepEqual(all.askKinds.map(k => [k.kind, k.calls]), [['taint', 3], ['egress', 1]]);
  assert.deepEqual(all.days.map(d => [d.day, d.calls, d.ms]), [['2026-11-10', 2, 300], ['2026-11-11', 1, 300]]);
  assert.deepEqual(all.runs.map(run => [run.runId, run.runKind, run.calls]), [['a', 'chat', 2], ['b', 'task', 1]]);
  assert.deepEqual(all.models.map(m => [m.model, m.calls]), [['m1', 2], [null, 1]]);
  assert.equal(judgeStats(db, { since: 0, project: 'p1' }).totals.calls, 2);
  assert.equal(judgeStats(db, { since: 0, project: null }).totals.calls, 1);
  assert.equal(judgeStats(db, { since: day2 - 3_600_000 }).totals.calls, 1, '期間の外は数えない');
});

test('5-J1: /api/judge/stats がキーごとの数を返し、製品で絞れる', async t => {
  const closing: Array<() => unknown> = [];
  t.after(async () => { for (const close of closing.splice(0)) await close(); });
  const root = tempDir(t);
  const paths = resolvePaths(root);
  mkdirSync(paths.workspace, { recursive: true });
  writeFileSync(paths.config, JSON.stringify(testConfig()));
  const app = new App({ paths, databasePath: join(root, 'beat.db'), log: () => undefined, workerTimers: false, adapterOverride: p => new FakeAdapter(p) });
  closing.push(() => app.shutdown());
  const now = Date.now();
  recordJudgeCall(app.db, { runId: 'a', runKind: 'chat', projectId: 'shop01', tool: 'shell_run', reasonKeys: ['ask.curl'], askKinds: ['egress'], outcome: 'ask', spend: { ms: 5, inputTokens: 40 } }, now);
  recordJudgeCall(app.db, { runId: 'b', runKind: 'task', projectId: null, tool: 'web_fetch', reasonKeys: ['web.long_query'], askKinds: ['web'], outcome: 'allow', spend: { ms: 5 } }, now);
  recordJudgeCall(app.db, { runId: 'old', runKind: 'task', projectId: null, tool: 'web_fetch', reasonKeys: ['web.long_query'], askKinds: ['web'], outcome: 'allow', spend: { ms: 5 } }, now - 40 * 86_400_000);
  const web = createWebServer(app);
  await new Promise<void>(resolve => web.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(web.server.address() as AddressInfo).port}`;
  web.setOrigins([origin]);
  closing.unshift(() => { web.server.closeAllConnections(); web.server.close(); });
  const get = async (path: string) => (await fetch(`${origin}${path}`, { headers: { Origin: origin } })).json() as Promise<any>;
  const week = await get('/api/judge/stats');
  assert.deepEqual(week.keys.map((k: { key: string; calls: number }) => [k.key, k.calls]), [['ask.curl', 1], ['web.long_query', 1]]);
  assert.equal(week.totals.inputTokens, 40);
  assert.equal((await get('/api/judge/stats?days=60')).totals.calls, 3);
  assert.deepEqual((await get('/api/judge/stats?project=shop01')).askKinds.map((k: { kind: string }) => k.kind), ['egress']);
  assert.equal((await get('/api/judge/stats?project=none')).totals.calls, 1);
});

test('5-J1: scripts/judge-stats.ts は DB を読むだけで、表を書く', t => {
  const path = join(tempDir(t), 'beat.db');
  const db = openDatabase(path, MIGRATIONS);
  const now = Date.UTC(2026, 10, 12, 9);
  recordJudgeCall(db, { runId: 'a', runKind: 'chat', projectId: null, tool: 'shell_run', reasonKeys: ['ask.curl'], askKinds: ['taint'], outcome: 'ask', spend: { ms: 7, model: 'm1', inputTokens: 3, outputTokens: 2 } }, now);
  db.close();
  const before = statSync(path).mtimeMs;
  const stats = readStats(path, { days: 7, timezone: 'UTC', runs: 5, now });
  assert.equal(stats.totals.calls, 1);
  const text = renderStats(stats);
  assert.match(text, /^ask\.curl\t1\t0\t1\t0\t3\t2\t7$/mu);
  assert.match(text, /^taint\t1\t/mu);
  assert.equal(statSync(path).mtimeMs, before, 'DB を書き換えない');
  assert.match(text, /^## Failed, by reason/mu);
  const handle = openReadOnly(path);
  try {
    assert.throws(() => handle.prepare("INSERT INTO judge_calls (run_id, run_kind, tool, outcome, duration_ms, created_at) VALUES ('x', 'chat', 't', 'ask', 0, 0)").run(), /readonly/iu);
  } finally { handle.close(); }
  assert.throws(() => readStats(join(tempDir(t), 'missing.db'), { days: 7, timezone: 'UTC', runs: 5 }), /no database/u);
});

const engineRead: ToolDef<Record<string, never>> = {
  name: 'outside_read', description: 'reads outside (test)', input: Type.Object({}), effect: 'read', allowedIn: ['chat', 'task', 'agent'],
  preCheck: () => ({ decision: 'ask', reasons: [REASON_TEXT], askKinds: ['outside_read'], reasonKeys: ['file.outside_read_test'] }),
  execute: async () => ({ content: 'read it' }),
};

function engineScripts(judgeUsage: Record<string, number>): Script[] {
  const one: Script = (req: ModelRequest) => (async function* () {
    if (isJudgeRequest(req)) {
      yield { type: 'text', delta: '{"decision":"allow","reason":"fits"}' };
      yield { type: 'usage', usage: { inputTokens: judgeUsage.input!, outputTokens: 1 } };
      yield { type: 'usage', usage: { outputTokens: judgeUsage.output! } };
      yield { type: 'done', stop: 'end_turn' as StopReason };
      return;
    }
    if (req.messages.some(m => m.role === 'tool')) { yield { type: 'text', delta: 'done' }; yield { type: 'done', stop: 'end_turn' as StopReason }; return; }
    yield { type: 'tool_call', call: { id: `call_${Math.random().toString(36).slice(2)}`, name: 'outside_read', arguments: {} } };
    yield { type: 'done', stop: 'tool_use' as StopReason };
  })();
  return Array.from({ length: 20 }, () => one);
}

test('5-J1: 会話のエンジンから、判定役の提供元が返した使った量（入力・出力のトークン）とモデルが記録に入る', async t => {
  const s = await startApp(t, { models: [fakeModel('m1')], tools: [engineRead as unknown as ToolDef] });
  const id = uuid(71);
  s.app.conversations.create({ id, title: 'judge usage' });
  s.adapter().scripts = engineScripts({ input: 1234, output: 17 });
  const sent = await s.json(`/api/conversations/${id}/messages`, 'POST', { text: `please read the outside file ${REQUEST_TEXT}` });
  await settled(s.app, sent.body.runId);
  const rows = s.app.db.prepare('SELECT * FROM judge_calls').all().map(r => ({ ...r })) as Array<Record<string, unknown>>;
  assert.deepEqual(rows.map(r => [r.run_id, r.run_kind, r.tool, r.outcome, r.judge_model, r.input_tokens, r.output_tokens, r.reason_keys, r.ask_kinds]),
    [[sent.body.runId, 'chat', 'outside_read', 'allow', 'm1', 1234, 17, '["file.outside_read_test"]', '["outside_read"]']]);
  for (const [column, value] of Object.entries(rows[0]!)) for (const mark of [REQUEST_TEXT, REASON_TEXT]) assert.ok(!String(value).toLowerCase().includes(mark.toLowerCase()), `${column} に ${mark}`);
  assert.equal((await s.json('/api/judge/stats', 'GET')).body.models[0].model, 'm1');
});

test('5-J1 (b): Settings で判定役に別のモデル（この PC のモデルなど）を選ぶと、記録の判定役のモデルがそれになる', async t => {
  const s = await startApp(t, { models: [fakeModel('m1'), fakeModel('local-judge')], tools: [engineRead as unknown as ToolDef] });
  const config = (await s.json('/api/settings', 'GET')).body.config;
  const put = await s.json('/api/settings', 'PUT', { config: { ...config, routing: { ...config.routing, judge: ['local-judge'] } } });
  assert.equal(put.status, 200, JSON.stringify(put.body).slice(0, 300));
  const id = uuid(72);
  s.app.conversations.create({ id, title: 'local judge' });
  s.adapter().scripts = engineScripts({ input: 50, output: 5 });
  const sent = await s.json(`/api/conversations/${id}/messages`, 'POST', { text: 'please read the outside file' });
  await settled(s.app, sent.body.runId);
  assert.deepEqual(s.app.db.prepare('SELECT judge_model, input_tokens, output_tokens FROM judge_calls').all().map(r => ({ ...r })), [{ judge_model: 'local-judge', input_tokens: 50, output_tokens: 5 }]);
});

type JudgeEnd = 'truncated' | 'hang' | 'broken' | 'answer';

function failingJudge(ends: Record<string, JudgeEnd>): Script[] {
  const one: Script = (req: ModelRequest) => (async function* () {
    if (isJudgeRequest(req)) {
      const end = ends[req.model.id] ?? 'answer';
      yield { type: 'usage', usage: { inputTokens: 900, outputTokens: 1 } };
      if (end === 'answer') { yield { type: 'text', delta: '{"decision":"allow","reason":"fits"}' }; yield { type: 'usage', usage: { outputTokens: 12 } }; yield { type: 'done', stop: 'end_turn' as StopReason }; return; }
      yield { type: 'text', delta: '{"decision":"al' };
      yield { type: 'usage', usage: { outputTokens: 400 } };
      if (end === 'truncated') { yield { type: 'done', stop: 'max_tokens' as StopReason }; return; }
      if (end === 'broken') throw new Error('the stream broke');
      await new Promise<void>(resolve => req.signal?.addEventListener('abort', () => resolve(), { once: true }));
      throw new Error('aborted');
    }
    if (req.messages.some(m => m.role === 'tool')) { yield { type: 'text', delta: 'done' }; yield { type: 'done', stop: 'end_turn' as StopReason }; return; }
    yield { type: 'tool_call', call: { id: `call_${Math.random().toString(36).slice(2)}`, name: 'outside_read', arguments: {} } };
    yield { type: 'done', stop: 'tool_use' as StopReason };
  })();
  return Array.from({ length: 20 }, () => one);
}

test('5-J1: 料金のかかった失敗（max_tokens で切れた・答えの途中で時間切れ・途中で壊れた）も、それまでのトークンとモデルを記録する', async t => {
  const cases: Array<[JudgeEnd, string]> = [['truncated', 'unparsable'], ['hang', 'timeout'], ['broken', 'error']];
  for (const [end, failed] of cases) {
    const s = await startApp(t, { models: [fakeModel('m1')], tools: [engineRead as unknown as ToolDef], judgeLimits: { chat: { answerMs: 300, slotWaitMs: 5_000, retryDelayMs: 0 }, unattended: { answerMs: 300, retryDelayMs: 0 } } });
    const id = uuid(80);
    s.app.conversations.create({ id, title: end });
    s.adapter().scripts = failingJudge({ m1: end });
    const sent = await s.json(`/api/conversations/${id}/messages`, 'POST', { text: 'please read the outside file' });
    await settled(s.app, sent.body.runId);
    assert.deepEqual(s.app.db.prepare('SELECT outcome, failed, judge_model, input_tokens, output_tokens FROM judge_calls').all().map(r => ({ ...r })),
      // AP-1d: a cut-off reply is asked once more, and so is a stream that broke at once (S3); the spend of both calls is added up
      [{ outcome: 'failed', failed, judge_model: 'm1', input_tokens: end === 'truncated' || end === 'broken' ? 1800 : 900, output_tokens: end === 'truncated' || end === 'broken' ? 800 : 400 }], end);
  }
});

test('5-J1: 判定役を順に替えたときは、各モデルで使ったトークンを足し、答えたモデルを記録する', async t => {
  const s = await startApp(t, { models: [fakeModel('m1'), fakeModel('m2'), fakeModel('m3')], tools: [engineRead as unknown as ToolDef], judgeLimits: { chat: { answerMs: 300, slotWaitMs: 5_000 }, unattended: { answerMs: 300 } }, configure: c => { c.routing.judge = ['m2', 'm3']; } });
  const id = uuid(81);
  s.app.conversations.create({ id, title: 'fallback' });
  s.adapter().scripts = failingJudge({ m2: 'hang', m3: 'answer' });
  const sent = await s.json(`/api/conversations/${id}/messages`, 'POST', { text: 'please read the outside file' });
  await settled(s.app, sent.body.runId);
  assert.deepEqual(s.app.db.prepare('SELECT outcome, judge_model, input_tokens, output_tokens FROM judge_calls').all().map(r => ({ ...r })),
    [{ outcome: 'allow', judge_model: 'm3', input_tokens: 1800, output_tokens: 412 }]);
});

test('S3: judge_calls.detail は error の呼び出しにだけ付く。種類: 文の形で残し、文の秘密を伏せ、300 字に切る。種類が決まった語の形でなければ internal', t => {
  const db = openDatabase(':memory:', MIGRATIONS);
  t.after(() => db.close());
  const base = { runKind: 'chat' as const, tool: 'shell_run', askKinds: [], reasonKeys: [], projectId: null, spend: { ms: 1 } };
  recordJudgeCall(db, { ...base, runId: 'a', outcome: 'failed', failed: 'error', detail: { kind: 'auth', text: 'refused 401 Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789' } });
  recordJudgeCall(db, { ...base, runId: 'b', outcome: 'failed', failed: 'error', detail: { kind: 'rate_limit', text: 'x'.repeat(500) } });
  recordJudgeCall(db, { ...base, runId: 'c', outcome: 'failed', failed: 'error', detail: { kind: 'Free form: text', text: 'y' } });
  recordJudgeCall(db, { ...base, runId: 'd', outcome: 'allow' });
  recordJudgeCall(db, { ...base, runId: 'e', outcome: 'failed', failed: 'timeout' });
  const details = (db.prepare('SELECT detail FROM judge_calls ORDER BY id').all() as Array<{ detail: string | null }>).map(r => r.detail);
  assert.ok(details[0]!.startsWith('auth: refused 401 Authorization:'), details[0]!);
  assert.doesNotMatch(details[0]!, /abcdefghijklmnop/u);
  assert.equal(details[1]!.length, 300);
  assert.ok(details[1]!.startsWith('rate_limit: xxxx'));
  assert.equal(details[2], 'internal: y');
  assert.deepEqual(details.slice(3), [null, null]);
});

test('S3: cancelled（実行が止められただけ）の呼び出しは、呼んだ数・量には入るが、失敗の数にも、失敗の理由別にも入らない', t => {
  const db = openDatabase(':memory:', MIGRATIONS);
  t.after(() => db.close());
  const base = { runKind: 'chat' as const, tool: 'shell_run', askKinds: [], reasonKeys: [], projectId: null, runId: 'a' };
  recordJudgeCall(db, { ...base, outcome: 'allow', spend: { ms: 10, inputTokens: 100, outputTokens: 1 } });
  recordJudgeCall(db, { ...base, outcome: 'failed', failed: 'error', spend: { ms: 20, inputTokens: 200, outputTokens: 2 } });
  recordJudgeCall(db, { ...base, outcome: 'failed', failed: 'cancelled', spend: { ms: 30, inputTokens: 300, outputTokens: 3 } });
  assert.equal(db.prepare('SELECT failed FROM judge_calls WHERE id = 3').get()!.failed, 'cancelled');
  const stats = judgeStats(db, { since: 0, until: Date.now() + 60_000 });
  assert.deepEqual(stats.totals, { calls: 3, allow: 1, ask: 0, failed: 1, inputTokens: 600, outputTokens: 6, ms: 60 });
  assert.deepEqual(stats.failures.map(f => [f.reason, f.calls]), [['error', 1]]);
});

test('S3: judgeFailingStreak は error・timeout・slot_timeout を新しい順に数え、答えた行で止まる。ほかの失敗は数えも止めもしない。20 行までしか読まない', t => {
  const streak = (newestFirst: string[], drop = false): number => {
    const db = openDatabase(':memory:', MIGRATIONS);
    t.after(() => db.close());
    const base = { runKind: 'chat' as const, tool: 'shell_run', askKinds: [], reasonKeys: [], projectId: null, runId: 'a', spend: { ms: 1 } };
    [...newestFirst].reverse().forEach((value, i) => recordJudgeCall(db, value === 'allow' || value === 'ask' ? { ...base, outcome: value } : { ...base, outcome: 'failed', failed: value }, 1_000 + i));
    if (drop) db.exec('DROP TABLE judge_calls');
    return judgeFailingStreak(db);
  };
  assert.equal(streak([]), 0);
  assert.equal(streak(['error', 'error', 'error']), 3);
  assert.equal(streak(['slot_timeout', 'timeout', 'error']), 3);
  assert.equal(streak(['error', 'cancelled', 'error', 'unparsable', 'timeout']), 3, 'cancelled と unparsable は数えも止めもしない');
  assert.equal(streak(['error', 'allow', 'error', 'error']), 1, '答えた行で止まる');
  assert.equal(streak(['error', 'ask', 'error', 'error']), 1, 'ask の答えも答え');
  assert.equal(streak(['no_judge', 'too_long', 'no_request', 'judge_refused', 'unparsable', 'cancelled']), 0);
  assert.equal(streak(Array.from({ length: 25 }, () => 'error')), 20, '20 行で止まる');
  assert.equal(streak([...Array.from({ length: 20 }, () => 'cancelled'), 'error', 'error']), 0, '21 行目より先は読まない');
  assert.equal(streak(['error', 'error', 'error'], true), 0, '表が読めなくても落ちない');
});
