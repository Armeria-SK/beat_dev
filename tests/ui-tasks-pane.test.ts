import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ConversationTask } from '../web/src/api.ts';
import { openable, tabOrder } from '../web/src/ui/panes.ts';
import { parseRoute, routeHash } from '../web/src/ui/routes.ts';
import { arrangeTasks, canStop, FINISHED_SHOWN, progressPercent, taskTone, waitingStep } from '../web/src/ui/tasks-pane.ts';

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
  assert.deepEqual((['running', 'ready', 'waiting', 'done', 'inbox', 'scheduled'] as const).filter(canStop), ['running', 'ready', 'waiting']);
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
