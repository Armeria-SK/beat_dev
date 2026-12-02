import type { ConversationTask, Task, TaskStatus } from '../api.ts';
import { plainLine } from '../task-meta.ts';
import { isTemplate } from './kanban.ts';
import type { Route } from './routes.ts';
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

export type TaskTab = 'details' | 'result';

export const firstTab = (status: TaskStatus): TaskTab => (isFinished(status) ? 'result' : 'details');

export interface TaskViewOps { run: 'retry' | 'runNow' | null; remove: 'cancel' | 'reject' | null }

export function taskViewOps(status: TaskStatus): TaskViewOps {
  if (isFinished(status)) return { run: 'retry', remove: null };
  if (status === 'inbox') return { run: null, remove: 'reject' };
  return { run: status === 'ready' || status === 'scheduled' ? 'runNow' : null, remove: 'cancel' };
}

export function taskDescription(task: Pick<Task, 'origin' | 'body'> & Partial<Pick<Task, 'proposal' | 'acceptance_items'>>): string {
  if (task.proposal) return plainLine(task.proposal.why, 200);
  return task.origin === 'user' && !task.acceptance_items ? plainLine(task.body, 200) : '';
}

export const sourceRoute = (task: Pick<Task, 'id'> & Partial<Pick<Task, 'created_in_conversation'>>): Route | null =>
  (task.created_in_conversation ? { view: 'chat', id: task.created_in_conversation, taskId: task.id } : null);

export function taskRoute(task: Pick<Task, 'id' | 'status' | 'cron' | 'parent_id'> & Partial<Pick<Task, 'created_in_conversation'>>): Route {
  return sourceRoute(task) ?? (isTemplate(task) || task.status === 'scheduled' ? { view: 'schedule' } : { view: 'kanban', taskId: task.id });
}
