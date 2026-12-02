import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SCOUT_RUN } from '../src/tasks/store.ts';
import { writeChecklist } from '../src/tools/builtin/checklist-core.ts';
import { taskApp } from './helpers/task-app.ts';

// task-pane P-1: GET /api/conversations/:id/tasks — 会話から生まれたタスク（子・質問の直しを含む）を 1 行ずつ。Tasks の欄が読む口

const CHAT = 'chat-tasks-1';
const OTHER = 'chat-tasks-2';
const SECRET = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';

test('P-1: 会話のタスク・その子・質問の直しが入り、ほかの会話のタスクと考える役の回は入らない', async t => {
  const { app, api, userTask } = await taskApp(t);
  app.conversations.ensure(CHAT);
  app.conversations.ensure(OTHER);
  const root = userTask('Root', { createdInConversation: CHAT });
  const child = userTask('Child', { spawnedBy: root.id });
  const grandchild = userTask('Grandchild', { spawnedBy: child.id });
  const fix = userTask('Fix from answer');
  app.db.prepare("INSERT INTO questions (task_id, question, fix_task_id, created_at) VALUES (?, 'Which?', ?, 1)").run(grandchild.id, fix.id);
  userTask('Elsewhere', { createdInConversation: OTHER });
  userTask('Loose');
  const scout = userTask('Scout run', { createdInConversation: CHAT });
  app.db.prepare('UPDATE tasks SET proposed_by = ? WHERE id = ?').run(SCOUT_RUN, scout.id);

  const res = await api(`/api/conversations/${CHAT}/tasks`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.tasks.map((row: { title: string }) => row.title), ['Root', 'Child', 'Grandchild', 'Fix from answer']);
  const other = await api(`/api/conversations/${OTHER}/tasks`);
  assert.deepEqual(other.body.tasks.map((row: { title: string }) => row.title), ['Elsewhere']);
});

test('P-1: 輪になった spawned_by でも止まる', async t => {
  const { app, api, userTask } = await taskApp(t);
  app.conversations.ensure(CHAT);
  const a = userTask('A', { createdInConversation: CHAT });
  const b = userTask('B', { spawnedBy: a.id });
  app.db.prepare('UPDATE tasks SET spawned_by = ? WHERE id = ?').run(b.id, a.id);
  const res = await api(`/api/conversations/${CHAT}/tasks`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.tasks.map((row: { title: string }) => row.title), ['A', 'B']);
});

test('P-1: 無い会話は 404（ほかの会話の口と同じ）', async t => {
  const { api } = await taskApp(t);
  const res = await api('/api/conversations/no-such-chat/tasks');
  assert.equal(res.status, 404);
  assert.equal(res.body.error, 'not_found');
});

test('P-1: 1 行の中身。結果の 1 行目と次の一手は秘密を伏せ、進み具合はタスクの会話の Checklist から', async t => {
  const { app, api, userTask } = await taskApp(t);
  app.conversations.ensure(CHAT);
  const task = userTask('Ship it', { createdInConversation: CHAT, nextAction: `use ${SECRET}` });
  app.db.prepare("UPDATE tasks SET status = 'done', result_summary = ?, conversation_id = 'task-conv-1' WHERE id = ?").run(`Pushed with ${SECRET}\nsecond line`, task.id);
  writeChecklist(app.kv, 'task-conv-1', [{ text: 'a', status: 'done' }, { text: 'b', status: 'pending' }], false, 1);

  const res = await api(`/api/conversations/${CHAT}/tasks`);
  const [row] = res.body.tasks;
  assert.equal(row.id, task.id);
  assert.equal(row.status, 'done');
  assert.equal(row.conversation_id, 'task-conv-1');
  assert.equal(row.in_chat, false);
  assert.equal(row.result_line, 'Pushed with [REDACTED]');
  assert.equal(row.next_action, 'use [REDACTED]');
  assert.deepEqual(row.progress, { kind: 'checklist', done: 1, total: 2 });
  assert.equal(row.tainted, false);
  assert.ok(!JSON.stringify(res.body).includes(SECRET), '秘密の文字がどこにも出ない');
});

test('P-1: 外を読んだ印。文の印（textTainted）か、タスクの会話の外を読んだ実行で tainted', async t => {
  const { app, api, userTask } = await taskApp(t);
  app.conversations.ensure(CHAT);
  const clean = userTask('Clean', { createdInConversation: CHAT });
  const marked = userTask('Marked', { createdInConversation: CHAT });
  app.tasks.markUntrusted(marked.id, 'system', 'read outside');
  const ran = userTask('Ran outside', { createdInConversation: CHAT });
  app.conversations.create({ id: 'task-conv-2', kind: 'task' });
  app.db.prepare("UPDATE tasks SET conversation_id = 'task-conv-2' WHERE id = ?").run(ran.id);
  app.runs.start('run-outside', 'task', 'task-conv-2');
  app.runs.markTainted('run-outside');

  const res = await api(`/api/conversations/${CHAT}/tasks`);
  const byTitle = Object.fromEntries(res.body.tasks.map((row: { title: string; tainted: boolean }) => [row.title, row.tainted]));
  assert.deepEqual(byTitle, { Clean: false, Marked: true, 'Ran outside': true });
  assert.ok(clean);
});

test('P-1: 待つ理由は worker の waitReason をそのまま（止めている間は paused）', async t => {
  const { app, api, userTask } = await taskApp(t);
  app.conversations.ensure(CHAT);
  const task = userTask('Queued', { createdInConversation: CHAT });
  app.worker.setPaused(true);
  const res = await api(`/api/conversations/${CHAT}/tasks`);
  assert.deepEqual(res.body.tasks[0].wait, { kind: 'paused' });
  assert.deepEqual(res.body.tasks[0].wait, app.worker.waitReason(app.tasks.get(task.id)!));
  app.worker.setPaused(false);
  const after = await api(`/api/conversations/${CHAT}/tasks`);
  assert.equal(after.body.tasks[0].wait?.kind === 'paused', false);
});

test('P-2: Runs の行にタスクと、タスクを作った会話（欄で開く行き先）が付く。会話の実行と考える役の回には付かない', async t => {
  const { app, api, userTask } = await taskApp(t);
  app.conversations.ensure(CHAT);
  const task = userTask('Pane me', { createdInConversation: CHAT });
  app.conversations.create({ id: 'task-conv-3', kind: 'task' });
  app.db.prepare("UPDATE tasks SET conversation_id = 'task-conv-3' WHERE id = ?").run(task.id);
  app.runs.start('run-task', 'task', 'task-conv-3');
  app.runs.start('run-chat', 'chat', CHAT);
  const scout = userTask('Scout run', { createdInConversation: CHAT });
  app.conversations.create({ id: 'scout-conv', kind: 'task' });
  app.db.prepare("UPDATE tasks SET conversation_id = 'scout-conv', proposed_by = ? WHERE id = ?").run(SCOUT_RUN, scout.id);
  app.runs.start('run-scout', 'task', 'scout-conv');
  app.db.prepare("INSERT INTO tool_calls (id, run_id, conversation_id, tool, input, decision, decided_by, ok, created_at) VALUES ('tc1', 'run-task', 'task-conv-3', 'file_read', '{}', 'allow', 'policy', 1, 1)").run();

  const runs = (await api('/api/runs')).body.runs as Array<{ id: string; pane_task_id: string | null; pane_home: string | null }>;
  const byId = Object.fromEntries(runs.map(run => [run.id, [run.pane_task_id, run.pane_home]]));
  assert.deepEqual(byId['run-task'], [task.id, CHAT]);
  assert.deepEqual(byId['run-chat'], [null, null]);
  assert.deepEqual(byId['run-scout'], [null, null]);
  const calls = (await api('/api/tool-calls')).body.toolCalls as Array<{ id: string; pane_task_id: string | null; pane_home: string | null }>;
  const call = calls.find(row => row.id === 'tc1')!;
  assert.deepEqual([call.pane_task_id, call.pane_home], [task.id, CHAT]);
});
