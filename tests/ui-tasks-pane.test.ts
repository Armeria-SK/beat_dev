import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ConversationTask } from '../web/src/api.ts';
import { openable, tabOrder } from '../web/src/ui/panes.ts';
import { parseRoute, routeHash } from '../web/src/ui/routes.ts';
import { arrangeTasks, FINISHED_SHOWN, firstTab, progressPercent, sourceRoute, taskDescription, taskRoute, taskTone, taskViewOps, waitingStep } from '../web/src/ui/tasks-pane.ts';

// task-pane P-2: Tasks の欄の並び・印・次の一手と、欄で開く経路（#/c/<会話>/t/<タスク>）

const row = (id: string, status: ConversationTask['status'], at: number, extra: Partial<ConversationTask> = {}): ConversationTask => ({
  id, title: id, status, waiting_kind: null, check_state: null, progress: null, next_action: null, result_line: null,
  created_at: at, updated_at: at, conversation_id: null, in_chat: false, tainted: false, ...extra,
});

test('並び: 待つ → 動く → 実行待ち → 終わった（新しい 5 件）と残りの数', () => {
  const finished = Array.from({ length: 7 }, (_, i) => row(`done${i}`, i % 2 ? 'failed' : 'done', 100 + i));
  const tasks = [row('ready', 'ready', 1), ...finished, row('run', 'running', 2), row('wait', 'waiting', 3), row('later', 'scheduled', 0)];
  const { rows, more } = arrangeTasks(tasks, false);
  assert.deepEqual(rows.map(r => r.id), ['wait', 'run', 'later', 'ready', 'done6', 'done5', 'done4', 'done3', 'done2']);
  assert.equal(more, 7 - FINISHED_SHOWN);
  assert.equal(arrangeTasks(tasks, true).rows.length, tasks.length);
  assert.equal(arrangeTasks(tasks, true).more, 0);
});

test('印・進み具合・次の一手', () => {
  assert.equal(taskTone(row('a', 'running', 1)), 'running');
  assert.equal(taskTone(row('a', 'done', 1, { check_state: 'awaiting' })), 'waiting');
  assert.equal(taskTone(row('a', 'cancelled', 1)), undefined);
  assert.equal(progressPercent({ kind: 'checklist', done: 1, total: 4 }), 25);
  assert.equal(progressPercent({ kind: 'items', done: 0, total: 0 }), null);
  assert.equal(progressPercent(null), null);
  assert.deepEqual(waitingStep(row('a', 'waiting', 1, { waiting_kind: 'approval' })), { kind: 'pending' });
  assert.deepEqual(waitingStep(row('a', 'waiting', 1, { waiting_kind: 'question' })), { kind: 'questions' });
  assert.deepEqual(waitingStep(row('a', 'ready', 1)), { kind: 'runNow' });
  assert.equal(waitingStep(row('a', 'done', 1)), null);
});

test('Tasks の欄は会話があるときだけ。並びは Plan の次（狭い画面でも数の印の欄が先）', () => {
  assert.ok(openable({ productId: 'p1aaaa', conversation: true }).includes('tasks'));
  assert.ok(!openable({ productId: 'p1aaaa', conversation: false }).includes('tasks'), 'まだ無い新しい会話には出さない');
  assert.deepEqual(openable({ productId: null, conversation: true }), ['tasks'], 'P-3: 製品の無い会話は Tasks だけ');
  assert.deepEqual(openable({ productId: null, conversation: false }), [], '製品も会話も無ければ何も開けない');
  assert.deepEqual(tabOrder(['questions', 'tasks', 'plan', 'kanban'], false), ['plan', 'tasks', 'questions', 'kanban']);
  assert.deepEqual(tabOrder(['questions', 'tasks', 'plan', 'kanban'], true), ['questions', 'kanban', 'plan', 'tasks']);
});

test('欄で開く経路: #/c/<会話>/t/<タスク> を読み書きでき、/m/ の経路は今のまま', () => {
  assert.deepEqual(parseRoute('#/c/chat-1/t/task%2F1'), { view: 'chat', id: 'chat-1', taskId: 'task/1' });
  assert.equal(routeHash({ view: 'chat', id: 'chat-1', taskId: 'task/1' }), '#/c/chat-1/t/task%2F1');
  assert.deepEqual(parseRoute('#/c/chat-1/m/12'), { view: 'chat', id: 'chat-1', messageId: 12 });
  assert.deepEqual(parseRoute('#/c/chat-1/t/'), { view: 'chat', id: 'chat-1' });
  assert.equal(routeHash({ view: 'chat', id: 'chat-1' }), '#/c/chat-1');
});

// slim-ui 段 A: 欄で開いたタスク（TaskView）のタブ・ボタン・説明と、#/tasks/<id> の移す先
test('TaskView: 終わったタスクは Result が先、ほかは Details。Retry は終わったタスクだけ、Run now は待ちだけ、Delete は終わっていないタスクだけ（提案は却下）', () => {
  assert.deepEqual((['done', 'failed', 'cancelled'] as const).map(firstTab), ['result', 'result', 'result']);
  assert.deepEqual((['inbox', 'ready', 'scheduled', 'running', 'waiting'] as const).map(firstTab), ['details', 'details', 'details', 'details', 'details']);
  for (const status of ['done', 'failed', 'cancelled'] as const) assert.deepEqual(taskViewOps(status), { run: 'retry', remove: null }, status);
  for (const status of ['ready', 'scheduled'] as const) assert.deepEqual(taskViewOps(status), { run: 'runNow', remove: 'cancel' }, status);
  for (const status of ['running', 'waiting'] as const) assert.deepEqual(taskViewOps(status), { run: null, remove: 'cancel' }, status);
  assert.deepEqual(taskViewOps('inbox'), { run: null, remove: 'reject' });
  for (const status of ['done', 'failed', 'cancelled'] as const) assert.deepEqual(taskViewOps(status, true), { run: null, remove: null }, `${status}: no Retry for a Build of an earlier plan`);
});

test('TaskView の説明: 持ち主のタスクは本文の頭、提案は「なぜ」。AI への指示の本文（Build・受け入れの項目つき、beat が作ったタスク）は出さない', () => {
  assert.equal(taskDescription({ origin: 'user', body: '# Export\n\nMake a **CSV** export.' }), 'Export Make a CSV export.');
  assert.equal(taskDescription({ origin: 'user', body: 'Build the product as planned. Read the plan with mesh_read', acceptance_items: '["A-1"]' }), '');
  assert.equal(taskDescription({ origin: 'self', body: 'internal instruction' }), '');
  assert.equal(taskDescription({ origin: 'curiosity', body: 'internal instruction' }), '');
  const proposal = { kind: 'feature' as const, why: 'Uploads restart from zero.', area: [], size: 'S' as const, goal: null, evidence: null, ledger: null };
  assert.equal(taskDescription({ origin: 'self', body: 'ignored', proposal }), 'Uploads restart from zero.');
  assert.equal([...taskDescription({ origin: 'user', body: 'x'.repeat(500) })].length, 201, '200 字で切る');
});

test('#/tasks/<id> の移す先: 生まれた会話があればその会話の欄。無ければ Kanban のカード（実行の会話へは行かない）。繰り返しのひな形と時刻待ちは Schedule', () => {
  const base = { id: 't/1', status: 'running' as const, cron: null, parent_id: null, conversation_id: 'run-conv' };
  assert.deepEqual(taskRoute({ ...base, created_in_conversation: 'home' }), { view: 'chat', id: 'home', taskId: 't/1' });
  assert.deepEqual(taskRoute({ ...base, created_in_conversation: null }), { view: 'kanban', taskId: 't/1' });
  assert.deepEqual(taskRoute(base), { view: 'kanban', taskId: 't/1' });
  assert.deepEqual(taskRoute({ ...base, status: 'ready', cron: '0 9 * * *' }), { view: 'schedule' });
  assert.deepEqual(taskRoute({ ...base, status: 'scheduled' }), { view: 'schedule' });
  assert.deepEqual(taskRoute({ ...base, status: 'done', cron: '0 9 * * *', parent_id: 'template' }), { view: 'kanban', taskId: 't/1' }, '繰り返しの 1 回分は Kanban に出る');
  assert.equal(sourceRoute(base), null);
  const child = { ...base, id: 'child', spawned_by: 'p', created_in_conversation: 'PARENT-RUN-CONV' };
  assert.equal(sourceRoute(child), null, '子タスクの生まれた会話は親の実行の会話なので、移す先にしない');
  assert.deepEqual(taskRoute(child), { view: 'kanban', taskId: 'child' });
  assert.deepEqual(sourceRoute({ ...child, spawned_by: null, created_in_conversation: 'home' }), { view: 'chat', id: 'home', taskId: 'child' });
  assert.equal(routeHash({ view: 'kanban', taskId: 't/1' }), '#/kanban/t/t%2F1');
  assert.deepEqual(parseRoute('#/kanban/t/t%2F1'), { view: 'kanban', taskId: 't/1' });
  assert.deepEqual(parseRoute('#/kanban'), { view: 'kanban' });
  assert.equal(routeHash({ view: 'kanban' }), '#/kanban');
  assert.deepEqual(parseRoute('#/tasks/t%2F1'), { view: 'task', id: 't/1' }, '古い知らせのリンクは経路として生きる');
});
