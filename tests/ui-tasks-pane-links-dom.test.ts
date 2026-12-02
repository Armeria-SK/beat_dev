import { byText, cleanup, click, loadTsx, render, update } from './helpers/dom.ts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createElement, type ComponentType } from 'react';
import type { Conversation, Project, RunRow, Task, ToolCallRow } from '../web/src/api.ts';

// task-pane P-2: Task の画面と Runs の「Open the session」を「Open in pane」（作った会話の Tasks の欄でそのタスクを開く）に替え、
// 別の画面（タスクの会話）へは小さな Full page のリンクで残す。作った会話の無いタスクは今までどおり

interface TaskProps { id: string; revision: string; worker: null; projects: readonly Project[]; pending: number }
interface RunsProps { revision: number; conversations: readonly Conversation[]; projects: readonly Project[] }
const { TaskScreen } = await loadTsx<{ TaskScreen: ComponentType<TaskProps> }>('../web/src/ui/screens/Task.tsx', import.meta.url);
const { Runs } = await loadTsx<{ Runs: ComponentType<RunsProps> }>('../web/src/ui/screens/Runs.tsx', import.meta.url);

const realFetch = globalThis.fetch;
const settle = async () => { for (let i = 0; i < 4; i += 1) await update(() => new Promise(resolve => setTimeout(resolve, 0))); };
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const HOME = 'aaaaaaaa-0000-4000-8000-0000000000c1';
const TASK_CONV = 'aaaaaaaa-0000-4000-8000-0000000000c2';

afterEach(async () => {
  await cleanup();
  globalThis.fetch = realFetch;
});

function task(extra: Partial<Task>): Task {
  return {
    id: 't1', title: 'Ship the parser', body: '', next_action: null, done_criteria: null, status: 'running', origin: 'user', priority: 2,
    cron: null, cron_text: null, run_at: null, parent_id: null, waiting_text: null, conversation_id: TASK_CONV, result_summary: null, attempts: 0, max_attempts: 3,
    created_at: 1, updated_at: 2, completed_at: null, project_id: null, ...extra,
  };
}

async function renderTask(t: Task) {
  globalThis.fetch = (async (path: string | URL | Request) => (String(path) === '/api/tasks/t1' ? json({ task: t, events: [], runs: [] }) : new Response('{}', { status: 404 }))) as typeof fetch;
  const { container } = await render(createElement(TaskScreen, { id: 't1', revision: '0', worker: null, projects: [], pending: 0 }));
  await settle();
  return container;
}

test('Task の画面: 作った会話があれば Open in pane（その会話の Tasks の欄でこのタスク）と Full page', async () => {
  const container = await renderTask(task({ created_in_conversation: HOME }));
  assert.equal(byText(container, 'a', 'Open in pane')?.getAttribute('href'), `#/c/${HOME}/t/t1`);
  assert.equal(byText(container, 'a', 'Full page')?.getAttribute('href'), `#/c/${TASK_CONV}`);
  assert.equal(byText(container, 'a', 'Open the session'), undefined);
});

test('Task の画面: 作った会話の無いタスクは今までどおり Open the session だけ', async () => {
  const container = await renderTask(task({ created_in_conversation: null }));
  assert.equal(byText(container, 'a', 'Open in pane'), undefined);
  assert.equal(byText(container, 'a', 'Open the session')?.getAttribute('href'), `#/c/${TASK_CONV}`);
});

const runRow = (id: string, extra: Partial<RunRow>): RunRow => ({
  id, kind: 'task', conversation_id: TASK_CONV, model_id: 'm', attempts: 1, started_at: Date.now() - 1000, duration_ms: 1000, ok: 1, error_kind: null, error_message: null,
  input_tokens: 10, output_tokens: 2, cache_read_tokens: null, est_prompt_tokens: null, flags: [], ...extra,
});
const callRow = (id: string, extra: Partial<ToolCallRow>): ToolCallRow => ({
  id, run_id: 'r1', conversation_id: TASK_CONV, tool: 'file_read', input: '{}', decision: 'allow', decided_by: 'policy',
  approval_id: null, ok: 1, duration_ms: 10, output_preview: null, full_ref: null, created_at: Date.now() - 500, autoReason: null, ...extra,
});

test('Runs: タスクの実行と道具の行は Open in pane と Full page。会話の実行は Open the session のまま', async () => {
  const runs = [runRow('task-run', { pane_task_id: 't1', pane_home: HOME }), runRow('chat-run', { started_at: Date.now() - 2000, kind: 'chat', conversation_id: HOME, pane_task_id: null, pane_home: null })];
  const calls = [callRow('call-1', { pane_task_id: 't1', pane_home: HOME })];
  globalThis.fetch = (async (path: string | URL | Request) => {
    const url = String(path);
    if (url.startsWith('/api/runs')) return json({ runs, total: 2, judged: { allowed: 0, parked: {}, notParked: 0 } });
    if (url.startsWith('/api/tool-calls')) return json({ toolCalls: calls, total: 1 });
    if (url.startsWith('/api/reviews')) return json({ jobs: [], pending: 0, total: 0 });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  const { container } = await render(createElement(Runs, { revision: 0, conversations: [], projects: [] }));
  await new Promise(resolve => setTimeout(resolve, 350));
  await settle();
  const rows = [...container.querySelectorAll<HTMLElement>('tr.ui-lib__logrow')];
  assert.equal(rows.length, 3);
  const linksAfter = async (index: number) => {
    await click(container.querySelectorAll<HTMLElement>('tr.ui-lib__logrow')[index]);
    await settle();
    const more = container.querySelector('.ui-lib__more');
    return [...(more?.querySelectorAll('a') ?? [])].map(a => [a.textContent, a.getAttribute('href')]);
  };
  const [callIndex, taskRun, chatRun] = [0, 1, 2];
  assert.ok(rows[0]!.textContent?.includes('file_read'), '新しい順: 道具の行、タスクの実行、会話の実行');
  assert.deepEqual(await linksAfter(taskRun), [['Open in pane', `#/c/${HOME}/t/t1`], ['Full page', `#/c/${TASK_CONV}`]]);
  assert.deepEqual(await linksAfter(callIndex), [['Open in pane', `#/c/${HOME}/t/t1`], ['Full page', `#/c/${TASK_CONV}`]]);
  assert.deepEqual(await linksAfter(chatRun), [['Open the session', `#/c/${HOME}`]]);
});
