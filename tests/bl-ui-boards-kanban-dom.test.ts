import { byText, cleanup, click, input, loadTsx, render, update } from './helpers/dom.ts';
import { window } from './helpers/dom-env.ts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createElement, type ComponentType } from 'react';
import type { Conversation, Project, RunRow, Task } from '../web/src/api.ts';
import { subscribe, type FeedbackItem } from '../web/src/feedback.ts';
import { en } from '../web/src/i18n/en.ts';

// backlog 315・316（Kanban）: しまわれた製品を選んだまま送ったときの知らせ、絞り込み直後の古い "N more"。

interface KanbanProps {
  conversations: Conversation[]; drafts: never[]; checklists: ReadonlyMap<string, never[]>; revision: number; projects: readonly Project[];
  pendingByTask: ReadonlyMap<string, number>; questionsByTask: ReadonlyMap<string, number>; focusTask?: string;
}
const { Kanban } = await loadTsx<{ Kanban: ComponentType<KanbanProps> }>('../web/src/ui/screens/Kanban.tsx', import.meta.url);

const g = globalThis as { matchMedia?: unknown };
g.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
const realFetch = globalThis.fetch;
const calls: Array<{ path: string; method: string; body: unknown }> = [];

const project = (id: string, archived = false): Project => ({
  id, name: `Shop ${id}`, root: '/w/shop', check_command: null, scout_mode: 'off', remotes: [], archived_at: archived ? 5 : null, created_at: id === 'pa' ? 1 : 2, updated_at: 1,
  is_git: true, folder_missing: false, waiting: { proposals: 0, questions: 0, pending: 0 }, running: 0, last_activity_at: null,
});
const done = (id: string, projectId: string, at: number): Task => ({
  id, title: id, body: '', next_action: null, done_criteria: null, status: 'done', origin: 'user', priority: 2, cron: null, cron_text: null, run_at: null,
  parent_id: null, waiting_text: null, conversation_id: null, result_summary: null, attempts: 1, max_attempts: 3, created_at: at, updated_at: at, completed_at: at, project_id: projectId,
});
const talk = (i: number, projectId: string): Conversation => ({ id: `c${i}`, title: `Talk ${i}`, project_id: projectId }) as unknown as Conversation;
const chatRun = (i: number): RunRow => ({ id: `r${i}`, kind: 'chat', conversation_id: `c${i}`, started_at: 100 + i, duration_ms: 10, ok: 1, error_kind: null }) as unknown as RunRow;
const props = (projects: readonly Project[], conversations: Conversation[] = []): KanbanProps => ({
  conversations, drafts: [], checklists: new Map(), revision: 0, projects, pendingByTask: new Map(), questionsByTask: new Map(),
});
const settle = async () => { for (let i = 0; i < 3; i++) await update(() => new Promise(resolve => setTimeout(resolve, 0))); };
const later = (ms: number) => update(() => new Promise(resolve => setTimeout(resolve, ms)));
const moreButton = (container: HTMLElement) => container.querySelector<HTMLButtonElement>('button.ui-more');
const doneCards = (container: HTMLElement) => container.querySelectorAll('[data-col="done"] article.bt-card').length;
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const choose = (select: HTMLSelectElement, value: string) => update(() => {
  Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set?.call(select, value);
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
});

let stopListening = (): void => undefined;
afterEach(async () => {
  await cleanup();
  stopListening();
  stopListening = () => undefined;
  globalThis.fetch = realFetch;
  localStorage.clear();
});

test('ui/Kanban（DOM, 316）: 絞り込みを替えた直後、新しい一覧が届くまでは、前の総数から出した "N more" を出さない。Done の欄は伸びも縮みもしない（古い会話の札を急に出さない）。届いたら新しい数になる', async () => {
  const mixed = [...Array.from({ length: 10 }, (_, i) => done(`a${i}`, 'pa', 1000 - i)), ...Array.from({ length: 10 }, (_, i) => done(`b${i}`, 'pb', 900 - i))];
  const onlyA = Array.from({ length: 20 }, (_, i) => done(`a${i}`, 'pa', 1000 - i));
  const talks = Array.from({ length: 30 }, (_, i) => talk(i, 'pa'));
  let releaseA: () => void = () => undefined;
  const heldA = new Promise<void>(resolve => { releaseA = resolve; });
  calls.length = 0;
  globalThis.fetch = (async (path: string | URL | Request) => {
    const url = String(path);
    calls.push({ path: url, method: 'GET', body: null });
    if (url.startsWith('/api/tasks/finished')) {
      if (url.includes('project=pa')) { await heldA; return reply(200, { tasks: onlyA, next: { beforeT: 1, beforeId: 'a19' }, total: 25 }); }
      return reply(200, { tasks: mixed, next: { beforeT: 1, beforeId: 'b9' }, total: 100 });
    }
    if (url.startsWith('/api/tasks')) return reply(200, { active: [], finished: [], awaiting: [] });
    if (url.startsWith('/api/runs')) return reply(200, { runs: talks.map((_, i) => chatRun(i)), total: 30, judged: {} });
    if (url.startsWith('/api/session-checks')) return reply(200, { sessions: [] });
    return reply(404, { error: 'not_found' });
  }) as typeof fetch;

  const { container } = await render(createElement(Kanban, props([project('pa'), project('pb')], talks)));
  await later(10);
  await settle();
  assert.equal(doneCards(container), 20, 'すべての製品: 読んだ終わったタスク 20 件だけ（それより古い会話の札は "N more" の中）');
  assert.equal(moreButton(container)?.textContent, en['ui.kanban.more'](110), 'すべての製品: 残りのタスク 80 件と、古くて隠した会話 30 件');

  await click(byText(container, 'button', 'Shop pa'));
  await later(10);
  assert.ok(calls.some(c => c.path.includes('/api/tasks/finished') && c.path.includes('project=pa')), '絞り込みで読み直しが始まっている（まだ届かない）');
  assert.equal(moreButton(container)?.textContent ?? null, null, '届くまでは前の総数（100）から出した数を出さない');
  assert.equal(doneCards(container), 10, '前の一覧の中の A の 10 件のまま。古い会話 30 件の札が Done に急に出ない');

  releaseA();
  await later(10);
  await settle();
  assert.equal(doneCards(container), 20, '届いたら A の 20 件');
  assert.equal(moreButton(container)?.textContent, en['ui.kanban.more'](35), '届いたら新しい総数（25 − 20）と、隠した会話 30 件から出す');
});

test('ui/Kanban（DOM, 315）: New task を開いているあいだに製品がしまわれたら、画面の選びは「製品なし」になり、送るとサーバーの「しまわれている」の断りが出て、選びも送る値も「製品なし」に揃う。次に送ると製品なしで作られる', async () => {
  const seen: FeedbackItem[] = [];
  stopListening = subscribe(item => { seen.push(item); });
  calls.length = 0;
  globalThis.fetch = (async (path: string | URL | Request, init?: RequestInit) => {
    const url = String(path);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as { projectId?: string } : null;
    calls.push({ path: url, method, body });
    if (method === 'POST' && url === '/api/tasks') {
      if (body?.projectId === 'pa') return reply(400, { error: 'project', code: 'project.error.archived', message: 'This product is archived. Restore it first' });
      return reply(201, { task: done('created', 'pa', 1) });
    }
    if (url.startsWith('/api/tasks/finished')) return reply(200, { tasks: [], next: null, total: 0 });
    if (url.startsWith('/api/tasks')) return reply(200, { active: [], finished: [], awaiting: [] });
    if (url.startsWith('/api/runs')) return reply(200, { runs: [], total: 0, judged: {} });
    if (url.startsWith('/api/session-checks')) return reply(200, { sessions: [] });
    return reply(404, { error: 'not_found' });
  }) as typeof fetch;

  const { container, root } = await render(createElement(Kanban, props([project('pa'), project('pb')])));
  await later(10);
  await settle();
  await click(byText(container, 'button', en['ui.kanban.new']));
  const select = () => container.querySelector<HTMLSelectElement>(`select[aria-label="${en['ui.pf.product']}"]`)!;
  await choose(select(), 'pa');
  assert.equal(select().value, 'pa');

  await update(() => root.render(createElement(Kanban, props([project('pa', true), project('pb')]))));
  assert.equal(select().value, '', '画面の選びは「製品なし」');
  await input(container.querySelector(`input[aria-label="${en['ui.task.title']}"]`), 'Tidy up');
  await click(byText(container, 'button', en['ui.newtask.create']));
  await later(10);
  await settle();
  const posts = () => calls.filter(c => c.method === 'POST' && c.path === '/api/tasks');
  assert.equal(posts().length, 1);
  assert.equal((posts()[0]!.body as { projectId?: string }).projectId, 'pa', '選んだ製品の id を 1 度送り、サーバーの断りを出させる');
  assert.equal(seen.at(-1)?.icon, 'alert');
  assert.equal(seen.at(-1)?.body, 'This product is archived. Restore it first', 'サーバーの断りの文がそのまま出る（黙って製品なしで作らない）');
  assert.ok(container.querySelector('form[aria-label="' + en['ui.kanban.new'] + '"]'), '断られたので入力は開いたまま');
  assert.equal(select().value, '');

  await click(byText(container, 'button', en['ui.newtask.create']));
  await later(10);
  await settle();
  assert.equal(posts().length, 2);
  assert.equal((posts()[1]!.body as { projectId?: string }).projectId, undefined, '選びと送る値が揃ったので、次は製品なし（持ち主が選んだ形）で送る');
  assert.equal(container.querySelector('form[aria-label="' + en['ui.kanban.new'] + '"]'), null, '作ったら入力は閉じる');

  calls.length = 0;
  await click(byText(container, 'button', en['ui.kanban.new']));
  await choose(select(), 'pb');
  await input(container.querySelector(`input[aria-label="${en['ui.task.title']}"]`), 'Second');
  await click(byText(container, 'button', en['ui.newtask.create']));
  await later(10);
  await settle();
  assert.equal((posts()[0]!.body as { projectId?: string }).projectId, 'pb', '生きている製品はそのまま送る');
});

// slim-ui 段 A: Task の画面は無い。カードの題は「生まれた会話の Tasks の欄」へだけ移り、生まれた会話の無いタスクは移らない。
// 待ちの列のカードに Run now と取り消し。#/kanban/t/<id>（#/tasks/<id> の移す口の行き先）はそのカードを光らせる。
window.HTMLElement.prototype.scrollIntoView ??= () => undefined;
const SOURCE = 'aaaaaaaa-0000-4000-8000-0000000000d1';
const RUN_CONV = 'aaaaaaaa-0000-4000-8000-0000000000d2';
function serveBoard(active: Task[], finished: Task[] = []): void {
  calls.length = 0;
  globalThis.fetch = (async (path: string | URL | Request, init?: RequestInit) => {
    const url = String(path);
    const method = init?.method ?? 'GET';
    calls.push({ path: url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url.startsWith('/api/tasks/finished')) return reply(200, { tasks: finished, next: null, total: finished.length });
    if (url.startsWith('/api/tasks?') || url === '/api/tasks') return reply(200, { active, finished: [] });
    if (url.startsWith('/api/runs')) return reply(200, { runs: [], total: 0, judged: {} });
    if (method === 'POST' && /^\/api\/tasks\/[^/]+\/(run-now|cancel)$/u.test(url)) return reply(200, { task: {} });
    return reply(404, { error: 'not_found' });
  }) as typeof fetch;
}

test('ui/Kanban（DOM, slim-ui A）: カードの題は、生まれた会話があればその会話の Tasks の欄へ。無ければリンクにしない（実行の会話へも Task の画面へも移らない）', async () => {
  const born: Task = { ...done('born', 'pa', 10), status: 'running', completed_at: null, conversation_id: RUN_CONV, created_in_conversation: SOURCE };
  const loose: Task = { ...done('loose', 'pa', 11), status: 'running', completed_at: null, conversation_id: RUN_CONV, created_in_conversation: null };
  const fresh: Task = { ...done('fresh', 'pa', 12), status: 'ready', completed_at: null, attempts: 0 };
  serveBoard([born, loose, fresh]);
  const { container } = await render(createElement(Kanban, props([project('pa')])));
  await settle();
  const title = (id: string) => container.querySelector(`[data-task="${id}"] .bt-card__title`)!;
  assert.equal(title('born').querySelector('a')?.getAttribute('href'), `#/c/${SOURCE}/t/born`);
  assert.equal(title('loose').textContent, 'loose');
  assert.equal(title('loose').querySelector('a'), null, '生まれた会話の無いタスクは移らない');
  assert.equal(title('fresh').querySelector('a'), null, '一度も動いていないタスクも移らない');
  const hrefs = [...container.querySelectorAll('a')].map(a => a.getAttribute('href') ?? '');
  assert.deepEqual(hrefs.filter(href => href.startsWith('#/tasks/') || href === `#/c/${RUN_CONV}`), [], 'Task の画面・実行の会話への繋ぎはどこにも無い');
});

test('ui/Kanban（DOM, slim-ui A）: 子タスクのカードは、親の実行の会話へ繋がない（題はリンクにせず、Open も出さない）', async () => {
  const child: Task = { ...done('child', 'pa', 10), status: 'running', completed_at: null, spawned_by: 'parent', created_in_conversation: RUN_CONV };
  const checked: Task = { ...done('kid', 'pa', 11), spawned_by: 'parent', created_in_conversation: RUN_CONV, check_state: 'awaiting', items: { owned: 1, met: 0, remaining: ['A-1'] } };
  serveBoard([child, checked]);
  const { container } = await render(createElement(Kanban, props([project('pa')])));
  await settle();
  assert.equal(container.querySelector('[data-task="child"] .bt-card__title')!.textContent, 'child');
  assert.ok(container.querySelector('[data-task="kid"]'));
  assert.deepEqual([...container.querySelectorAll('a')].map(a => a.getAttribute('href') ?? '').filter(href => href.includes(RUN_CONV)), []);
});

test('ui/Kanban（DOM, slim-ui A）: 生まれた会話の無い済み・失敗のカードは結果を短く出し、その場で全文に開ける。失敗のカードには Retry。会話のあるカードには出さない', async () => {
  const long = `## Report

${'The backup finished. '.repeat(12)}

- **last line**`;
  const ok: Task = { ...done('ok', 'pa', 10), result_summary: long };
  const bad: Task = { ...done('bad', 'pa', 11), status: 'failed', result_summary: 'Disk was full.' };
  const born: Task = { ...done('born', 'pa', 12), result_summary: long, created_in_conversation: SOURCE };
  const bornBad: Task = { ...done('bornbad', 'pa', 13), status: 'failed', result_summary: 'x', created_in_conversation: SOURCE };
  const awaiting: Task = { ...done('wait', 'pa', 14), result_summary: 'Needs a look.', check_state: 'awaiting', items: { owned: 1, met: 0, remaining: ['A-1'] } };
  serveBoard([], [ok, bad, born, bornBad, awaiting]);
  const { container } = await render(createElement(Kanban, props([project('pa')])));
  await settle();
  const card = (id: string) => container.querySelector<HTMLElement>(`[data-task="${id}"]`)!;
  const short = card('ok').querySelector('[data-result="short"]')!.textContent!;
  assert.ok(short.startsWith('Report The backup finished.') && short.endsWith('…'), short);
  assert.equal(card('ok').querySelector('[data-retry]'), null, '済みのカードに Retry は無い');
  await click(card('ok').querySelector<HTMLElement>('[data-result-toggle]')!);
  assert.equal(card('ok').querySelector('[data-result="whole"] strong')?.textContent, 'last line', '全文を Markdown で出す');
  assert.equal(card('ok').querySelector('[data-result-toggle]')!.textContent, 'Show less');
  await click(card('ok').querySelector<HTMLElement>('[data-result-toggle]')!);
  assert.ok(card('ok').querySelector('[data-result="short"]'));
  assert.equal(card('bad').querySelector('[data-result="short"]')!.textContent, 'Disk was full.');
  assert.equal(card('bad').querySelector('[data-result-toggle]'), null, '短い結果に開くボタンは要らない');
  assert.equal(card('born').querySelector('[data-result]'), null);
  assert.equal(card('wait').querySelector('[data-result="short"]')?.textContent, 'Needs a look.', '確認待ちのカードにも結果を出す');
  assert.equal(card('bornbad').querySelector('[data-retry]'), null);
  await click(card('bad').querySelector<HTMLElement>('[data-retry]')!);
  await settle();
  assert.deepEqual(calls.filter(call => call.method === 'POST').map(call => call.path), ['/api/tasks/bad/run-now']);
});

test('ui/Kanban（DOM, slim-ui A）: 待ちの列のカードに Run now と取り消し。今の口を呼び、取り消しのトーストに Undo が付く。ほかの列には出ない', async () => {
  const queued: Task = { ...done('queued', 'pa', 10), status: 'ready', completed_at: null, attempts: 0 };
  const running: Task = { ...done('running', 'pa', 11), status: 'running', completed_at: null };
  serveBoard([queued, running], [done('finished', 'pa', 5)]);
  const toasts: FeedbackItem[] = [];
  stopListening = subscribe(item => { toasts.push(item); });
  const { container } = await render(createElement(Kanban, props([project('pa')])));
  await settle();
  const card = container.querySelector<HTMLElement>('[data-col="approved"] [data-task="queued"]')!;
  assert.ok(card, container.textContent ?? '');
  for (const id of ['running', 'finished']) {
    const other = container.querySelector<HTMLElement>(`[data-task="${id}"]`)!;
    assert.equal(byText(other, 'button', en['ui.task.runNow']), undefined, id);
    assert.equal(byText(other, 'button', en['ui.task.cancel']), undefined, id);
  }
  await click(byText(card, 'button', en['ui.task.runNow']));
  await later(10);
  await settle();
  assert.ok(calls.some(c => c.path === '/api/tasks/queued/run-now' && c.method === 'POST'));
  await click(byText(container.querySelector<HTMLElement>('[data-task="queued"]')!, 'button', en['ui.task.cancel']));
  await later(10);
  await settle();
  assert.ok(calls.some(c => c.path === '/api/tasks/queued/cancel' && c.method === 'POST'));
  const cancelled = toasts.find(item => item.title === en['ui.task.toast.cancelled']);
  assert.equal(cancelled?.action?.label, en['ui.toast.undo']);
});

test('ui/Kanban（DOM, slim-ui A）: focusTask のカードだけを光らせ、そのカードの列のタブを選ぶ。無いタスクなら何も光らない', async () => {
  const queued: Task = { ...done('queued', 'pa', 10), status: 'ready', completed_at: null, attempts: 0 };
  serveBoard([queued], [done('finished', 'pa', 5)]);
  const lit = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>('[data-focus]')].map(el => el.dataset['task']);
  const shown = await render(createElement(Kanban, { ...props([project('pa')]), focusTask: 'finished' } as KanbanProps));
  await settle();
  assert.deepEqual(lit(shown.container), ['finished']);
  assert.equal(shown.container.querySelector('[aria-selected="true"]')?.getAttribute('data-coltab'), 'done');
  await cleanup();
  serveBoard([queued], [done('finished', 'pa', 5)]);
  const none = await render(createElement(Kanban, { ...props([project('pa')]), focusTask: 'gone' } as KanbanProps));
  await settle();
  assert.deepEqual(lit(none.container), []);
});
