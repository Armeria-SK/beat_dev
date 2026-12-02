import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reply } from './helpers.ts';
import { taskApp, toolCall } from './helpers/task-app.ts';

type App = Awaited<ReturnType<typeof taskApp>>;

const toolResult = (s: App, conversationId: string, name: string): { content: string; isError?: boolean } => {
  const found = s.app.conversations.messages(conversationId).map(m => m.message).filter(m => m.role === 'tool' && m.name === name).at(-1);
  assert.ok(found && found.role === 'tool', `no result of ${name}`);
  return { content: found.content, ...(found.isError ? { isError: true } : {}) };
};

async function status(s: App, conversationId: string, args: Record<string, unknown> = {}) {
  s.adapter().scripts.push(toolCall('task_status', args), reply('ok'));
  await s.chat('how are the tasks?', conversationId);
  return toolResult(s, conversationId, 'task_status');
}

const madeIn = (s: App, title: string, conversationId: string, extra: Parameters<App['userTask']>[1] = {}) => s.userTask(title, { createdInConversation: conversationId, ...extra });

test('R-1: id なしで、この会話のタスクだけを 1 行ずつ（状態・進み具合・次の一手）。ほかの会話のタスクは出ない', async t => {
  const s = await taskApp(t);
  const mine = madeIn(s, 'write the report', 'c1', { nextAction: 'collect numbers' });
  const child = s.userTask('child part', { spawnedBy: mine.id });
  madeIn(s, 'not mine', 'c2');
  const out = await status(s, 'c1');
  assert.match(out.content, /^Tasks of this conversation \(/u);
  assert.match(out.content, new RegExp(`\\[${mine.id.slice(0, 8)}\\] ready.*"write the report" next: collect numbers`, 'u'));
  assert.match(out.content, new RegExp(`\\[${child.id.slice(0, 8)}\\] ready.*"child part"`, 'u'));
  assert.ok(!out.content.includes('not mine'));
  assert.match(out.content, /End of task status$/u);
});

test('R-1: id ありで 1 つを詳しく。ほかの会話のタスクの id は、在っても断る', async t => {
  const s = await taskApp(t);
  const mine = madeIn(s, 'deep one', 'c1');
  s.app.tasks.update(mine.id, { appendNote: 'looked at the logs' }, 'beat');
  s.app.tasks.finish(mine.id, 'done', 'All fine.\nDetails here.', 'beat');
  const other = madeIn(s, 'other chat task', 'c2');
  const detail = await status(s, 'c1', { id: mine.id.slice(0, 8) });
  assert.match(detail.content, /Task \[\w{8}\] "deep one"\nStatus: done/u);
  assert.match(detail.content, /Result:\nAll fine\.\nDetails here\./u);
  assert.match(detail.content, /Recent history \(newest first\):\n- .* done: All fine\. Details here\.\n- .* note: looked at the logs/u);
  const refused = await status(s, 'c1', { id: other.id });
  assert.equal(refused.isError, true);
  assert.match(refused.content, /is not a task of this conversation/u);
  assert.ok(!refused.content.includes('other chat task'));
});

test('R-1: 実行待ちのタスクは、ワーカーの待つ理由（1 時間の上限）を出す', async t => {
  const s = await taskApp(t, c => { c.worker.maxRunsPerHour = 1; c.providers[0]!.maxParallel = 2; });
  madeIn(s, 'queued', 'c1');
  s.app.runs.start('earlier-task-run', 'task', 'some-task-conv');
  const out = await status(s, 'c1');
  assert.match(out.content, /ready \(the hourly run limit is reached; it can start at .+\).*"queued"/u);
});

test('R-1: タスクの会話が外を読んだだけ（文の経過は無い）でも fetched になり、会話の実行に外を読んだ印が付く', async t => {
  const s = await taskApp(t);
  const plain = madeIn(s, 'clean', 'c1');
  await status(s, 'c1');
  const first = s.app.db.prepare("SELECT tainted FROM engine_runs WHERE conversation_id = 'c1' AND kind = 'chat' ORDER BY started_at DESC, rowid DESC LIMIT 1").get() as { tainted: number };
  assert.equal(first.tainted, 0, 'a clean task does not taint the chat');

  s.app.db.prepare("UPDATE tasks SET conversation_id = 'task-conv' WHERE id = ?").run(plain.id);
  s.app.runs.start('task-run', 'task', 'task-conv');
  s.app.runs.markTainted('task-run');
  assert.equal(s.app.tasks.textTainted(plain.id), false);
  const out = await status(s, 'c1', { id: plain.id });
  assert.match(out.content, /has read outside text/u);
  const second = s.app.db.prepare("SELECT tainted FROM engine_runs WHERE conversation_id = 'c1' AND kind = 'chat' ORDER BY started_at DESC, rowid DESC LIMIT 1").get() as { tainted: number };
  assert.equal(second.tainted, 1);
  assert.equal(s.app.conversations.everTainted('c1'), true);
});

test('R-1: 会話の実行にだけ渡る（タスク・振り返り・子の担当には出ない）。計画モードでも使える', async t => {
  const s = await taskApp(t);
  assert.ok(s.app.tools.forRun('chat').some(tool => tool.name === 'task_status'));
  for (const kind of ['task', 'review', 'agent'] as const) assert.ok(!s.app.tools.forRun(kind).some(tool => tool.name === 'task_status'), kind);
  madeIn(s, 'in plan mode', 'cp');
  s.app.conversations.ensure('cp', { permissionMode: 'plan' });
  const out = await status(s, 'cp');
  assert.ok(!out.isError, out.content);
  assert.match(out.content, /"in plan mode"/u);
});

test('R-1: タスクが無ければそう言う', async t => {
  const s = await taskApp(t);
  assert.equal((await status(s, 'c1')).content, 'This conversation has no tasks');
});
