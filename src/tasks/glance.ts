import type { DatabaseSync } from 'node:sqlite';
import type { KV } from '../db/kv.ts';
import type { Runs } from '../db/runs.ts';
import { itemSummary } from '../projects/gate.ts';
import { redactSecrets } from '../shared/redaction.ts';
import { readChecklist } from '../tools/builtin/checklist-core.ts';
import { SCOUT_RUN, type Task, type TaskStore, type TaskStatus } from './store.ts';
import type { WaitReason } from './worker.ts';

export const GLANCE_DEPTH = 8;
export const RESULT_LINE_MAX = 200;

export type GlanceProgress = { kind: 'items' | 'checklist'; done: number; total: number };

export interface TaskGlance {
  id: string;
  title: string;
  status: TaskStatus;
  waiting_kind: Task['waiting_kind'];
  check_state: Task['check_state'];
  progress: GlanceProgress | null;
  next_action: string | null;
  result_line: string | null;
  created_at: number;
  updated_at: number;
  conversation_id: string | null;
  in_chat: boolean;
  tainted: boolean;
  wait?: WaitReason;
}

export interface GlanceDeps {
  db: DatabaseSync;
  kv: KV;
  tasks: Pick<TaskStore, 'textTainted'>;
  runs: Pick<Runs, 'anyTaintedTask'>;
  secrets: () => readonly string[];
}

export function conversationTaskIds(db: DatabaseSync, conversationId: string): string[] {
  const rows = db.prepare(`WITH RECURSIVE family(id, depth) AS (
      SELECT id, 0 FROM tasks WHERE created_in_conversation = ?1 OR conversation_id = ?1
      UNION
      SELECT child.id, family.depth + 1 FROM tasks child JOIN family ON child.spawned_by = family.id WHERE family.depth < ${GLANCE_DEPTH}
      UNION
      SELECT q.fix_task_id, family.depth + 1 FROM questions q JOIN family ON q.task_id = family.id WHERE q.fix_task_id IS NOT NULL AND family.depth < ${GLANCE_DEPTH}
    )
    SELECT t.id FROM tasks t WHERE t.id IN (SELECT id FROM family) AND t.proposed_by IS NOT '${SCOUT_RUN}'
    ORDER BY t.created_at, t.rowid`).all(conversationId) as Array<{ id: string }>;
  return rows.map(row => row.id);
}

function progressOf(deps: GlanceDeps, task: Task): GlanceProgress | null {
  const items = itemSummary(deps.db, task);
  if (items) return { kind: 'items', done: items.met, total: items.owned };
  const list = task.conversation_id ? readChecklist(deps.kv, task.conversation_id) : undefined;
  if (!list?.items.length) return null;
  return { kind: 'checklist', done: list.items.filter(item => item.status === 'done').length, total: list.items.length };
}

export function resultLine(deps: Pick<GlanceDeps, 'secrets'>, summary: string | null): string | null {
  if (!summary) return null;
  const line = redactSecrets(summary, deps.secrets()).split(/\r?\n/u).map(part => part.trim()).find(Boolean) ?? '';
  if (!line) return null;
  return line.length > RESULT_LINE_MAX ? `${line.slice(0, RESULT_LINE_MAX)}…` : line;
}

export function belongsToConversation(db: DatabaseSync, conversationId: string, task: Pick<Task, 'id' | 'parent_id'>): boolean {
  const ids = conversationTaskIds(db, conversationId);
  return ids.includes(task.id) || (task.parent_id !== null && ids.includes(task.parent_id));
}

export function taskTainted(deps: Pick<GlanceDeps, 'tasks' | 'runs'>, task: Task): boolean {
  return deps.tasks.textTainted(task.id) || (task.conversation_id !== null && deps.runs.anyTaintedTask(task.conversation_id));
}

export function taskGlance(deps: GlanceDeps, task: Task, conversationId: string, wait?: WaitReason | null): TaskGlance {
  return {
    id: task.id, title: task.title, status: task.status, waiting_kind: task.waiting_kind, check_state: task.check_state,
    progress: progressOf(deps, task), next_action: task.next_action === null ? null : redactSecrets(task.next_action, deps.secrets()), result_line: resultLine(deps, task.result_summary),
    created_at: task.created_at, updated_at: task.updated_at, conversation_id: task.conversation_id,
    in_chat: task.conversation_id === conversationId,
    tainted: taskTainted(deps, task),
    ...(wait ? { wait } : {}),
  };
}
