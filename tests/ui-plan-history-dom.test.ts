import { byText, cleanup, click, input, loadTsx, render, update } from './helpers/dom.ts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createElement, type ComponentType } from 'react';
import type { Acceptance, AcceptanceItem, PlanEntry } from '../web/src/api.ts';

// S-C2 + plan-cards: 1 つの会話に計画が 2 つ以上あるとき、帯の「Plans (N)」でカードの一覧（新しい計画が上）を出し、カードでその計画を開く。前の計画は読むだけ
interface PlanProps { productId: string; conversationId?: string; revision: string; taskRevision?: string; isGit: boolean; reveal?: boolean; onRevealed?: () => void; onOpenTask?: (taskId: string) => void }
const { PlanPane } = await loadTsx<{ PlanPane: ComponentType<PlanProps> }>('../web/src/ui/panes/PlanPane.tsx', import.meta.url);

const PRODUCT = 'prod-abc123';
const CHAT = 'aaaaaaaa-0000-4000-8000-000000000001';
const realFetch = globalThis.fetch;

afterEach(async () => {
  await cleanup();
  globalThis.fetch = realFetch;
});

const acceptance: Acceptance = {
  version: 0, language: 'en', items: [], not_doing: [], draft: true, hash: null, frozen: null, unbuilt: [], open_build_task_id: null, change: null, proposed: null,
};
const coverage = { owner_words: 0, owner_choice: 0, owner_edit: 0, ai_added: 0, by_hand: 0, unreferenced: [], unreferenced_total: 0 };
const ONE: PlanEntry = { n: 1, title: 'Plan one', current: false, updated_at: 1, build_task_id: 'b1', build_status: 'done' };
const TWO: PlanEntry = { n: 2, title: 'Plan two', current: true, updated_at: 2, build_task_id: null, build_status: null };
const doc = (content: string, extra: Record<string, unknown> = {}) => ({ content, hash: `h-${content}`, updated_at: 1, updated_by: 'ai', tainted: false, writing: false, reviewLocked: false, built_hash: null, ...extra });

const item = (id: string, over: Partial<AcceptanceItem> = {}): AcceptanceItem => ({
  id, result: `Result ${id}`, source: { kind: 'ai_added' }, check: { kind: 'command', command: 'npm test' }, state: 'met', evidence: [], changedIn: null, removedIn: null, ...over,
});
const pending: Acceptance = {
  version: 1, language: 'en', items: [item('A-1')], not_doing: [], draft: false, hash: 'h1', unbuilt: [], open_build_task_id: null,
  frozen: { version: 1, hash: 'h1', plan_hash: 'p1', created_at: 1, source: 'build', build_task_id: 'b1' },
  change: { id: 'ch1', base_version: 1, ops: [{ op: 'add', item: { result: 'Share links expire', check: { kind: 'look' } }, source: { kind: 'ai_added' } }], language: 'en', conversation_id: CHAT, tainted: false, status: 'pending', created_at: 2 },
  proposed: { version: 2, items: [item('A-1'), item('A-2', { result: 'Share links expire', check: { kind: 'look' }, state: 'open', changedIn: 2 })] },
};

function serve(lists: () => PlanEntry[], acc: Acceptance = acceptance) {
  const asked: string[] = [];
  globalThis.fetch = (async (path: string | URL | Request, init?: RequestInit) => {
    const [url, query = ''] = String(path).split('?');
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    asked.push(`${init?.method ?? 'GET'} ${String(path)}`);
    if (url === `/api/projects/${PRODUCT}/plans`) return json(200, { plans: lists() });
    if (url === `/api/projects/${PRODUCT}/plan` && init?.method === 'PUT') return json(200, { plan: doc(String(JSON.parse(String(init.body)).content), { started: 2 }) });
    if (url === `/api/projects/${PRODUCT}/plan`) {
      return json(200, { plan: new URLSearchParams(query).get('n') === '1'
        ? doc('# Plan one\nold-step', { n: 1, sealed: true, reviewLocked: true, built_hash: 'h-# Plan one\nold-step', build_task_id: 'b1', build_status: 'done' })
        : doc(`# Plan ${lists().length}\nnew-step ${lists().length}`) });
    }
    if (url === `/api/projects/${PRODUCT}/acceptance`) return json(200, { acceptance: acc, coverage });
    if (url === `/api/projects/${PRODUCT}/acceptance/versions`) return json(200, { versions: [] });
    if (url === `/api/projects/${PRODUCT}/deviations`) return json(200, { deviations: { rows: [], unreadable: 0, unusable: false }, flags: { checked: false, reason: 'no_git' } });
    return json(404, { error: 'not found' });
  }) as typeof fetch;
  return asked;
}

const settle = () => update(() => new Promise(resolve => setTimeout(resolve, 0)));
const bar = () => document.body.querySelector('.bt-pane__bar')!;
const listButton = () => document.body.querySelector<HTMLElement>('.bt-pane__bar [data-plans]');
const cards = () => [...document.body.querySelectorAll<HTMLElement>('.ui-plan__cards .ui-plan__card')];
const card = (n: number) => document.body.querySelector<HTMLElement>(`.ui-plan__card[data-plan="${n}"]`);
const pills = (n: number) => [...card(n)!.querySelectorAll('.bt-pill')].map(p => p.textContent);
const openList = async () => { await click(listButton()); await settle(); };
const openCard = async (n: number) => { await click(card(n)); await settle(); await settle(); };
const docText = () => document.body.querySelector('.ui-plan__doc')?.textContent ?? '';

test('ui/PlanPane（DOM）plan-cards: with one plan there is no list button and no card, and the pane looks as before', async () => {
  serve(() => [{ ...TWO, n: 1 }]);
  await render(createElement(PlanPane, { productId: PRODUCT, conversationId: CHAT, revision: '0', taskRevision: '0', isGit: true }));
  await settle(); await settle();
  assert.equal(listButton(), null);
  assert.equal(cards().length, 0);
  assert.equal(document.body.querySelector('select'), null);
  assert.ok(byText(bar(), 'button', 'Edit'));
  assert.ok(byText(bar(), 'button', 'Build with this plan'), bar().textContent!);
  assert.match(docText(), /new-step/u);
});

test('ui/PlanPane（DOM）plan-cards: with two plans the pane opens on the current plan; "Plans (2)" lists the cards newest first with their state', async () => {
  serve(() => [ONE, TWO]);
  await render(createElement(PlanPane, { productId: PRODUCT, conversationId: CHAT, revision: '0', taskRevision: '0', isGit: true }));
  await settle(); await settle();
  assert.match(docText(), /new-step/u, 'the pane opens on the current plan');
  assert.equal(cards().length, 0);
  assert.equal(listButton()?.textContent, 'Plans (2)');

  await openList();
  assert.deepEqual(cards().map(c => c.dataset.plan), ['2', '1'], 'the newest plan is on top');
  assert.deepEqual(cards().map(c => c.querySelector('.bt-card__title')?.textContent), ['Plan two', 'Plan one']);
  assert.deepEqual(pills(1), ['Done']);
  assert.deepEqual(pills(2), ['Current']);
  assert.equal(card(2)!.getAttribute('aria-current'), 'true');
  assert.equal(card(1)!.getAttribute('aria-current'), null);
  assert.equal(card(2)!.querySelector('[data-awaiting-approval]')?.textContent, 'Awaiting approval', 'the current plan can be built');
  assert.equal(card(1)!.querySelector('[data-awaiting-approval]'), null);
  assert.equal(document.body.querySelector('.ui-plan__doc, textarea'), null, 'the list replaces the plan screen');
});

test('ui/PlanPane（DOM）plan-cards: the card of an earlier plan opens it read only with its Build state; the card of the current plan opens the screen that edits and builds', async () => {
  serve(() => [ONE, TWO]);
  const opened: string[] = [];
  await render(createElement(PlanPane, { productId: PRODUCT, conversationId: CHAT, revision: '0', taskRevision: '0', isGit: true, onOpenTask: id => opened.push(id) }));
  await settle(); await settle();
  await openList();
  await openCard(1);
  assert.equal(cards().length, 0);
  assert.match(docText(), /old-step/u);
  const sealed = document.body.querySelector('[data-sealed]')!;
  assert.match(sealed.textContent!, /kept to read/u);
  assert.equal(sealed.querySelector('.bt-pill')?.textContent, 'Done');
  for (const label of ['Edit', 'Save', 'Build with this plan']) assert.equal(byText(document.body, 'button', label), undefined, label);
  assert.equal(document.body.querySelector('.ui-acc, .ui-cov, textarea'), null, 'no acceptance, coverage or editor on an earlier plan');
  await click(byText(sealed as HTMLElement, 'button', 'Open in Tasks'));
  assert.deepEqual(opened, ['b1']);

  await openList();
  assert.equal(card(1)!.getAttribute('aria-current'), 'true', 'the list marks the plan on screen');
  assert.equal(card(2)!.getAttribute('aria-current'), null);
  await openCard(2);
  assert.match(docText(), /new-step/u);
  assert.equal(document.body.querySelector('[data-sealed]'), null);
  assert.ok(byText(bar(), 'button', 'Edit'));
  assert.ok(byText(bar(), 'button', 'Build with this plan'));
});

test('ui/PlanPane（DOM）plan-cards: a new revision (plan.changed) reloads the list, so the list button appears once plan 2 starts', async () => {
  let list: PlanEntry[] = [{ ...ONE, current: true, build_status: 'running' }];
  const asked = serve(() => list);
  const props = { productId: PRODUCT, conversationId: CHAT, revision: '0', taskRevision: '0', isGit: true };
  const shown = await render(createElement(PlanPane, props));
  await settle(); await settle();
  assert.equal(listButton(), null);
  list = [ONE, TWO];
  await update(() => shown.root.render(createElement(PlanPane, { ...props, revision: '1' })));
  await settle(); await settle();
  assert.equal(listButton()?.textContent, 'Plans (2)');
  assert.equal(asked.filter(p => p.startsWith(`GET /api/projects/${PRODUCT}/plans?`)).length, 2);
});

test('ui/PlanPane（DOM）plan-cards: opening the card of the current plan follows it, so when plan 3 starts the pane shows plan 3, editable', async () => {
  let list: PlanEntry[] = [ONE, TWO];
  serve(() => list);
  const props = { productId: PRODUCT, conversationId: CHAT, revision: '0', taskRevision: '0', isGit: true };
  const shown = await render(createElement(PlanPane, props));
  await settle(); await settle();
  await openList();
  await openCard(1);
  await openList();
  await openCard(2);
  list = [ONE, { ...TWO, current: false, build_task_id: 'b2', build_status: 'done' }, { ...TWO, n: 3, title: 'Plan three' }];
  await update(() => shown.root.render(createElement(PlanPane, { ...props, revision: '1' })));
  await settle(); await settle();
  assert.match(docText(), /new-step 3/u);
  assert.equal(document.body.querySelector('[data-sealed]'), null);
  assert.ok(byText(bar(), 'button', 'Edit'));
  await openList();
  assert.deepEqual(cards().map(c => c.dataset.plan), ['3', '2', '1']);
  assert.equal(card(3)!.getAttribute('aria-current'), 'true');
});

test('ui/PlanPane（DOM）plan-cards: while a proposed change waits, the card of the current plan says "Awaiting approval" and opens the screen with "Approve changes and Build"', async () => {
  serve(() => [ONE, TWO], pending);
  await render(createElement(PlanPane, { productId: PRODUCT, conversationId: CHAT, revision: '0', taskRevision: '0', isGit: true }));
  await settle(); await settle();
  await openList();
  assert.equal(card(2)!.querySelector('[data-awaiting-approval]')?.textContent, 'Awaiting approval');
  assert.equal(card(1)!.querySelector('[data-awaiting-approval]'), null);
  await openCard(2);
  assert.ok(byText(bar(), 'button', 'Approve changes and Build'), bar().textContent!);
});

test('ui/PlanPane（DOM）plan-cards: a built list with nothing left to build puts no "Awaiting approval" on the card', async () => {
  serve(() => [ONE, TWO], { ...pending, change: null, proposed: null });
  await render(createElement(PlanPane, { productId: PRODUCT, conversationId: CHAT, revision: '0', taskRevision: '0', isGit: true }));
  await settle(); await settle();
  assert.equal(byText(bar(), 'button', 'Build with this plan'), undefined);
  await openList();
  assert.equal(document.body.querySelector('[data-awaiting-approval]'), null);
});

test('ui/PlanPane（DOM）plan-cards: a reveal that arrives while the list (or an earlier plan) is shown goes back to the current plan and scrolls to Before you build', async () => {
  const proto = window.Element.prototype as unknown as { scrollIntoView?: ((this: Element) => void) | undefined };
  const realScroll = proto.scrollIntoView;
  const scrolled: string[] = [];
  proto.scrollIntoView = function scrollIntoView(this: Element) { scrolled.push(this.className); };
  try {
    serve(() => [ONE, TWO], pending);
    let revealed = 0;
    const props = { productId: PRODUCT, conversationId: CHAT, revision: '0', taskRevision: '0', isGit: true, onRevealed: () => { revealed += 1; } };
    const shown = await render(createElement(PlanPane, props));
    await settle(); await settle();
    await openList();
    assert.equal(cards().length, 2);
    await update(() => shown.root.render(createElement(PlanPane, { ...props, reveal: true })));
    await settle(); await settle();
    assert.equal(cards().length, 0, 'the list closes');
    assert.ok(byText(bar(), 'button', 'Approve changes and Build'));
    assert.ok(document.body.querySelector('.ui-cov'));
    assert.deepEqual(scrolled, ['ui-plan']);
    assert.equal(revealed, 1);

    await update(() => shown.root.render(createElement(PlanPane, props)));
    await openList();
    await openCard(1);
    assert.ok(document.body.querySelector('[data-sealed]'));
    await update(() => shown.root.render(createElement(PlanPane, { ...props, reveal: true })));
    await settle(); await settle();
    assert.equal(document.body.querySelector('[data-sealed]'), null, 'the earlier plan gives way to the current one');
    assert.deepEqual(scrolled, ['ui-plan', 'ui-plan']);
    assert.equal(revealed, 2);
  } finally {
    proto.scrollIntoView = realScroll;
  }
});

const shownPlan = () => document.body.querySelector('.bt-pane__bar [data-plan-shown]')?.textContent ?? null;
const key = (name: string) => update(() => { document.activeElement!.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true })); });

test('ui/PlanPane（DOM）plan-cards: the bar names the plan on screen, and only when the conversation has more than one', async () => {
  let list: PlanEntry[] = [{ ...TWO, n: 1 }];
  serve(() => list);
  const props = { productId: PRODUCT, conversationId: CHAT, revision: '0', taskRevision: '0', isGit: true };
  const shown = await render(createElement(PlanPane, props));
  await settle(); await settle();
  assert.equal(shownPlan(), null);
  list = [ONE, TWO];
  await update(() => shown.root.render(createElement(PlanPane, { ...props, revision: '1' })));
  await settle(); await settle();
  assert.equal(shownPlan(), 'Plan 2');
  assert.equal(listButton()!.getAttribute('aria-expanded'), 'false');
  await openList();
  await openCard(1);
  assert.equal(shownPlan(), 'Plan 1');
});

test('ui/PlanPane（DOM）plan-cards: keyboard focus follows each switch — the card of the plan on screen when the list opens, the list button when a plan opens', async () => {
  serve(() => [ONE, TWO]);
  await render(createElement(PlanPane, { productId: PRODUCT, conversationId: CHAT, revision: '0', taskRevision: '0', isGit: true }));
  await settle(); await settle();
  await openList();
  assert.equal(document.activeElement, card(2));
  await openCard(1);
  assert.equal(document.activeElement, listButton());
  await openList();
  assert.equal(document.activeElement, card(1));
  await openCard(2);
  assert.equal(document.activeElement, listButton());
});

test('ui/PlanPane（DOM）plan-cards: Close and Escape leave the list for the screen the owner came from', async () => {
  serve(() => [ONE, TWO]);
  await render(createElement(PlanPane, { productId: PRODUCT, conversationId: CHAT, revision: '0', taskRevision: '0', isGit: true }));
  await settle(); await settle();
  await openList();
  await click(byText(bar() as HTMLElement, 'button', 'Close'));
  await settle();
  assert.equal(cards().length, 0);
  assert.match(docText(), /new-step/u);
  assert.equal(document.activeElement, listButton());

  await openList();
  await openCard(1);
  await openList();
  await key('Escape');
  await settle(); await settle();
  assert.equal(cards().length, 0);
  assert.ok(document.body.querySelector('[data-sealed]'), 'back on the earlier plan');
  assert.equal(document.activeElement, listButton());
});

test('ui/PlanPane（DOM）plan-cards: the card keeps "Awaiting approval" while the current plan is open for editing', async () => {
  serve(() => [ONE, TWO], pending);
  await render(createElement(PlanPane, { productId: PRODUCT, conversationId: CHAT, revision: '0', taskRevision: '0', isGit: true }));
  await settle(); await settle();
  await click(byText(bar(), 'button', 'Edit'));
  assert.equal(byText(bar(), 'button', 'Approve changes and Build'), undefined);
  await openList();
  assert.equal(card(2)!.querySelector('[data-awaiting-approval]')?.textContent, 'Awaiting approval');
});

test('ui/PlanPane（DOM）S-C2: when the owner\'s own Save starts a new plan, the pane says so', async () => {
  serve(() => [{ ...TWO, n: 1 }]);
  await render(createElement(PlanPane, { productId: PRODUCT, conversationId: CHAT, revision: '0', taskRevision: '0', isGit: true }));
  await settle(); await settle();
  assert.equal(document.body.querySelector('[data-started]'), null);
  await click(byText(bar(), 'button', 'Edit'));
  await input(document.body.querySelector('textarea'), '# Owner plan two');
  await click(byText(bar(), 'button', 'Save'));
  await settle(); await settle();
  const said = document.body.querySelector('[data-started]');
  assert.ok(said, document.body.textContent!);
  assert.match(said.textContent!, /Started plan 2/u);
  await click(byText(said as HTMLElement, 'button', 'Close'));
  assert.equal(document.body.querySelector('[data-started]'), null);
});
