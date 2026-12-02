import { byText, cleanup, click, loadTsx, render, update } from './helpers/dom.ts';
import { window } from './helpers/dom-env.ts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createElement, type ComponentType } from 'react';
import { defaultConfig } from '../src/config/store.ts';
import type { ChatBuild, ConversationTask, Project, Task } from '../web/src/api.ts';
import { subscribe, type FeedbackItem } from '../web/src/feedback.ts';

interface TasksPaneProps { conversationId: string; revision: string; focus: { id: string; n: number } | null; views: string[]; onOpenPane: (view: string) => void }
type ConversationProps = Record<string, unknown>;

// task-pane P-2 → slim-ui 段 A: Tasks の欄。行を開くと TaskView（Details / Result のタブ、Retry・Run now・Delete）だけが出る。
// タスクの実行の会話（beat の英語の指示を含む）は欄に描かない。Full page・Task page の繋ぎも無い。#/tasks/<id> は移すだけの口。

const { TasksPane } = await loadTsx<{ TasksPane: ComponentType<TasksPaneProps> }>('../web/src/ui/panes/TasksPane.tsx', import.meta.url);
const { Conversation } = await loadTsx<{ Conversation: ComponentType<ConversationProps> }>('../web/src/ui/Conversation.tsx', import.meta.url);
const { App } = await loadTsx<{ App: ComponentType }>('../web/src/ui/App.tsx', import.meta.url);

const g = globalThis as Record<string, unknown>;
g.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
g.EventSource = class { onmessage = null; onerror = null; onopen = null; addEventListener() {} removeEventListener() {} close() {} };
g.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
window.HTMLElement.prototype.scrollTo ??= () => undefined;
window.HTMLElement.prototype.scrollIntoView ??= () => undefined;
const realFetch = globalThis.fetch;

const PRODUCT = 'p1aaaa';
const CHAT = 'aaaaaaaa-0000-4000-8000-0000000000a1';
const TASK_CONV = 'aaaaaaaa-0000-4000-8000-0000000000b1';
const DONE_CONV = 'aaaaaaaa-0000-4000-8000-0000000000b2';
const LOOSE = 'aaaaaaaa-0000-4000-8000-0000000000a2';
const EMPTY = 'aaaaaaaa-0000-4000-8000-0000000000a3';
const GONE = 'aaaaaaaa-0000-4000-8000-0000000000a4';

const task = (id: string, status: ConversationTask['status'], extra: Partial<ConversationTask> = {}): ConversationTask => ({
  id, title: `Task ${id}`, status, waiting_kind: null, check_state: null, progress: null, next_action: null, result_line: null,
  created_at: 1, updated_at: 1, conversation_id: null, in_chat: false, tainted: false, ...extra,
});
const TASKS: ConversationTask[] = [
  task('t-done', 'done', { conversation_id: DONE_CONV, updated_at: 5, tainted: true }),
  task('t-run', 'running', { conversation_id: TASK_CONV, progress: { kind: 'checklist', done: 1, total: 2 } }),
  task('t-wait', 'waiting', { waiting_kind: 'approval' }),
  task('t-ready', 'ready', { wait: { kind: 'paused' } }),
];

const full = (id: string, status: Task['status'], extra: Partial<Task> = {}): Task => ({
  id, title: `Task ${id}`, body: '', next_action: null, done_criteria: null, status, origin: 'user', priority: 2, cron: null, cron_text: null, run_at: null, parent_id: null,
  waiting_text: null, conversation_id: null, result_summary: null, attempts: 0, max_attempts: 3, created_at: 1, updated_at: 1, completed_at: null, project_id: PRODUCT, created_in_conversation: CHAT, ...extra,
});
const BUILD_BODY = 'Build the product as planned. Read the plan with mesh_read("plan.md")';
const FULL: Record<string, Task> = {
  't-done': full('t-done', 'done', { conversation_id: DONE_CONV, body: 'Export the orders as CSV', result_summary: 'Shipped the **export**.' }),
  't-run': full('t-run', 'running', { conversation_id: TASK_CONV, body: BUILD_BODY, acceptance_items: '["A-1"]' }),
  't-wait': full('t-wait', 'waiting', { waiting_kind: 'approval', waiting_text: '#7' }),
  't-ready': full('t-ready', 'ready', { body: 'Tidy the **parser**' }),
  't1': full('t1', 'running', { conversation_id: TASK_CONV, created_in_conversation: GONE }),
  't-loose': full('t-loose', 'running', { conversation_id: TASK_CONV, created_in_conversation: null }),
};

const project: Project = {
  id: PRODUCT, name: 'Shop', root: 'C:/work/shop', check_command: null, scout_mode: 'off', remotes: [], archived_at: null, created_at: 1, updated_at: 1, is_git: true, folder_missing: false,
  waiting: { pending: 0, questions: 0, answers: 0, checks: 0 } as unknown as Project['waiting'], running: 0, last_activity_at: null, has_plan: true,
};
const convo = (id: string, kind = 'chat', projectId: string | null = PRODUCT) => ({ id, title: `chat ${id.slice(-2)}`, created_at: 1, last_message_at: 1, project_id: projectId, permission_mode: 'auto', kind });
const reply = (id: number, text: string) => ({ id, role: 'assistant', runId: 'r0', createdAt: 1, text });

let calls: Array<{ url: string; method: string }> = [];
let builds: ChatBuild[] = [];
let projectList: Project[] | null = null;
const gated = new Set<string>();
const parked = [
  { id: 2, role: 'assistant', runId: 'r0', createdAt: 1, text: '', toolCalls: [{ id: 'c1', name: 'shell_run', input: '{"command":"git push"}' }] },
  { id: 3, role: 'tool', runId: 'r0', createdAt: 1, text: 'Parked', toolName: 'shell_run', toolCallId: 'c1', gate: { by: 'pending', id: 7 } },
];
function serve(): void {
  globalThis.fetch = (async (path: string | URL | Request, init?: RequestInit) => {
    const url = String(path);
    calls.push({ url, method: init?.method ?? 'GET' });
    let out: unknown;
    const messages = /^\/api\/conversations\/([^/]+)\/messages$/u.exec(url);
    if (url === '/api/onboarding') out = { done: true, steps: { user: true, identity: true, persona: true, model: true } };
    else if (url === '/api/settings') out = { config: defaultConfig(), apiKeys: {}, configError: null, restartRequired: false, configPath: '/tmp/config.json' };
    else if (url === '/api/models') out = { models: [], chatOrder: [] };
    else if (url === '/api/conversations') out = { conversations: [convo(CHAT), convo(LOOSE, 'chat', null), convo(EMPTY, 'chat', null), convo(GONE, 'chat', 'p-archived')], more: {} };
    else if (url === '/api/projects') out = { projects: projectList ?? [project] };
    else if (url === `/api/conversations/${CHAT}/tasks`) out = { tasks: TASKS };
    else if (url === `/api/conversations/${LOOSE}/tasks`) out = { tasks: [TASKS[1]] };
    else if (url === `/api/conversations/${EMPTY}/tasks`) out = { tasks: [] };
    else if (url === `/api/conversations/${GONE}/tasks`) out = { tasks: [task('t1', 'running', { conversation_id: TASK_CONV })] };
    else if (messages) {
      const id = decodeURIComponent(messages[1]!);
      const text = id === TASK_CONV ? 'Working on the build' : id === DONE_CONV ? 'All finished' : 'Main chat';
      out = { conversation: id === GONE ? convo(id, 'chat', 'p-archived') : id === LOOSE || id === EMPTY ? convo(id, 'chat', null) : convo(id, id === CHAT ? 'chat' : 'task'), messages: [reply(1, text), ...(gated.has(id) ? parked : [])], pending: [], builds: id === CHAT ? builds : [], activeRun: null };
    } else if (/^\/api\/conversations\/[^/]+\/checklist$/u.test(url)) out = { items: [], tainted: false, updatedAt: null };
    else if (/^\/api\/tasks\/[^/]+\/(cancel|run-now)$/u.test(url)) out = { task: {} };
    else if (url === '/api/tasks') out = { active: [FULL['t-loose']], finished: [] };
    else if (url.startsWith('/api/tasks/finished')) out = { tasks: [], next: null, total: 0 };
    else if (url.startsWith('/api/runs')) out = { runs: [], total: 0, judged: {} };
    else if (/^\/api\/tasks\/[^/]+$/u.test(url) && FULL[decodeURIComponent(url.slice('/api/tasks/'.length))]) out = { task: FULL[decodeURIComponent(url.slice('/api/tasks/'.length))], events: [], runs: [] };
    return out === undefined
      ? new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'Content-Type': 'application/json' } })
      : new Response(JSON.stringify(out), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
}

const hasText = (root: ParentNode, selector: string, text: string) => [...root.querySelectorAll(selector)].some(el => el.textContent?.includes(text));
const settle = async () => { for (let i = 0; i < 6; i += 1) await update(() => new Promise(resolve => setTimeout(resolve, 0))); };
const paneProps = (over: Partial<TasksPaneProps> = {}): TasksPaneProps => ({ conversationId: CHAT, revision: '0', focus: null, views: ['plan', 'tasks', 'questions', 'pending'], onOpenPane: () => undefined, ...over });

let stopListening = (): void => undefined;
const tabOf = (root: ParentNode) => root.querySelector('[data-tasktab][aria-pressed="true"]')?.getAttribute('data-tasktab');
const FORBIDDEN = ['Full page', 'Task page', 'About', 'Activity', 'Open the session', 'Read-only'];

afterEach(async () => {
  await cleanup();
  stopListening();
  stopListening = () => undefined;
  globalThis.fetch = realFetch;
  calls = [];
  builds = [];
  projectList = null;
  gated.clear();
  try { localStorage.clear(); } catch { /* 無くてよい */ }
  window.history.replaceState(null, '', '/');
});

test('一覧: 待つ → 動く → 実行待ち → 終わった の順。状態の札・進み具合・外を読んだ印', async () => {
  serve();
  const { container } = await render(createElement(TasksPane, paneProps()));
  await settle();
  const rows = [...container.querySelectorAll<HTMLElement>('[data-task]')];
  assert.deepEqual(rows.map(r => r.dataset['task']), ['t-wait', 't-run', 't-ready', 't-done']);
  assert.equal(rows[1]!.querySelector('[data-progress]')?.getAttribute('data-progress'), '1/2');
  assert.ok(rows[1]!.classList.contains('bt-sheen'), '動いている行だけ光る');
  assert.equal(rows.filter(r => r.classList.contains('bt-sheen')).length, 1);
  assert.ok(rows[3]!.querySelector('[data-mark="outside"]'), '外を読んだタスクに印');
  assert.equal(rows[1]!.querySelector('[data-mark="outside"]'), null);
  assert.match(rows[2]!.textContent ?? '', /paused/iu, '実行待ちの行に待つ理由');
});

test('行を開くと TaskView: Details と Result のタブ。タスクの実行の会話は描かず読みもしない。Full page・Task page・About・Activity は無い', async () => {
  serve();
  const { container } = await render(createElement(TasksPane, paneProps()));
  await settle();
  await click(container.querySelector('[data-task="t-run"] button'));
  await settle();
  const detail = container.querySelector<HTMLElement>('[data-open-task="t-run"]');
  assert.ok(detail, '同じ欄の中で開く');
  assert.deepEqual([...detail.querySelectorAll('[data-tasktab]')].map(tab => tab.textContent), ['Details', 'Result']);
  assert.equal(tabOf(detail), 'details', '終わっていないタスクは Details が先');
  assert.ok(detail.querySelector('[data-taskpanel="details"]'));
  assert.equal(detail.querySelector('[data-progress]')?.getAttribute('data-progress'), '1/2', '進み具合は一覧と同じ線');
  assert.equal(container.querySelector('.bt-msg'), null, '会話の発言は 1 つも描かない');
  assert.equal(container.querySelector('.bt-thread'), null);
  assert.equal(container.querySelector('.bt-composer'), null);
  assert.ok(!calls.some(c => c.url.includes('/messages')), 'タスクの実行の会話を読まない');
  assert.ok(calls.some(c => c.url === '/api/tasks/t-run'));
  assert.equal(detail.querySelector('.ui-taskview__text'), null, 'Build の本文（AI への英語の指示）は出さない');
  assert.ok(!detail.textContent!.includes('Build the product as planned'));
  for (const word of FORBIDDEN) assert.ok(!detail.textContent!.includes(word), word);
  assert.equal(detail.querySelector('a'), null, '欄の TaskView に別の画面へのリンクは無い');
  await click(detail.querySelector('[data-tasktab="result"]'));
  assert.equal(tabOf(container), 'result');
  assert.ok(hasText(container, '[data-taskpanel="result"]', 'No result yet'), '終わる前の Result');
  assert.equal(container.querySelector('[data-taskpanel="details"]'), null, 'タブは切り替わる（両方は出ない）');
  await click(byText(container, 'button', 'All tasks'));
  assert.equal(container.querySelectorAll('[data-task]').length, 4, '戻ると一覧');
});

test('終わったタスクは Result が先（結果の文）。Retry だけで Delete は無い。Details には持ち主の本文の頭が出る', async () => {
  serve();
  const { container } = await render(createElement(TasksPane, paneProps({ focus: { id: 't-done', n: 1 } })));
  await settle();
  const detail = container.querySelector<HTMLElement>('[data-open-task="t-done"]')!;
  assert.equal(tabOf(detail), 'result');
  assert.equal(detail.querySelector('[data-taskpanel="result"] strong')?.textContent, 'export', '結果は Markdown で描く');
  assert.ok(byText(detail, 'button', 'Retry'));
  assert.equal(byText(detail, 'button', 'Delete'), undefined, '終わったタスクに Delete は出さない');
  assert.equal(byText(detail, 'button', 'Run now'), undefined);
  await click(detail.querySelector('[data-tasktab="details"]'));
  assert.equal(detail.querySelector('[data-taskpanel="details"] .ui-taskview__text')?.textContent, 'Export the orders as CSV');
  await click(byText(detail, 'button', 'Retry'));
  await settle();
  assert.ok(calls.some(c => c.url === '/api/tasks/t-done/run-now' && c.method === 'POST'));
});

test('外を読んだタスクは開いても印が出る', async () => {
  serve();
  const { container } = await render(createElement(TasksPane, paneProps({ focus: { id: 't-done', n: 1 } })));
  await settle();
  assert.ok(container.querySelector('[data-open-task="t-done"] [data-mark="outside"]'));
});

test('Run now は今の口、Delete は今の取り消しの口を呼び、トーストに Undo が付く。動いているタスクは Delete だけ。承認待ちは「Waiting for you」と Open Pending', async () => {
  serve();
  const toasts: FeedbackItem[] = [];
  stopListening = subscribe(item => { toasts.push(item); });
  const opened: string[] = [];
  const { container } = await render(createElement(TasksPane, paneProps({ focus: { id: 't-ready', n: 1 }, onOpenPane: (view: string) => opened.push(view) })));
  await settle();
  assert.equal(container.querySelector('.ui-taskview__text')?.textContent, 'Tidy the parser');
  assert.equal(byText(container, 'button', 'Retry'), undefined);
  await click(byText(container, 'button', 'Run now'));
  await settle();
  assert.ok(calls.some(c => c.url === '/api/tasks/t-ready/run-now' && c.method === 'POST'));
  await click(byText(container, 'button', 'Delete'));
  await settle();
  assert.ok(calls.some(c => c.url === '/api/tasks/t-ready/cancel' && c.method === 'POST'));
  assert.ok(!calls.some(c => c.method === 'DELETE'), '本当の削除の口は呼ばない');
  assert.equal(toasts.find(item => item.title === 'Task cancelled')?.action?.label, 'Undo');
  await click(byText(container, 'button', 'All tasks'));
  await click(container.querySelector('[data-task="t-run"] button'));
  await settle();
  assert.ok(byText(container, 'button', 'Delete'));
  assert.equal(byText(container, 'button', 'Run now'), undefined);
  assert.equal(byText(container, 'button', 'Retry'), undefined);
  await click(byText(container, 'button', 'All tasks'));
  await click(container.querySelector('[data-task="t-wait"] button'));
  await settle();
  assert.ok(hasText(container, '[data-waiting-you]', 'Waiting for you'));
  await click(byText(container, 'button', 'Open Pending'));
  assert.deepEqual(opened, ['pending']);
});

test('会話の Build の行: Open task は欄でそのタスクを開く口を呼ぶ。Full page・Open the session の繋ぎは無い', async () => {
  serve();
  builds = [{ id: 'build-1', status: 'running', waiting_kind: null, check_state: null, project_id: PRODUCT, created_at: 1, updated_at: 1, checklist: { items: [], tainted: false }, conversation_id: TASK_CONV, summary: null, summary_tainted: false }];
  const opened: string[] = [];
  const tool = { key: 'k', name: 'file_read', input: '{}', result: null };
  const { container } = await render(createElement(Conversation, {
    id: CHAT, listTitle: 'chat', draft: undefined, notices: [], liveChecklist: undefined, revision: 0, disconnected: false,
    onReconnect: () => undefined, onClearNotices: () => undefined, onInterrupt: () => undefined,
    panes: { open: true, onToggle: () => undefined, onOpenTask: (id: string) => opened.push(id) },
    buildLive: { toolOf: () => tool, checklistOf: () => undefined, questions: () => 0, pending: () => 0 },
  }));
  await settle();
  await click(byText(container, 'button', 'Open task'));
  assert.deepEqual(opened, ['build-1']);
  assert.equal(location.hash, '', '画面は移らない');
  assert.equal(byText(container, 'a', 'Full page'), undefined);
  assert.equal(byText(container, 'a', 'Open the session'), undefined);
  assert.equal(container.querySelector(`a[href="#/c/${TASK_CONV}"]`), null, 'タスクの実行の会話への繋ぎは無い');
});

test('会話の Build の行: 欄を開く口が無いときの Open task は #/tasks/<id>（移すだけの口）。実行の会話への繋ぎは無い', async () => {
  serve();
  builds = [{ id: 'build-1', status: 'running', waiting_kind: null, check_state: null, project_id: PRODUCT, created_at: 1, updated_at: 1, checklist: { items: [], tainted: false }, conversation_id: TASK_CONV, summary: null, summary_tainted: false }];
  const tool = { key: 'k', name: 'file_read', input: '{}', result: null };
  const { container } = await render(createElement(Conversation, {
    id: CHAT, listTitle: 'chat', draft: undefined, notices: [], liveChecklist: undefined, revision: 0, disconnected: false,
    onReconnect: () => undefined, onClearNotices: () => undefined, onInterrupt: () => undefined,
    buildLive: { toolOf: () => tool, checklistOf: () => undefined, questions: () => 0, pending: () => 0 },
  }));
  await settle();
  assert.equal(byText(container, 'a', 'Open the session'), undefined);
  assert.equal(container.querySelector(`a[href="#/c/${TASK_CONV}"]`), null);
  await click(byText(container, 'button', 'Open task'));
  assert.equal(location.hash, '#/tasks/build-1');
});

test('App: 製品の会話に Tasks のタブ（Plan の次、数の印なし）。#/c/<会話>/t/<タスク> で欄が開き、そのタスクが開いた状態', async () => {
  serve();
  window.history.replaceState(null, '', `/#/c/${CHAT}/t/t-run`);
  const { container } = await render(createElement(App));
  await settle();
  const tabs = [...container.querySelectorAll<HTMLElement>('.bt-tabs .bt-tab')].map(tab => tab.textContent?.trim());
  assert.deepEqual(tabs.slice(0, 3), ['Plan', 'Tasks', 'Questions']);
  const tasksTab = byText(container, '.bt-tab', 'Tasks');
  assert.equal(tasksTab?.getAttribute('aria-selected'), 'true');
  assert.equal(tasksTab?.querySelector('.bt-count'), null, '数の印は付けない');
  assert.ok(container.querySelector('.ui-panes [data-open-task="t-run"]'), 'タスクが開いた状態');
  assert.equal(tabOf(container.querySelector('.ui-panes')!), 'details');
  assert.equal(container.querySelector('.ui-panes .bt-msg'), null, '欄にタスクの実行の会話は出ない');
  assert.ok(!calls.some(c => c.url === `/api/conversations/${TASK_CONV}/messages`));
  assert.equal(location.hash, `#/c/${CHAT}`, '開いたあとは会話の経路に戻す');
  assert.ok(hasText(container, '.bt-app__main .bt-msg', 'Main chat'), '主の会話はそのまま');
});

const SAVED = JSON.stringify([{ view: 'tasks', width: 420 }, { view: 'kanban', width: 400 }]);
const toggleOf = (root: ParentNode) => root.querySelector<HTMLElement>('.bt-app__bar .ui-panes__toggle');
const paneCount = (root: ParentNode) => root.querySelector('.bt-app')?.getAttribute('data-panes');

test('P-3: 製品の無い会話にタスクがあれば Tasks の欄が自分で開く（タブは Tasks だけ）。閉じても製品の会話のために覚えた欄の並びは変えない', async () => {
  serve();
  localStorage.setItem('beat.panes', SAVED);
  window.history.replaceState(null, '', `/#/c/${LOOSE}`);
  const { container } = await render(createElement(App));
  await settle();
  assert.equal(paneCount(container), '1', 'タスクがある会話では欄が開いている');
  assert.deepEqual([...container.querySelectorAll('.ui-panes .bt-tab')].map(tab => tab.textContent?.trim()), ['Tasks']);
  assert.deepEqual([...container.querySelectorAll<HTMLElement>('.ui-panes [data-task]')].map(r => r.dataset['task']), ['t-run']);
  await click(toggleOf(container));
  await settle();
  assert.equal(paneCount(container), '0', '閉じられる');
  assert.equal(localStorage.getItem('beat.panes'), SAVED, '製品の会話の欄の並び（Tasks を含む）はそのまま');
});

test('P-3: 製品の無い会話にタスクが無ければ、覚えた並びに Tasks があっても欄は自分で開かない。ボタンで開ける', async () => {
  serve();
  localStorage.setItem('beat.panes', SAVED);
  window.history.replaceState(null, '', `/#/c/${EMPTY}`);
  const { container } = await render(createElement(App));
  await settle();
  assert.equal(paneCount(container), '0', '空の欄は開かない');
  const toggle = toggleOf(container);
  assert.ok(toggle, '製品の無い会話にも Panes のボタン');
  await click(toggle);
  await settle();
  assert.deepEqual([...container.querySelectorAll('.ui-panes .bt-tab')].map(tab => tab.textContent?.trim()), ['Tasks']);
  assert.equal(localStorage.getItem('beat.panes'), SAVED);
});

test('製品が一覧に無い会話（しまった製品など）は、製品の一覧を読み終えたら製品の無い会話と同じに扱う。#/c/<会話>/t/<タスク> で Tasks の欄がそのタスクで開く', async () => {
  serve();
  projectList = [];
  window.history.replaceState(null, '', `/#/c/${GONE}/t/t1`);
  const { container } = await render(createElement(App));
  await settle();
  assert.deepEqual([...container.querySelectorAll('.ui-panes .bt-tab')].map(tab => tab.textContent?.trim()), ['Tasks']);
  assert.ok(container.querySelector('.ui-panes [data-open-task="t1"]'), 'そのタスクが開いた状態');
  assert.equal(location.hash, `#/c/${GONE}`);
});

test('製品の無い会話の欄の開け閉めは会話ごとに覚える: A を閉じ、C で開き、A に戻ると A は閉じたまま', async () => {
  serve();
  window.history.replaceState(null, '', `/#/c/${LOOSE}`);
  const { container } = await render(createElement(App));
  await settle();
  assert.equal(paneCount(container), '1', 'A はタスクがあるので自分で開く');
  await click(toggleOf(container));
  await settle();
  assert.equal(paneCount(container), '0');
  window.location.hash = `#/c/${EMPTY}`;
  await settle();
  assert.equal(paneCount(container), '0', 'C はタスクが無いので閉じている');
  await click(toggleOf(container));
  await settle();
  assert.equal(paneCount(container), '1', 'C を開く');
  window.location.hash = `#/c/${LOOSE}`;
  await settle();
  assert.equal(paneCount(container), '0', 'A は閉じたまま');
  window.location.hash = `#/c/${EMPTY}`;
  await settle();
  assert.equal(paneCount(container), '1', 'C は開いたまま');
});

test('P-3: 製品の無い会話の道具の行「Open Pending」は、今までどおり Pending の画面へ行く（製品の欄を開く口は渡さない）', async () => {
  serve();
  gated.add(LOOSE);
  window.history.replaceState(null, '', `/#/c/${LOOSE}`);
  const { container } = await render(createElement(App));
  await settle();
  const link = container.querySelector<HTMLElement>('.bt-app__main a.ui-tool__open');
  assert.ok(link, '止めた道具の行に Pending へのリンク');
  await click(link);
  await settle();
  assert.equal(location.hash, '#/pending');
});

test('#/c/<会話>/t/<タスク> で開いたタスクは、欄を閉じて開き直すと一覧に戻る（開く印を使い終えたら消す）', async () => {
  serve();
  window.history.replaceState(null, '', `/#/c/${CHAT}/t/t-run`);
  const { container } = await render(createElement(App));
  await settle();
  assert.ok(container.querySelector('.ui-panes [data-open-task="t-run"]'));
  await click(toggleOf(container));
  await settle();
  await click(toggleOf(container));
  await settle();
  await click(byText(container, '.ui-panes .bt-tab', 'Tasks'));
  await settle();
  assert.equal(container.querySelector('.ui-panes [data-open-task]'), null, '前に開いたタスクを開き直さない');
  assert.ok(container.querySelector('.ui-panes [data-task="t-run"]'), '一覧が出る');
});

test('#/tasks/<id>（知らせなどの古いリンク）: 生まれた会話があれば、その会話へ移って Tasks の欄でそのタスクを開く', async () => {
  serve();
  window.history.replaceState(null, '', '/#/tasks/t-run');
  const { container } = await render(createElement(App));
  await settle();
  await settle();
  assert.equal(location.hash, `#/c/${CHAT}`);
  assert.ok(container.querySelector('.ui-panes [data-open-task="t-run"]'), '欄でそのタスクが開いている');
  assert.ok(!calls.some(c => c.url === `/api/conversations/${TASK_CONV}/messages`), '実行の会話は読まない');
});

test('#/tasks/<id>: 生まれた会話の無いタスクは Kanban のそのカードへ移って光らせる（実行の会話へは行かない）。カードの題はリンクではない', async () => {
  serve();
  window.history.replaceState(null, '', '/#/tasks/t-loose');
  const { container } = await render(createElement(App));
  await settle();
  await settle();
  assert.equal(location.hash, '#/kanban/t/t-loose');
  const card = container.querySelector<HTMLElement>('[data-kanban="screen"] [data-task="t-loose"]');
  assert.ok(card, container.textContent ?? '');
  assert.ok(card.hasAttribute('data-focus'), 'そのカードが光る');
  assert.equal(card.querySelector('.bt-card__title a'), null);
  assert.ok(!calls.some(c => c.url === `/api/conversations/${TASK_CONV}/messages`));
});

test('#/tasks/<id>: 消えたタスクは「This task was deleted」を出し、どこへも移らない', async () => {
  serve();
  window.history.replaceState(null, '', '/#/tasks/t-nowhere');
  const { container } = await render(createElement(App));
  await settle();
  assert.equal(location.hash, '#/tasks/t-nowhere');
  assert.ok(hasText(container, '.bt-empty__title', 'This task was deleted'));
  assert.equal(byText(container, 'a', 'Kanban')?.getAttribute('href'), '#/kanban');
});
