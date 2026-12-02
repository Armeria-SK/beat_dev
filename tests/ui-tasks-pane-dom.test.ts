import { byText, cleanup, click, loadTsx, render, update } from './helpers/dom.ts';
import { window } from './helpers/dom-env.ts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createElement, type ComponentType } from 'react';
import { defaultConfig } from '../src/config/store.ts';
import type { ChatBuild, ConversationTask, Project } from '../web/src/api.ts';
import type { LiveDraft } from '../web/src/ui/live-state.ts';

interface TaskPaneLive { drafts: LiveDraft[]; notices: Map<string, unknown[]>; revisions: Map<string, number>; checklists: Map<string, unknown>; epoch: number; onClearNotices: () => void }
interface TasksPaneProps { conversationId: string; revision: string; focus: { id: string; n: number } | null; live: TaskPaneLive; views: string[]; onOpenPane: (view: string) => void }
type ConversationProps = Record<string, unknown>;

// task-pane P-2: Tasks の欄。行を開くと、そのタスクの会話そのものが欄の中に読むだけで出る（入力欄・上の帯なし）。
// 動いている回の生の流れ（drafts）がその場で出る。Stop・Run now は今の口。会話の「Open in pane」で欄が開く。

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
    return out === undefined
      ? new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'Content-Type': 'application/json' } })
      : new Response(JSON.stringify(out), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
}

const hasText = (root: ParentNode, selector: string, text: string) => [...root.querySelectorAll(selector)].some(el => el.textContent?.includes(text));
const settle = async () => { for (let i = 0; i < 6; i += 1) await update(() => new Promise(resolve => setTimeout(resolve, 0))); };
const live = (drafts: LiveDraft[] = []): TaskPaneLive => ({ drafts, notices: new Map(), revisions: new Map(), checklists: new Map(), epoch: 0, onClearNotices: () => undefined });
const paneProps = (over: Partial<TasksPaneProps> = {}): TasksPaneProps => ({ conversationId: CHAT, revision: '0', focus: null, live: live(), views: ['plan', 'tasks', 'questions', 'pending'], onOpenPane: () => undefined, ...over });

afterEach(async () => {
  await cleanup();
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

test('行を開くと、そのタスクの会話が欄の中に読むだけで出る（上の帯・入力欄なし）。別の画面へのリンクは残る', async () => {
  serve();
  const { container } = await render(createElement(TasksPane, paneProps()));
  await settle();
  await click(container.querySelector('[data-task="t-run"] button'));
  await settle();
  const detail = container.querySelector('[data-open-task="t-run"]');
  assert.ok(detail, '同じ欄の中で開く');
  assert.ok(hasText(container, '.bt-msg', 'Working on the build'), 'タスクの会話の返事が出る');
  assert.equal(container.querySelector('.bt-composer'), null, '入力欄が無い');
  assert.equal(container.querySelector('.bt-app__bar'), null, '上の帯が無い');
  assert.equal(byText(container, 'a', 'Full page')?.getAttribute('href'), `#/c/${TASK_CONV}`);
  assert.ok(calls.some(c => c.url === `/api/conversations/${TASK_CONV}/messages`));
  assert.ok(!calls.some(c => c.url === '/api/models'), '欄の会話はモデルの一覧を読まない');
  await click(byText(container, 'button', 'All tasks'));
  assert.equal(container.querySelectorAll('[data-task]').length, 4, '戻ると一覧');
});

test('動いている回の生の流れ（drafts）が欄の会話にその場で出る', async () => {
  serve();
  const draft: LiveDraft = { runId: 'run-live', conversationId: TASK_CONV, modelId: 'm', text: '', activeTool: 'file_read', activeInput: '{"path":"a.ts"}' };
  const { container } = await render(createElement(TasksPane, paneProps({ focus: { id: 't-run', n: 1 }, live: live([draft]) })));
  await settle();
  assert.ok(container.querySelector('[data-open-task="t-run"]'), 'focus で開いた状態から始まる');
  assert.ok(container.querySelector('.bt-tool--running'), '動いている道具の行が出る');
  const other: LiveDraft = { runId: 'run-other', conversationId: CHAT, modelId: 'm', text: 'main chat text', activeTool: undefined };
  await cleanup();
  serve();
  const second = await render(createElement(TasksPane, paneProps({ focus: { id: 't-run', n: 1 }, live: live([other]) })));
  await settle();
  assert.equal(second.container.querySelector('.ui-live'), null, 'ほかの会話の流れは出さない');
});

test('外を読んだタスクは開いても印が出る', async () => {
  serve();
  const { container } = await render(createElement(TasksPane, paneProps({ focus: { id: 't-done', n: 1 } })));
  await settle();
  assert.ok(container.querySelector('[data-open-task="t-done"] [data-mark="outside"]'));
});

test('Stop は今の取り消しの口、Run now は今の口を呼ぶ。承認待ちは Pending の欄を開く', async () => {
  serve();
  const opened: string[] = [];
  const { container } = await render(createElement(TasksPane, paneProps({ focus: { id: 't-ready', n: 1 }, onOpenPane: (view: string) => opened.push(view) })));
  await settle();
  await click(byText(container, 'button', 'Run now'));
  await settle();
  assert.ok(calls.some(c => c.url === '/api/tasks/t-ready/run-now' && c.method === 'POST'));
  await click(byText(container, 'button', 'Cancel task'));
  await settle();
  assert.ok(calls.some(c => c.url === '/api/tasks/t-ready/cancel' && c.method === 'POST'));
  await click(byText(container, 'button', 'All tasks'));
  await click(container.querySelector('[data-task="t-wait"] button'));
  await click(byText(container, 'button', 'Open Pending'));
  assert.deepEqual(opened, ['pending']);
});

test('会話の Build の行: 「Open in pane」で欄が開く口を呼び、別の画面へのリンク（Full page）は残る', async () => {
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
  await click(byText(container, 'button', 'Open in pane'));
  assert.deepEqual(opened, ['build-1']);
  assert.equal(byText(container, 'a', 'Full page')?.getAttribute('href'), `#/c/${TASK_CONV}`);
});

test('会話の Build の行: 欄が無いときは今までどおり Open the session だけ', async () => {
  serve();
  builds = [{ id: 'build-1', status: 'running', waiting_kind: null, check_state: null, project_id: PRODUCT, created_at: 1, updated_at: 1, checklist: { items: [], tainted: false }, conversation_id: TASK_CONV, summary: null, summary_tainted: false }];
  const tool = { key: 'k', name: 'file_read', input: '{}', result: null };
  const { container } = await render(createElement(Conversation, {
    id: CHAT, listTitle: 'chat', draft: undefined, notices: [], liveChecklist: undefined, revision: 0, disconnected: false,
    onReconnect: () => undefined, onClearNotices: () => undefined, onInterrupt: () => undefined,
    buildLive: { toolOf: () => tool, checklistOf: () => undefined, questions: () => 0, pending: () => 0 },
  }));
  await settle();
  assert.equal(byText(container, 'button', 'Open in pane'), undefined);
  assert.equal(byText(container, 'a', 'Open the session')?.getAttribute('href'), `#/c/${TASK_CONV}`);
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
  assert.ok(hasText(container, '.ui-panes .bt-msg', 'Working on the build'));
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

test('欄の中のタスクの会話の「Open Pending」は、アプリ全体を移さず、横に Pending の欄を開く', async () => {
  serve();
  gated.add(TASK_CONV);
  const opened: string[] = [];
  const { container } = await render(createElement(TasksPane, paneProps({ focus: { id: 't-run', n: 1 }, onOpenPane: (view: string) => opened.push(view) })));
  await settle();
  const link = container.querySelector<HTMLElement>('[data-open-task] a.ui-tool__open');
  assert.ok(link);
  await click(link);
  assert.deepEqual(opened, ['pending']);
  assert.notEqual(location.hash, '#/pending');
});
