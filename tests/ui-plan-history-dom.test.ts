import { byText, cleanup, click, input, loadTsx, render, update } from './helpers/dom.ts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createElement, type ComponentType } from 'react';
import type { Acceptance, PlanEntry } from '../web/src/api.ts';

// S-C2: 1 つの会話に計画が 2 つ以上あるとき、Plan の欄の帯で選べる。前の計画は読むだけ
interface PlanProps { productId: string; conversationId?: string; revision: string; taskRevision?: string; isGit: boolean; onOpenTask?: (taskId: string) => void }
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

function serve(lists: () => PlanEntry[]) {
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
    if (url === `/api/projects/${PRODUCT}/acceptance`) return json(200, { acceptance, coverage });
    return json(404, { error: 'not found' });
  }) as typeof fetch;
  return asked;
}

const settle = () => update(() => new Promise(resolve => setTimeout(resolve, 0)));
const bar = () => document.body.querySelector('.bt-pane__bar')!;
const picker = () => document.body.querySelector<HTMLSelectElement>('select[aria-label="Plan of this conversation"]');
const choose = (select: HTMLSelectElement, value: string) => update(() => {
  Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set?.call(select, value);
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
});
const docText = () => document.body.querySelector('.ui-plan__doc')?.textContent ?? '';

test('ui/PlanPane（DOM）S-C2: with one plan there is no picker and the pane looks as before', async () => {
  serve(() => [{ ...TWO, n: 1 }]);
  await render(createElement(PlanPane, { productId: PRODUCT, conversationId: CHAT, revision: '0', taskRevision: '0', isGit: true }));
  await settle(); await settle();
  assert.equal(picker(), null);
  assert.ok(byText(bar(), 'button', 'Edit'));
  assert.ok(byText(bar(), 'button', 'Build with this plan'), bar().textContent!);
  assert.match(docText(), /new-step/u);
});

test('ui/PlanPane（DOM）S-C2: with two plans the bar picks one; an earlier plan is read only with its Build state, and going back restores the current plan', async () => {
  serve(() => [ONE, TWO]);
  const opened: string[] = [];
  await render(createElement(PlanPane, { productId: PRODUCT, conversationId: CHAT, revision: '0', taskRevision: '0', isGit: true, onOpenTask: id => opened.push(id) }));
  await settle(); await settle();
  const select = picker();
  assert.ok(select, bar().textContent!);
  assert.deepEqual([...select.options].map(o => o.textContent), ['Plan 2 (current)', 'Plan 1 · built · Done']);
  assert.equal(select.value, '2');

  await choose(select, '1');
  await settle(); await settle();
  assert.equal(picker()!.value, '1');
  assert.match(docText(), /old-step/u);
  const sealed = document.body.querySelector('[data-sealed]')!;
  assert.match(sealed.textContent!, /kept to read/u);
  assert.equal(sealed.querySelector('.bt-pill')?.textContent, 'Done');
  for (const label of ['Edit', 'Save', 'Build with this plan']) assert.equal(byText(document.body, 'button', label), undefined, label);
  assert.equal(document.body.querySelector('.ui-acc, .ui-cov, textarea'), null, 'no acceptance, coverage or editor on an earlier plan');
  await click(byText(sealed as HTMLElement, 'button', 'Open in Tasks'));
  assert.deepEqual(opened, ['b1']);

  await choose(picker()!, '2');
  await settle(); await settle();
  assert.match(docText(), /new-step/u);
  assert.equal(document.body.querySelector('[data-sealed]'), null);
  assert.ok(byText(bar(), 'button', 'Edit'));
  assert.ok(byText(bar(), 'button', 'Build with this plan'));
});

test('ui/PlanPane（DOM）S-C2: a new revision (plan.changed) reloads the list, so the picker appears once plan 2 starts', async () => {
  let list: PlanEntry[] = [{ ...ONE, current: true, build_status: 'running' }];
  const asked = serve(() => list);
  const props = { productId: PRODUCT, conversationId: CHAT, revision: '0', taskRevision: '0', isGit: true };
  const shown = await render(createElement(PlanPane, props));
  await settle(); await settle();
  assert.equal(picker(), null);
  list = [ONE, TWO];
  await update(() => shown.root.render(createElement(PlanPane, { ...props, revision: '1' })));
  await settle(); await settle();
  assert.deepEqual([...picker()!.options].map(o => o.value), ['2', '1']);
  assert.equal(asked.filter(p => p.startsWith(`GET /api/projects/${PRODUCT}/plans?`)).length, 2);
});

test('ui/PlanPane（DOM）S-C2: going back to "Plan 2 (current)" follows the current plan, so when plan 3 starts the pane shows plan 3, editable', async () => {
  let list: PlanEntry[] = [ONE, TWO];
  serve(() => list);
  const props = { productId: PRODUCT, conversationId: CHAT, revision: '0', taskRevision: '0', isGit: true };
  const shown = await render(createElement(PlanPane, props));
  await settle(); await settle();
  await choose(picker()!, '1');
  await settle(); await settle();
  await choose(picker()!, '2');
  await settle(); await settle();
  list = [ONE, { ...TWO, current: false, build_task_id: 'b2', build_status: 'done' }, { ...TWO, n: 3, title: 'Plan three' }];
  await update(() => shown.root.render(createElement(PlanPane, { ...props, revision: '1' })));
  await settle(); await settle();
  assert.equal(picker()!.value, '3');
  assert.match(docText(), /new-step 3/u);
  assert.equal(document.body.querySelector('[data-sealed]'), null);
  assert.ok(byText(bar(), 'button', 'Edit'));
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
