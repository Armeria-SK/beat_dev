import { byText, cleanup, click, loadTsx, render, update } from './helpers/dom.ts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createElement, type ComponentType } from 'react';
import type { Conversation, Project, RunRow, ToolCallRow } from '../web/src/api.ts';

// task-pane P-2 → slim-ui 段 A: Runs のタスクの実行の行は「Open in pane」（作った会話の Tasks の欄でそのタスクを開く）だけ。
// Full page（タスクの実行の会話）への繋ぎは無い。作った会話の無いタスクの実行には繋ぎを出さない。会話の実行は Open the session のまま

interface RunsProps { revision: number; conversations: readonly Conversation[]; projects: readonly Project[] }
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

const runRow = (id: string, extra: Partial<RunRow>): RunRow => ({
  id, kind: 'task', conversation_id: TASK_CONV, model_id: 'm', attempts: 1, started_at: Date.now() - 1000, duration_ms: 1000, ok: 1, error_kind: null, error_message: null,
  input_tokens: 10, output_tokens: 2, cache_read_tokens: null, est_prompt_tokens: null, flags: [], ...extra,
});
const callRow = (id: string, extra: Partial<ToolCallRow>): ToolCallRow => ({
  id, run_id: 'r1', conversation_id: TASK_CONV, tool: 'file_read', input: '{}', decision: 'allow', decided_by: 'policy',
  approval_id: null, ok: 1, duration_ms: 10, output_preview: null, full_ref: null, created_at: Date.now() - 500, autoReason: null, ...extra,
});

test('Runs: タスクの実行と道具の行は Open in pane だけ（Full page は無い）。作った会話の無いタスクの実行には繋ぎが無い。会話の実行は Open the session のまま', async () => {
  const runs = [runRow('task-run', { pane_task_id: 't1', pane_home: HOME }), runRow('loose-run', { started_at: Date.now() - 3000, pane_task_id: null, pane_home: null }), runRow('chat-run', { started_at: Date.now() - 2000, kind: 'chat', conversation_id: HOME, pane_task_id: null, pane_home: null })];
  const calls = [callRow('call-1', { pane_task_id: 't1', pane_home: HOME })];
  globalThis.fetch = (async (path: string | URL | Request) => {
    const url = String(path);
    if (url.startsWith('/api/runs')) return json({ runs, total: 3, judged: { allowed: 0, parked: {}, notParked: 0 } });
    if (url.startsWith('/api/tool-calls')) return json({ toolCalls: calls, total: 1 });
    if (url.startsWith('/api/reviews')) return json({ jobs: [], pending: 0, total: 0 });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  const { container } = await render(createElement(Runs, { revision: 0, conversations: [], projects: [] }));
  await new Promise(resolve => setTimeout(resolve, 350));
  await settle();
  const rows = [...container.querySelectorAll<HTMLElement>('tr.ui-lib__logrow')];
  assert.equal(rows.length, 4);
  const linksAfter = async (index: number) => {
    await click(container.querySelectorAll<HTMLElement>('tr.ui-lib__logrow')[index]);
    await settle();
    const more = container.querySelector('.ui-lib__more');
    return [...(more?.querySelectorAll('a') ?? [])].map(a => [a.textContent, a.getAttribute('href')]);
  };
  const [callIndex, taskRun, chatRun, looseRun] = [0, 1, 2, 3];
  assert.ok(rows[0]!.textContent?.includes('file_read'), '新しい順: 道具の行、タスクの実行、会話の実行、作った会話の無いタスクの実行');
  assert.deepEqual(await linksAfter(taskRun), [['Open in pane', `#/c/${HOME}/t/t1`]]);
  assert.deepEqual(await linksAfter(callIndex), [['Open in pane', `#/c/${HOME}/t/t1`]]);
  assert.deepEqual(await linksAfter(chatRun), [['Open the session', `#/c/${HOME}`]]);
  assert.deepEqual(await linksAfter(looseRun), [], '実行の会話へは繋がない');
});
