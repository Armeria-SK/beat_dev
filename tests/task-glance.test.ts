import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeChecklist } from '../src/tools/builtin/checklist-core.ts';
import { belongsToConversation, conversationTaskIds, GLANCE_DEPTH, taskGlance } from '../src/tasks/glance.ts';
import { taskApp } from './helpers/task-app.ts';

const glanceDeps = (s: Awaited<ReturnType<typeof taskApp>>, secrets: readonly string[] = []) => ({ db: s.app.db, kv: s.app.kv, tasks: s.app.tasks, runs: s.app.runs, secrets: () => secrets });

test('R-0: 会話のタスクは、その会話で作ったタスク・子・孫・質問の直しで、ほかの会話のタスクは入らない', async t => {
  const s = await taskApp(t);
  const root = s.userTask('root', { createdInConversation: 'cx' });
  const child = s.userTask('child', { spawnedBy: root.id });
  const grandchild = s.userTask('grandchild', { spawnedBy: child.id });
  const fix = s.userTask('fix');
  s.app.db.prepare("INSERT INTO questions (task_id, question, fix_task_id, created_at) VALUES (?, 'q?', ?, 1)").run(child.id, fix.id);
  const other = s.userTask('other', { createdInConversation: 'cy' });
  s.userTask('loose');
  const ids = conversationTaskIds(s.app.db, 'cx');
  assert.deepEqual(new Set(ids), new Set([root.id, child.id, grandchild.id, fix.id]));
  assert.ok(!ids.includes(other.id));
  assert.deepEqual(conversationTaskIds(s.app.db, 'cy'), [other.id]);
});

test('R-0: 子孫は深さ 8 で止まり、輪になった spawned_by でも止まる', async t => {
  const s = await taskApp(t);
  let parent = s.userTask('d0', { createdInConversation: 'cx' });
  const chain = [parent.id];
  for (let depth = 1; depth <= GLANCE_DEPTH + 2; depth++) {
    parent = s.userTask(`d${depth}`, { spawnedBy: parent.id });
    chain.push(parent.id);
  }
  assert.deepEqual(conversationTaskIds(s.app.db, 'cx'), chain.slice(0, GLANCE_DEPTH + 1));
  const a = s.userTask('loop-a', { createdInConversation: 'cz' });
  const b = s.userTask('loop-b', { spawnedBy: a.id });
  s.app.db.prepare('UPDATE tasks SET spawned_by = ? WHERE id = ?').run(b.id, a.id);
  assert.deepEqual(conversationTaskIds(s.app.db, 'cz'), [a.id, b.id]);
});

test('R-0: 考える役の回は入らず、繰り返しのひな形は 1 行（回は入らないが、ひな形の回として道具の相手にはなる）', async t => {
  const s = await taskApp(t);
  const template = s.userTask('every day', { createdInConversation: 'cx', cron: '0 9 * * *', timezone: 'UTC' });
  const run = s.app.tasks.spawnNow(template.id)!;
  const scout = s.app.tasks.create({ title: 'scout', origin: 'self', actor: 'beat', createdInConversation: 'cx', scoutRun: true });
  assert.deepEqual(conversationTaskIds(s.app.db, 'cx'), [template.id]);
  assert.ok(belongsToConversation(s.app.db, 'cx', run));
  assert.ok(!belongsToConversation(s.app.db, 'cx', scout));
  assert.ok(!belongsToConversation(s.app.db, 'cy', run));
});

test('R-0: 進み具合は受け入れの項目、無ければタスクの会話の Checklist、どちらも無ければ null', async t => {
  const s = await taskApp(t);
  const build = s.userTask('build', { createdInConversation: 'cx', projectId: 'p1', acceptanceItems: ['A-1', 'A-2', 'A-3'] });
  const item = (id: string) => ({ id, result: `result ${id}`, source: { kind: 'ai_added' }, check: { kind: 'look' }, state: 'open', evidence: [], changedIn: null, removedIn: null });
  const doc = { schema: 1, version: 1, language: 'en', items: ['A-1', 'A-2', 'A-3'].map(item), notDoing: [] };
  const states = { 'A-1': { state: 'met', evidence: [], by: 'gate', taskId: build.id, at: 1 }, 'A-2': { state: 'unverified', evidence: [], by: 'gate', taskId: build.id, at: 1 } };
  s.app.db.prepare("INSERT INTO acceptance_versions (project_id, version, hash, content, source, created_at, item_states) VALUES ('p1', 1, 'h', ?, 'build', 1, ?)").run(JSON.stringify(doc), JSON.stringify(states));
  const deps = glanceDeps(s);
  assert.deepEqual(taskGlance(deps, s.app.tasks.get(build.id)!, 'cx').progress, { kind: 'items', done: 1, total: 3 });
  const plain = s.userTask('plain', { createdInConversation: 'cx' });
  assert.equal(taskGlance(deps, plain, 'cx').progress, null);
  s.app.db.prepare("UPDATE tasks SET conversation_id = 'task-conv' WHERE id = ?").run(plain.id);
  writeChecklist(s.app.kv, 'task-conv', [{ text: 'a', status: 'done' }, { text: 'b', status: 'in_progress' }], false, 1);
  assert.deepEqual(taskGlance(deps, s.app.tasks.get(plain.id)!, 'cx').progress, { kind: 'checklist', done: 1, total: 2 });
});

test('R-0: 結果の 1 行目は 200 字まで・秘密を伏せる。外を読んだ印は文の経過かタスクの会話の外を読んだ回', async t => {
  const s = await taskApp(t);
  const task = s.userTask('result', { createdInConversation: 'cx' });
  const secret = 'sk-ant-api03-' + 'x'.repeat(40);
  s.app.tasks.finish(task.id, 'done', `\n  first ${secret} ${'y'.repeat(300)}\nsecond line`, 'beat');
  const deps = glanceDeps(s, [secret]);
  const glance = taskGlance(deps, s.app.tasks.get(task.id)!, 'cx');
  assert.equal(glance.result_line!.length, 201);
  assert.ok(glance.result_line!.endsWith('…'));
  assert.ok(glance.result_line!.startsWith('first '));
  assert.ok(!glance.result_line!.includes(secret.slice(0, 20)));
  assert.equal(glance.tainted, false);
  assert.equal(glance.in_chat, false);

  const viaEvent = s.userTask('text tainted', { createdInConversation: 'cx' });
  s.app.tasks.markUntrusted(viaEvent.id, 'beat', 'read outside');
  assert.equal(taskGlance(deps, viaEvent, 'cx').tainted, true);

  const viaRun = s.userTask('run tainted', { createdInConversation: 'cx' });
  s.app.db.prepare("UPDATE tasks SET conversation_id = 'task-conv-2' WHERE id = ?").run(viaRun.id);
  s.app.runs.start('task-run-1', 'task', 'task-conv-2');
  s.app.runs.markTainted('task-run-1');
  assert.equal(s.app.tasks.textTainted(viaRun.id), false);
  assert.equal(taskGlance(deps, s.app.tasks.get(viaRun.id)!, 'cx').tainted, true);
});
