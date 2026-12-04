import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, type Acceptance, type AcceptanceChange, type AcceptanceItem, type Coverage, type PlanDoc, type Task } from '../web/src/api.ts';
import { AcceptanceError } from '../src/projects/acceptance.ts';
import { APPROVE_BUTTON, PLAN_BUTTON } from '../src/engine/workspace.ts';
import { BuildError } from '../src/projects/build.ts';
import { buildText } from '../src/shared/messages/build.ts';
import { domainProblem } from '../src/web/http.ts';
import { en } from '../web/src/i18n/en.ts';
import { t } from '../web/src/i18n/index.ts';
import {
  addPage, approveBuildFailure, beforeBuildBasis, beforeBuildShown, buildAction, buildPill, buildFailure, buildRequest, changedAfterBuild, coverageCounts, coverageGroups, mergeUnreferenced, noticeAfterReload, pagingCursor, revealStep, startPaging, unreferencedCursor,
} from '../web/src/ui/acceptance.ts';

const item = (id: string, over: Partial<AcceptanceItem> = {}): AcceptanceItem => ({
  id, result: `Result ${id}`, source: { kind: 'owner_words', quote: 'resume after a restart', messageId: 4, conversationId: 'c1' },
  check: { kind: 'command', command: 'npm test' }, state: 'open', evidence: [], changedIn: null, removedIn: null, ...over,
});
const acc = (over: Partial<Acceptance> = {}): Acceptance => ({ version: 0, language: 'en', items: [], not_doing: [], draft: true, hash: 'ah', frozen: null, ...over });
const doc = (over: Partial<PlanDoc> = {}): PlanDoc => ({ content: '# Plan', hash: 'p1', updated_at: 1, updated_by: 'ai', tainted: false, writing: false, reviewLocked: false, built_hash: null, ...over });
const frozen = (over: Partial<NonNullable<Acceptance['frozen']>> = {}): NonNullable<Acceptance['frozen']> =>
  ({ version: 1, hash: 'ah', plan_hash: 'p1', created_at: 5, source: 'build', build_task_id: 'T1', ...over });
const task = (status: Task['status']): Task => ({
  id: 'T1', title: 'Build: Demo', body: '', next_action: null, done_criteria: null, status, origin: 'user', priority: 0, cron: null, cron_text: null, run_at: null, parent_id: null,
  waiting_text: null, conversation_id: null, result_summary: null, attempts: 0, max_attempts: 3, created_at: 1, updated_at: 1, completed_at: null,
});
const unref = (id: number, at: number) => ({ message_id: id, conversation_id: 'c1', text: `message ${id}`, created_at: at });
const cov = (over: Partial<Coverage> = {}): Coverage => ({ owner_words: 0, owner_choice: 0, owner_edit: 0, ai_added: 0, by_hand: 0, unreferenced: [], unreferenced_total: 0, ...over });

test('ui/build: 主ボタンは計画書があり何も固定していないときだけ Build。git でない製品は Start。書いている最中は押せない', () => {
  assert.deepEqual(buildAction({ state: 'ready', mode: 'read', acc: acc(), task: null, isGit: true }), { kind: 'build', label: 'ui.plan.build', disabled: false });
  assert.equal(t('ui.plan.build'), 'Build with this plan');
  assert.deepEqual(buildAction({ state: 'ready', mode: 'read', acc: acc(), task: null, isGit: false }), { kind: 'build', label: 'ui.plan.start', disabled: false });
  assert.equal(t('ui.plan.start'), 'Start with this plan');
  assert.deepEqual(buildAction({ state: 'writing', mode: 'read', acc: acc(), task: null, isGit: true }), { kind: 'build', label: 'ui.plan.build', disabled: true });
  assert.equal(buildAction({ state: 'empty', mode: 'read', acc: acc(), task: null, isGit: true }), null, '計画書が無ければ出さない');
  assert.equal(buildAction({ state: 'ready', mode: 'edit', acc: acc(), task: null, isGit: true }), null, 'Edit のあいだは Save が主ボタン');
  assert.equal(buildAction({ state: 'ready', mode: 'read', acc: null, task: null, isGit: true }), null, '一覧を読めていなければ、送るハッシュが無いので出さない');
});

test('ui/build: 固定したあと、Build のタスクが ready / running / waiting のあいだは Running の札。終わったら主ボタンは出さない', () => {
  const built = acc({ draft: false, version: 1, frozen: frozen() });
  for (const status of ['ready', 'running', 'waiting'] as const) assert.deepEqual(buildAction({ state: 'ready', mode: 'read', acc: built, task: task(status), isGit: true }), { kind: 'building' }, status);
  assert.deepEqual(buildAction({ state: 'ready', mode: 'edit', acc: built, task: task('running'), isGit: true }), { kind: 'building' }, '作っている最中は Edit でも札');
  for (const status of ['done', 'failed', 'cancelled'] as const) assert.equal(buildAction({ state: 'ready', mode: 'read', acc: built, task: task(status), isGit: true }), null, status);
  assert.equal(buildAction({ state: 'ready', mode: 'read', acc: built, task: null, isGit: true }), null, 'タスクをまだ読めていない・消えたときは押させない');
  assert.equal(t('ui.plan.building'), 'Running');
});

test('ui/build: Build に送るのは、表に出している計画書と一覧のハッシュ。一覧が無ければ null', () => {
  assert.deepEqual(buildRequest(doc(), acc()), { planHash: 'p1', acceptanceHash: 'ah' });
  assert.deepEqual(buildRequest(doc(), acc({ hash: null })), { planHash: 'p1', acceptanceHash: null });
  assert.equal(buildRequest(doc({ hash: null, content: null }), acc()), null);
  assert.equal(buildRequest(null, acc()), null);
});

test('ui/build: Build のあとで計画書を直すと "changed after the build started"。比べるのはこの会話の Build の印（built_hash）', () => {
  assert.equal(changedAfterBuild(doc({ built_hash: 'p1' })), false);
  assert.equal(changedAfterBuild(doc({ hash: 'p2', built_hash: 'p1' })), true);
  assert.equal(changedAfterBuild(doc({ hash: 'p2' })), false, 'この会話で Build していなければ出さない（別の会話の Build の版とは比べない）');
  assert.equal(changedAfterBuild(null), false);
  assert.equal(t('ui.plan.changedAfterBuild'), 'changed after the build started');
});

test('ui/build: Build の失敗の見分け: 409 build.changed は読み直し、409 build.running は作っている最中、ほかはサーバーの文', () => {
  assert.deepEqual(buildFailure(new ApiError(409, { code: 'build.changed', message: 'x' })), { kind: 'changed' });
  assert.deepEqual(buildFailure(new ApiError(409, { code: 'build.running', message: 'x' })), { kind: 'running' });
  const missing = new ApiError(409, { code: 'project.folder_missing', message: 'The folder is missing' });
  assert.deepEqual(buildFailure(missing), { kind: 'failed', detail: missing.message });
  assert.ok(missing.message.length > 0);
  assert.deepEqual(buildFailure(new ApiError(400, { code: 'build.no_plan', message: 'No plan' })), { kind: 'failed', detail: buildText('en', 'no_plan') }, 'build のコードは画面の文の表で訳す');
  assert.deepEqual(buildFailure(new ApiError(400, { code: 'build.mystery', message: 'From the server' })), { kind: 'failed', detail: 'From the server' }, '表に無いコードはサーバーの文');
  assert.deepEqual(buildFailure(new Error('network')), { kind: 'failed', detail: null });
});

test('ui/build: 対応表の数は 4 つ（Your words / Your answers / AI added / by hand）。You edited は 1 つ以上のときだけ', () => {
  const lines = coverageCounts(cov({ owner_words: 3, owner_choice: 0, ai_added: 2, by_hand: 1 })).map(([key, n]) => t(key, n));
  assert.deepEqual(lines, ['Your words → 3 items', 'Your answers → 0 items', 'AI added 2', 'You will check 1 by hand']);
  assert.deepEqual(coverageCounts(cov({ owner_words: 1, owner_edit: 2 })).map(([key, n]) => t(key, n)).slice(0, 1), ['Your words → 1 item']);
  assert.equal(coverageCounts(cov({ owner_edit: 2 })).map(([key, n]) => t(key, n)).at(-1), 'You edited 2');
  assert.equal(t('ui.cov.empty'), "No acceptance items. The build will be checked only by the product's check command.");
});

test('ui/build: 対応表の塊: あなたの言葉 ↔ 項目、選んだ答え ↔ 項目、AI が足した項目、あなたが直した項目。外した項目は入れない', () => {
  const a = acc({
    items: [
      item('A-2', { source: { kind: 'owner_words', quote: 'keep it small', messageId: 7, conversationId: 'c1' } }),
      item('A-1'),
      item('A-3', { source: { kind: 'ai_added', claimed: 'owner_choice', reason: 'choice_unverified', question: 'Which?', answer: 'A' } }),
      item('A-4', { source: { kind: 'owner_choice', question: 'Where do files go?', answer: 'B' } }),
      item('A-5', { source: { kind: 'owner_edit' } }),
      item('A-6', { removedIn: 2 }),
    ],
  });
  const g = coverageGroups(a);
  assert.deepEqual(g.words.map(w => [w.quote, w.item.id]), [['resume after a restart', 'A-1'], ['keep it small', 'A-2']]);
  assert.deepEqual(g.answers.map(w => [w.question, w.answer, w.item.id]), [['Where do files go?', 'B', 'A-4']]);
  assert.deepEqual(g.ai.map(i => i.id), ['A-3'], '選択肢の答えは確かめられないので AI added に出る（サーバーが付け替えたまま）');
  assert.deepEqual(g.edited.map(i => i.id), ['A-5']);
});

test('ui/build: 引かれていない発言は 50 件ずつ。続きのカーソルは読んだ中でいちばん古い時刻。全部読んだら null。重なりは 1 つに', () => {
  const first = cov({ unreferenced: [unref(9, 900), unref(8, 800)], unreferenced_total: 3 });
  assert.equal(unreferencedCursor(first.unreferenced, first.unreferenced_total), 800);
  const merged = mergeUnreferenced(first.unreferenced, [unref(8, 800), unref(7, 700)]);
  assert.deepEqual(merged.map(m => m.message_id), [9, 8, 7]);
  assert.equal(unreferencedCursor(merged, 3), null);
  assert.equal(unreferencedCursor([], 0), null);
  assert.equal(t('ui.cov.unreferenced', 120), '120 of your messages are not quoted by any item');
  assert.equal(t('ui.cov.unreferenced', 1), '1 of your messages is not quoted by any item');
});

test('ui/build: 仮の "Proceed with this plan" は表から消えている', () => {
  const table = en as Record<string, unknown>;
  for (const key of ['ui.plan.proceed', 'ui.plan.proceedHint', 'ui.plan.proceedRequest']) assert.equal(key in table, false, key);
  assert.equal(Object.values(table).some(v => typeof v === 'string' && /Proceed with this plan|go ahead with this plan/u.test(v)), false);
});

test('ui/build: /build で欄を開いたとき、計画書を読み込んでいるあいだは送り先の節を待つ。節が出たらそこへ送り、出ないと決まってから捨てる', () => {
  const base = { reveal: true, accLoaded: true, accFailed: false, state: 'loading' as const, shown: false };
  assert.equal(revealStep(base), 'wait', '一覧が先に届いても、計画書がまだなら捨てない');
  assert.equal(revealStep({ ...base, accLoaded: false, state: 'ready' }), 'wait');
  assert.equal(revealStep({ ...base, state: 'ready', shown: true }), 'scroll');
  assert.equal(revealStep({ ...base, state: 'ready', shown: false }), 'drop', '固定済み・Edit などで節が出ないと決まった');
  assert.equal(revealStep({ ...base, state: 'empty' }), 'drop');
  assert.equal(revealStep({ ...base, accLoaded: false, accFailed: true, state: 'ready' }), 'drop');
  assert.equal(revealStep({ ...base, reveal: false, state: 'ready', shown: true }), 'none');
});

test('ui/build: "Before you build" は読むとき・Build を出しているとき・coverage があるときだけ', () => {
  const action = { kind: 'build', label: 'ui.plan.build', disabled: false } as const;
  assert.equal(beforeBuildShown({ mode: 'read', acc: acc(), coverage: cov(), action }), true);
  assert.equal(beforeBuildShown({ mode: 'edit', acc: acc(), coverage: cov(), action }), false);
  assert.equal(beforeBuildShown({ mode: 'read', acc: acc(), coverage: null, action }), false);
  assert.equal(beforeBuildShown({ mode: 'read', acc: acc(), coverage: cov(), action: { kind: 'building' } }), false);
  assert.equal(beforeBuildShown({ mode: 'read', acc: null, coverage: cov(), action }), false);
});

test('ui/build: 押している最中は押せない。Build が通った直後（一覧の読み直しの前）も、返ってきたタスクで Running を出し、押せるボタンに戻らない', () => {
  assert.deepEqual(buildAction({ state: 'ready', mode: 'read', acc: acc(), task: null, isGit: true, pending: true }), { kind: 'build', label: 'ui.plan.build', disabled: true });
  assert.deepEqual(buildAction({ state: 'ready', mode: 'read', acc: acc(), task: task('ready'), isGit: true }), { kind: 'building' }, '一覧はまだ下書きでも、動いている Build のタスクがあれば Running');
  assert.deepEqual(buildAction({ state: 'ready', mode: 'read', acc: acc(), task: task('done'), isGit: true }), { kind: 'build', label: 'ui.plan.build', disabled: false });
});

test('ui/build: 409 build.frozen（もう固定済み）はサーバーの文で知らせる。changed・failed・frozen の知らせは、読み直して固定が見えたら消す', () => {
  const frozenErr = new ApiError(409, { code: 'build.frozen', message: 'The acceptance list is already fixed (version 1). Change it before building again' });
  assert.deepEqual(buildFailure(frozenErr), { kind: 'frozen', detail: frozenErr.message });
  const built = acc({ draft: false, version: 1, frozen: frozen() });
  assert.equal(noticeAfterReload({ kind: 'changed' }, built), null);
  assert.equal(noticeAfterReload({ kind: 'failed', detail: 'x' }, built), null);
  assert.equal(noticeAfterReload({ kind: 'frozen', detail: 'y' }, built), null, '固定が見えたら frozen の知らせも消す');
  assert.deepEqual(noticeAfterReload({ kind: 'changed' }, acc()), { kind: 'changed' }, '固定の前は残す');
  assert.equal(noticeAfterReload(null, built), null);
});

test('ui/build: 引かれていない発言の続き: 読み直しのあとに届いた古い続きは捨てる。空のページが返ったら Show more を出さない。50 件を超えるページ（同じ時刻をまとめる）も受ける', () => {
  const first = startPaging([unref(9, 900), unref(8, 800)], 1);
  assert.equal(pagingCursor(first, 200), 800);
  const big = Array.from({ length: 53 }, (_, i) => unref(700 - i, 700));
  const next = addPage(first, 1, big);
  assert.equal(next.list.length, 55);
  assert.equal(pagingCursor(next, 200), 700);
  const reloaded = startPaging([unref(9, 900)], 2);
  assert.equal(addPage(reloaded, 1, big), reloaded, '前の世代の続きは無視');
  const empty = addPage(first, 1, []);
  assert.equal(empty.exhausted, true);
  assert.equal(pagingCursor(empty, 200), null, '空が返ったらもう続きは無い');
});

test('ui/build: サーバーの BuildError の本文（domainProblem）をそのまま受けて、知らせの種類と文を決める', () => {
  const wire = (status: number, error: BuildError) => new ApiError(status, domainProblem(status, 'build', error).body);
  assert.deepEqual(buildFailure(wire(409, new BuildError('changed'))), { kind: 'changed' });
  assert.deepEqual(buildFailure(wire(409, new BuildError('running'))), { kind: 'running' });
  const frozenOut = buildFailure(wire(409, new BuildError('frozen', { version: 3 })));
  assert.equal(frozenOut.kind, 'frozen');
  assert.match(frozenOut.kind === 'frozen' ? frozenOut.detail ?? '' : '', /already locked \(version 3\)/u);
  const noPlan = buildFailure(wire(400, new BuildError('no_plan')));
  assert.equal(noPlan.kind, 'failed');
  assert.match(noPlan.kind === 'failed' ? noPlan.detail ?? '' : '', /no plan yet/u);
});

test('ui/build: 質問票の答えの項目（owner_answer）は前の出どころ（was）の組に入れ、知らない種類と was の無いものは出さない（サーバーの数え方と同じ。beat 5-u2）', () => {
  const a = acc({
    items: [
      item('A-1', { source: { kind: 'owner_answer', questionId: 3, answer: 'Keep it', picked: 'text', was: { kind: 'owner_words', quote: 'keep the old file' } } }),
      item('A-2', { source: { kind: 'owner_answer', questionId: 4, answer: 'B', picked: 'option', was: { kind: 'owner_choice', question: 'Where?', answer: 'A' } } }),
      item('A-3', { source: { kind: 'owner_answer', questionId: 5, answer: 'x', picked: 'text', was: { kind: 'ai_added' } } }),
      item('A-4', { source: { kind: 'owner_answer', questionId: 6, answer: 'y', picked: 'text' } }),
      item('A-5', { source: { kind: 'from_the_future' } as unknown as AcceptanceItem['source'] }),
      item('A-6', { source: { kind: 'owner_edit' } }),
    ],
  });
  const g = coverageGroups(a);
  assert.deepEqual(g.words.map(w => [w.quote, w.item.id]), [['keep the old file', 'A-1']]);
  assert.deepEqual(g.answers.map(w => [w.question, w.answer, w.item.id]), [['Where?', 'A', 'A-2']]);
  assert.deepEqual(g.ai.map(i => i.id), ['A-3']);
  assert.deepEqual(g.edited.map(i => i.id), ['A-6']);
});

test('ui/build: Plan の欄の札は、待っている（ready）なら Queued、動いている（running）なら Running、持ち主を待つ（waiting）なら Waiting for you', () => {
  assert.deepEqual(buildPill('ready'), { label: 'ui.plan.queued' });
  assert.deepEqual(buildPill('running'), { label: 'ui.plan.building', tone: 'running' });
  assert.deepEqual(buildPill('waiting'), { label: 'ui.plan.waiting', tone: 'waiting' });
  assert.deepEqual([t('ui.plan.queued'), t('ui.plan.building'), t('ui.plan.waiting')], ['Queued', 'Running', 'Waiting for you']);
});

test('ui/build: AI への指示に入れるボタンの名前は、Plan の欄のボタンの名前と同じ（git なら Build、git でなければ Start）', () => {
  assert.deepEqual(PLAN_BUTTON, { git: en['ui.plan.build'], other: en['ui.plan.start'] });
  assert.deepEqual(APPROVE_BUTTON, { git: en['ui.plan.approveBuild'], other: en['ui.plan.approveStart'] });
});

const proposal = (over: Partial<AcceptanceChange> = {}): AcceptanceChange => ({ id: 'ch1', base_version: 1, ops: [], language: 'en', conversation_id: 'c1', tainted: false, status: 'pending', created_at: 9, ...over });
const pendingAcc = (over: Partial<Acceptance> = {}): Acceptance => acc({
  draft: false, version: 1, frozen: frozen(), unbuilt: [], items: [item('A-1', { state: 'met' }), item('A-2', { state: 'met' })],
  proposed: { version: 2, items: [item('A-1', { state: 'met' }), item('A-2', { state: 'met', removedIn: 2 }), item('A-3', { changedIn: 2, check: { kind: 'look' }, source: { kind: 'ai_added' } })] }, ...over,
});

test('build-wait 8: 受け入れの変更が承認待ちのあいだ、主ボタンは「Approve changes and Build」（git でなければ Start）で、押すと送る案の番号を持つ', () => {
  const a = pendingAcc();
  assert.deepEqual(buildAction({ state: 'ready', mode: 'read', acc: a, task: null, isGit: true, change: proposal() }), { kind: 'build', label: 'ui.plan.approveBuild', disabled: false, changeId: 'ch1' });
  assert.deepEqual(buildAction({ state: 'ready', mode: 'read', acc: a, task: null, isGit: false, change: proposal() }), { kind: 'build', label: 'ui.plan.approveStart', disabled: false, changeId: 'ch1' });
  assert.equal(t('ui.plan.approveBuild'), 'Approve changes and Build');
  assert.equal(t('ui.plan.approveStart'), 'Approve changes and Start');
  assert.equal(buildAction({ state: 'ready', mode: 'read', acc: a, task: null, isGit: true }), null, '案が無ければ、作るものの無い固定済みの一覧に Build は出さない（今までどおり）');
  assert.deepEqual(buildAction({ state: 'ready', mode: 'read', acc: a, task: task('running'), isGit: true, change: proposal() }), { kind: 'building' });
  assert.equal(buildAction({ state: 'ready', mode: 'edit', acc: a, task: null, isGit: true, change: proposal() }), null);
  assert.equal(buildAction({ state: 'ready', mode: 'read', acc: a, task: null, isGit: true, change: proposal(), pending: true })?.kind, 'build');
  assert.equal((buildAction({ state: 'ready', mode: 'read', acc: a, task: null, isGit: true, change: proposal(), pending: true }) as { disabled: boolean }).disabled, true);
});

test('build-wait 8: 承認待ちでも v1 にまだ作るものがあれば、Build with this plan ではなく承認して Build を出す（v1 で走らせない）', () => {
  const a = pendingAcc({ unbuilt: ['A-1'], items: [item('A-1'), item('A-2')], proposed: { version: 2, items: [item('A-1'), item('A-2', { changedIn: 2 })] } });
  assert.deepEqual(buildAction({ state: 'ready', mode: 'read', acc: a, task: null, isGit: true, change: proposal() }), { kind: 'build', label: 'ui.plan.approveBuild', disabled: false, changeId: 'ch1' });
  assert.deepEqual(buildAction({ state: 'ready', mode: 'read', acc: a, task: null, isGit: true }), { kind: 'build', label: 'ui.plan.build', disabled: false }, '案が無ければ今までどおり');
});

test('build-wait 8: 古い版に向けた案・当てられない案（proposed が無い）は承認の口にしない。外すだけで作るものが無い案は Build を出さない', () => {
  const stale = pendingAcc({ version: 2, frozen: frozen({ version: 2 }), unbuilt: ['A-1'] });
  assert.deepEqual(buildAction({ state: 'ready', mode: 'read', acc: stale, task: null, isGit: true, change: proposal() }), { kind: 'build', label: 'ui.plan.build', disabled: false });
  const unapplied = pendingAcc({ proposed: null, unbuilt: ['A-1'] });
  assert.deepEqual(buildAction({ state: 'ready', mode: 'read', acc: unapplied, task: null, isGit: true, change: proposal() }), { kind: 'build', label: 'ui.plan.build', disabled: false });
  const removeOnly = pendingAcc({ proposed: { version: 2, items: [item('A-1', { state: 'met' }), item('A-2', { state: 'met', removedIn: 2 })] } });
  assert.equal(buildAction({ state: 'ready', mode: 'read', acc: removeOnly, task: null, isGit: true, change: proposal() }), null);
});

test('build-wait 8: Before you build は案の版の項目で数え、「v2 · awaiting approval」を並べる。案が無い・古いときは今の一覧のまま', () => {
  const a = pendingAcc();
  const basis = beforeBuildBasis(a, proposal());
  assert.equal(basis.awaiting, 2);
  assert.deepEqual(coverageGroups(basis.acc).ai.map(i => i.id), ['A-3'], '外す A-2 は入らず、足す A-3 が入る');
  assert.equal(t('ui.cov.awaiting', 2), 'v2 · awaiting approval');
  assert.deepEqual(beforeBuildBasis(a, null), { acc: a, awaiting: null });
  assert.equal(beforeBuildBasis(a, proposal({ base_version: 0 })).awaiting, null);
  assert.equal(t('ui.plan.approveAsk', 1, 2), 'Approve these changes to the acceptance items (v1 → v2) and build with v2?');
});

test('build-wait 8: 承認して Build の失敗の見分け: acceptance.* は承認の断り（stale・not_pending・no_change は読み直し、ほかはサーバーの文）、build.* は今までの Build の知らせ', () => {
  const accWire = (status: number, error: AcceptanceError) => new ApiError(status, domainProblem(status, 'acceptance', error).body);
  const buildWire = (status: number, error: BuildError) => new ApiError(status, domainProblem(status, 'build', error).body);
  assert.deepEqual(approveBuildFailure(accWire(409, new AcceptanceError('stale', { version: 2 }))), { what: 'change', failure: { kind: 'stale' } });
  assert.deepEqual(approveBuildFailure(accWire(409, new AcceptanceError('not_pending', { status: 'rejected' }))), { what: 'change', failure: { kind: 'stale' } });
  assert.deepEqual(approveBuildFailure(accWire(404, new AcceptanceError('no_change'))), { what: 'change', failure: { kind: 'stale' } });
  const archived = approveBuildFailure(accWire(400, new AcceptanceError('archived')));
  assert.equal(archived.what === 'change' && archived.failure.kind, 'failed');
  assert.deepEqual(approveBuildFailure(buildWire(409, new BuildError('changed'))), { what: 'build', failure: { kind: 'changed' } });
  assert.equal(approveBuildFailure(buildWire(409, new BuildError('frozen', { version: 2 }))).failure.kind, 'frozen');
});
