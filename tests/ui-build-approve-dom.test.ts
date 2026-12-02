import { byText, cleanup, click, loadTsx, render, update } from './helpers/dom.ts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createElement, type ComponentType } from 'react';
import type { Acceptance, AcceptanceItem, Task } from '../web/src/api.ts';
import { AcceptanceError } from '../src/projects/acceptance.ts';
import { domainProblem } from '../src/web/http.ts';

// build-wait 8（Q4 = A）: 受け入れの変更（v1 → v2）が承認待ちのあいだの Build の口
interface PlanProps { productId: string; conversationId?: string; revision: string; taskRevision?: string; isGit: boolean }
const { PlanPane } = await loadTsx<{ PlanPane: ComponentType<PlanProps> }>('../web/src/ui/panes/PlanPane.tsx', import.meta.url);

const PRODUCT = 'prod-abc123';
const CHAT = 'aaaaaaaa-0000-4000-8000-000000000001';
const realFetch = globalThis.fetch;

afterEach(async () => {
  await cleanup();
  globalThis.fetch = realFetch;
});

const item = (id: string, over: Partial<AcceptanceItem> = {}): AcceptanceItem => ({
  id, result: `Result ${id}`, source: { kind: 'ai_added' }, check: { kind: 'command', command: 'npm test' }, state: 'met', evidence: [], changedIn: null, removedIn: null, ...over,
});
const frozen = { version: 1, hash: 'h1', plan_hash: 'p1', created_at: 1, source: 'build', build_task_id: 'b0' };
const pending: Acceptance = {
  version: 1, language: 'en', items: [item('A-1'), item('A-2')], not_doing: [], draft: false, hash: 'h1', frozen, unbuilt: [], open_build_task_id: null,
  change: { id: 'ch1', base_version: 1, ops: [{ op: 'add', item: { result: 'Share links expire', check: { kind: 'look' } }, source: { kind: 'ai_added' } }], language: 'en', conversation_id: CHAT, tainted: false, status: 'pending', created_at: 2 },
  proposed: { version: 2, items: [item('A-1'), item('A-2'), item('A-3', { result: 'Share links expire', check: { kind: 'look' }, state: 'open', changedIn: 2 })] },
};
const coverage = { owner_words: 0, owner_choice: 0, owner_edit: 0, ai_added: 3, by_hand: 1, unreferenced: [], unreferenced_total: 0 };
const buildTask: Task = {
  id: 'b1', title: 'Build: Parser', body: '', next_action: null, done_criteria: null, status: 'ready', origin: 'user', priority: 2, cron: null, cron_text: null, run_at: null,
  parent_id: null, waiting_text: null, conversation_id: null, result_summary: null, attempts: 0, max_attempts: 3, created_at: 1, updated_at: 1, completed_at: null, project_id: PRODUCT,
};

function serve(buildReply: () => { status: number; body: unknown }) {
  const posts: Array<Record<string, unknown>> = [];
  let acceptance = pending;
  globalThis.fetch = (async (path: string | URL | Request, init?: RequestInit) => {
    const url = String(path).split('?')[0];
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (url === `/api/projects/${PRODUCT}/build` && init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      const out = buildReply();
      if (out.status === 201) acceptance = { ...pending, version: 2, hash: 'h2', change: null, proposed: null, items: pending.proposed!.items, frozen: { ...frozen, version: 2, hash: 'h2' }, open_build_task_id: 'b1' };
      return json(out.status, out.body);
    }
    if (url === `/api/projects/${PRODUCT}/plan`) return json(200, { plan: { content: '# Parser', hash: 'p1', updated_at: 1, updated_by: 'owner', tainted: false, writing: false, reviewLocked: false } });
    if (url === `/api/projects/${PRODUCT}/acceptance`) return json(200, { acceptance, coverage });
    if (url === `/api/projects/${PRODUCT}/acceptance/versions`) return json(200, { versions: [] });
    if (url === `/api/projects/${PRODUCT}/deviations`) return json(200, { deviations: { rows: [], unreadable: 0, unusable: false }, flags: { checked: false, reason: 'no_git' } });
    if (url === '/api/tasks/b1') return json(200, { task: buildTask, events: [], runs: [] });
    return json(404, { error: 'not found' });
  }) as typeof fetch;
  return posts;
}

const settle = () => update(() => new Promise(resolve => setTimeout(resolve, 0)));
const bar = () => document.body.querySelector('.bt-pane__bar');
const confirmBox = () => document.body.querySelector('[data-approve-build]');

test('ui/PlanPane（DOM）build-wait 8: 承認待ちのあいだ、主ボタンは "Approve changes and Build"。押すと先に差分を見せ、もう一度押すと案の番号つきで Build を頼む', async () => {
  const posts = serve(() => ({ status: 201, body: { task: buildTask, version: 2 } }));
  await render(createElement(PlanPane, { productId: PRODUCT, conversationId: CHAT, revision: '0', taskRevision: '0', isGit: true }));
  await settle(); await settle();
  assert.ok(byText(bar()!, 'button', 'Approve changes and Build'), bar()!.textContent!);
  assert.equal(byText(bar()!, 'button', 'Build with this plan'), undefined, 'v1 のまま走らせるボタンは出さない');
  assert.equal(document.body.querySelector('.ui-cov [data-awaiting]')?.textContent, 'v2 · awaiting approval');
  assert.match(document.body.querySelector('.ui-cov__counts')!.textContent!, /AI added 3.*You will check 1 by hand/u, 'Before you build は案の版で数える');

  await click(byText(bar()!, 'button', 'Approve changes and Build'));
  assert.equal(posts.length, 0, '1 回目は差分を見せるだけ');
  assert.ok(confirmBox(), 'the diff is shown first');
  assert.match(confirmBox()!.textContent!, /Share links expire/u);
  assert.match(confirmBox()!.textContent!, /v1 → v2/u);

  await click(byText(confirmBox()!, 'button', 'Approve changes and Build'));
  await settle(); await settle();
  assert.deepEqual(posts, [{ planHash: 'p1', acceptanceHash: 'h1', conversationId: CHAT, changeId: 'ch1' }]);
  assert.equal(confirmBox(), null);
  assert.equal(document.body.querySelector('.bt-pane__bar [role="status"] .bt-pill')?.textContent, 'Queued');
});

test('ui/PlanPane（DOM）build-wait 8: Cancel で差分を閉じれば何も送らない。承認が断られたら Build は始まらず、理由を出す', async () => {
  const posts = serve(() => ({ status: 409, body: domainProblem(409, 'acceptance', new AcceptanceError('stale', { version: 2 })).body }));
  await render(createElement(PlanPane, { productId: PRODUCT, conversationId: CHAT, revision: '0', taskRevision: '0', isGit: true }));
  await settle(); await settle();
  await click(byText(bar()!, 'button', 'Approve changes and Build'));
  await click(byText(confirmBox()!, 'button', 'Cancel'));
  assert.equal(confirmBox(), null);
  assert.equal(posts.length, 0);

  await click(byText(bar()!, 'button', 'Approve changes and Build'));
  await click(byText(confirmBox()!, 'button', 'Approve changes and Build'));
  await settle(); await settle();
  assert.equal(posts.length, 1);
  assert.match(document.body.querySelector('.ui-plan__live')!.textContent!, /The list changed meanwhile\. The change was not applied/u);
  assert.equal(document.body.querySelector('.bt-pane__bar [role="status"]'), null, 'Build は始まっていない');
  assert.ok(byText(bar()!, 'button', 'Approve changes and Build'), 'ボタンは押せる形に戻る');
});
