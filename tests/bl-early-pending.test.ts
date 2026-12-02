import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PendingAction } from '../web/src/api.ts';
import { pendingText } from '../src/shared/messages/pending.ts';
import { pendingJa } from '../web/src/i18n/ja-server/pending.ts';
import { decidedMore, reasonShown } from '../web/src/ui/pending.ts';

// backlog（#268 の審査の残り (3)）: 取り消した Pending の一覧に理由が出ない。DB に残っている reject_reason があれば Details で出す。

const row = (over: Partial<PendingAction> = {}): PendingAction => ({
  id: 1, tool: 'shell_run', shown: 'git push', masked: 0, kind: 'send', reason: 'sends data out',
  cwd: null, preview: [], files: [], conversation_id: 'c1', task_id: null, project_id: 'prod01', task_title: null, project_name: 'Shop site',
  status: 'cancelled', reject_reason: null, exit_code: null, output_preview: null, created_at: 1_000, decided_at: 2_000, ran_at: null, ...over,
});

test('bl-early pending: 理由つきで取り消された行は、Details に理由を出す', () => {
  assert.deepEqual(decidedMore(row({ reject_reason: '  The task ended  ' })), { reason: 'The task ended', output: null });
});

test('bl-early pending: 理由の無い取り消しの行は今のまま（Details なし）', () => {
  assert.equal(decidedMore(row({ reject_reason: null })), null);
  assert.equal(decidedMore(row({ reject_reason: '   ' })), null);
});

test('bl-early pending: 却下の行は今までどおり', () => {
  assert.deepEqual(decidedMore(row({ status: 'rejected', reject_reason: 'wrong host' })), { reason: 'wrong host', output: null });
  assert.equal(decidedMore(row({ status: 'rejected' })), null);
});

test('取り消した理由: beat が英語で書く決まった文は画面の言語で出し、人が書いた理由はそのまま', () => {
  for (const key of ['withdrawn_by_beat', 'withdrawn_task_finished', 'cancelled_project', 'cancelled_conversation', 'settled_elsewhere', 'runtime_stopped', 'runtime_reply_closed', 'runtime_timeout'] as const) {
    assert.equal(reasonShown(pendingText('en', key), 'ja'), pendingJa[key], key);
    assert.equal(reasonShown(pendingText('en', key), 'en'), pendingText('en', key), key);
  }
  assert.equal(reasonShown('The task ended', 'ja'), 'The task ended');
});
