// 「会話のタスク」を 1 か所で決める読み出し（task-pane R-0）。画面の欄（P-1）と会話の AI の道具（task_status ほか）が同じ中身を見る。
// worker を知らない作り: 待つ理由は呼び手が渡したときだけ足す。
import type { DatabaseSync } from 'node:sqlite';
import { KV } from '../db/kv.ts';
import { Runs } from '../db/runs.ts';
import { ITEM_ID, itemStatesOf } from '../projects/acceptance.ts';
import { redactSecrets } from '../shared/redaction.ts';
import { readChecklist } from '../tools/builtin/checklist-core.ts';
import { SCOUT_RUN, type Task, type TaskStatus, type TaskStore } from './store.ts';
import type { WaitReason } from './worker.ts';

// 生んだタスクをたどる深さの上限（輪になった spawned_by でも止まる）
export const GLANCE_DEPTH = 8;
export const RESULT_LINE_MAX = 200;

export type TaskProgress = { kind: 'items' | 'checklist'; done: number; total: number };

export interface TaskGlance {
  id: string;
  title: string;
  status: TaskStatus;
  waiting_kind: Task['waiting_kind'];
  check_state: Task['check_state'];
  progress: TaskProgress | null;
  next_action: string | null;
  result_line: string | null;
  started_at: number | null;
  updated_at: number;
  conversation_id: string | null;
  in_chat: boolean;
  tainted: boolean;
  wait?: WaitReason | null;
}

export interface GlanceDeps { db: DatabaseSync; tasks: TaskStore; secrets?: (() => readonly string[]) | undefined }

// (a) この会話で作った・この会話で動くタスク、(b) その spawned_by の子孫、(c) それらの質問の答えからの直し。考える役の回は外す。
// 繰り返しのひな形の回（parent_id）は、ひな形が 1 行で出るので入れない
export function conversationTaskIds(db: DatabaseSync, conversationId: string): string[] {
  const rows = db.prepare(`WITH RECURSIVE fam(id, depth) AS (
      SELECT id, 0 FROM tasks WHERE created_in_conversation = ?1 OR conversation_id = ?1
      UNION SELECT t.id, fam.depth + 1 FROM tasks t JOIN fam ON t.spawned_by = fam.id WHERE fam.depth < ?2
      UNION SELECT q.fix_task_id, fam.depth + 1 FROM questions q JOIN fam ON q.task_id = fam.id WHERE q.fix_task_id IS NOT NULL AND fam.depth < ?2
    )
    SELECT t.id FROM tasks t WHERE t.id IN (SELECT id FROM fam) AND t.proposed_by IS NOT '${SCOUT_RUN}' ORDER BY t.created_at, t.rowid`).all(conversationId, GLANCE_DEPTH) as Array<{ id: string }>;
  return rows.map(row => row.id);
}

// 道具が相手にしてよいタスクか: 会話のタスクか、会話のタスクである繰り返しのひな形の回
export function belongsToConversation(db: DatabaseSync, conversationId: string, task: Pick<Task, 'id' | 'parent_id'>): boolean {
  const ids = conversationTaskIds(db, conversationId);
  return ids.includes(task.id) || (task.parent_id !== null && ids.includes(task.parent_id));
}

export function ownedItemIds(task: Pick<Task, 'acceptance_items'>): string[] {
  if (task.acceptance_items === null) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(task.acceptance_items); } catch { return []; }
  return Array.isArray(parsed) ? [...new Set(parsed.filter((id): id is string => typeof id === 'string' && ITEM_ID.test(id)))] : [];
}

// 受け入れの項目を持つタスクは、その項目のうち満たした数。持たなければタスクの会話の Checklist。どちらも無ければ null
export function taskProgress(db: DatabaseSync, task: Task): TaskProgress | null {
  const items = ownedItemIds(task);
  if (items.length && task.project_id) {
    const row = db.prepare('SELECT item_states FROM acceptance_versions WHERE project_id = ? ORDER BY version DESC LIMIT 1').get(task.project_id) as { item_states: string | null } | undefined;
    const states = itemStatesOf(row?.item_states ?? null);
    return { kind: 'items', done: items.filter(id => states[id]?.state === 'met').length, total: items.length };
  }
  const list = task.conversation_id ? readChecklist(new KV(db), task.conversation_id) : undefined;
  return list ? { kind: 'checklist', done: list.items.filter(item => item.status === 'done').length, total: list.items.length } : null;
}

// 外を読んだタスクか: 文の経過を外を読んだ実行が書いた、またはタスクの会話のどれかの回が外を読んだ（worker の #taskTainted と同じ 2 つ）
export function taskTainted(deps: Pick<GlanceDeps, 'db' | 'tasks'>, task: Task): boolean {
  return deps.tasks.textTainted(task.id) || (task.conversation_id !== null && new Runs(deps.db).anyTaintedTask(task.conversation_id));
}

export function resultLine(text: string | null, secrets: readonly string[] = []): string | null {
  const line = text?.split('\n').find(l => l.trim())?.trim();
  return line ? redactSecrets(line, secrets).slice(0, RESULT_LINE_MAX) : null;
}

export function taskGlance(deps: GlanceDeps, task: Task, conversationId: string, wait?: WaitReason | null): TaskGlance {
  const started = deps.db.prepare("SELECT MIN(created_at) AS at FROM task_events WHERE task_id = ? AND kind = 'run'").get(task.id) as { at: number | null };
  return {
    id: task.id, title: task.title, status: task.status, waiting_kind: task.waiting_kind, check_state: task.check_state,
    progress: taskProgress(deps.db, task), next_action: task.next_action, result_line: resultLine(task.result_summary, deps.secrets?.() ?? []),
    started_at: started.at, updated_at: task.updated_at, conversation_id: task.conversation_id, in_chat: task.conversation_id === conversationId,
    tainted: taskTainted(deps, task), ...(wait !== undefined ? { wait } : {}),
  };
}
