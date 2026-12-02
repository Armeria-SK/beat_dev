import type { ConversationTask, TaskStatus } from '../api.ts';
type PillTone = 'running' | 'waiting' | 'ok' | 'warn' | 'danger';

export const FINISHED_SHOWN = 5;

export interface TaskFocus { id: string; n: number }

const GROUP: Record<TaskStatus, number> = { waiting: 0, running: 1, inbox: 2, ready: 2, scheduled: 2, done: 3, failed: 3, cancelled: 3 };

export const isFinished = (status: TaskStatus): boolean => GROUP[status] === 3;

export function arrangeTasks(tasks: readonly ConversationTask[], showAll: boolean): { rows: ConversationTask[]; more: number } {
  const open = tasks.filter(task => !isFinished(task.status)).sort((a, b) => GROUP[a.status] - GROUP[b.status] || a.created_at - b.created_at);
  const finished = tasks.filter(task => isFinished(task.status)).sort((a, b) => b.updated_at - a.updated_at);
  const shown = showAll ? finished : finished.slice(0, FINISHED_SHOWN);
  return { rows: [...open, ...shown], more: finished.length - shown.length };
}

const TONE: Partial<Record<TaskStatus, PillTone>> = { running: 'running', waiting: 'waiting', inbox: 'waiting', done: 'ok', failed: 'danger' };

export const taskTone = (task: Pick<ConversationTask, 'status' | 'check_state'>): PillTone | undefined =>
  (task.check_state === 'awaiting' ? 'waiting' : TONE[task.status]);

export const progressPercent = (progress: ConversationTask['progress']): number | null =>
  (progress && progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : null);

export type TaskStep = { kind: 'questions' | 'pending' } | { kind: 'runNow' } | null;

export function waitingStep(task: Pick<ConversationTask, 'status' | 'waiting_kind'>): TaskStep {
  if (task.status === 'waiting') return { kind: task.waiting_kind === 'approval' ? 'pending' : 'questions' };
  if (task.status === 'ready') return { kind: 'runNow' };
  return null;
}

export const canStop = (status: TaskStatus): boolean => status === 'running' || status === 'ready' || status === 'waiting';
