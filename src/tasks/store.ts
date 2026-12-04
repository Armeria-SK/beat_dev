import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { transaction } from '../db/database.ts';
import { DEFAULT_LANGUAGE, type Language } from '../config/schema.ts';
import { LocalizedError, type MessageParams } from '../shared/messages/define.ts';
import { taskText, type TaskErrorCode } from '../shared/messages/tasks.ts';
import { RUNTIME_BUILD_KV } from '../shared/runtime-build.ts';
import { DEEPENED_EVENT, OWNER_EDITED_SQL, proposalProblem, readProposal, type Proposal } from './proposal.ts';
import { describeCron, nextRunAt } from './schedule.ts';
import type { WaitReason } from './worker.ts';

export const OWNER_FIX = 'owner_fix';

// events() が一度に返す経過の数（新しい順）。タスクの頼みの文の履歴はここまで
export const TASK_EVENTS_WINDOW = 200;

export type TaskStatus = 'inbox' | 'ready' | 'running' | 'waiting' | 'scheduled' | 'done' | 'failed' | 'cancelled';
export type TaskOrigin = 'user' | 'self' | 'curiosity' | 'schedule';

export interface Task {
  id: string;
  title: string;
  body: string;
  next_action: string | null;
  done_criteria: string | null;
  status: TaskStatus;
  origin: TaskOrigin;
  priority: number;
  cron: string | null;
  timezone: string | null;
  run_at: number | null;
  parent_id: string | null;
  conversation_id: string | null;
  waiting_kind: 'question' | 'approval' | null;
  waiting_text: string | null;
  attempts: number;
  max_attempts: number;
  lease_until: number | null;
  result_summary: string | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
  curiosity_id: number | null;
  cancelled_from: TaskStatus | null;
  created_in_conversation: string | null;
  project_id: string | null;
  proposed_by: string | null;
  acceptance_items: string | null;
  owner_request: string | null;
  spawned_by: string | null;
  check_state: 'awaiting' | 'checked' | null;
  proposal: string | null;
}

export type TaskView = Omit<Task, 'proposal'> & { cron_text: string | null; proposal: Proposal | null };
export function taskView(task: Task, language: Language = DEFAULT_LANGUAGE): TaskView { return { ...task, cron_text: task.cron ? describeCron(task.cron, language) : null, proposal: readProposal(task.proposal) }; }

export interface TaskEvent { id: number; task_id: string; kind: string; actor: string; content: string | null; run_id: string | null; created_at: number }

export interface CreateTask {
  title: string;
  body?: string | undefined;
  nextAction?: string | undefined;
  doneCriteria?: string | undefined;
  origin: TaskOrigin;
  priority?: number | undefined;
  runAt?: number | undefined;
  cron?: string | undefined;
  timezone?: string | undefined;
  propose?: boolean | undefined;
  curiosityId?: number | undefined;
  createdInConversation?: string | undefined;
  projectId?: string | null | undefined;
  acceptanceItems?: readonly string[] | undefined;
  ownerRequest?: boolean | undefined;
  ownerPlan?: string | undefined;
  ownerItems?: readonly string[] | undefined;
  ownerPlanOutside?: boolean | undefined;
  // 持ち主の頼みの文が AI の書いたもの（OwnerRequest.aiText）
  ownerAiText?: boolean | undefined;
  spawnedBy?: string | undefined;
  proposal?: Proposal | undefined;
  scoutRun?: true | undefined;
  actor: string;
}

export class TaskError extends LocalizedError<TaskErrorCode> {
  constructor(code: TaskErrorCode, params?: MessageParams) { super(taskText, code, params); }
}

const ORIGIN_ORDER = "CASE origin WHEN 'user' THEN 0 WHEN 'schedule' THEN 1 WHEN 'self' THEN 2 ELSE 3 END";
const ACTIVE: TaskStatus[] = ['inbox', 'ready', 'running', 'waiting', 'scheduled'];
// 取り消しを元に戻せる状態（取り消す直前がこの中のどれかのときだけ、戻す先を覚える）
const RESTORABLE: readonly TaskStatus[] = ACTIVE;
const IS_TEMPLATE = 'cron IS NOT NULL AND parent_id IS NULL';
const FINISHED = "status IN ('done', 'failed', 'cancelled')";
const FINISHED_T = 'COALESCE(completed_at, updated_at)';
const OPEN_CHILD = "('ready', 'running', 'waiting')";
const NO_OPEN_CHILD = `NOT EXISTS (SELECT 1 FROM tasks child WHERE child.spawned_by = tasks.id AND child.status IN ${OPEN_CHILD})`;
export const SCOUT_RUN = 'scout-run';
// 持ち主の行ではない見えない行の印。調べる実行（beat R）の部分も同じ印を使う。履歴から外すのは調べる会話だけ
export const isScoutRun = (task: Pick<Task, 'proposed_by'>): boolean => task.proposed_by === SCOUT_RUN;
const NOT_SCOUT = `proposed_by IS NOT '${SCOUT_RUN}'`;
const PRODUCT_FREE = `(project_id IS NULL OR NOT EXISTS (SELECT 1 FROM tasks busy WHERE busy.project_id = tasks.project_id AND busy.status = 'running' AND busy.${NOT_SCOUT}))`;
// beat 8-2: 本体が埋まっていても作業コピーで動きうるタスク（自分の作業コピーがある・まだ動いていない根のタスク）。起こす時刻を決めるときだけ使う（多めに起きても選ぶ所で決め直す）
const MAY_BRANCH = `(EXISTS (SELECT 1 FROM worktrees w WHERE w.task_id = tasks.id AND w.kind = 'task' AND w.state IN ('active', 'branch')) OR (spawned_by IS NULL AND acceptance_items IS NULL AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id = tasks.id AND e.kind = 'run')))`;

export const SCHEDULE_MAX_RANGE_MS = 8 * 86_400_000;
export const SCHEDULE_PLANNED_LIMIT = 200;
export const SCHEDULE_PLANNED_TOTAL = 2000;
export const SCHEDULE_RAN_LIMIT = 2000;
export const SCHEDULE_MIN_SLOT_MS = 60_000;

export type RepeatingTask = Task & { last_run: { id: string; status: TaskStatus; summary: string | null; at: number } | null };
export interface FinishedCursor { t: number; id: string }
export type ProjectFilter = string | null | undefined;
const byProject = (project: ProjectFilter): { sql: string; args: string[] } =>
  project === undefined ? { sql: '', args: [] } : project === null ? { sql: ' AND project_id IS NULL', args: [] } : { sql: ' AND project_id = ?', args: [project] };

export interface ScheduleSlot { taskId: string; projectId: string | null; runTaskId: string | null; title: string; start: number; length: number; state: 'past' | 'live' | 'planned' }
export interface Schedule { from: number; to: number; slots: ScheduleSlot[]; templates: Array<{ taskId: string; projectId: string | null; title: string; cron_text: string; truncated: boolean }>; ranTruncated: boolean }

export const TASK_SOFT_REFERENCES = [
  { table: 'curiosity_items', column: 'task_id' },
  { table: 'memory_jobs', column: 'task_id' },
  { table: 'conversations', column: 'source_task_id' },
  { table: 'acceptance_versions', column: 'build_task_id' },
  { table: 'pending_actions', column: 'task_id' },
  { table: 'questions', column: 'task_id' },
  { table: 'questions', column: 'fix_task_id' },
  { table: 'worktrees', column: 'task_id', cutWhen: "state IN ('gone', 'discarded', 'merged')" },
  { table: 'worktrees', column: 'proposal_id', cutWhen: "state IN ('gone', 'discarded', 'merged')" },
  { table: 'file_changes', column: 'task_id', cutWhen: 'TRUE' },
] as const;
export const OWNER_RUN_KV = 'task-owner-run:';
const OWNER_PICKABLE = `(origin IN ('user', 'schedule') OR EXISTS (SELECT 1 FROM kv WHERE kv.key = '${OWNER_RUN_KV}' || tasks.id))`;
export const NOTICE_KV = 'task-notice:';
export const TASK_KV_PREFIXES = ['task-split:', 'task-idle:', 'created:task:', OWNER_RUN_KV, NOTICE_KV, RUNTIME_BUILD_KV] as const;
export const UNTRUSTED_RUN = 'untrusted-input';
// message: 会話の AI が task_send で送った文（持ち主の言葉ではない）
export const MESSAGE_EVENT = 'message';
// send_mark: 外を読んだ会話（外の実行役の会話も）から task_send を受けた印。このタスクと、これが生んだタスクの書き込み・コマンド・外へ送るものは Pending で持ち主を待つ（Q-TP2 Q2）
export const SEND_MARK_EVENT = 'send_mark';
// spawned_by の鎖として認める長さ（#spawnChain・子孫の walk と同じ 100）
export const SPAWN_DEPTH = 100;
const TEXT_EVENT_KINDS: readonly string[] = ['context', 'note', 'edited', MESSAGE_EVENT];
const TEXT_EVENTS = TEXT_EVENT_KINDS.map(kind => `'${kind}'`).join(', ');
export interface RemovedTask { id: string; title: string; events: number; keptRuns: number }
const SOURCE_MARK_ACTORS = ['mesh', 'build'] as const;
export const PLAN_GIST_LABEL = 'Plan the owner approved for this build (excerpt):';
export const ACCEPTANCE_ITEMS_LABEL = 'Acceptance items the owner approved for this build:';
export const OUTSIDE_PLAN_NOTE = 'note: this plan or its acceptance items were written by a run that had read text from elsewhere; the owner approved them by starting the build';
export const RUN_EDIT_LABEL = 'The owner then changed the request for this one run to:';
// aiText: 持ち主が承認・選んだが、文は AI が書いたもの（採った提案・選んだ質問の札・受け入れの結果を写した直しのタスク）。ownerRequestText に入れない（9-1b の D-7）
interface OwnerRequest { title: string; body: string; doneCriteria: string | null; plan?: string; items?: string[]; outside?: true; aiText?: true }
// 繰り返しの 1 回で、持ち主がその回だけ直した欄（題・終わりの条件）。直した欄だけを持つ（ひな形の写しを持つと、あとでひな形を狭めても古い広い文が残る）。
// 本文は持たない: 本文には beat が足したメモが混ざり、画面の本文の保存はそれごと送り返すので、持ち主の文と見分けられない（backlog 199）
interface RunEdit { title?: string; doneCriteria?: string | null }

function ownerRequestOf(raw: string | null | undefined): OwnerRequest | undefined {
  if (!raw) return undefined;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return undefined; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { title, body, doneCriteria, plan, items, outside, aiText } = value as Record<string, unknown>;
  if (typeof title !== 'string' || typeof body !== 'string' || (doneCriteria !== null && typeof doneCriteria !== 'string')) return undefined;
  const lines = Array.isArray(items) ? items.filter((line): line is string => typeof line === 'string' && line !== '') : [];
  return { title, body, doneCriteria, ...(typeof plan === 'string' && plan ? { plan } : {}), ...(lines.length ? { items: lines } : {}), ...(outside === true ? { outside: true as const } : {}), ...(aiText === true ? { aiText: true as const } : {}) };
}

function runEditOf(raw: string | null | undefined): RunEdit | undefined {
  if (!raw) return undefined;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return undefined; }
  const edit = value && typeof value === 'object' ? (value as { runEdit?: unknown }).runEdit : undefined;
  if (!edit || typeof edit !== 'object' || Array.isArray(edit)) return undefined;
  const { title, doneCriteria } = edit as Record<string, unknown>;
  return { ...(typeof title === 'string' && title ? { title } : {}), ...(typeof doneCriteria === 'string' || doneCriteria === null ? { doneCriteria } : {}) };
}

function firstLine(text: string | null): string | null {
  const line = text?.split('\n').find(l => l.trim())?.trim();
  return line ? line.slice(0, 200) : null;
}

export class TaskStore {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  onChange: ((task: Task) => void) | undefined;
  onFinished: ((task: Task) => void) | undefined;
  // タスクが終わったとき（どの道でも）、そのタスクの Pending の待ちを取り下げる（app.ts が PendingStore につなぐ）
  closePending: ((taskId: string) => void) | undefined;
  // 取り消しを戻すとき、タスクの書き換えと同じ transaction の中で呼ばれる（好奇心の状態を戻すため）
  onUncancelled: ((task: Task) => void) | undefined;
  onDeleted: ((removed: RemovedTask) => void) | undefined;
  // 実行待ちのタスクがなぜ動かないか（app.ts が worker.waitReason につなぐ。会話の道具 task_status が読む）
  waitReasonOf: ((task: Task) => WaitReason | null) | undefined;
  // この Build の計画のあとに、同じ会話で次の計画が始まっているか（app.ts が PlanStore につなぐ）。始まっていれば開き直さない
  sealedBuild: ((task: Task) => boolean) | undefined;
  // 動いているタスクの回を止める（app.ts が worker.stopTask につなぐ。会話の道具 task_stop が使う）
  stopRun: ((taskId: string) => boolean) | undefined;
  // 会話へ文を届ける（app.ts が engine.addNote につなぐ。動いていれば次の往復の頭、止まっていれば保存）。会話の道具 task_send が使う
  deliver: ((conversationId: string, text: string, fetched: boolean) => void) | undefined;
  // 伏せる秘密の値（app.ts が registry.secrets につなぐ。会話の道具 task_status が読む）
  secrets: (() => readonly string[]) | undefined;

  readonly #language: () => Language;

  constructor(db: DatabaseSync, now: () => number = Date.now, language: () => Language = () => DEFAULT_LANGUAGE) { this.#db = db; this.#now = now; this.#language = language; }

  now(): number { return this.#now(); }

  get(id: string): Task | undefined {
    return this.#db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Task | undefined;
  }

  find(idOrPrefix: string): Task | undefined {
    const exact = this.get(idOrPrefix);
    if (exact) return exact;
    if (idOrPrefix.length < 6) return undefined;
    const rows = this.#db.prepare('SELECT * FROM tasks WHERE id LIKE ? LIMIT 2').all(`${idOrPrefix}%`) as unknown as Task[];
    return rows.length === 1 ? rows[0] : undefined;
  }

  byConversation(conversationId: string): Task | undefined {
    return this.#db.prepare('SELECT * FROM tasks WHERE conversation_id = ? ORDER BY updated_at DESC LIMIT 1').get(conversationId) as Task | undefined;
  }

  list(options: { statuses?: readonly TaskStatus[]; limit?: number; project?: ProjectFilter } = {}): Task[] {
    const statuses = options.statuses ?? ACTIVE;
    const placeholders = statuses.map(() => '?').join(',');
    const filter = byProject(options.project);
    return this.#db.prepare(`SELECT * FROM tasks WHERE status IN (${placeholders}) AND ${NOT_SCOUT}${filter.sql} ORDER BY ${ORIGIN_ORDER}, priority, COALESCE(run_at, created_at) LIMIT ?`)
      .all(...statuses, ...filter.args, options.limit ?? 200) as unknown as Task[];
  }

  recentlyFinished(limit = 50, project?: ProjectFilter): Task[] {
    const filter = byProject(project);
    return this.#db.prepare(`SELECT * FROM tasks WHERE status IN ('done', 'failed', 'cancelled') AND ${NOT_SCOUT}${filter.sql} ORDER BY COALESCE(completed_at, updated_at) DESC LIMIT ?`).all(...filter.args, limit) as unknown as Task[];
  }

  templates(project?: ProjectFilter): RepeatingTask[] {
    const filter = byProject(project);
    const rows = this.#db.prepare(`SELECT * FROM tasks WHERE ${IS_TEMPLATE} AND status != 'inbox'${filter.sql} ORDER BY created_at, rowid`).all(...filter.args) as unknown as Task[];
    const last = this.#db.prepare('SELECT id, status, result_summary, COALESCE(completed_at, updated_at) AS at FROM tasks WHERE parent_id = ? ORDER BY rowid DESC LIMIT 1');
    return rows.map(task => {
      const run = last.get(task.id) as { id: string; status: TaskStatus; result_summary: string | null; at: number } | undefined;
      return { ...task, last_run: run ? { id: run.id, status: run.status, summary: firstLine(run.result_summary), at: run.at } : null };
    });
  }

  finishedTotal(project?: ProjectFilter): number {
    const filter = byProject(project);
    return (this.#db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE ${FINISHED} AND NOT (${IS_TEMPLATE}) AND ${NOT_SCOUT}${filter.sql}`).get(...filter.args) as { n: number }).n;
  }

  finishedPage(options: { before?: FinishedCursor | undefined; limit: number; project?: ProjectFilter }): { tasks: Task[]; next: FinishedCursor | null } {
    const before = options.before;
    const filter = byProject(options.project);
    const rows = this.#db.prepare(`SELECT * FROM tasks WHERE ${FINISHED} AND NOT (${IS_TEMPLATE}) AND ${NOT_SCOUT}${filter.sql}
      ${before ? `AND (${FINISHED_T} < ? OR (${FINISHED_T} = ? AND id < ?))` : ''}
      ORDER BY ${FINISHED_T} DESC, id DESC LIMIT ?`).all(...filter.args, ...(before ? [before.t, before.t, before.id] : []), options.limit + 1) as unknown as Task[];
    const tasks = rows.slice(0, options.limit);
    const tail = tasks.at(-1);
    return { tasks, next: rows.length > options.limit && tail ? { t: tail.completed_at ?? tail.updated_at, id: tail.id } : null };
  }

  schedule(from: number, to: number): Schedule {
    const now = this.#now();
    const slots: ScheduleSlot[] = [];
    const ran = this.#db.prepare(`SELECT COALESCE(t.parent_id, t.id) AS taskId, t.project_id AS projectId, t.id AS runTaskId, COALESCE(p.title, t.title) AS title, r.started_at AS start, r.ended_at AS ended
      FROM engine_runs r JOIN tasks t ON t.conversation_id = r.conversation_id LEFT JOIN tasks p ON p.id = t.parent_id
      WHERE r.kind = 'task' AND t.${NOT_SCOUT} AND r.started_at < ? AND COALESCE(r.ended_at, ?) >= ?
      ORDER BY r.started_at DESC LIMIT ?`).all(to, now, from, SCHEDULE_RAN_LIMIT + 1) as Array<{ taskId: string; projectId: string | null; runTaskId: string; title: string; start: number; ended: number | null }>;
    for (const row of ran.slice(0, SCHEDULE_RAN_LIMIT)) {
      slots.push({ taskId: row.taskId, projectId: row.projectId, runTaskId: row.runTaskId, title: row.title, start: row.start, length: Math.max(0, (row.ended ?? now) - row.start), state: row.ended === null ? 'live' : 'past' });
    }
    const lastLength = this.#db.prepare(`SELECT r.ended_at - r.started_at AS length FROM engine_runs r JOIN tasks t ON t.conversation_id = r.conversation_id
      WHERE t.parent_id = ? AND r.kind = 'task' AND r.ended_at IS NOT NULL ORDER BY r.started_at DESC LIMIT 1`);
    const hasRunChild = this.#db.prepare('SELECT 1 FROM tasks WHERE parent_id = ? AND conversation_id IS NOT NULL LIMIT 1');
    const templates: Schedule['templates'] = [];
    const active = this.#db.prepare(`SELECT * FROM tasks WHERE ${IS_TEMPLATE} AND status = 'scheduled' ORDER BY created_at, rowid`).all() as unknown as Task[];
    const share = Math.min(SCHEDULE_PLANNED_LIMIT, Math.max(1, Math.floor(SCHEDULE_PLANNED_TOTAL / Math.max(1, active.length))));
    let budget = SCHEDULE_PLANNED_TOTAL;
    const plans = active.map(template => {
      const last = hasRunChild.get(template.id) ? lastLength.get(template.id) as { length: number } | undefined : undefined;
      return { template, length: Math.max(SCHEDULE_MIN_SLOT_MS, last?.length ?? 0), count: 0, at: nextRunAt(template.cron!, template.timezone ?? 'UTC', Math.max(now, from - 1)) };
    });
    const fill = (plan: typeof plans[number], limit: number): void => {
      while (plan.at !== null && plan.at < to && plan.count < limit && budget > 0) {
        slots.push({ taskId: plan.template.id, projectId: plan.template.project_id, runTaskId: null, title: plan.template.title, start: plan.at, length: plan.length, state: 'planned' });
        plan.count += 1;
        budget -= 1;
        plan.at = nextRunAt(plan.template.cron!, plan.template.timezone ?? 'UTC', plan.at);
      }
    };
    for (const plan of plans) fill(plan, share);
    for (const plan of plans) fill(plan, SCHEDULE_PLANNED_LIMIT);
    for (const plan of plans) {
      templates.push({ taskId: plan.template.id, projectId: plan.template.project_id, title: plan.template.title, cron_text: describeCron(plan.template.cron!, this.#language()), truncated: plan.at !== null && plan.at < to });
    }
    const timed = this.#db.prepare(`SELECT id, project_id, title, run_at FROM tasks WHERE status = 'ready' AND cron IS NULL AND parent_id IS NULL AND run_at >= ? AND run_at < ? ORDER BY run_at LIMIT ?`)
      .all(from, to, SCHEDULE_PLANNED_LIMIT) as Array<{ id: string; project_id: string | null; title: string; run_at: number }>;
    for (const task of timed) slots.push({ taskId: task.id, projectId: task.project_id, runTaskId: task.id, title: task.title, start: task.run_at, length: SCHEDULE_MIN_SLOT_MS, state: 'planned' });
    slots.sort((a, b) => a.start - b.start);
    return { from, to, slots, templates, ranTruncated: ran.length > SCHEDULE_RAN_LIMIT };
  }

  events(taskId: string, limit = TASK_EVENTS_WINDOW): TaskEvent[] {
    return this.#db.prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY id DESC LIMIT ?').all(taskId, limit) as unknown as TaskEvent[];
  }

  // 前の実行（run）・答えの移動（answer_moved）のあとに付いた、文のある答え（新しい順に limit 件）。
  // events() の窓（新しい順の TASK_EVENTS_WINDOW 件）の外へ落ちた、読まれていない答えを拾うために使う。
  // before を渡すと、その id より古い答えだけを数える（窓の一番古い行の id を渡せば、limit の枠が窓の外の答えだけに使われ、窓の中の答えと重ならない）
  answersSinceLastRun(taskId: string, limit = 20, before: number = Number.MAX_SAFE_INTEGER, kinds: readonly string[] = ['answer']): TaskEvent[] {
    return this.#db.prepare(`SELECT * FROM task_events WHERE task_id = ? AND kind IN (${kinds.map(() => '?').join(', ')}) AND content IS NOT NULL AND content != ''
      AND id > COALESCE((SELECT MAX(id) FROM task_events WHERE task_id = ? AND kind IN ('run', 'answer_moved')), 0) AND id < ? ORDER BY id DESC LIMIT ?`).all(taskId, ...kinds, taskId, before, limit) as unknown as TaskEvent[];
  }

  beatDecided(id: string): boolean {
    const task = this.get(id);
    const origin = (task?.parent_id ? this.get(task.parent_id) : undefined)?.origin ?? task?.origin;
    return origin === 'self' || origin === 'curiosity';
  }

  judgeRequest(id: string): string {
    const task = this.get(id);
    if (!task || this.beatDecided(id)) return '';
    const start = task.spawned_by ? task : task.parent_id ? this.get(task.parent_id) : undefined;
    if (start?.spawned_by) {
      const chain = this.#spawnChain(start);
      const root = chain?.at(-1);
      if (!chain || !root || this.beatDecided(root.id)) return '';
      return this.#ownerText(root) ?? '';
    }
    const owner = this.#ownerText(task);
    if (owner !== undefined) return owner;
    if (this.#textTainted(task.id, task.parent_id)) return '';
    return [task.title, task.acceptance_items === null ? task.body : '', task.done_criteria].filter(Boolean).join('\n');
  }

  // 持ち主が自分で書いたタスクの頼み（題・本文・終わりの条件）だけ（9-1b の D-7。ブラウザが持ち主の書いた URL のサイトかを見る）。
  // 頼みが無ければ親のもの、AI が分けたタスクは元のタスクのもの。beat が決めたタスク・外を読んだ実行が書いた計画を持つ頼み・頼みの無いタスクは undefined。
  // 計画の抜粋・受け入れの項目（AI が書いて持ち主が承認したもの）は入れない
  ownerRequestText(id: string): string | undefined {
    const task = this.get(id);
    if (!task || this.beatDecided(id)) return undefined;
    const start = task.spawned_by ? task : task.parent_id ? this.get(task.parent_id) : undefined;
    let base = task;
    if (start?.spawned_by) {
      const root = this.#spawnChain(start)?.at(-1);
      if (!root || this.beatDecided(root.id)) return undefined;
      base = root;
    }
    // 繰り返しの 1 回は、直した欄を持っていても、ブラウザが数える持ち主の文はひな形のものだけ（直した欄は判定役にだけ届ける。#ownerText）
    const holder = this.#requestHolder(base);
    const owner = ownerRequestOf(holder?.owner_request);
    if (!owner || !holder || owner.outside || owner.aiText) return undefined;
    return [owner.title, holder.acceptance_items === null ? owner.body : '', owner.doneCriteria].filter(Boolean).join('\n');
  }

  // 繰り返しの 1 回は、自分の頼みを持たずひな形のものを読む（直した欄だけを持つ回も同じ）。それ以外は、そのタスク自身
  #requestHolder(task: Task): Task | undefined {
    return task.parent_id && (task.owner_request === null || runEditOf(task.owner_request)) ? this.get(task.parent_id) : task;
  }

  // 繰り返しの 1 回は、ひな形の頼みの文（今までどおり頭にそのまま）のあとに、持ち主がその回だけ直した題・終わりの条件を足す。ひな形の文は外さない
  #ownerText(task: Task): string | undefined {
    const holder = this.#requestHolder(task);
    const owner = ownerRequestOf(holder?.owner_request);
    if (!owner || !holder) return undefined;
    const text = [
      owner.title, ...(owner.outside ? [OUTSIDE_PLAN_NOTE] : []), holder.acceptance_items === null ? owner.body : '', owner.doneCriteria,
      ...(owner.items ? [ACCEPTANCE_ITEMS_LABEL, ...owner.items] : []), ...(owner.plan ? [PLAN_GIST_LABEL, owner.plan] : []),
    ].filter(Boolean).join('\n');
    const edit = holder === task ? undefined : runEditOf(task.owner_request);
    if (!edit) return text;
    const edited = [edit.title, edit.doneCriteria].filter(Boolean);
    return edited.length ? [text, RUN_EDIT_LABEL, ...edited].join('\n') : text;
  }

  #spawnChain(task: Task): Task[] | undefined {
    const chain = [task];
    let current = task;
    while (current.spawned_by) {
      if (chain.length > 100) return undefined;
      const parent = this.get(current.spawned_by);
      if (!parent) return undefined;
      chain.push(parent);
      current = parent;
    }
    return chain;
  }

  ownerEdited(id: string, patch: { title?: string | undefined; body?: string | undefined; doneCriteria?: string | null | undefined; aiText?: boolean | undefined }): void {
    const task = this.get(id);
    if (task && this.#requestHolder(task) !== task) {
      this.#runEdited(task, patch);
      return;
    }
    const current = ownerRequestOf(task?.owner_request);
    if (!task || !current) return;
    if (patch.body !== undefined && this.textTainted(id)) {
      this.#db.prepare('UPDATE tasks SET owner_request = NULL WHERE id = ?').run(id);
      return;
    }
    const next: OwnerRequest = {
      title: patch.title?.trim() || current.title,
      body: patch.body !== undefined ? patch.body : current.body,
      doneCriteria: patch.doneCriteria !== undefined ? patch.doneCriteria : current.doneCriteria,
      ...(current.plan ? { plan: current.plan } : {}),
      ...(current.items ? { items: current.items } : {}),
      ...(current.outside ? { outside: true as const } : {}),
      // AI の書いた文の印は、持ち主があとで書き直しても外さない（どこまで書き直したかを見分けないため）
      ...(current.aiText || patch.aiText === true ? { aiText: true as const } : {}),
    };
    this.#db.prepare('UPDATE tasks SET owner_request = ? WHERE id = ?').run(JSON.stringify(next), id);
  }

  // 繰り返しの 1 回を持ち主が直したとき、ひな形の頼みと違う題・終わりの条件だけをその回に持たせる（本文は持たせない。RunEdit）。ひな形と同じ文に戻した欄は外す
  #runEdited(run: Task, patch: { title?: string | undefined; doneCriteria?: string | null | undefined }): void {
    const parent = this.get(run.parent_id!);
    const template = ownerRequestOf(parent?.owner_request);
    if (!parent || !template) return;
    const before = runEditOf(run.owner_request);
    // 回の終わりの条件は、ひな形の列（承認した提案では beat が書いた文）の写し。頼みに写した文と違っても、列の文のままなら直したことにしない
    const same = (a: string | null, b: string | null): boolean => (a ?? '').trim() === (b ?? '').trim();
    const title = patch.title === undefined ? before?.title : patch.title.trim() && patch.title.trim() !== template.title ? patch.title.trim() : undefined;
    const doneCriteria = patch.doneCriteria === undefined ? before?.doneCriteria : !same(patch.doneCriteria, template.doneCriteria) && !same(patch.doneCriteria, parent.done_criteria) ? patch.doneCriteria || null : undefined;
    const edit: RunEdit = { ...(title !== undefined ? { title } : {}), ...(doneCriteria !== undefined ? { doneCriteria } : {}) };
    const raw = Object.keys(edit).length ? JSON.stringify({ runEdit: edit }) : null;
    if (raw !== run.owner_request) this.#db.prepare('UPDATE tasks SET owner_request = ? WHERE id = ?').run(raw, run.id);
  }

  textTainted(id: string): boolean {
    const task = this.get(id);
    return task !== undefined && this.#textTainted(task.id, task.parent_id);
  }

  #textTainted(taskId: string, parentId: string | null): boolean {
    return this.#db.prepare(`SELECT 1 FROM task_events e LEFT JOIN engine_runs r ON r.id = e.run_id LEFT JOIN conversations c ON c.id = r.conversation_id
      WHERE e.task_id IN (?, ?) AND e.run_id IS NOT NULL AND e.kind IN (${TEXT_EVENTS}) AND (r.id IS NULL OR r.tainted = 1 OR c.ever_tainted = 1) LIMIT 1`).get(taskId, parentId ?? taskId) !== undefined;
  }

  #runTainted(runId: string): boolean {
    return this.#db.prepare(`SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM engine_runs WHERE id = ?)
      OR EXISTS (SELECT 1 FROM engine_runs r LEFT JOIN conversations c ON c.id = r.conversation_id WHERE r.id = ? AND (r.tainted = 1 OR c.ever_tainted = 1))`).get(runId, runId) !== undefined;
  }

  event(taskId: string, kind: string, actor: string, content?: string | null, runId?: string): void {
    transaction(this.#db, () => {
      this.#db.prepare('INSERT INTO task_events (task_id, kind, actor, content, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(taskId, kind, actor, content ?? null, runId ?? null, this.#now());
      if (runId && runId !== UNTRUSTED_RUN && TEXT_EVENT_KINDS.includes(kind) && this.#runTainted(runId)) this.markUntrusted(taskId, actor, taskText(this.#language(), 'event.run_untrusted'));
    });
  }

  #changed(id: string): Task {
    const task = this.get(id)!;
    this.onChange?.(task);
    return task;
  }

  create(input: CreateTask): Task {
    const title = input.title.trim();
    if (!title) throw new TaskError('error.empty_title');
    const problem = input.proposal === undefined ? null : proposalProblem(input.proposal);
    if (problem !== null) throw new TaskError('error.bad_proposal', { reason: problem });
    const now = this.#now();
    const id = randomUUID();
    let status: TaskStatus = input.propose ? 'inbox' : 'ready';
    let runAt = input.runAt ?? null;
    if (input.cron) {
      const tz = input.timezone ?? 'UTC';
      runAt = nextRunAt(input.cron, tz, now);
      if (runAt === null) throw new TaskError('error.bad_cron', { cron: input.cron });
      if (input.propose) runAt = null;
      else status = 'scheduled';
    }
    const ownerRequest: OwnerRequest | null = input.ownerRequest ? {
      title, body: input.body ?? '', doneCriteria: input.doneCriteria ?? null, ...(input.ownerPlan ? { plan: input.ownerPlan } : {}),
      ...(input.ownerItems?.length ? { items: [...input.ownerItems] } : {}), ...(input.ownerPlanOutside ? { outside: true as const } : {}),
      ...(input.ownerAiText ? { aiText: true as const } : {}),
    } : null;
    this.#db.prepare(`INSERT INTO tasks (id, title, body, next_action, done_criteria, status, origin, priority, cron, timezone, run_at, curiosity_id, created_in_conversation, project_id, acceptance_items, owner_request, spawned_by, proposal, proposed_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${input.scoutRun ? `'${SCOUT_RUN}'` : 'NULL'}, ?, ?)`).run(
      id, title, input.body ?? '', input.nextAction ?? null, input.doneCriteria ?? null, status, input.origin,
      Math.min(3, Math.max(1, input.priority ?? 2)), input.cron ?? null, input.cron ? input.timezone ?? 'UTC' : null, runAt, input.curiosityId ?? null, input.createdInConversation ?? null, input.projectId ?? null, input.acceptanceItems ? JSON.stringify(input.acceptanceItems) : null, ownerRequest ? JSON.stringify(ownerRequest) : null, input.spawnedBy ?? null, input.proposal ? JSON.stringify(input.proposal) : null, now, now,
    );
    this.event(id, 'created', input.actor, status === 'inbox' ? taskText(this.#language(), 'event.proposed') : status === 'scheduled' ? taskText(this.#language(), 'event.repeat', { cron: input.cron! }) : null);
    return this.#changed(id);
  }

  update(id: string, patch: { title?: string; body?: string; appendNote?: string; nextAction?: string | null; doneCriteria?: string | null; priority?: number; runAt?: number | null }, actor: string, runId?: string): Task {
    return transaction(this.#db, () => {
      const task = this.get(id);
      if (!task) throw new TaskError('error.not_found', { id });
      if (patch.runAt !== undefined && task.cron !== null && task.parent_id === null) throw new TaskError('error.template_when');
      const body = patch.appendNote ? `${task.body}${task.body ? '\n' : ''}- ${patch.appendNote}` : patch.body ?? task.body;
      this.#db.prepare(`UPDATE tasks SET title = ?, body = ?, next_action = ?, done_criteria = ?, priority = ?, run_at = ?, updated_at = ? WHERE id = ?`).run(
        patch.title?.trim() || task.title, body.slice(-20_000),
        patch.nextAction === undefined ? task.next_action : patch.nextAction,
        patch.doneCriteria === undefined ? task.done_criteria : patch.doneCriteria,
        patch.priority === undefined ? task.priority : Math.min(3, Math.max(1, patch.priority)),
        patch.runAt === undefined ? task.run_at : patch.runAt, this.#now(), id,
      );
      if (patch.appendNote) this.event(id, 'note', actor, patch.appendNote, runId);
      else if (runId) this.event(id, 'edited', actor, null, runId);
      return this.#changed(id);
    });
  }

  claim(id: string, leaseMs: number, conversationId: string): boolean {
    const now = this.#now();
    const result = this.#db.prepare(`UPDATE tasks SET status = 'running', lease_until = ?, conversation_id = COALESCE(conversation_id, ?), updated_at = ? WHERE id = ? AND status = 'ready'`)
      .run(now + leaseMs, conversationId, now, id);
    if (Number(result.changes) !== 1) return false;
    this.#changed(id);
    return true;
  }

  setReady(id: string, options: { runAt?: number | null; countAttempt?: boolean; reason?: string; actor?: string } = {}): Task {
    this.#db.prepare(`UPDATE tasks SET status = 'ready', lease_until = NULL, waiting_kind = NULL, waiting_text = NULL, run_at = ?, attempts = attempts + ?, updated_at = ? WHERE id = ?`)
      .run(options.runAt ?? null, options.countAttempt ? 1 : 0, this.#now(), id);
    if (options.reason) this.event(id, 'requeued', options.actor ?? 'system', options.reason);
    return this.#changed(id);
  }

  setWaiting(id: string, kind: 'question' | 'approval', text: string, runId?: string): Task {
    this.#db.prepare(`UPDATE tasks SET status = 'waiting', waiting_kind = ?, waiting_text = ?, lease_until = NULL, updated_at = ? WHERE id = ?`)
      .run(kind, text, this.#now(), id);
    this.event(id, kind === 'question' ? 'question' : 'approval', 'beat', text, runId);
    return this.#changed(id);
  }

  finish(id: string, status: 'done' | 'failed' | 'cancelled', summary: string | null, actor: string, runId?: string, reason?: string, options: { keepPending?: boolean } = {}): Task {
    const before = this.get(id);
    if (status === 'done' && actor !== 'user' && before && this.#unapprovedTemplate(before)) throw new TaskError('error.proposal_not_done');
    this.#writeFinish(id, status, summary, actor, runId, reason);
    if (!options.keepPending) this.closePending?.(id);
    const task = this.#changed(id);
    this.onFinished?.(task);
    return task;
  }

  #writeFinish(id: string, status: 'done' | 'failed' | 'cancelled', summary: string | null, actor: string, runId?: string, reason?: string): void {
    const now = this.#now();
    transaction(this.#db, () => {
      if (reason) this.event(id, 'reason', actor, reason);
      if (status === 'cancelled') {
        // 取り消す直前の状態を覚える（取り消しを戻す先）。質問の文は消さない。もう取り消してあるものを重ねて取り消しても、前の記録を残す
        const before = this.get(id);
        const from = before?.status === 'cancelled' ? before.cancelled_from : before && RESTORABLE.includes(before.status) ? before.status : null;
        this.#db.prepare(`UPDATE tasks SET status = 'cancelled', result_summary = ?, lease_until = NULL, cancelled_from = ?, completed_at = ?, updated_at = ? WHERE id = ?`)
          .run(summary, from, now, now, id);
      } else {
        this.#db.prepare(`UPDATE tasks SET status = ?, result_summary = ?, lease_until = NULL, waiting_kind = NULL, waiting_text = NULL, cancelled_from = NULL, completed_at = ?, updated_at = ? WHERE id = ?`)
          .run(status, summary, now, now, id);
      }
      this.event(id, status, actor, summary, runId);
      if (status !== 'cancelled') this.#db.prepare('DELETE FROM kv WHERE key = ?').run(`${OWNER_RUN_KV}${id}`);
    });
  }

  // このタスクか、spawned_by をたどった元のタスクが send_mark を持つか。深さの上限でたどりきれなければ、印ありとする
  sendMarked(id: string): boolean {
    const row = this.#db.prepare(`WITH RECURSIVE up(id, depth) AS (
        SELECT ?1, 0
        UNION SELECT t.spawned_by, up.depth + 1 FROM tasks t JOIN up ON t.id = up.id WHERE t.spawned_by IS NOT NULL AND up.depth < ?2
      )
      SELECT EXISTS (SELECT 1 FROM task_events WHERE kind = '${SEND_MARK_EVENT}' AND task_id IN (SELECT id FROM up))
        OR EXISTS (SELECT 1 FROM up JOIN tasks t ON t.id = up.id WHERE up.depth >= ?2 AND t.spawned_by IS NOT NULL) AS hit`).get(id, SPAWN_DEPTH) as { hit: number };
    return row.hit !== 0;
  }

  // いまの取り消しの経過を書いたもの（user: 持ち主、beat: AI の道具）。取り消していなければ null
  cancelledBy(id: string): string | null {
    if (this.get(id)?.status !== 'cancelled') return null;
    const row = this.#db.prepare("SELECT actor FROM task_events WHERE task_id = ? AND kind = 'cancelled' ORDER BY id DESC LIMIT 1").get(id) as { actor: string } | undefined;
    return row?.actor ?? null;
  }

  // 取り消しを、取り消す直前の状態へ戻す。状態が変わっていなければ（まだ取り消したまま）いつでも戻せる
  uncancel(id: string, actor: string): Task {
    transaction(this.#db, () => {
      const task = this.get(id);
      if (!task) throw new TaskError('error.not_found', { id });
      if (task.status !== 'cancelled') throw new TaskError('error.not_cancelled');
      const from = task.cancelled_from;
      if (!from) throw new TaskError('error.no_cancel_record');
      // 繰り返しの実行は、同じ予定の別の実行が動いているあいだは戻さない（重ねて動かさない。#spawnChild と同じ決まり）
      if (task.parent_id && this.hasOpenRun(task.parent_id)) throw new TaskError('error.sibling_open');
      this.#refuseSecondBuild(task);
      const now = this.#now();
      let runAt = task.run_at;
      let status: TaskStatus = from;
      if (from === 'running') { status = 'ready'; runAt = null; }
      if (from === 'scheduled' && (runAt === null || runAt <= now)) {
        // 取り消していたあいだの回を、あとからまとめて動かさない
        runAt = nextRunAt(task.cron ?? '', task.timezone ?? 'UTC', now);
        if (runAt === null) throw new TaskError('error.bad_cron', { cron: task.cron ?? '' });
      }
      this.#db.prepare(`UPDATE tasks SET status = ?, run_at = ?, lease_until = NULL, cancelled_from = NULL, completed_at = NULL, result_summary = NULL, updated_at = ? WHERE id = ?`)
        .run(status, runAt, now, id);
      this.event(id, 'uncancelled', actor, taskText(this.#language(), 'event.uncancelled'));
      this.onUncancelled?.(this.get(id)!);
    });
    return this.#changed(id);
  }

  // 前の計画の Build（計画が次に進んだもの）で、動かし直せないか。画面が Retry を隠すのにも使う
  isSealedBuild(task: Task): boolean {
    return task.project_id !== null && task.acceptance_items !== null && task.spawned_by === null && !this.#db.prepare('SELECT 1 FROM task_events WHERE task_id = ? AND kind = ? LIMIT 1').get(task.id, OWNER_FIX) && this.sealedBuild?.(task) === true;
  }

  // Build（製品の受け入れの項目を作るタスク。持ち主の直しは数えない）を動かし直すとき、同じ製品で別の Build が開いていれば断る（Build が 2 つ動かないように。startBuild と同じ決まり）
  #refuseSecondBuild(task: Task): void {
    if (task.project_id === null || task.acceptance_items === null || task.spawned_by !== null) return;
    if (this.#db.prepare('SELECT 1 FROM task_events WHERE task_id = ? AND kind = ? LIMIT 1').get(task.id, OWNER_FIX)) return;
    if (this.isSealedBuild(task)) throw new TaskError('error.build_sealed');
    if (this.openBuild(task.project_id, task.id) !== null) throw new TaskError('error.build_open');
  }

  // 同じ予定から作られた実行で、まだ終わっていない（実行待ち・実行中・返事待ち）ものがあるか
  hasOpenRun(parentId: string): boolean {
    return Boolean(this.#db.prepare("SELECT 1 FROM tasks WHERE parent_id = ? AND status IN ('ready', 'running', 'waiting')").get(parentId));
  }

  buildsFrom(conversationId: string): Task[] {
    return (this.#db.prepare('SELECT * FROM tasks WHERE created_in_conversation = ? AND acceptance_items IS NOT NULL AND spawned_by IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 50').all(conversationId) as unknown as Task[]).reverse();
  }

  hasOpenBuild(projectId: string): boolean {
    return this.openBuild(projectId) !== null;
  }

  // except: この id のタスクは数えない（そのタスク自身を動かし直せるかを見るとき）
  openBuild(projectId: string, except?: string): string | null {
    const row = this.#db.prepare("SELECT id FROM tasks t WHERE project_id = ? AND acceptance_items IS NOT NULL AND spawned_by IS NULL AND status IN ('ready', 'running', 'waiting') AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id = t.id AND e.kind = ?) AND t.id IS NOT ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(projectId, OWNER_FIX, except ?? null) as { id: string } | undefined;
    return row?.id ?? null;
  }

  builds(projectId: string): Array<{ items: string[]; created_at: number }> {
    const rows = this.#db.prepare("SELECT acceptance_items, created_at FROM tasks WHERE project_id = ? AND acceptance_items IS NOT NULL AND status IN ('ready', 'running', 'waiting', 'done')").all(projectId) as Array<{ acceptance_items: string; created_at: number }>;
    return rows.map(row => {
      let items: unknown;
      try { items = JSON.parse(row.acceptance_items); } catch { items = []; }
      return { items: Array.isArray(items) ? items.filter((id): id is string => typeof id === 'string') : [], created_at: row.created_at };
    });
  }

  deepenProposal(id: string, proposal: Proposal, note: string, runId?: string): Task {
    const problem = proposalProblem(proposal);
    if (problem !== null) throw new TaskError('error.bad_proposal', { reason: problem });
    return transaction(this.#db, () => {
      if (this.#db.prepare(`SELECT 1 FROM tasks WHERE id = ? AND ${OWNER_EDITED_SQL}`).get(id)) throw new TaskError('error.owner_edited');
      const result = this.#db.prepare("UPDATE tasks SET proposal = ?, body = ?, updated_at = ? WHERE id = ? AND status = 'inbox' AND proposal IS NOT NULL").run(JSON.stringify(proposal), proposal.why, this.#now(), id);
      if (Number(result.changes) !== 1) throw new TaskError('error.not_proposal');
      this.event(id, DEEPENED_EVENT, 'scout', note, runId);
      return this.#changed(id);
    });
  }

  markUntrusted(taskId: string, actor: string, note: string): void {
    transaction(this.#db, () => {
      const mark = this.#db.prepare("SELECT id, actor FROM task_events WHERE task_id = ? AND run_id = ? AND kind = 'context' ORDER BY id LIMIT 1").get(taskId, UNTRUSTED_RUN) as { id: number; actor: string } | undefined;
      const source = (SOURCE_MARK_ACTORS as readonly string[]).includes(actor);
      if (mark && source && !(SOURCE_MARK_ACTORS as readonly string[]).includes(mark.actor)) this.#db.prepare('UPDATE task_events SET actor = ?, content = ? WHERE id = ?').run(actor, note, mark.id);
      if (mark) return;
      this.event(taskId, 'context', actor, note, UNTRUSTED_RUN);
    });
  }

  approve(id: string, seenVersion?: number): Task {
    transaction(this.#db, () => {
      const task = this.get(id);
      if (!task || task.status !== 'inbox') throw new TaskError('error.not_proposal');
      if (seenVersion !== undefined && seenVersion !== task.updated_at) throw new TaskError('error.proposal_changed');
      const now = this.#now();
      const template = task.cron !== null && task.parent_id === null;
      const next = template ? nextRunAt(task.cron!, task.timezone ?? 'UTC', now) : null;
      if (template && next === null) throw new TaskError('error.bad_cron', { cron: task.cron! });
      this.#adopt(task);
      if (template) this.#db.prepare("UPDATE tasks SET status = 'scheduled', run_at = ?, lease_until = NULL, updated_at = ? WHERE id = ?").run(next, now, id);
      else this.#db.prepare("UPDATE tasks SET status = 'ready', lease_until = NULL, waiting_kind = NULL, waiting_text = NULL, run_at = CASE WHEN run_at > ? THEN run_at END, updated_at = ? WHERE id = ?").run(now, now, id);
    });
    return this.#changed(id);
  }

  // beat 8-6b D-8: Pre-fix の Approve。タスクを動かさず、提案を done・origin user にして取り込み待ちにする。
  // 提案の文は外の読みから来たので、持ち主の頼み（owner_request）には写さない（#adopt と違い、印に頼らずいつも NULL）
  approvePrefix(id: string, summary: string): Task {
    transaction(this.#db, () => {
      const task = this.get(id);
      if (!task || task.status !== 'inbox' || task.proposal === null) throw new TaskError('error.not_proposal');
      this.#db.prepare("UPDATE tasks SET proposed_by = CASE WHEN origin != 'user' AND proposed_by IS NULL THEN origin ELSE proposed_by END, origin = 'user', owner_request = NULL WHERE id = ?").run(id);
      this.event(id, 'approved', 'user');
      this.#writeFinish(id, 'done', summary, 'user');
    });
    this.closePending?.(id);
    const task = this.#changed(id);
    this.onFinished?.(task);
    return task;
  }

  #adopt(task: Task): void {
    if (task.origin !== 'user' && task.proposed_by === null) {
      const request = this.#textTainted(task.id, task.parent_id) ? null : JSON.stringify({ title: task.title, body: task.body, doneCriteria: null, aiText: true } satisfies OwnerRequest);
      this.#db.prepare("UPDATE tasks SET origin = 'user', proposed_by = ?, owner_request = ? WHERE id = ?").run(task.origin, request, task.id);
    }
    this.event(task.id, 'approved', 'user');
  }

  #unapprovedTemplate(task: Task): boolean {
    if (task.cron === null || task.parent_id !== null || (task.origin !== 'self' && task.origin !== 'curiosity')) return false;
    const last = this.#db.prepare("SELECT kind FROM task_events WHERE task_id = ? AND kind IN ('approved', 'unapproved') ORDER BY id DESC LIMIT 1").get(task.id) as { kind: string } | undefined;
    return last?.kind !== 'approved';
  }

  #neverRan(task: Task): boolean {
    return task.conversation_id === null && !this.#db.prepare("SELECT 1 FROM task_events WHERE task_id = ? AND run_id IS NOT NULL AND kind NOT IN ('context', 'edited') LIMIT 1").get(task.id);
  }

  unapprove(id: string): Task {
    transaction(this.#db, () => {
      const task = this.get(id);
      if (!task) throw new TaskError('error.not_found', { id });
      if (task.status === 'running' || task.status === 'waiting' || !this.#neverRan(task)) throw new TaskError('error.already_started');
      const newest = this.#db.prepare('SELECT kind FROM task_events WHERE task_id = ? AND run_id IS NOT ? ORDER BY id DESC LIMIT 1').get(id, UNTRUSTED_RUN) as { kind: string } | undefined;
      const template = task.cron !== null && task.parent_id === null;
      if (template && this.#db.prepare('SELECT 1 FROM tasks WHERE parent_id = ? LIMIT 1').get(id)) throw new TaskError('error.already_started');
      if (task.status !== (template ? 'scheduled' : 'ready') || newest?.kind !== 'approved') throw new TaskError('error.not_approved');
      if (task.proposed_by !== null) this.#db.prepare('UPDATE tasks SET origin = ?, proposed_by = NULL, owner_request = NULL WHERE id = ?').run(task.proposed_by, id);
      this.#db.prepare(`UPDATE tasks SET status = 'inbox'${template ? ', run_at = NULL' : ''}, updated_at = ? WHERE id = ?`).run(this.#now(), id);
      this.event(id, 'unapproved', 'user');
    });
    return this.#changed(id);
  }

  setSchedule(id: string, cron: string, timezone: string, actor: string): Task {
    transaction(this.#db, () => {
      const task = this.get(id);
      if (!task) throw new TaskError('error.not_found', { id });
      if (task.cron === null || task.parent_id !== null) throw new TaskError('error.not_template');
      const now = this.#now();
      const next = nextRunAt(cron, timezone, now);
      if (next === null) throw new TaskError('error.bad_cron', { cron });
      this.#db.prepare('UPDATE tasks SET cron = ?, timezone = ?, run_at = ?, updated_at = ? WHERE id = ?').run(cron, timezone, task.status === 'scheduled' ? next : null, now, id);
      this.event(id, 'edited', actor, taskText(this.#language(), 'event.repeat', { cron }));
    });
    return this.#changed(id);
  }

  remove(id: string): RemovedTask {
    let queued: Array<{ id: string }> = [];
    const removed = transaction(this.#db, () => {
      const task = this.get(id);
      if (!task) throw new TaskError('error.not_found', { id });
      const locked = this.#db.prepare('SELECT version FROM acceptance_versions WHERE build_task_id = ? ORDER BY version DESC LIMIT 1').get(id) as { version: number } | undefined;
      if (locked) throw new TaskError('error.build_locked', { version: locked.version });
      if (task.cron !== null && task.parent_id === null) {
        if (task.conversation_id !== null) throw new TaskError('error.not_deletable');
        if (this.#db.prepare("SELECT 1 FROM tasks WHERE parent_id = ? AND status IN ('running', 'waiting')").get(id)) throw new TaskError('error.run_open');
      } else if (!(task.status === 'ready' && task.parent_id === null && task.cron === null && task.run_at !== null && this.#neverRan(task))) {
        throw new TaskError('error.not_deletable');
      }
      for (const ref of TASK_SOFT_REFERENCES) {
        if (this.#db.prepare(`SELECT 1 FROM ${ref.table} WHERE ${ref.column} = ?${'cutWhen' in ref ? ` AND NOT (${ref.cutWhen})` : ''} LIMIT 1`).get(id)) throw new TaskError('error.still_referenced');
      }
      for (const ref of TASK_SOFT_REFERENCES) if ('cutWhen' in ref) this.#db.prepare(`UPDATE ${ref.table} SET ${ref.column} = NULL WHERE ${ref.column} = ?`).run(id);
      queued = this.#db.prepare("SELECT id FROM tasks WHERE parent_id = ? AND status = 'ready'").all(id) as Array<{ id: string }>;
      for (const run of queued) {
        this.#writeFinish(run.id, 'cancelled', taskText(this.#language(), 'summary.cancelled_schedule_deleted'), 'user');
        this.#db.prepare('DELETE FROM kv WHERE key = ?').run(`task-split:${run.id}`);
      }
      if (this.#textTainted(id, null)) {
        for (const run of this.#db.prepare('SELECT id FROM tasks WHERE parent_id = ?').all(id) as Array<{ id: string }>) {
          this.markUntrusted(run.id, 'system', taskText(this.#language(), 'event.schedule_untrusted'));
        }
      }
      const keptRuns = Number(this.#db.prepare(`UPDATE tasks SET parent_id = NULL, owner_request = NULL, origin = CASE WHEN ? IN ('self', 'curiosity') THEN ? ELSE origin END WHERE parent_id = ?`).run(task.origin, task.origin, id).changes);
      const events = Number(this.#db.prepare('DELETE FROM task_events WHERE task_id = ?').run(id).changes);
      for (const prefix of TASK_KV_PREFIXES) this.#db.prepare('DELETE FROM kv WHERE key = ?').run(`${prefix}${id}`);
      this.#db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
      return { id, title: task.title, events, keptRuns };
    });
    try {
      for (const run of queued) this.closePending?.(run.id);
      for (const run of queued) this.#changed(run.id);
    } finally {
      this.onDeleted?.(removed);
    }
    return removed;
  }

  recoverExpiredLeases(options: { all?: boolean } = {}): number {
    const now = this.#now();
    const rows = (options.all
      ? this.#db.prepare(`SELECT id FROM tasks WHERE status = 'running' AND ${NOT_SCOUT}`).all()
      : this.#db.prepare(`SELECT id FROM tasks WHERE status = 'running' AND ${NOT_SCOUT} AND (lease_until IS NULL OR lease_until < ?)`).all(now)) as Array<{ id: string }>;
    for (const { id } of rows) this.setReady(id, { reason: taskText(this.#language(), 'event.recovered') });
    if (options.all) this.closeScoutRuns(taskText(this.#language(), 'event.scout_closed'));
    return rows.length;
  }

  closeScoutRuns(reason: string, except?: string): number {
    const open = this.#db.prepare(`SELECT id FROM tasks WHERE proposed_by = '${SCOUT_RUN}' AND status NOT IN ('done', 'failed', 'cancelled') AND id IS NOT ?`).all(except ?? null) as Array<{ id: string }>;
    for (const { id } of open) this.finish(id, 'cancelled', reason, 'worker');
    return open.length;
  }

  spawnDueSchedules(): Task[] {
    const now = this.#now();
    const due = this.#db.prepare("SELECT * FROM tasks WHERE status = 'scheduled' AND run_at IS NOT NULL AND run_at <= ?").all(now) as unknown as Task[];
    const spawned: Task[] = [];
    for (const template of due) {
      transaction(this.#db, () => {
        const next = nextRunAt(template.cron ?? '', template.timezone ?? 'UTC', now);
        this.#db.prepare('UPDATE tasks SET run_at = ?, updated_at = ? WHERE id = ?').run(next, now, template.id);
        const child = this.#spawnChild(template, 'schedule');
        if (child) spawned.push(child);
      });
    }
    return spawned;
  }

  spawnNow(templateId: string, actor = 'user'): Task | undefined {
    const template = this.get(templateId);
    if (!template || template.status !== 'scheduled') throw new TaskError('error.not_schedule');
    return transaction(this.#db, () => this.#spawnChild(template, actor));
  }

  #spawnChild(template: Task, actor: string): Task | undefined {
    const now = this.#now();
    // 前回分がまだ終わっていなければ、重ねて作らない
    if (this.hasOpenRun(template.id)) { this.event(template.id, 'skipped', 'system', taskText(this.#language(), 'event.skipped')); return undefined; }
    const id = randomUUID();
    this.#db.prepare(`INSERT INTO tasks (id, title, body, next_action, done_criteria, status, origin, priority, parent_id, project_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'ready', 'schedule', ?, ?, ?, ?, ?)`).run(id, template.title, template.body, template.next_action, template.done_criteria, template.priority, template.id, template.project_id, now, now);
    this.event(id, 'created', actor, taskText(this.#language(), 'event.created_from', { title: template.title }));
    return this.#changed(id);
  }

  reopen(id: string, actor: string, reason?: string): Task {
    const task = this.get(id);
    if (!task) throw new TaskError('error.not_found', { id });
    if (task.status === 'running') throw new TaskError('error.running');
    if (task.status === 'scheduled') throw new TaskError('error.schedule_cannot_run');
    const now = this.#now();
    // 繰り返しのひな形は、一回きりの実行待ちではなく予定に戻す（次の回を計算する）
    const isTemplate = task.cron !== null && task.parent_id === null;
    const nextRun = isTemplate ? nextRunAt(task.cron!, task.timezone ?? 'UTC', now) : null;
    if (isTemplate && nextRun === null) throw new TaskError('error.bad_cron', { cron: task.cron! });
    const unapproved = this.#unapprovedTemplate(task);
    if (unapproved && actor !== 'user') throw new TaskError('error.needs_approval');
    this.#refuseSecondBuild(task);
    transaction(this.#db, () => {
      if (unapproved && task.status === 'cancelled') this.#adopt(task);
      this.#db.prepare(`UPDATE tasks SET status = ?, attempts = 0, run_at = ?, lease_until = NULL, waiting_kind = NULL, waiting_text = NULL, cancelled_from = NULL, completed_at = NULL, check_state = NULL, updated_at = ? WHERE id = ?`)
        .run(isTemplate ? 'scheduled' : 'ready', nextRun, now, id);
      this.event(id, 'reopened', actor, reason ?? null);
    });
    return this.#changed(id);
  }

  openChildren(id: string): number {
    return (this.#db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE spawned_by = ? AND status IN ${OPEN_CHILD}`).get(id) as { n: number }).n;
  }

  openChildList(id: string): Task[] {
    return this.#db.prepare(`SELECT * FROM tasks WHERE spawned_by = ? AND status IN ${OPEN_CHILD} ORDER BY created_at, id`).all(id) as unknown as Task[];
  }

  productHolder(task: Task): Task | undefined {
    if (task.project_id === null) return undefined;
    return this.#db.prepare(`SELECT * FROM tasks WHERE project_id = ? AND status = 'running' AND ${NOT_SCOUT} AND id != ? LIMIT 1`).get(task.project_id, task.id) as Task | undefined;
  }

  setCheckState(id: string, state: 'awaiting' | 'checked'): Task {
    this.#db.prepare('UPDATE tasks SET check_state = ?, updated_at = ? WHERE id = ?').run(state, this.#now(), id);
    return this.#changed(id);
  }

  awaitingIn(projectId: string): Task[] {
    return this.#db.prepare("SELECT * FROM tasks WHERE project_id = ? AND status = 'done' AND check_state = 'awaiting' ORDER BY created_at").all(projectId) as unknown as Task[];
  }

  awaiting(project?: ProjectFilter): Task[] {
    const filter = byProject(project);
    return this.#db.prepare(`SELECT * FROM tasks WHERE status = 'done' AND check_state = 'awaiting'${filter.sql}
      AND (project_id IS NULL OR project_id NOT IN (SELECT id FROM projects WHERE archived_at IS NOT NULL))
      ORDER BY COALESCE(completed_at, updated_at) DESC LIMIT 200`).all(...filter.args) as unknown as Task[];
  }

  family(id: string): string[] {
    const rows = this.#db.prepare('WITH RECURSIVE f(id, depth) AS (SELECT ?, 0 UNION SELECT t.id, f.depth + 1 FROM tasks t JOIN f ON t.spawned_by = f.id WHERE f.depth < 100) SELECT DISTINCT id FROM f').all(id) as Array<{ id: string }>;
    return rows.map(row => row.id);
  }

  gateStreak(id: string): { refused: number; itemFailed: number; last: string | null } {
    const rows = this.#db.prepare("SELECT kind, content FROM task_events WHERE task_id = ? AND kind IN ('gate_refused', 'item_check_failed', 'gate_passed', 'gate_closed', 'reopened') ORDER BY id DESC LIMIT 100").all(id) as Array<{ kind: string; content: string | null }>;
    const lead = (kind: string): number => { const at = rows.findIndex(row => row.kind !== kind); return at === -1 ? rows.length : at; };
    return { refused: lead('gate_refused'), itemFailed: lead('item_check_failed'), last: rows[0]?.kind === 'item_check_failed' ? rows[0].content : null };
  }

  checkFailures(id: string): { count: number; last: string | null } {
    const rows = this.#db.prepare("SELECT kind, content FROM task_events WHERE task_id = ? AND kind IN ('check_failed', 'check_passed', 'reopened') ORDER BY id DESC LIMIT 100").all(id) as Array<{ kind: string; content: string | null }>;
    const streak = rows.findIndex(row => row.kind !== 'check_failed');
    return { count: streak === -1 ? rows.length : streak, last: rows[0]?.kind === 'check_failed' ? rows[0].content : null };
  }

  // accept: 並べた順に見て、これを通った最初のもの（提供元が満杯のタスクを飛ばして次を見るため）
  // placeFree（beat 8-2）: 本体が空いているかの代わりに、そのタスクの置き場（本体か作業コピー）が空いているかを呼び手が決める
  pickNext(options: { accept?: (task: Task) => boolean; placeFree?: (task: Task) => boolean } = {}): Task | undefined {
    const now = this.#now();
    const { placeFree } = options;
    const accept = placeFree ? (task: Task) => placeFree(task) && (options.accept?.(task) ?? true) : options.accept;
    const sql = `SELECT * FROM tasks WHERE status = 'ready' AND (run_at IS NULL OR run_at <= ?) AND attempts < max_attempts AND ${OWNER_PICKABLE} AND ${NOT_SCOUT}
      AND (project_id IS NULL OR project_id NOT IN (SELECT id FROM projects WHERE archived_at IS NOT NULL))
      AND ${NO_OPEN_CHILD} AND ${placeFree ? 'TRUE' : PRODUCT_FREE}
      ORDER BY ${ORIGIN_ORDER}, priority, COALESCE(run_at, created_at)`;
    if (!accept) return this.#db.prepare(`${sql} LIMIT 1`).get(now) as Task | undefined;
    return (this.#db.prepare(sql).all(now) as unknown as Task[]).find(accept);
  }

  nextWakeAt(options: { mayBranch?: boolean } = {}): number | undefined {
    const now = this.#now();
    const row = this.#db.prepare(`SELECT MIN(run_at) AS t FROM tasks WHERE run_at > ? AND ${NOT_SCOUT} AND (status = 'scheduled' OR (status = 'ready' AND ${OWNER_PICKABLE} AND ${NO_OPEN_CHILD} AND ${options.mayBranch ? `(${PRODUCT_FREE} OR ${MAY_BRANCH})` : PRODUCT_FREE}))`).get(now) as { t: number | null };
    return row.t ?? undefined;
  }

  createdSince(origin: TaskOrigin, since: number): number {
    return (this.#db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE (origin = ? OR proposed_by = ?) AND created_at > ?').get(origin, origin, since) as { n: number }).n;
  }
}
