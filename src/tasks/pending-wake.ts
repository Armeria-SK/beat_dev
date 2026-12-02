import type { DatabaseSync } from 'node:sqlite';
import type { Language } from '../config/schema.ts';
import type { PendingChange, PendingStore } from '../pending/store.ts';
import { pendingText } from '../shared/messages/pending.ts';
import { taskText } from '../shared/messages/tasks.ts';
import { TaskError, type Task, type TaskStore } from './store.ts';

export interface PendingWakeDeps {
  db: DatabaseSync;
  tasks: TaskStore;
  pending: PendingStore;
  now: () => number;
  language: () => Language;
  log: (line: string) => void;
}

const OPEN = "status IN ('waiting', 'running')";

export function openPendingIds(db: DatabaseSync, taskId: string): number[] {
  return (db.prepare(`SELECT id FROM pending_actions WHERE task_id = ? AND ${OPEN} ORDER BY id`).all(taskId) as Array<{ id: number }>).map(row => Number(row.id));
}

export function decidedDuring(db: DatabaseSync, taskId: string, runId: string): { id: number; status: string } | undefined {
  return db.prepare(`SELECT p.id, p.status FROM pending_actions p JOIN engine_runs r ON r.id = ?
    WHERE p.task_id = ? AND p.status NOT IN ('waiting', 'running', 'cancelled') AND MAX(COALESCE(p.decided_at, 0), COALESCE(p.ran_at, 0)) >= r.started_at
    ORDER BY p.id LIMIT 1`).get(runId, taskId) as { id: number; status: string } | undefined;
}

export function waitingOnPending(task: Pick<Task, 'status' | 'waiting_kind'>): boolean {
  return task.status === 'waiting' && task.waiting_kind === 'approval';
}

export function pendingDecided(deps: PendingWakeDeps, change: PendingChange): void {
  if (change.status === 'waiting' || change.status === 'running' || !change.taskId) return;
  const task = deps.tasks.get(change.taskId);
  if (!task) return;
  if (task.status === 'done') { reopenAfterFailure(deps, task, change); return; }
  const now = deps.now();
  const reason = taskText(deps.language(), 'reason.pending_decided', { id: change.id, status: change.status });
  if (waitingOnPending(task)) {
    deps.tasks.setReady(task.id, { runAt: now, reason });
    return;
  }
  if (task.status === 'ready' && task.run_at !== null && task.run_at > now) deps.tasks.setReady(task.id, { runAt: now, reason });
}

function reopenAfterFailure(deps: PendingWakeDeps, task: Task, change: PendingChange): void {
  if (task.cron !== null && task.parent_id === null) return;
  let reason: string;
  if (change.status === 'failed' || change.status === 'stale') reason = pendingText(deps.language(), 'reopen_failed', { id: change.id, status: change.status });
  else if (change.status === 'ran') {
    const code = deps.pending.row(change.id)?.exit_code ?? null;
    if (code === null || code === 0) return;
    reason = pendingText(deps.language(), 'reopen_exit', { id: change.id, code });
  } else return;
  if (task.parent_id && deps.tasks.hasOpenRun(task.parent_id)) {
    deps.log(`[INFO] Did not reopen task ${task.id} after approved Pending item #${change.id} ended as ${change.status}: another run of the same schedule is still open`);
    return;
  }
  try {
    deps.tasks.reopen(task.id, 'beat', reason);
  } catch (error) {
    if (!(error instanceof TaskError) || (error.code !== 'error.build_open' && error.code !== 'error.build_sealed')) throw error;
    // 同じ製品で別の Build が動いている間は、済んだ Build を開き直さない。持ち主に見えるよう、そのタスクの経過に理由を残す（開き直しを自動で待ち直すことはしない）
    const sealed = error.code === 'error.build_sealed';
    deps.tasks.event(task.id, 'skipped', 'beat', taskText(deps.language(), sealed ? 'event.pending_not_reopened_sealed' : 'event.pending_not_reopened', { id: change.id }));
    deps.log(`[INFO] Did not reopen task ${task.id} after approved Pending item #${change.id} ended as ${change.status}: ${sealed ? 'a newer plan was started in its conversation' : 'another Build of the same product is still open'}`);
    return;
  }
  deps.log(`[INFO] Reopened task ${task.id} because approved Pending item #${change.id} ended as ${change.status}`);
}

export function sweepPendingWaits(deps: PendingWakeDeps): number {
  const stuck = deps.db.prepare(`SELECT id FROM tasks t WHERE status = 'waiting' AND waiting_kind = 'approval'
    AND NOT EXISTS (SELECT 1 FROM pending_actions p WHERE p.task_id = t.id AND p.${OPEN})`).all() as Array<{ id: string }>;
  const reason = taskText(deps.language(), 'reason.pending_closed');
  for (const { id } of stuck) deps.tasks.setReady(id, { runAt: deps.now(), reason });
  if (stuck.length) deps.log(`[INFO] Put ${stuck.length} task(s) that were waiting on Pending items that are already closed back in the queue`);
  return stuck.length;
}
