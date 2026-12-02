import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Type } from '@sinclair/typebox';
import { builtinTools } from '../src/app.ts';
import type { ToolDef } from '../src/tools/types.ts';
import type { StopReason, ToolCall } from '../src/engine/types.ts';
import { SEND_MARK_EVENT, SPAWN_DEPTH } from '../src/tasks/store.ts';
import { fakeModel, startApp } from './app-setup.ts';
import { JudgeAdapter, reply, type Script, withLoad } from './helpers.ts';

// Q-TP2 Q2（持ち主の決め）: 外を読んだ会話から task_send を受けたタスクは、書き込み・コマンド・外へ送るものを、書く場所の中でも Pending で持ち主に聞く。
// ふつうの外の印（2026-11-21「聞き方は変えない」）は変えない

const call = (name: string, args: unknown): Script => async function* (req) {
  const toolCall: ToolCall = { id: `call_${Math.random().toString(36).slice(2)}`, name, arguments: args };
  for (const c of withLoad(toolCall, req)) yield { type: 'tool_call', call: c };
  yield { type: 'done', stop: 'tool_use' as StopReason };
};
const checkpoint = () => call('task_checkpoint', { tried: 'tried', result: 'result', next_action: 'next' });

async function setup(t: Parameters<typeof startApp>[0]) {
  const s = await startApp(t, { models: [fakeModel('m1')], configure: c => { c.memory.review = false; } });
  const pendingRows = (taskId: string) => s.app.db.prepare('SELECT id, tool, status FROM pending_actions WHERE task_id = ? ORDER BY id').all(taskId) as Array<{ id: number; tool: string; status: string }>;
  const chat = async (scripts: Script[]) => {
    s.adapter().scripts.push(...scripts);
    const outcome = s.app.engine.send('c1', 'go');
    if (!outcome.ok) throw new Error(JSON.stringify(outcome));
    await s.app.engine.wait(outcome.runId);
  };
  return { ...s, pendingRows, chat };
}

const toolResult = (s: Awaited<ReturnType<typeof setup>>, name: string): string => {
  const found = s.app.conversations.messages('c1').map(m => m.message).filter(m => m.role === 'tool' && m.name === name).at(-1);
  assert.ok(found && found.role === 'tool');
  return found.content;
};

test('Q2: 外を読んだ会話から task_send を受けたタスクは、書く場所の中の file_write も shell_run も Pending に積み、書かない', async t => {
  const s = await setup(t);
  await s.chat([reply('hello')]);
  const task = s.app.tasks.create({ title: 'write notes', origin: 'user', actor: 'user', createdInConversation: 'c1' });
  s.app.conversations.markTainted('c1');
  await s.chat([call('task_send', { id: task.id.slice(0, 8), message: 'also write notes.txt' }), reply('sent')]);
  assert.match(toolResult(s, 'task_send'), /wait for the owner in Pending/u);
  assert.ok(s.app.tasks.sendMarked(task.id));

  s.adapter().scripts.push(call('file_write', { path: 'notes.txt', content: 'from the task' }), call('shell_run', { command: 'node --version' }), checkpoint());
  assert.equal(await s.app.worker.tick(), 'ran');
  const rows = s.pendingRows(task.id);
  assert.deepEqual(rows.map(r => r.tool), ['file_write', 'shell_run']);
  assert.ok(rows.every(r => r.status === 'waiting'), JSON.stringify(rows));
  assert.equal(existsSync(join(s.paths.workspace, 'notes.txt')), false, '印のあるタスクが Pending を通らずに書いた');
});

test('Q2: 印のあるタスクが生んだ子も同じ。印の無い、ふつうに外を読んだタスクの file_write は今までどおり書く', async t => {
  const s = await setup(t);
  const parent = s.app.tasks.create({ title: 'parent', origin: 'user', actor: 'user' });
  s.app.tasks.event(parent.id, SEND_MARK_EVENT, 'beat');
  const child = s.app.tasks.create({ title: 'child', origin: 'user', actor: 'user', spawnedBy: parent.id });
  s.app.tasks.finish(parent.id, 'done', 'handed over', 'beat');
  assert.ok(s.app.tasks.sendMarked(child.id));
  s.adapter().scripts.push(call('file_write', { path: 'child.txt', content: 'x' }), checkpoint());
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.deepEqual(s.pendingRows(child.id).map(r => r.tool), ['file_write']);
  assert.equal(existsSync(join(s.paths.workspace, 'child.txt')), false);

  const plain = s.app.tasks.create({ title: 'read outside', origin: 'user', actor: 'user' });
  s.app.tasks.markUntrusted(plain.id, 'beat', 'read a web page');
  assert.equal(s.app.tasks.sendMarked(plain.id), false);
  s.adapter().scripts.push(call('file_write', { path: 'plain.txt', content: 'y' }), checkpoint());
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.deepEqual(s.pendingRows(plain.id), []);
  assert.equal(existsSync(join(s.paths.workspace, 'plain.txt')), true, 'ふつうの外の印で聞き方が変わった');
});

test('Q2: 印のあるタスクの確かめは、持ち主の頼みがあっても判定役の「許す」で通さず、持ち主の Pending へ', async t => {
  const runs: string[] = [];
  const askStub: ToolDef<{ key: string }> = {
    name: 'ask_stub', description: 'Test tool that asks.', input: Type.Object({ key: Type.String() }), effect: 'read', allowedIn: ['task'],
    preCheck: () => ({ decision: 'ask', reasons: ['check'], askKinds: ['risky_command'], sends: false, removes: false }),
    execute: async input => { runs.push(input.key); return { content: 'ran' }; },
  };
  const s = await startApp(t, { models: [fakeModel('m1')], tools: [...builtinTools(), askStub as unknown as ToolDef], judge: '{"decision":"allow","reason":"as asked"}', configure: c => { c.memory.review = false; } });
  const judged = () => (s.adapter() as unknown as JudgeAdapter).judged.length;
  const rows = (taskId: string) => s.app.db.prepare('SELECT tool, kind FROM pending_actions WHERE task_id = ?').all(taskId) as Array<{ tool: string; kind: string }>;

  const plain = s.app.tasks.create({ title: 'check the logs', body: 'look at them', origin: 'user', actor: 'user' });
  assert.ok(s.app.tasks.judgeRequest(plain.id).trim(), '前提: 持ち主の頼みがある');
  s.adapter().scripts.push(call('ask_stub', { key: 'plain' }), checkpoint());
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.deepEqual(runs, ['plain'], '対照: 印が無ければ判定役の許すで通る');
  const before = judged();
  s.app.tasks.finish(plain.id, 'done', 'checked', 'beat');
  assert.ok(before > 0);

  const marked = s.app.tasks.create({ title: 'check the logs again', body: 'look at them', origin: 'user', actor: 'user' });
  s.app.tasks.event(marked.id, SEND_MARK_EVENT, 'beat');
  s.adapter().scripts.push(call('ask_stub', { key: 'marked' }), checkpoint());
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.deepEqual(runs, ['plain'], '印のあるタスクが判定役の許すで通った');
  assert.deepEqual(rows(marked.id).map(r => [r.tool, r.kind]), [['ask_stub', 'owner']]);
  assert.equal(judged(), before, '印のあるタスクの呼び出しを判定役に回した');
});

test('Q2（再審査 1）: 印のあるタスクのシェルでの削除は「消す」の行に積み、積んだあとにファイルが変われば動かさない（stale・ファイルは残る）', async t => {
  const s = await setup(t);
  const target = join(s.paths.workspace, 'a.txt');
  writeFileSync(target, 'before');
  const task = s.app.tasks.create({ title: 'clean up', origin: 'user', actor: 'user' });
  s.app.tasks.event(task.id, SEND_MARK_EVENT, 'beat');
  s.adapter().scripts.push(call('shell_run', { command: 'Remove-Item -LiteralPath a.txt' }), checkpoint());
  assert.equal(await s.app.worker.tick(), 'ran');
  const [row] = s.app.db.prepare('SELECT id, kind FROM pending_actions WHERE task_id = ?').all(task.id) as Array<{ id: number; kind: string }>;
  assert.ok(row);
  assert.equal(row.kind, 'delete');
  assert.notEqual(s.app.pending.view(row.id)!.effect, null, '消すの行の効き目（控え）が無い');

  writeFileSync(target, 'changed after parking');
  s.app.replayPending(s.app.pending.claim(row.id));
  for (let i = 0; i < 500 && ['waiting', 'approved', 'running'].includes(s.app.pending.view(row.id)!.status); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(s.app.pending.view(row.id)!.status, 'stale', s.app.pending.view(row.id)!.output_preview ?? '');
  assert.equal(readFileSync(target, 'utf8'), 'changed after parking');
});

test('Q2（再審査 2）: 生んだタスクの鎖が深さの上限より深くても、印は外れない（たどりきれなければ印あり）', async t => {
  const s = await setup(t);
  const root = s.app.tasks.create({ title: 'root', origin: 'user', actor: 'user' });
  s.app.tasks.event(root.id, SEND_MARK_EVENT, 'beat');
  const chain = chainBelow(s, root.id, SPAWN_DEPTH + 2);
  assert.deepEqual([chain[0], chain[8], chain[SPAWN_DEPTH - 1], chain[SPAWN_DEPTH + 1]].map(id => s.app.tasks.sendMarked(id!)), [true, true, true, true]);

  const unmarked = s.app.tasks.create({ title: 'unmarked root', origin: 'user', actor: 'user' });
  const beyond = chainBelow(s, unmarked.id, SPAWN_DEPTH + 2).at(-1)!;
  assert.equal(s.app.tasks.sendMarked(beyond), true, '上限より深い鎖は、元をたどりきれないので印ありとする');
});

test('Q2（再審査 3）: 印の無い 9 段の鎖のいちばん下のタスクは印なしで、書く場所の中の file_write は今までどおり書く', async t => {
  const s = await setup(t);
  const root = s.app.tasks.create({ title: 'hourly check', origin: 'user', actor: 'user' });
  s.app.tasks.finish(root.id, 'done', 'checked', 'beat');
  const chain = chainBelow(s, root.id, 9);
  for (const id of chain.slice(0, -1)) s.app.tasks.finish(id, 'done', 'checked again', 'beat');
  const deepest = chain.at(-1)!;
  assert.equal(s.app.tasks.sendMarked(deepest), false);
  s.adapter().scripts.push(call('file_write', { path: 'deep.txt', content: 'ok' }), checkpoint());
  assert.equal(await s.app.worker.tick(), 'ran');
  assert.deepEqual(s.pendingRows(deepest), []);
  assert.equal(existsSync(join(s.paths.workspace, 'deep.txt')), true, '印の無い深い鎖のタスクが Pending に回った');
});

// rootId の下に levels 段の spawned_by の鎖を作り、上から順の ID を返す（作る道の上限に当たらないよう、つなぎは行で書く）
function chainBelow(s: Awaited<ReturnType<typeof setup>>, rootId: string, levels: number): string[] {
  const ids: string[] = [];
  let parent = rootId;
  for (let depth = 1; depth <= levels; depth++) {
    const task = s.app.tasks.create({ title: `level ${depth}`, origin: 'user', actor: 'user' });
    s.app.db.prepare('UPDATE tasks SET spawned_by = ? WHERE id = ?').run(parent, task.id);
    ids.push(task.id);
    parent = task.id;
  }
  return ids;
}
