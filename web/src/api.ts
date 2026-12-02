import type { PermissionMode } from '../../src/shared/permission-mode.ts';
import type { ToolPolicy } from '../../src/tools/tool-policy.ts';
import { getExplainLanguage } from './i18n/state.ts';
import { errorBodyText } from './server-text.ts';

// 会話の要約（読むだけ）。要約が無ければ summary は null
export interface ConversationSummary { summary: string | null; upto: number | null; summarizedMessages: number }
// 作業の一覧（checklist_write で書かれたもの）。項目の文はモデルが書いた文字で、画面には文字のまま出す
export type ChecklistStatus = 'pending' | 'in_progress' | 'done';
export interface ChecklistItem { text: string; status: ChecklistStatus }
// 一覧が無い会話は items が空で updatedAt が null。tainted は、外の内容を読んだあとに書かれた一覧
export interface ChecklistData { items: ChecklistItem[]; tainted: boolean; updatedAt: number | null }
export interface Conversation {
  id: string; title: string | null; created_at: number; last_message_at: number;
  // 要約があるか（全文は api.summary で読む）
  has_summary?: boolean;
  // アーカイブしているか（1 / 0）。会話を開いたときの応答にだけ付く
  archived?: number;
  // 会話で選んだモデルと考える深さ（null は自動・モデルの既定）
  model_id?: string | null; effort?: string | null;
  // 会話の権限モード（無い = ふつう）
  permission_mode?: PermissionMode;
  // 親の担当から任された子の会話か（run の id。無い・null はふつうの会話）と、任せた親の会話。子の会話は読むだけ
  parent_run_id?: string | null; source_conversation_id?: string | null;
  message_count?: number; archived_at?: number | null;
  project_id?: string | null;
  kind?: string;
  // 外の実行役に結ばれた会話か（その実行役の ID。結ばれていなければ null・無し）。結ばれると行き先は替えられない
  runtime_id?: string | null;
}
// beat 6-4: 製品の裏のコマンド（Terminal の欄）。command と出力は、サーバーが鍵らしい文字を伏せ、色のコードを消したもの
export type BackgroundState = 'running' | 'exited' | 'stopped';
export interface BackgroundItem {
  id: string; command: string; state: BackgroundState; exitCode: number | null; stoppedBy?: 'model' | 'owner' | 'system';
  startedAt: number; endedAt?: number; orphaned: boolean; tainted: boolean; spawnFailed: boolean; port: number | null;
  conversationId: string; taskId?: string;
  startedBy: { kind: 'task' | 'conversation'; id: string; title: string | null };
}
export interface BackgroundOutput extends BackgroundItem { text: string; next: number; skipped: number }
// beat 9-2b: Browser の欄が映すタブ（`/api/browser/view`）。url・title・action.target はページから来た文字
export interface BrowserView {
  tab: string; conversationId: string; runId: string; url: string; title: string; driving: boolean;
  action: { kind: 'open' | 'click' | 'type' | 'read' | 'screenshot'; target: string };
  at: number | null; seq: number; viewport: { width: number; height: number };
  profile: { kind: 'work' } | { kind: 'owner'; path: string };
  pointer: { x: number; y: number } | null;
  by: { kind: 'conversation' | 'task' | 'agent'; id: string; title: string | null };
}
export interface ProjectRemote { name: string; url: string; push_url: string | null }
export interface ProjectWaiting { proposals: number; questions: number; pending: number }
export interface Project {
  id: string; name: string; root: string;
  check_command: string | null;
  scout_mode: ScoutMode;
  remotes: ProjectRemote[];
  archived_at: number | null; created_at: number; updated_at: number;
  is_git: boolean;
  folder_missing: boolean;
  waiting: ProjectWaiting;
  running: number;
  last_activity_at: number | null;
  has_plan?: boolean;
  doc_language?: string | null;
  doc_language_pinned?: boolean;
}
export type PendingKind = 'send' | 'delete' | 'hook' | 'policy' | 'owner' | 'judge' | 'judge_failed' | 'runtime';
export type PendingStatus = 'waiting' | 'running' | 'ran' | 'failed' | 'rejected' | 'stale' | 'cancelled' | 'answered';
export interface PendingFact { path: string; exists: boolean; type?: 'file' | 'dir' | 'link' | 'other'; size?: number; mtime?: number; files?: number; newest?: number; more?: boolean }
export interface PendingAction {
  id: number; tool: string; title?: string | null; shown: string; parts?: { body: string | null; cwd: string | null; extra: string | null }; masked: number; held?: string[]; oldPreview?: true; kind: PendingKind; reason: string;
  cwd: string | null; preview: PendingPreview[]; files: PendingFact[]; effect?: { files: number; bytes: number; more?: true } | null;
  conversation_id: string; task_id: string | null; project_id: string | null;
  task_title: string | null; project_name: string | null; conversation_title?: string | null; project_archived?: boolean;
  status: PendingStatus; reject_reason: string | null; exit_code: number | null; output_preview: string | null;
  created_at: number; decided_at: number | null; ran_at: number | null;
  rule?: { shown: string; push?: true; outside?: true } | null;
  // 外の実行役からの求めのとき: reply = 「この返事が終わるまで聞かない」を出せる
  runtime?: { id: string; reply: boolean } | null;
}
export interface JudgedCounts { allowed: number; parked: Partial<Record<PendingKind, number>>; notParked: number; ruled?: Record<string, number> }
export interface ApprovalRule { id: number; project_id: string; project_name: string | null; archived: boolean; kind: 'judge' | 'send' | 'delete' | 'policy'; tool: string; shown: string; created_at: number; push?: true; outside?: true; inactive?: true }
export interface PendingCounts { waiting: number; byProject: Record<string, number>; acceptanceChanges: Record<string, number>; judgedToday: { allowed: number; parked: number } }
export type QuestionKind = 'ai' | 'stuck' | 'check_failed' | 'submit_refused' | 'guarded';
export type QuestionFix = 'queued' | 'running' | 'done' | 'failed';
export interface Question {
  id: number; project_id: string | null; task_id: string | null; kind: QuestionKind; question: string; why: string | null; options: string[]; chosen: number | null;
  blocking: boolean; acceptance_item: string | null; status: 'open' | 'answered'; answer: string | null; answer_kind: 'kept' | 'changed' | null; fix_task_id: string | null;
  created_at: number; answered_at: number | null; product: string | null; task: string | null; fix: QuestionFix | null;
}
export interface QuestionCounts { open: number; byProject: Record<string, number>; byTask: Record<string, number>; answered: number; changed: number }
export interface QuestionQuery { status: 'open' | 'answered'; projectId?: string; before?: number }
export interface QuestionAnswer { choice: number | null; text?: string }
export interface QuestionAnswered { question: Question; kind: 'kept' | 'changed'; fixTaskId: string | null; reopenedTaskId: string | null; resumedTaskId: string | null; repeated: boolean; reopenedItem: string | null }
export interface PendingQuery { status: 'waiting' | 'decided'; project?: string; before?: number; earlier?: true }
export interface PlanDoc {
  content: string | null; hash: string | null; updated_at: number | null; updated_by: 'ai' | 'owner' | 'outside' | null; tainted: boolean; writing: boolean; reviewLocked: boolean; built_hash: string | null;
  n?: number; sealed?: true; started?: number; build_task_id?: string | null; build_status?: TaskStatus | null;
}
export interface PlanEntry { n: number; title: string; current: boolean; updated_at: number | null; build_task_id: string | null; build_status: TaskStatus | null }
export type AcceptanceSource =
  | { kind: 'owner_words'; quote: string; context?: string; messageId?: number; conversationId?: string }
  | { kind: 'owner_choice'; question: string; answer: string; questionMessageId?: number; answerMessageId?: number; conversationId?: string }
  | { kind: 'ai_added'; claimed?: 'owner_words' | 'owner_choice'; reason?: 'not_found' | 'too_short' | 'not_next_reply' | 'choice_unverified' | 'scan_budget'; quote?: string; question?: string; answer?: string }
  | { kind: 'owner_edit' }
  | { kind: 'owner_pick'; researchId: string; itemId: number; label: string }
  | { kind: 'owner_answer'; questionId: number; answer: string; picked: 'option' | 'text'; was?: AcceptanceSource };
export type AcceptanceCheck = { kind: 'command'; command: string } | { kind: 'look' } | { kind: 'read' };
export interface AcceptanceItem {
  id: string; result: string; source: AcceptanceSource; check: AcceptanceCheck; state: 'open' | 'met' | 'unverified'; evidence: unknown[]; changedIn: number | null; removedIn: number | null;
}
export interface NotDoingItem { id: string; text: string; source: AcceptanceSource }
export interface Acceptance {
  version: number; language: string | null; items: AcceptanceItem[]; not_doing: NotDoingItem[]; draft: boolean; hash: string | null;
  frozen: { version: number; hash: string; plan_hash: string | null; created_at: number; source: string; build_task_id: string | null } | null;
  tainted?: boolean;
  change?: AcceptanceChange | null;
  proposed?: { version: number; items: AcceptanceItem[] } | null;
  unbuilt?: string[];
  open_build_task_id?: string | null;
}
export interface AcceptanceChangeItem { result: string; check: AcceptanceCheck }
export type OwnerOp = { op: 'add'; item: AcceptanceChangeItem } | { op: 'change'; id: string; item: AcceptanceChangeItem } | { op: 'remove'; id: string };
export type AcceptanceOp = OwnerOp & { source: AcceptanceSource };
export interface AcceptanceChange { id: string; base_version: number; ops: AcceptanceOp[]; language: string | null; conversation_id: string | null; tainted: boolean; status: string; created_at: number }
export interface AcceptanceVersion { project_id: string; version: number; hash: string; plan_hash: string | null; source: string; build_task_id: string | null; created_at: number }
export interface AcceptanceVersionDetail extends AcceptanceVersion { content: unknown }
export interface AcceptanceEdit { baseVersion: number; baseHash: string | null; ops: OwnerOp[] }
export interface UnreferencedMessage { message_id: number; conversation_id: string; text: string; created_at: number }
export interface Coverage {
  owner_words: number; owner_choice: number; owner_edit: number; owner_pick?: number; ai_added: number; by_hand: number; unreferenced: UnreferencedMessage[]; unreferenced_total: number;
}
export type ProjectNote = 'nested_inside' | 'contains_product' | 'inside_config_root' | 'config_root_read_only' | 'not_git';
export interface NewProject { root: string; name?: string; checkCommand?: string }
export interface ProjectPatch { name?: string; checkCommand?: string | null; archived?: boolean; refreshRemotes?: true; docLanguage?: string | null; scoutMode?: ScoutMode }
export interface FolderCheck { root: string; notes: ProjectNote[] }
export interface ConversationList { conversations: Conversation[]; more?: Record<string, number> }
export type ToolGate = { by: 'judge'; reason: string; same?: number } | { by: 'pending'; id: number } | { by: 'not-parked' } | { by: 'no-judge' } | { by: 'rule'; id: number; shown: string } | { by: 'runtime' } | { by: 'guard'; key: string } | { by: 'owner'; id: number; allowed: boolean; closed?: true };
export interface Message {
  id: number; role: 'user' | 'assistant' | 'tool'; text: string; runId: string | null; createdAt: number;
  toolCalls?: Array<{ id: string; name: string; input: string }>;
  toolName?: string; toolCallId?: string; isError?: boolean; gate?: ToolGate;
  attachments?: Array<{ id: string; name: string; kind: 'text' | 'pdf' | 'image' }>;
  // beat が足した一言（'continue' は返事が上限で切れたときの続きの頼み。画面に出さない）
  note?: 'pending' | 'continue' | 'task';
  generated?: true;
  // 外の実行役（Claude Code・Codex）が自分で動かした道具の行（beat は動かしていない）と、そのうち子の担当の道具の行
  runtime?: true; nested?: true;
}
// 会話で選ぶモデルと考える深さ。渡さなかった方は変えない。null は自動・モデルの既定に戻す
export interface ModelChoice { modelId?: string | null; effort?: string | null; permissionMode?: PermissionMode }
// 実行中に送って、まだ履歴に入っていない発言（今の実行の次の区切りで入る）
export interface PendingMessage { id: string; text: string; attachments: Array<{ id: string; name: string; kind: 'text' | 'pdf' | 'image' }>; interrupt: boolean; createdAt: number }
export interface UploadView { id: string; name: string; mime: string; kind: 'text' | 'pdf' | 'image'; size: number; chars: number | null; pages: number | null }
export interface PendingPreview { path: string; text: string; truncated: boolean; chars?: number }
// 会話を次に送るときのコンテキストの使用量。tokens は古い発言を削る前の見積もり、available は削り始める境目、capacity はモデル全体、ratio は tokens / available（1 を超えうる）
export interface ContextUsage { modelId: string; tokens: number; available: number; capacity: number; ratio: number }
export interface ContextDetail { reason: string; measured?: number; required?: number; hint?: string }

export interface Probe {
  modelId: string; status: string; server: string; declared?: number; measured?: number; modelMax?: number; effective?: number; maxOutput?: number;
  required: number; message: string; messageCode?: string; messageParams?: Record<string, string | number>; hint?: string; capabilities?: string[]; checkedAt: number;
}
export interface ModelView {
  id: string; label: string; provider: string; model: string; providerKind?: string;
  // 外の実行役を指すモデルのとき、その実行役の ID（提供元のモデルは null）
  runtime?: string | null;
  contextLength?: number; maxOutputTokens?: number; inChat: boolean; probe: Probe | null;
  // サーバーが決めた、いま使っている値（書いた値か自動の値）。長さが分からなければ null
  limits: { context: number | null; maxOutput: number | null; required: number | null };
  // そのモデルで選べる考える深さ（無ければ選ばせない）
  efforts?: string[];
}
// 外の実行役（Claude Code・Codex）の 1 行。確かめは持ち主が押したときだけ起こす（check が null = まだ確かめていない）
export type RuntimeIssueCode = 'too_old' | 'sandbox_not_ready' | 'world_writable' | 'writable_scan_failed' | 'tools_unreviewed';
export interface RuntimeIssue { code: RuntimeIssueCode; detail?: string }
export interface RuntimeView {
  id: string; kind: 'claude-code' | 'codex';
  configured: boolean; enabled: boolean;
  permission: string; permissions: string[];
  check: null | {
    checkedAt: number; installed: boolean; version: string | null; verified: boolean;
    auth: 'ok' | 'login_required' | 'unknown'; login: 'subscription' | 'other' | null;
    issues: RuntimeIssue[]; stop: RuntimeIssue | null; usable: boolean;
  };
  models: Array<{ id: string; label: string; efforts: string[] }> | null;
}
export interface SettingsView {
  config: Record<string, any>;
  apiKeys: Record<string, boolean>;
  configError: { message: string; problems: string[]; issues?: Array<{ path: string; message: string; code?: string; params?: Record<string, unknown> }> } | null;
  restartRequired: boolean;
  configPath: string;
}
export interface RunRow {
  // parent_run_id は、親の担当から任された子の run のときだけ入る（右パネルで字下げして見せる）
  parent_run_id?: string | null;
  id: string; kind: string; conversation_id: string | null; model_id: string | null; attempts: number;
  started_at: number; duration_ms: number | null; ok: number | null; error_kind: string | null; error_message: string | null;
  input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; est_prompt_tokens: number | null; flags: string[];
  project_id?: string | null;
  fix_branch?: string | null;
  pane_task_id?: string | null; pane_home?: string | null;
}

// 道具の一覧（GET /api/tools）。policy は設定の tools.policies、configurable が false の道具（タスクの進め方に必要なもの）は方針を変えられない
export interface ToolInfo {
  name: string; effect: 'read' | 'write' | 'exec' | 'network' | 'meta'; allowedIn: Array<'chat' | 'task' | 'review' | 'agent'>; policy: ToolPolicy; configurable: boolean;
  // 外の MCP サーバーの道具のときだけ。asks は、申告から「確認を求める」理由（聞かないときは無い）
  mcp?: { server: string }; asks?: 'sends' | 'removes' | 'write'; askIsBlock?: true;
}

// POST /api/server/apply の応答。url があるときは、ポートが変わったので、画面はそこへ移る
export interface ServerApplyResult { applied: { listen: boolean; auth: boolean }; server: { host: string; port: number }; url: string | null; restartRequired: boolean }

export interface ToolCallRow {
  id: string; run_id: string; conversation_id: string | null; tool: string; input: string;
  decision: 'allow' | 'ask' | 'deny'; decided_by: string; approval_id: string | null; ok: number | null;
  duration_ms: number | null; output_preview: string | null; full_ref: string | null; created_at: number;
  // 自動承認が許した呼び出しで、判定役の短い理由（ほかは null）
  autoReason: string | null;
  project_id?: string | null;
  pane_task_id?: string | null; pane_home?: string | null;
}

export type Book = 'user' | 'notes';
export interface MemoryItem { id: number; book: Book; content: string; origin: string; source_conversation_id: string | null; source_message_id: number | null; created_at: number; updated_at: number }
export interface MemoryEvent { id: number; memory_id: number; action: string; before: string | null; after: string | null; actor: string; reason: string | null; undone_at: number | null; created_at: number }
export interface BookView { used: number; items: MemoryItem[] }
export interface MemoryContext { tokens: number; budget: number | null; omitted: number }
// 製品の記憶のファイル（beat 10-3 の口 src/web/routes-memory.ts）
export type MemoryActor = 'beat' | 'review' | 'owner';
export interface MemoryNote { name: string; title: string; mtime: number; hash: string; tainted: boolean; updatedBy: MemoryActor | null }
export interface MemoryNoteFile { note: MemoryNote; text: string }
export interface MemoryFileEvent { id: number; action: 'create' | 'update' | 'forget' | 'restore' | 'outside' | 'reviewed'; actor: MemoryActor; summary: string | null; tainted: boolean; before: string | null; after: string | null; created_at: number }
export interface HistoryHit { conversationId: string; title: string | null; messageId: number; role: string; createdAt: number; snippet: string; projectId?: string | null }

export type TaskStatus = 'inbox' | 'ready' | 'running' | 'waiting' | 'scheduled' | 'done' | 'failed' | 'cancelled';
export interface Task {
  id: string; title: string; body: string; next_action: string | null; done_criteria: string | null;
  status: TaskStatus; origin: 'user' | 'self' | 'curiosity' | 'schedule'; priority: number;
  cron: string | null; cron_text: string | null; run_at: number | null; parent_id: string | null; waiting_text: string | null;
  conversation_id: string | null; result_summary: string | null; attempts: number; max_attempts: number;
  created_at: number; updated_at: number; completed_at: number | null;
  cancelled_from?: TaskStatus | null;
  reject_reason?: string | null;
  worktree?: { id: string; branch: string; base: string; state: string; files: number | null; added: number | null; removed: number | null; note: string | null; held?: { path: string; files: number } | null } | null;
  timezone?: string | null;
  project_id?: string | null;
  acceptance_items?: string | null;
  waiting_kind?: 'question' | 'approval' | null;
  check_state?: 'awaiting' | 'checked' | null;
  created_in_conversation?: string | null;
  spawned_by?: string | null;
  items?: TaskItems;
  proposal?: Proposal | null;
  prefix?: PreFix | null;
}
export interface Proposal { kind: 'feature' | 'bug'; why: string; area: string[]; size: 'S' | 'M' | 'L'; goal: string | null; evidence: string | null; ledger: string | null }
export interface PreFix { branch: string; base: string; checks: 'passed'; files: number; added: number; removed: number; diff: string[] }
export type ScoutMode = 'off' | 'research' | 'fix';
export type ResearchItemKind = 'similar' | 'feature' | 'choice' | 'library';
export interface ResearchItem {
  id: number; kind: ResearchItemKind; name: string; detail: string | null; url: string | null; license: string | null; updated: string | null; language: string | null;
  products: number[]; options: string[] | null; by: 'code' | 'model' | null; defaultChecked: boolean; defaultReason: 'owner_said' | 'standard' | null; recommended: number | null; decision: string | null; reason: string | null;
}
export type ResearchStatus = 'running' | 'done' | 'failed' | 'cancelled' | 'skipped' | 'confirmed';
export interface ResearchRecord {
  id: string; phase: 'products' | 'libraries'; mode: 'batch' | 'one_by_one'; status: ResearchStatus; partial: boolean; auto: boolean; stopReason: string | null;
  createdAt: number; finishedAt: number | null; confirmedAt: number | null; shownHash: string; items: ResearchItem[];
}
export type ResearchLanguageName = 'TypeScript / JavaScript' | 'Python' | 'Go' | 'Rust' | 'C#' | 'Java / Kotlin' | 'C / C++' | 'Swift' | 'Dart' | 'PHP' | 'Ruby';
export interface ResearchLimitsView { candidates: number; searches: number; fetches: number; minutes: number }
export interface ResearchSettingsView { when: 'new' | 'button' | 'off'; mode: 'auto' | 'one_by_one' | 'batch'; limits: ResearchLimitsView; askLanguage: boolean; preferLanguages: ResearchLanguageName[]; avoidLanguages: ResearchLanguageName[] }
export interface ResearchView { settings: ResearchSettingsView; products: ResearchRecord | null; libraries: ResearchRecord | null; suggestedCheck: string | null }
export interface ResearchPick { id: number; decision: string | number; reason?: string; setup?: boolean }
export interface ScoutState { state: 'off' | 'idle' | 'thinking' | 'asleep' | 'resting'; examined: number; area: string | null; lastChangeAt: number | null; note: string | null }
export interface ChatBuild {
  id: string; status: TaskStatus; waiting_kind: 'question' | 'approval' | null; check_state: 'awaiting' | 'checked' | null; project_id: string | null;
  created_at: number; updated_at: number; checklist: { items: ChecklistItem[]; tainted: boolean };
  conversation_id: string | null; summary: string | null; summary_tainted: boolean;
}
export interface TaskItems { owned: number; met: number; remaining: string[] }
export interface DeviationRow { item: string | null; what: string; why: string; task: string | null; date: string | null; by: 'task' | 'owner'; external: boolean }
export interface CheckFileChange { path: string; change: 'added' | 'modified' | 'deleted'; scripts?: string[] }
export type DiffFlags =
  | { checked: false; reason: 'no_git' | 'git_unusable' | 'failed' | 'folder_missing' }
  | { checked: true; since: 'build' | 'head'; testsDeleted: string[]; testsDeletedMore: number; checkChanged: CheckFileChange[]; checkChangedMore: number };
export interface BranchCommits {
  branch: string; base: string; tip: string; commits: Array<{ sha: string; subject: string }>; more: number;
  headCommits: Array<{ sha: string; subject: string }>; headMore: number;
  path: string | null; files: Array<{ path: string; kind: 'changed' | 'untracked' | 'ignored' }>; filesTotal: number; print: string;
}
export interface SessionCheck { conversation_id: string; changed_at: number; checked_at: number | null }
export interface Deviations { deviations: { rows: DeviationRow[]; unreadable: number; unusable: boolean }; flags: DiffFlags }
export interface FinishedCursor { beforeT: number; beforeId: string }
export interface TaskLastRun { id: string; status: TaskStatus; summary: string | null; at: number }
export type RepeatingTask = Task & { last_run: TaskLastRun | null };
export interface ScheduleSlot { taskId: string; runTaskId: string | null; title: string; start: number; length: number; state: 'past' | 'live' | 'planned'; projectId?: string | null }
export interface ScheduleView { from: number; to: number; slots: ScheduleSlot[]; templates: Array<{ taskId: string; title: string; cron_text: string; truncated: boolean; projectId?: string | null }>; ranTruncated: boolean }
export interface TaskEvent { id: number; kind: string; actor: string; content: string | null; run_id: string | null; created_at: number }
export interface WorkerRun { kind: 'task' | 'review' | 'scout'; reviewKind?: 'memory' | 'skill'; taskId: string | null; runId: string; title: string }
export type WaitReason = { kind: 'owner' } | { kind: 'off' } | { kind: 'paused' } | { kind: 'chat' } | { kind: 'budget'; at: number }
  | { kind: 'children'; ids: string[]; title: string; at: number | null }
  | { kind: 'product'; by: string; title: string; pending: number[]; hold?: 'build' | 'changes'; at?: number; question?: true; copy?: 'off' | 'runtime' | 'ran_main' | 'not_git' | 'cap' } | { kind: 'slots' } | { kind: 'no_provider' };
// task-pane P-1: GET /api/conversations/:id/tasks の 1 行（src/tasks/glance.ts の TaskGlance）
export interface ConversationTask {
  id: string; title: string; status: TaskStatus; waiting_kind: 'question' | 'approval' | null; check_state: 'awaiting' | 'checked' | null;
  progress: { kind: 'items' | 'checklist'; done: number; total: number } | null; next_action: string | null; result_line: string | null;
  created_at: number; updated_at: number; conversation_id: string | null; in_chat: boolean; tainted: boolean; wait?: WaitReason;
}
export interface WorkerStatus {
  enabled: boolean; paused: boolean;
  running: WorkerRun | null; runningAll: WorkerRun[]; nextWakeAt: number | null; runsLastHour: number; maxRunsPerHour: number;
  judgeOff?: boolean;
  // 提供元のモデルが 1 つも無い（実行役のモデルだけ・何も無い）。無いと、Build・定期の仕事・考える役・調べもの・裏の作業は動かない
  noProvider?: boolean;
  waiting?: Record<string, WaitReason>;
  // 開いた Pending の番号ごとに、それのせいで待っているタスク
  blocking?: Record<string, PendingBlock[]>;
}
export interface PendingBlock { id: string; title: string; build: boolean }
export interface NotificationItem { id: number; kind: string; title: string; body: string | null; link: string | null; read_at: number | null; created_at: number; project_id?: string | null; action?: string | null }
export type Motion = 'auto' | 'none' | 'float' | 'sway' | 'pulse';
export interface Profile { name: string; shape: string; color: string; motion: Motion; shapes: string[]; motions: Motion[] }
export interface NewTask {
  title: string; body?: string; priority?: number; when?: string;
  repeat?: { freq: string; values: Record<string, string> };
  projectId?: string;
}

export interface SkillSummary { name: string; description: string; uses: number; lastUsedAt: number | null; updatedAt: number; registered: boolean }
export interface SkillDraft {
  id: number; name: string; description: string; body: string; reason: string | null; change_summary?: string | null; status: string; created_at: number;
  current: { description: string; body: string } | null;
  from_title?: string | null;
  outside?: 0 | 1;
}
export interface SkillVersion { id: string; at: number; who: 'you' | 'beat' | 'beat-auto' | 'outside'; lines: number; description: string; body: string }
export interface CuriosityItem {
  id: number; topic: string; why: string | null; status: 'open' | 'researching' | 'done' | 'dropped'; result: string | null;
  task_id: string | null; source: 'beat' | 'user' | 'file'; created_at: number; updated_at: number;
}
export interface ReviewJob {
  id: number; kind?: 'memory' | 'skill'; trigger: string; triggerLabel: string; status: 'pending' | 'running' | 'done' | 'failed'; note: string | null;
  conversation_id: string | null; task_id: string | null; run_id: string | null; created_at: number; finished_at: number | null;
  changes: Array<MemoryEvent | MemoryFileChange>;
  project_id?: string | null;
}
// 振り返りが変えた製品の記憶のファイル（memory_file_events）。after はファイルの場所（memory/<name>.md）
export interface MemoryFileChange { id: string; source: 'file'; project_id: string; name: string; action: string; actor: string; summary: string | null; tainted: number; before: null; after: string; undone_at: null; created_at: number }

export interface TemplatesView { rules: string; files: Array<{ name: string; content: string }> }
export interface OnboardingView { done: boolean; steps: { user: boolean; identity: boolean; persona: boolean; model: boolean } }
export interface PersonaWrite { userName?: string; callMe?: string; botName?: string; style?: 'calm' | 'friendly' | 'direct' | 'none'; styleNote?: string }
export interface PersonaView { soul: string; user: string; tokens: { soul: number; user: number }; budget: number | null; max: number }
// API キーの状態（GET /api/providers/:id/key）。鍵そのものは返らない
// source: 'os' は、鍵が .env ではなく OS の環境変数にある（ここからは消せない。末尾 4 文字も無い）
export interface ProviderKeyState { set: boolean; last4?: string | null; source?: 'os' }
// 外への通知（webhook）の送り先。URL・token の値は返らない（入っているかだけ）
export type NotifyKind = 'task_done' | 'task_waiting' | 'task_failed' | 'approval_needed' | 'question_new' | 'health_alert' | 'info';
export interface NotifyChannelView {
  id: string; kind: 'webhook'; enabled: boolean; kinds: NotifyKind[]; includeBody: boolean;
  urlEnv: string; tokenEnv: string | null; urlSet: boolean; tokenSet: boolean;
  lastOkAt: number | null; lastFailAt: number | null; reason: string | null; fails: number;
}
export interface NotifyLimits { maxChannels: number; maxSendsPerHour: number; timeoutMs: number; retries: number; failsBeforeAlert: number }
export interface NotifyView { channels: NotifyChannelView[]; limits: NotifyLimits; publicBaseUrl: string }
export interface NotifySecretState { set: boolean; source?: 'os' }
export type NotifyTestResult = { ok: true } | { ok: false; reason: string };
// ブラウザの状態（GET /api/browser/status）。道具の有効・無効は設定の側で見る
export interface BrowserStatusView { enabled: boolean; running: boolean; loginOpen: boolean; tabs: number; pausedMinutes: number; canShowWindow: boolean }
// 外の MCP サーバー（GET /api/mcp）。秘密の値は返らない（入っているかだけ）
export type McpServerState = 'connecting' | 'ready' | 'failed' | 'off';
export type McpToolState = 'registered' | 'off' | 'changed' | 'missing' | 'schema_invalid' | 'unlisted';
export type McpEffect = 'read' | 'write' | 'network';
export interface McpToolView { name: string; registered: string; state: McpToolState; reason?: string; description: string }
export interface McpSecretView { kind: 'env' | 'header'; name: string; set: boolean; source?: 'os' }
export interface McpServerView {
  id: string; transport: 'stdio' | 'http'; enabled: boolean; target: string; state: McpServerState;
  reason?: string; detail?: string; stderr: string; tools: McpToolView[]; secrets: McpSecretView[];
}
export interface McpLimits { maxServers: number; maxToolsPerServer: number; callTimeoutMs: number; connectTimeoutMs: number; restartsPerHour: number; resultMaxChars: number }
export interface McpView { servers: McpServerView[]; limits: McpLimits }
export interface McpShapeView { description: string; schema: string; destructive: boolean; openWorld: boolean; stripped: number }
export interface McpDiffView { before?: McpShapeView; after: McpShapeView }
export interface McpAddInput {
  id: string; transport: 'stdio' | 'http'; command?: string[]; cwd?: string; url?: string;
  secrets?: { env?: Record<string, string>; headers?: Record<string, string> };
}
export interface McpToolPatch { enabled?: boolean; effect?: McpEffect | null; sends?: boolean | null; removes?: boolean | null }
export interface EnvReloadView { loaded: boolean; apiKeys: Record<string, boolean>; notApplied: string[] }
export interface GrowthCategory { category: string; asked: number; answered: number; kept: number; keptRate: number | null; noAssumption: number }
export interface GrowthSkill { name: string; uses: number; taskUses: number; chatUses: number; tasks: number; done: number; failed: number; cancelled: number; unfinished: number }
export interface GrowthBucket {
  month: string; projectId: string | null; tasks: number;
  questions: { asked: number; perTask: number | null; answered: number; kept: number; keptRate: number | null; noAssumption: number; byCategory: GrowthCategory[] };
  judgeAsked: number; pending: number;
  checks: { decisions: number; notEnough: number; notEnoughShare: number | null };
  skills: GrowthSkill[];
}
export interface GrowthStats { month: string | null; projectId?: string | null; skillsCountedSince: number | null; buckets: GrowthBucket[] }

export class ApiError extends Error {
  readonly status: number;
  readonly body: any;
  constructor(status: number, body: any) {
    // コード（code / errorCode）が辞書にあれば画面の言語で、無ければサーバーの文のまま
    super(errorBodyText(body, getExplainLanguage()) ?? (typeof body?.errorMessage === 'string' ? body.errorMessage : typeof body?.message === 'string' ? body.message : `HTTP ${status}`));
    this.status = status;
    this.body = body;
  }
}

export const unreachable = (error: unknown): boolean => error instanceof TypeError;

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
  });
  const body = await res.json().catch((error: unknown) => { if (init.signal?.aborted) throw error; return {}; });
  if (!res.ok) throw new ApiError(res.status, body);
  return body as T;
}

const inProject = (project: string | undefined, lead: '?' | '&'): string => (project ? `${lead}project=${encodeURIComponent(project)}` : '');

export const api = {
  conversations: () => call<ConversationList>('/api/conversations'),
  conversationsOf: (project: string, limit = 200) => call<ConversationList>(`/api/conversations?project=${encodeURIComponent(project)}&limit=${limit}`),
  projects: (archived = false) => call<{ projects: Project[] }>(`/api/projects${archived ? '?archived=1' : ''}`),
  createProject: (input: NewProject) => call<{ project: Project; notes: ProjectNote[] }>('/api/projects', { method: 'POST', body: JSON.stringify(input) }),
  patchProject: (id: string, patch: ProjectPatch) => call<{ project: Project }>(`/api/projects/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  scout: (id: string) => call<ScoutState>(`/api/projects/${encodeURIComponent(id)}/scout`),
  research: (id: string) => call<ResearchView>(`/api/projects/${encodeURIComponent(id)}/research`),
  startResearch: (id: string, conversationId: string) => call<{ research: ResearchRecord }>(`/api/projects/${encodeURIComponent(id)}/research`, { method: 'POST', body: JSON.stringify({ conversationId }) }),
  skipResearch: (researchId: string) => call<{ research: ResearchRecord }>(`/api/research/${encodeURIComponent(researchId)}/skip`, { method: 'POST', body: '{}' }),
  confirmResearch: (researchId: string, shownHash: string, picks: ResearchPick[]) =>
    call<{ research: ResearchRecord; replied: boolean; setupTask: string | null; libraries: ResearchRecord | null }>(`/api/research/${encodeURIComponent(researchId)}/confirm`, { method: 'POST', body: JSON.stringify({ shownHash, picks }) }),
  scoutRun: (id: string) => call<unknown>(`/api/projects/${encodeURIComponent(id)}/scout/run`, { method: 'POST', body: '{}' }),
  plan: (id: string, conversationId: string) => call<{ plan: PlanDoc }>(`/api/projects/${encodeURIComponent(id)}/plan?conversationId=${encodeURIComponent(conversationId)}`),
  planAt: (id: string, conversationId: string, n: number) => call<{ plan: PlanDoc }>(`/api/projects/${encodeURIComponent(id)}/plan?conversationId=${encodeURIComponent(conversationId)}&n=${n}`),
  plans: (id: string, conversationId: string) => call<{ plans: PlanEntry[] }>(`/api/projects/${encodeURIComponent(id)}/plans?conversationId=${encodeURIComponent(conversationId)}`),
  acceptance: (id: string, conversationId?: string, unreferencedBefore?: number) => {
    const query = new URLSearchParams({ ...(conversationId === undefined ? {} : { conversationId }), ...(unreferencedBefore === undefined ? {} : { unreferencedBefore: String(unreferencedBefore) }) }).toString();
    return call<{ acceptance: Acceptance; coverage?: Coverage }>(`/api/projects/${encodeURIComponent(id)}/acceptance${query ? `?${query}` : ''}`);
  },
  deviations: (id: string) => call<Deviations>(`/api/projects/${encodeURIComponent(id)}/deviations`),
  deviationRows: (id: string) => call<Pick<Deviations, 'deviations'>>(`/api/projects/${encodeURIComponent(id)}/deviations?rows=1`),
  acceptanceVersions: (id: string) => call<{ versions: AcceptanceVersion[] }>(`/api/projects/${encodeURIComponent(id)}/acceptance/versions`),
  acceptanceVersion: (id: string, version: number) => call<{ version: AcceptanceVersionDetail }>(`/api/projects/${encodeURIComponent(id)}/acceptance/versions/${version}`),
  decideChange: (id: string, changeId: string, decision: 'approve' | 'reject') =>
    call<{ acceptance: Acceptance }>(`/api/projects/${encodeURIComponent(id)}/acceptance/changes/${encodeURIComponent(changeId)}/${decision}`, { method: 'POST', body: '{}' }),
  editAcceptance: (id: string, edit: AcceptanceEdit, conversationId?: string) =>
    call<{ acceptance: Acceptance }>(`/api/projects/${encodeURIComponent(id)}/acceptance/edit`, { method: 'POST', body: JSON.stringify(conversationId ? { ...edit, conversationId } : edit) }),
  build: (id: string, hashes: { planHash: string; acceptanceHash: string | null }, conversationId: string, changeId?: string) =>
    call<{ task: Task; version: number }>(`/api/projects/${encodeURIComponent(id)}/build`, { method: 'POST', body: JSON.stringify({ ...hashes, conversationId, ...(changeId ? { changeId } : {}) }) }),
  planReviewed: (id: string, conversationId: string, baseHash: string) => call<{ plan: PlanDoc }>(`/api/projects/${encodeURIComponent(id)}/plan/reviewed`, { method: 'POST', body: JSON.stringify({ baseHash, conversationId }) }),
  savePlan: (id: string, conversationId: string, content: string, baseHash: string | null) => call<{ plan: PlanDoc }>(`/api/projects/${encodeURIComponent(id)}/plan`, { method: 'PUT', body: JSON.stringify({ content, baseHash, conversationId }) }),
  checkFolder: (path: string) => call<FolderCheck>('/api/folders/check', { method: 'POST', body: JSON.stringify({ path }) }),
  folderPickAvailable: () => call<{ available: boolean }>('/api/folders/pick'),
  pickFolder: (path?: string, signal?: AbortSignal) => call<{ path: string } | { cancelled: true }>('/api/folders/pick', { method: 'POST', body: JSON.stringify(path === undefined ? {} : { path }), ...(signal ? { signal } : {}) }),
  archivedConversations: (query = '') => call<{ conversations: Conversation[] }>(`/api/conversations?archived=1${query.trim() ? `&q=${encodeURIComponent(query.trim())}` : ''}`),
  renameConversation: (id: string, title: string) => call(`/api/conversations/${id}`, { method: 'PATCH', body: JSON.stringify({ title }) }),
  archiveConversation: (id: string) => call(`/api/conversations/${id}`, { method: 'PATCH', body: JSON.stringify({ archived: true }) }),
  unarchiveConversation: (id: string) => call(`/api/conversations/${id}`, { method: 'PATCH', body: JSON.stringify({ archived: false }) }),
  messages: (id: string) => call<{ conversation: Conversation; messages: Message[]; pending: PendingMessage[]; builds?: ChatBuild[]; activeRun: { runId: string; draft: string } | null }>(`/api/conversations/${id}/messages`),
  cancelPending: (id: string, pendingId: string) => call<{ cancelled: true }>(`/api/conversations/${encodeURIComponent(id)}/pending/${encodeURIComponent(pendingId)}`, { method: 'DELETE' }),
  deleteConversation: (id: string) => call<{ deleted: true }>(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  summary: (id: string) => call<ConversationSummary>(`/api/conversations/${encodeURIComponent(id)}/summary`),
  checklist: (id: string) => call<ChecklistData>(`/api/conversations/${encodeURIComponent(id)}/checklist`),
  conversationTasks: (id: string) => call<{ tasks: ConversationTask[] }>(`/api/conversations/${encodeURIComponent(id)}/tasks`),
  contextUsage: (id: string, modelId?: string) => call<ContextUsage>(`/api/conversations/${encodeURIComponent(id)}/context${modelId ? `?modelId=${encodeURIComponent(modelId)}` : ''}`),
  pending: (query: PendingQuery) =>
    call<{ items: PendingAction[] }>(`/api/pending?status=${query.status}${inProject(query.project, '&')}${query.before === undefined ? '' : `&before=${query.before}`}${query.earlier ? '&earlier=1' : ''}`),
  pendingCounts: () => call<PendingCounts>('/api/pending/counts'),
  approvePending: (id: number, remember = false, reply = false) => call<{ item?: PendingAction }>(`/api/pending/${id}/approve`, { method: 'POST', body: remember ? '{"remember":true}' : reply ? '{"reply":true}' : '{}' }),
  approvalRules: () => call<{ items: ApprovalRule[] }>('/api/approval-rules'),
  removeApprovalRule: (id: number) => call<{ removed: number }>(`/api/approval-rules/${id}`, { method: 'DELETE' }),
  rejectPending: (id: number, reason: string) => call<{ item?: PendingAction }>(`/api/pending/${id}/reject`, { method: 'POST', body: JSON.stringify(reason ? { reason } : {}) }),
  questions: (query: QuestionQuery) =>
    call<{ items: Question[] }>(`/api/questions?status=${query.status}${query.projectId ? `&projectId=${encodeURIComponent(query.projectId)}` : ''}${query.before === undefined ? '' : `&before=${query.before}`}`),
  questionCounts: () => call<QuestionCounts>('/api/questions/counts'),
  growthStats: (project: string, month: string) => call<GrowthStats>(`/api/growth/stats?project=${encodeURIComponent(project)}&month=${encodeURIComponent(month)}`),
  answerQuestion: (id: number, answer: QuestionAnswer) => call<QuestionAnswered>(`/api/questions/${id}/answer`, { method: 'POST', body: JSON.stringify(answer) }),
  // 実行中に送ると待たされる（queued）。interrupt なら、今の実行を止めて、この発言から始める
  send: (id: string, text: string, attachments: string[] = [], choice: ModelChoice = {}, options: { interrupt?: boolean; projectId?: string; generated?: boolean } = {}) =>
    call<{ runId: string; queued?: boolean; pendingId?: string; effortReset?: boolean }>(`/api/conversations/${id}/messages`, { method: 'POST', body: JSON.stringify({ text, ...(attachments.length ? { attachments } : {}), ...choice, ...(options.interrupt ? { interrupt: true } : {}), ...(options.projectId ? { projectId: options.projectId } : {}), ...(options.generated ? { generated: true } : {}) }) }),
  chooseMode: (id: string, permissionMode: PermissionMode) => call<{ conversation: Conversation }>(`/api/conversations/${id}`, { method: 'PATCH', body: JSON.stringify({ permissionMode }) }),
  chooseModel: (id: string, choice: ModelChoice) => call<{ conversation: Conversation; effortReset?: boolean }>(`/api/conversations/${id}`, { method: 'PATCH', body: JSON.stringify(choice) }),
  upload: async (file: File) => {
    const res = await fetch(`/api/uploads?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file, headers: { 'Content-Type': file.type || 'application/octet-stream' } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, body);
    return (body as { upload: UploadView }).upload;
  },
  retry: (id: string) => call<{ runId: string }>(`/api/conversations/${id}/retry`, { method: 'POST', body: '{}' }),
  background: (projectId: string) => call<{ items: BackgroundItem[] }>(`/api/background?projectId=${encodeURIComponent(projectId)}`),
  backgroundOutput: (id: string, projectId: string, from?: number) =>
    call<BackgroundOutput>(`/api/background/${encodeURIComponent(id)}/output?projectId=${encodeURIComponent(projectId)}${from === undefined ? '' : `&from=${from}`}`),
  stopBackground: (id: string, projectId: string) => call<{ item: BackgroundItem }>(`/api/background/${encodeURIComponent(id)}/stop`, { method: 'POST', body: JSON.stringify({ projectId }) }),
  stop: (runId: string) => call<{ stopped: boolean }>(`/api/runs/${runId}/stop`, { method: 'POST', body: '{}' }),
  browserView: (productId: string) => call<{ view: BrowserView | null }>(`/api/browser/view?product=${encodeURIComponent(productId)}`),
  browserFrame: async (productId: string, tab: string): Promise<{ blob: Blob; seq: number }> => {
    const res = await fetch(`/api/browser/frame?product=${encodeURIComponent(productId)}&tab=${encodeURIComponent(tab)}`);
    if (!res.ok) throw new ApiError(res.status, {});
    return { blob: await res.blob(), seq: Number(res.headers.get('X-Frame-Seq') ?? 0) };
  },
  runs: (limit = 200, project?: string) => call<{ runs: RunRow[]; total: number; judged: JudgedCounts; judgeOff?: boolean }>(`/api/runs?limit=${limit}${inProject(project, '&')}`),
  toolCalls: (project?: string) => call<{ toolCalls: ToolCallRow[]; total: number }>(`/api/tool-calls?limit=200${inProject(project, '&')}`),
  settings: (signal?: AbortSignal) => call<SettingsView>('/api/settings', { signal: signal ?? null }),
  applyServer: (force = false) => call<ServerApplyResult>('/api/server/apply', { method: 'POST', body: JSON.stringify(force ? { force: true } : {}) }),
  saveSettings: (config: unknown, signal?: AbortSignal) => call<SettingsView & { models: ModelView[] }>('/api/settings', { method: 'PUT', body: JSON.stringify({ config }), signal: signal ?? null }),
  models: () => call<{ models: ModelView[]; chatOrder: string[] }>('/api/models'),
  probe: () => call<{ models: ModelView[] }>('/api/models/probe', { method: 'POST', body: '{}' }),
  runtimes: () => call<{ runtimes: RuntimeView[] }>('/api/runtimes'),
  checkRuntime: (id: string) => call<RuntimeView>(`/api/runtimes/${encodeURIComponent(id)}/check`, { method: 'POST', body: '{}' }),
  loadRuntimeModels: (id: string) => call<RuntimeView>(`/api/runtimes/${encodeURIComponent(id)}/models`, { method: 'POST', body: '{}' }),
  memories: () => call<{ books: Record<Book, BookView>; context: MemoryContext | null }>('/api/memories'),
  addMemory: (book: Book, content: string) => call<{ memory: MemoryItem; eventId: number }>('/api/memories', { method: 'POST', body: JSON.stringify({ book, content }) }),
  editMemory: (id: number, content: string) => call<{ memory: MemoryItem; eventId: number }>(`/api/memories/${id}`, { method: 'PATCH', body: JSON.stringify({ content }) }),
  forgetMemory: (id: number) => call<{ memory: MemoryItem; eventId: number }>(`/api/memories/${id}`, { method: 'DELETE' }),
  memoryEvents: (id: number) => call<{ events: MemoryEvent[] }>(`/api/memories/${id}/events`),
  recentMemoryEvents: () => call<{ events: MemoryEvent[] }>('/api/memory-events'),
  undoMemory: (eventId: number) => call(`/api/memory-events/${eventId}/undo`, { method: 'POST', body: '{}' }),
  memoryNotes: (projectId: string) => call<{ notes: MemoryNote[]; archived: boolean }>(`/api/projects/${encodeURIComponent(projectId)}/memory`),
  memoryNote: (projectId: string, name: string) => call<MemoryNoteFile>(`/api/projects/${encodeURIComponent(projectId)}/memory/${encodeURIComponent(name)}`),
  memoryNoteHistory: (projectId: string, name: string) => call<{ events: MemoryFileEvent[] }>(`/api/projects/${encodeURIComponent(projectId)}/memory/${encodeURIComponent(name)}/history`),
  addMemoryNote: (projectId: string, input: { title: string; content: string }) =>
    call<MemoryNoteFile>(`/api/projects/${encodeURIComponent(projectId)}/memory`, { method: 'POST', body: JSON.stringify(input) }),
  editMemoryNote: (projectId: string, name: string, input: { title: string; content: string; baseHash: string }) =>
    call<MemoryNoteFile>(`/api/projects/${encodeURIComponent(projectId)}/memory/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify(input) }),
  forgetMemoryNote: (projectId: string, name: string, baseHash: string) =>
    call<{ ok: true }>(`/api/projects/${encodeURIComponent(projectId)}/memory/${encodeURIComponent(name)}?baseHash=${encodeURIComponent(baseHash)}`, { method: 'DELETE' }),
  restoreMemoryNote: (projectId: string, name: string, eventId: number, baseHash: string | null) =>
    call<MemoryNoteFile>(`/api/projects/${encodeURIComponent(projectId)}/memory/${encodeURIComponent(name)}/restore`, { method: 'POST', body: JSON.stringify({ eventId, baseHash }) }),
  reviewedMemoryNote: (projectId: string, name: string, baseHash: string) =>
    call<MemoryNoteFile>(`/api/projects/${encodeURIComponent(projectId)}/memory/${encodeURIComponent(name)}/reviewed`, { method: 'POST', body: JSON.stringify({ baseHash }) }),
  tasks: (project?: string) => call<{ active: Task[]; finished: Task[]; awaiting?: Task[]; finishedTotal?: number; repeating?: RepeatingTask[] }>(`/api/tasks${inProject(project, '?')}`),
  schedule: (from: number, to: number) => call<ScheduleView>(`/api/schedule?from=${from}&to=${to}`),
  deleteTask: (id: string) => call<{ deleted: { id: string; events: number; keptRuns: number } }>(`/api/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  finishedTasks: (before: FinishedCursor | null, limit = 20, project?: string) =>
    call<{ tasks: Task[]; next: FinishedCursor | null; total: number }>(`/api/tasks/finished?limit=${limit}${before ? `&beforeT=${before.beforeT}&beforeId=${encodeURIComponent(before.beforeId)}` : ''}${inProject(project, '&')}`),
  unapproveTask: (id: string) => call<{ task: Task }>(`/api/tasks/${id}/unapprove`, { method: 'POST', body: '{}' }),
  cancelTask: (id: string, reason = '') => call<{ task: Task }>(`/api/tasks/${id}/cancel`, { method: 'POST', body: JSON.stringify(reason.trim() ? { reason: reason.trim() } : {}) }),
  task: (id: string) => call<{ task: Task; events: TaskEvent[]; runs: Task[] }>(`/api/tasks/${id}`),
  createTask: (task: NewTask) => call<{ task: Task }>('/api/tasks', { method: 'POST', body: JSON.stringify(task) }),
  editTask: (id: string, patch: { title?: string; body?: string; nextAction?: string | null; doneCriteria?: string | null; priority?: number; when?: string | null; repeat?: NewTask['repeat'] }) =>
    call<{ task: Task }>(`/api/tasks/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  answerTask: (id: string, text: string) => call<{ task: Task }>(`/api/tasks/${id}/answer`, { method: 'POST', body: JSON.stringify({ text }) }),
  checkItem: (id: string, item: string, body: { result: 'checked' | 'insufficient'; version: number; note?: string }) =>
    call<{ task: Task; fix?: Task }>(`/api/tasks/${encodeURIComponent(id)}/items/${encodeURIComponent(item)}/check`, { method: 'POST', body: JSON.stringify(body) }),
  branchCommits: (id: string) => call<BranchCommits>(`/api/tasks/${encodeURIComponent(id)}/branch`),
  markMerged: (id: string, confirmed?: { tip: string; files: string }) => call<{ task: Task; outcome: string }>(`/api/tasks/${encodeURIComponent(id)}/merged`, { method: 'POST', body: JSON.stringify(confirmed ?? {}) }),
  discardBranch: (id: string, tip: string, files: string) => call<{ task: Task; outcome: string }>(`/api/tasks/${encodeURIComponent(id)}/discard`, { method: 'POST', body: JSON.stringify({ tip, files }) }),
  checkBranches: (projectId: string) => call<{ changed: number }>(`/api/projects/${encodeURIComponent(projectId)}/branches/check`, { method: 'POST', body: '{}' }),
  sessionChecks: (project?: string) => call<{ sessions: SessionCheck[] }>(`/api/session-checks${inProject(project, '?')}`),
  sessionChecked: (conversationId: string) => call<{ conversation_id: string; checked_at: number }>(`/api/conversations/${encodeURIComponent(conversationId)}/checked`, { method: 'POST', body: '{}' }),
  checkTask: (id: string, version: number) => call<{ task: Task }>(`/api/tasks/${encodeURIComponent(id)}/check`, { method: 'POST', body: JSON.stringify({ version }) }),
  taskAction: (id: string, action: 'run-now' | 'approve' | 'cancel' | 'uncancel' | 'done') => call<{ task: Task }>(`/api/tasks/${id}/${action}`, { method: 'POST', body: '{}' }),
  worker: () => call<WorkerStatus>('/api/worker'),
  setWorker: (patch: { paused?: boolean }) => call<WorkerStatus>('/api/worker', { method: 'POST', body: JSON.stringify(patch) }),
  notifications: () => call<{ notifications: NotificationItem[]; unread: number }>('/api/notifications'),
  readNotifications: (ids?: number[]) => call<{ unread: number }>('/api/notifications/read', { method: 'POST', body: JSON.stringify(ids ? { ids } : {}) }),
  profile: () => call<Profile>('/api/profile'),
  saveProfile: (patch: Partial<Pick<Profile, 'name' | 'shape' | 'color' | 'motion'>>) => call<Profile>('/api/profile', { method: 'PATCH', body: JSON.stringify(patch) }),
  review: () => call<{ skillDrafts: SkillDraft[]; taskProposals: Task[] }>('/api/review'),
  approveDraft: (id: number) => call(`/api/skill-drafts/${id}/approve`, { method: 'POST', body: '{}' }),
  rejectDraft: (id: number) => call(`/api/skill-drafts/${id}/reject`, { method: 'POST', body: '{}' }),
  reviews: (project?: string) => call<{ jobs: ReviewJob[]; pending: number; total: number }>(`/api/reviews${inProject(project, '?')}`),
  reviewConversation: (conversationId: string) => call<{ queued: boolean }>('/api/reviews', { method: 'POST', body: JSON.stringify({ conversationId }) }),
  tools: () => call<{ tools: ToolInfo[] }>('/api/tools'),
  setToolPolicy: (name: string, policy: ToolPolicy) => call<{ tool: ToolInfo }>(`/api/tools/${encodeURIComponent(name)}`, { method: 'PATCH', body: JSON.stringify({ policy }) }),
  skills: () => call<{ skills: SkillSummary[]; dir: string }>('/api/skills'),
  skill: (name: string) => call<{ skill: SkillSummary & { body: string } }>(`/api/skills/${encodeURIComponent(name)}`),
  saveSkill: (name: string, description: string, body: string) => call(`/api/skills/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify({ description, body }) }),
  skillHistory: (name: string) => call<{ versions: SkillVersion[] }>(`/api/skills/${encodeURIComponent(name)}/history`),
  registerSkill: (name: string) => call(`/api/skills/${encodeURIComponent(name)}/register`, { method: 'POST', body: '{}' }),
  deleteSkill: (name: string) => call(`/api/skills/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  curiosity: (all = false) => call<{ items: CuriosityItem[] }>(`/api/curiosity${all ? '?all=1' : ''}`),
  addCuriosity: (topic: string, why?: string) => call('/api/curiosity', { method: 'POST', body: JSON.stringify({ topic, ...(why ? { why } : {}) }) }),
  updateCuriosity: (id: number, patch: { status?: CuriosityItem['status']; result?: string }) => call(`/api/curiosity/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  curiosityTask: (id: number) => call(`/api/curiosity/${id}/task`, { method: 'POST', body: '{}' }),
  history: (q: string, days?: number) => call<{ hits: HistoryHit[] }>(`/api/history?q=${encodeURIComponent(q)}${days ? `&days=${days}` : ''}`),
  templates: () => call<TemplatesView>('/api/templates'),
  onboarding: () => call<OnboardingView>('/api/onboarding'),
  onboardingDone: () => call<OnboardingView>('/api/onboarding/done', { method: 'POST', body: '{}' }),
  onboardingPersona: (input: PersonaWrite) => call<OnboardingView & { profile: Profile }>('/api/onboarding/persona', { method: 'POST', body: JSON.stringify(input) }),
  providerModels: (id: string) => call<{ models: string[]; truncated: boolean }>(`/api/providers/${encodeURIComponent(id)}/models`),
  resetPreview: (signal?: AbortSignal) => call<{ config: Record<string, any> }>('/api/settings/reset', { signal: signal ?? null }),
  resetSettings: (signal?: AbortSignal) => call<SettingsView & { models: ModelView[]; backup: string }>('/api/settings/reset', { method: 'POST', body: '{}', signal: signal ?? null }),
  providerKey: (id: string) => call<ProviderKeyState>(`/api/providers/${encodeURIComponent(id)}/key`),
  setProviderKey: (id: string, key: string) => call<ProviderKeyState>(`/api/providers/${encodeURIComponent(id)}/key`, { method: 'PUT', body: JSON.stringify({ key }) }),
  deleteProviderKey: (id: string) => call<ProviderKeyState>(`/api/providers/${encodeURIComponent(id)}/key`, { method: 'DELETE' }),
  notify: () => call<NotifyView>('/api/notify/channels'),
  addNotifyChannel: (input: { id: string; url: string; token?: string; kinds?: NotifyKind[]; includeBody?: boolean }) => call<NotifyView>('/api/notify/channels', { method: 'POST', body: JSON.stringify(input) }),
  patchNotifyChannel: (id: string, patch: { enabled?: boolean; kinds?: NotifyKind[]; includeBody?: boolean }) => call<NotifyView>(`/api/notify/channels/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteNotifyChannel: (id: string) => call<NotifyView>(`/api/notify/channels/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  setNotifySecret: (id: string, field: 'url' | 'token', value: string) => call<NotifySecretState>(`/api/notify/channels/${encodeURIComponent(id)}/secrets/${field}`, { method: 'PUT', body: JSON.stringify({ value }) }),
  deleteNotifySecret: (id: string, field: 'token') => call<NotifySecretState>(`/api/notify/channels/${encodeURIComponent(id)}/secrets/${field}`, { method: 'DELETE' }),
  testNotifyChannel: (id: string) => call<NotifyTestResult>(`/api/notify/channels/${encodeURIComponent(id)}/test`, { method: 'POST', body: '{}' }),
  mcp: () => call<McpView>('/api/mcp'),
  browserStatus: () => call<BrowserStatusView>('/api/browser/status'),
  browserLogin: () => call<BrowserStatusView>('/api/browser/login', { method: 'POST', body: '{}' }),
  browserClose: () => call<BrowserStatusView>('/api/browser/close', { method: 'POST', body: '{}' }),
  browserProfileReset: () => call<BrowserStatusView>('/api/browser/profile/reset', { method: 'POST', body: '{}' }),
  addMcpServer: (input: McpAddInput) => call<McpView>('/api/mcp/servers', { method: 'POST', body: JSON.stringify(input) }),
  patchMcpServer: (id: string, patch: { enabled?: boolean }) => call<McpView>(`/api/mcp/servers/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteMcpServer: (id: string) => call<McpView>(`/api/mcp/servers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  restartMcpServer: (id: string) => call<McpView>(`/api/mcp/servers/${encodeURIComponent(id)}/restart`, { method: 'POST', body: '{}' }),
  setMcpSecret: (id: string, kind: 'env' | 'header', name: string, value: string) => call<{ set: boolean }>(`/api/mcp/servers/${encodeURIComponent(id)}/secrets/${kind}/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify({ value }) }),
  deleteMcpSecret: (id: string, kind: 'env' | 'header', name: string) => call<{ set: boolean; source?: 'os' }>(`/api/mcp/servers/${encodeURIComponent(id)}/secrets/${kind}/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  patchMcpTool: (id: string, tool: string, patch: McpToolPatch) => call<McpView>(`/api/mcp/servers/${encodeURIComponent(id)}/tools/${encodeURIComponent(tool)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  acceptMcpTool: (id: string, tool: string) => call<McpView>(`/api/mcp/servers/${encodeURIComponent(id)}/tools/${encodeURIComponent(tool)}/accept`, { method: 'POST', body: '{}' }),
  mcpToolDiff: (id: string, tool: string) => call<McpDiffView>(`/api/mcp/servers/${encodeURIComponent(id)}/tools/${encodeURIComponent(tool)}/diff`),
  patchNotify: (patch: { publicBaseUrl?: string; limits?: Partial<NotifyLimits> }) => call<NotifyView>('/api/notify', { method: 'PATCH', body: JSON.stringify(patch) }),
  reloadEnv: (env: string[] = []) => call<EnvReloadView>('/api/onboarding/reload-env', { method: 'POST', body: JSON.stringify({ env }) }),
  persona: () => call<PersonaView>('/api/workspace/persona'),
  savePersona: (patch: { soul?: string; user?: string }) => call<PersonaView>('/api/workspace/persona', { method: 'PUT', body: JSON.stringify(patch) }),
  files: (projectId: string, tree: FileTree, dir: string) => call<FolderListing>(`/api/projects/${encodeURIComponent(projectId)}/files?tree=${tree}&dir=${encodeURIComponent(dir)}`),
  file: (projectId: string, tree: FileTree, path: string) => call<FileContent>(`/api/projects/${encodeURIComponent(projectId)}/file?tree=${tree}&path=${encodeURIComponent(path)}`),
  changes: (projectId: string, scope: ChangesScope) => call<ChangesView>(`/api/projects/${encodeURIComponent(projectId)}/changes${changesQuery(scope)}`),
  undoChanges: (projectId: string, scope: ChangesScope, paths: string[] | 'all', hashes: ChangeHashes) => call<UndoView>(`/api/projects/${encodeURIComponent(projectId)}/changes/undo`, { method: 'POST', body: JSON.stringify({ ...scope, paths, hashes }) }),
  redoChanges: (projectId: string, redo: string) => call<RedoView>(`/api/projects/${encodeURIComponent(projectId)}/changes/redo`, { method: 'POST', body: JSON.stringify({ redo }) }),
  worktreeChanges: (worktreeId: string) => call<ChangesView>(`/api/worktrees/${encodeURIComponent(worktreeId)}/changes`),
};

function changesQuery(scope: ChangesScope): string {
  const query = new URLSearchParams();
  if (scope.base) query.set('base', scope.base);
  if (scope.conversation) query.set('conversation', scope.conversation);
  const text = query.toString();
  return text ? `?${text}` : '';
}

export type ChangeBaseKind = 'build' | 'commit' | 'records' | 'branch';
export interface ChangesScope { base?: Exclude<ChangeBaseKind, 'branch'> | undefined; conversation?: string | undefined }
export type ChangeHashes = Record<string, string | null>;
export interface ChangedFile { path: string; status: 'modified' | 'added' | 'deleted'; added: number; removed: number; hunks: string[][] | null; hidden: boolean; undo: boolean; hash?: string | null | undefined }
// beat AR-9: 外の実行役（Claude Code・Codex）の返事のあとに beat 自身が git の前後から割り出した、変わったファイル。元に戻す対象ではない（file_changes には入らない）
export type RuntimeChangeMark = 'protected' | 'unsafe' | 'link' | 'outside' | 'guarded';
export type RuntimeChangeState = 'ok' | 'no_git' | 'git_unusable' | 'too_many' | 'too_many_after' | 'timeout' | 'failed' | 'unknown';
export interface RuntimeChangeFile { path: string; status: 'added' | 'modified' | 'deleted'; marks: RuntimeChangeMark[] }
export interface RuntimeChangeRun { runId: string; conversationId: string; runtime: string; kind: string | null; at: number; outcome: 'ok' | 'failed' | 'stopped'; state: RuntimeChangeState; files: RuntimeChangeFile[]; more: number; unchecked: number; git: string[]; alert: boolean; unseen?: boolean | undefined }
export interface ChangesView { base: { kind: ChangeBaseKind; ref: string | null; at: number | null }; files: ChangedFile[]; more: number; redo?: { id: string; created_at: number; paths: string[] } | null; runtime?: { runs: RuntimeChangeRun[] } | undefined }
export type ChangeRefusal = 'not_changed' | 'hidden' | 'unsafe_path' | 'link' | 'not_kept' | 'too_large' | 'cannot_keep' | 'same_file' | 'changed' | 'failed';
export interface RefusedChange { path: string; reason: ChangeRefusal }
export interface UndoView { undone: string[]; refused: RefusedChange[]; redo: string | null; more: number }
export interface RedoView { redone: string[]; refused: RefusedChange[] }

// beat 8-5a: Files の欄（読むだけ）。product は製品のフォルダ、knowledge は beat が持つ製品の知識のフォルダ。mark は前のコミットからの変更（git の製品だけ）
export type FileTree = 'product' | 'knowledge';
export interface FileEntry { name: string; path: string; kind: 'dir' | 'file'; mark?: 'M' | 'A'; hidden?: true }
export interface FolderListing { dir: string; entries: FileEntry[]; truncated: boolean; ignoreChecked: boolean }
export interface FileContent { path: string; size: number; modifiedAt: number; mark: 'M' | 'A' | null; hidden: boolean; binary: boolean; truncated: boolean; text: string | null }
