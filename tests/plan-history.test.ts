import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { builtinTools } from '../src/app.ts';
import type { StopReason, ToolCall } from '../src/engine/types.ts';
import { pendingDecided } from '../src/tasks/pending-wake.ts';
import type { PendingChange } from '../src/pending/store.ts';
import { fakeModel, settled, startApp } from './app-setup.ts';
import { reply, tempDir, type Script, withLoad } from './helpers.ts';

const call = (name: string, args: unknown): Script => async function* (req) {
  const toolCall: ToolCall = { id: `call_${Math.random().toString(36).slice(2)}`, name, arguments: args };
  for (const c of withLoad(toolCall, req)) yield { type: 'tool_call', call: c };
  yield { type: 'done', stop: 'tool_use' as StopReason };
};

interface PlanWire { content: string | null; hash: string | null; built_hash: string | null; n: number; sealed?: boolean; build_task_id?: string | null; build_status?: string | null; reviewLocked: boolean }
interface Entry { n: number; title: string; current: boolean; build_task_id: string | null; build_status: string | null }

async function setup(t: Parameters<typeof startApp>[0]) {
  const products = realpathSync.native(tempDir(t as never));
  const s = await startApp(t, { models: [fakeModel('m1')], projectFolderExempt: [products], tools: builtinTools() });
  mkdirSync(join(products, 'shop'));
  const shop = (await s.json('/api/projects', 'POST', { root: join(products, 'shop') })).body.project as { id: string };
  const conv = s.app.conversations.create({ projectId: shop.id }).id;
  const base = `/api/projects/${shop.id}`;
  const plan = async (n?: number) => (await s.json(`${base}/plan?conversationId=${conv}${n === undefined ? '' : `&n=${n}`}`, 'GET')).body.plan as PlanWire;
  const plans = async () => (await s.json(`${base}/plans?conversationId=${conv}`, 'GET')).body.plans as Entry[];
  const put = async (content: string, extra: Record<string, unknown> = {}) => s.json(`${base}/plan`, 'PUT', { content, baseHash: (await plan()).hash, conversationId: conv, ...extra });
  const acceptanceHash = async () => (await s.json(`${base}/acceptance?conversationId=${conv}`, 'GET')).body.acceptance.hash as string | null;
  const build = async (extra: Record<string, unknown> = {}) => s.json(`${base}/build`, 'POST', { planHash: (await plan()).hash, acceptanceHash: await acceptanceHash(), conversationId: conv, ...extra });
  const aiWrite = async (content: string) => {
    s.adapter().scripts = [call('plan_write', { content }), reply('ok')];
    const sent = await s.json(`/api/conversations/${conv}/messages`, 'POST', { text: 'write the plan', projectId: shop.id });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    await settled(s.app, sent.body.runId);
    return s.adapter().calls.flatMap(c => c.messages).filter(m => m.role === 'tool').map(m => String(m.content)).at(-1) ?? '';
  };
  const finish = (taskId: string, status: 'done' | 'failed') => s.app.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, taskId);
  const historyFile = (n: number) => join(s.paths.projects, shop.id, 'conversation-plans', `${conv}.history`, `${n}.md`);
  const first = async () => {
    await put('# Plan one\nstep-one');
    const built = await build();
    assert.equal(built.status, 201, JSON.stringify(built.body));
    return built.body.task as { id: string };
  };
  return { ...s, shop, conv, plan, plans, put, build, aiWrite, finish, historyFile, first };
}

test('plan-history: while the Build is open, a plan_write changes the same plan; no history, built_hash stays', async t => {
  const s = await setup(t);
  const task = await s.first();
  const builtHash = (await s.plan()).hash;
  const said = await s.aiWrite('# Plan one\nstep-one, edited during the build');
  assert.doesNotMatch(said, /plan 2/u);
  const now = await s.plan();
  assert.equal(now.content, '# Plan one\nstep-one, edited during the build');
  assert.equal(now.built_hash, builtHash);
  assert.equal(existsSync(s.historyFile(1)), false);
  assert.deepEqual((await s.plans()).map(p => [p.n, p.current, p.build_task_id]), [[1, true, task.id]]);
});

test('plan-history: after the Build is done, plan_write starts plan 2; plan 1 is kept as it was, built_hash of plan 2 is null, the history row names the Build', async t => {
  const s = await setup(t);
  const task = await s.first();
  const one = await s.plan();
  s.finish(task.id, 'done');
  const said = await s.aiWrite('# Plan two\nstep-two');
  assert.match(said, /plan 2 of this conversation: plan 1 was built/u);
  assert.equal(readFileSync(s.historyFile(1), 'utf8'), '# Plan one\nstep-one');
  const now = await s.plan();
  assert.deepEqual([now.content, now.built_hash], ['# Plan two\nstep-two', null]);
  const list = await s.plans();
  assert.deepEqual(list.map(p => [p.n, p.title, p.current, p.build_task_id, p.build_status]), [[1, 'Plan one', false, task.id, 'done'], [2, 'Plan two', true, null, null]]);
  const old = await s.plan(1);
  assert.deepEqual([old.n, old.content, old.hash, old.built_hash, old.sealed, old.build_task_id, old.build_status, old.reviewLocked], [1, '# Plan one\nstep-one', one.hash, one.hash, true, task.id, 'done', true]);
  assert.equal((await s.plan(2)).content, '# Plan two\nstep-two', 'n of the current plan reads the current plan');
  await s.aiWrite('# Plan two\nstep-two, again');
  assert.equal((await s.plans()).length, 2, 'rewriting an unbuilt plan 2 stays plan 2');
});

test('plan-history: the owner\'s save follows the same rule, also after a failed or cancelled Build; an unbuilt plan is rewritten in place', async t => {
  const s = await setup(t);
  await s.put('# Draft\nfirst');
  await s.put('# Draft\nsecond');
  assert.deepEqual((await s.plans()).map(p => p.n), [1], 'no Build, no new plan');
  const built = await s.build();
  s.finish((built.body.task as { id: string }).id, 'failed');
  const saved = await s.put('# Owner plan two');
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual((await s.plans()).map(p => p.n), [1, 2]);
  assert.equal(readFileSync(s.historyFile(1), 'utf8'), '# Draft\nsecond');
  const edited = await s.json(`/api/projects/${s.shop.id}/acceptance/edit`, 'POST', { baseVersion: 1, ops: [{ op: 'add', item: { result: 'Second thing', check: { kind: 'look' } } }] });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const second = await s.build();
  assert.equal(second.status, 201, JSON.stringify(second.body));
  const cancelled = await s.json(`/api/tasks/${(second.body.task as { id: string }).id}/cancel`, 'POST', {});
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  await s.put('# Owner plan three');
  assert.deepEqual((await s.plans()).map(p => [p.n, p.build_status]), [[1, 'failed'], [2, 'cancelled'], [3, null]]);
});

test('plan-history: an earlier plan is read only (PUT, reviewed and build with its n are 409 plan.sealed); a missing n is 404; a second Build of plan 2 passes the unbuilt rule', async t => {
  const s = await setup(t);
  const task = await s.first();
  s.finish(task.id, 'done');
  await s.aiWrite('# Plan two');
  const put = await s.put('# Try to change plan one', { n: 1 });
  assert.deepEqual([put.status, put.body.code], [409, 'plan.sealed']);
  const reviewed = await s.json(`/api/projects/${s.shop.id}/plan/reviewed`, 'POST', { baseHash: (await s.plan(1)).hash, conversationId: s.conv, n: 1 });
  assert.deepEqual([reviewed.status, reviewed.body.code], [409, 'plan.sealed']);
  const old = await s.build({ n: 1, planHash: (await s.plan(1)).hash });
  assert.deepEqual([old.status, old.body.code], [409, 'plan.sealed']);
  assert.equal(readFileSync(s.historyFile(1), 'utf8'), '# Plan one\nstep-one');
  assert.equal((await s.json(`/api/projects/${s.shop.id}/plan?conversationId=${s.conv}&n=7`, 'GET')).status, 404);
  assert.equal((await s.json(`/api/projects/${s.shop.id}/plan?conversationId=${s.conv}&n=0`, 'GET')).status, 400);

  const frozen = await s.build();
  assert.deepEqual([frozen.status, frozen.body.code], [409, 'build.frozen'], 'nothing new to build: the frozen items stay frozen');
  await s.json(`/api/projects/${s.shop.id}/acceptance/edit`, 'POST', { baseVersion: 1, ops: [{ op: 'add', item: { result: 'New for plan two', check: { kind: 'look' } } }] });
  const second = await s.build({ n: 2 });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.equal(second.body.task.acceptance_items, '["A-1"]', 'only the new item');
  assert.equal((await s.plan()).built_hash, (await s.plan()).hash);
  assert.deepEqual((await s.plans()).map(p => [p.n, p.build_task_id]), [[1, task.id], [2, second.body.task.id]]);
});

test('plan-history: deleting the conversation removes the history files and keys; the history is never read through the mesh', async t => {
  const s = await setup(t);
  const task = await s.first();
  s.finish(task.id, 'done');
  await s.aiWrite('# Plan two');
  assert.ok(existsSync(s.historyFile(1)));
  for (const file of [`conversation-plans/${s.conv}.history/1.md`, `Conversation-Plans\\${s.conv}.history\\1.md`, `./conversation-plans/${s.conv}.history/1.md`]) {
    assert.throws(() => s.app.mesh.read(s.shop.id, { file }, 4000, 'en', s.conv), (e: Error) => !/step-one/u.test(e.message), file);
  }
  assert.doesNotMatch(s.app.mesh.search(s.shop.id, { query: 'step-one' }, 4000, 'en', s.conv).content, /step-one/u);
  assert.doesNotMatch(s.app.mesh.read(s.shop.id, { file: 'plan.md' }, 4000, 'en', s.conv).content, /step-one/u, 'plan.md is the current plan only');
  const deleted = await s.json(`/api/conversations/${s.conv}`, 'DELETE');
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal(existsSync(join(s.paths.projects, s.shop.id, 'conversation-plans', `${s.conv}.history`)), false);
  for (const key of ['plan-history', 'plan-build-task', 'plan-built']) assert.equal(s.app.kv.get(`${key}:${s.shop.id}:${s.conv}`), undefined, key);
});

test('plan-history: run-now and uncancel are refused (409 task.error.build_sealed) for the Build of a sealed plan; the Build of the current plan can still be retried', async t => {
  const s = await setup(t);
  const failed = await s.first();
  s.finish(failed.id, 'failed');
  await s.put('# Plan two');
  const retry = await s.json(`/api/tasks/${failed.id}/run-now`, 'POST', {});
  assert.deepEqual([retry.status, retry.body.code], [409, 'task.error.build_sealed']);
  assert.match(String(retry.body.message ?? retry.body.error), /earlier plan/u);
  assert.equal(s.app.tasks.get(failed.id)!.status, 'failed');
  assert.equal((await s.json(`/api/tasks/${failed.id}`, 'GET')).body.task.sealed, true, 'the task view carries the sealed mark');

  await s.json(`/api/projects/${s.shop.id}/acceptance/edit`, 'POST', { baseVersion: 1, ops: [{ op: 'add', item: { result: 'For plan two', check: { kind: 'look' } } }] });
  const second = (await s.build()).body.task as { id: string };
  assert.equal((await s.json(`/api/tasks/${second.id}/cancel`, 'POST', {})).status, 200);
  const current = await s.json(`/api/tasks/${second.id}/uncancel`, 'POST', {});
  assert.equal(current.status, 200, 'the Build of the current plan is not sealed');
  assert.equal((await s.json(`/api/tasks/${second.id}`, 'GET')).body.task.sealed, false);
  assert.equal((await s.json(`/api/tasks/${second.id}/cancel`, 'POST', {})).status, 200);
  await s.put('# Plan three');
  const restore = await s.json(`/api/tasks/${second.id}/uncancel`, 'POST', {});
  assert.deepEqual([restore.status, restore.body.code], [409, 'task.error.build_sealed']);
  assert.equal(s.app.tasks.get(second.id)!.status, 'cancelled');
});

test('plan-history: whether the Build ended is judged by this conversation\'s own Build task, not by another open Build of the product', async t => {
  const s = await setup(t);
  const a = await s.first();
  s.finish(a.id, 'done');
  const b = s.app.conversations.create({ projectId: s.shop.id }).id;
  const base = `/api/projects/${s.shop.id}`;
  await s.json(`${base}/plan`, 'PUT', { content: '# Plan B', baseHash: null, conversationId: b });
  await s.json(`${base}/acceptance/edit`, 'POST', { baseVersion: 1, ops: [{ op: 'add', item: { result: 'For B', check: { kind: 'look' } } }] });
  const planB = (await s.json(`${base}/plan?conversationId=${b}`, 'GET')).body.plan as { hash: string };
  const accB = (await s.json(`${base}/acceptance?conversationId=${b}`, 'GET')).body.acceptance.hash as string | null;
  const builtB = await s.json(`${base}/build`, 'POST', { planHash: planB.hash, acceptanceHash: accB, conversationId: b });
  assert.equal(builtB.status, 201, JSON.stringify(builtB.body));
  assert.ok(s.app.tasks.hasOpenBuild(s.shop.id), 'the Build of B is open');
  await s.put('# Plan two of A');
  assert.deepEqual((await s.plans()).map(p => p.n), [1, 2], 'A starts plan 2 although B\'s Build is open');
});

test('plan-history: a Build recorded before the task ID was kept falls back to "is any Build of the product open"', async t => {
  const s = await setup(t);
  const task = await s.first();
  s.app.kv.delete(`plan-build-task:${s.shop.id}:${s.conv}`);
  await s.put('# Plan one\nedited while open');
  assert.deepEqual((await s.plans()).map(p => p.n), [1], 'open: same plan');
  s.finish(task.id, 'done');
  await s.put('# Plan two');
  const list = await s.plans();
  assert.deepEqual(list.map(p => [p.n, p.build_task_id]), [[1, null], [2, null]], 'done: plan 2, the old row has no task ID');
});

test('plan-history: the Retry answer to a stuck question of an earlier plan\'s Build is refused (409), and the question stays open', async t => {
  const s = await setup(t);
  const task = await s.first();
  s.finish(task.id, 'failed');
  const asked = s.app.questions.add({ kind: 'stuck', projectId: s.shop.id, taskId: task.id, question: 'Build made no progress', options: ['Retry', 'Leave it'], chosen: 1 });
  await s.put('# Plan two');
  const retry = await s.json(`/api/questions/${asked.id}/answer`, 'POST', { choice: 0 });
  assert.deepEqual([retry.status, retry.body.code], [409, 'task.error.build_sealed']);
  assert.equal(s.app.tasks.get(task.id)!.status, 'failed');
  assert.equal(s.app.questions.get(asked.id)!.status, 'open');
  const leave = await s.json(`/api/questions/${asked.id}/answer`, 'POST', { choice: 1 });
  assert.equal(leave.status, 200, JSON.stringify(leave.body));
});

test('plan-history: an earlier failed Build of the same plan is sealed too, although the history row names the later Build', async t => {
  const s = await setup(t);
  const t1 = await s.first();
  s.finish(t1.id, 'failed');
  await s.json(`/api/projects/${s.shop.id}/acceptance/edit`, 'POST', { baseVersion: 1, ops: [{ op: 'add', item: { result: 'Second try', check: { kind: 'look' } } }] });
  const t2 = (await s.build()).body.task as { id: string };
  assert.equal((await s.plans()).length, 1, 'the second Build was of the same plan 1');
  s.finish(t2.id, 'done');
  await s.put('# Plan two');
  assert.equal((await s.plans())[0]!.build_task_id, t2.id);
  const retry = await s.json(`/api/tasks/${t1.id}/run-now`, 'POST', {});
  assert.deepEqual([retry.status, retry.body.code], [409, 'task.error.build_sealed']);
  assert.equal(s.app.tasks.get(t1.id)!.status, 'failed');
});

test('plan-history: the Build of an older history row without a task ID is sealed too', async t => {
  const s = await setup(t);
  const task = await s.first();
  s.app.kv.delete(`plan-build-task:${s.shop.id}:${s.conv}`);
  s.finish(task.id, 'failed');
  await s.put('# Plan two');
  assert.equal((await s.plans())[0]!.build_task_id, null);
  const retry = await s.json(`/api/tasks/${task.id}/run-now`, 'POST', {});
  assert.deepEqual([retry.status, retry.body.code], [409, 'task.error.build_sealed']);
});

test('plan-history: a Pending item that fails after an earlier plan\'s Build was done does not reopen it; the Build gets a note', async t => {
  const s = await setup(t);
  const task = await s.first();
  s.app.tasks.finish(task.id, 'done', 'built', 'beat');
  await s.put('# Plan two');
  const lines: string[] = [];
  pendingDecided({ db: s.app.db, tasks: s.app.tasks, pending: s.app.pending, now: s.app.now, language: () => 'en', log: line => lines.push(line) }, { id: 41, status: 'failed', taskId: task.id } as unknown as PendingChange);
  assert.equal(s.app.tasks.get(task.id)!.status, 'done');
  const note = s.app.db.prepare("SELECT content AS note FROM task_events WHERE task_id = ? AND kind = 'skipped'").get(task.id) as { note: string } | undefined;
  assert.match(note?.note ?? '', /#41 .*newer plan/u);
  assert.match(lines.join('\n'), /newer plan was started/u);
});
