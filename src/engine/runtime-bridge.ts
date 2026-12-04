// 外の実行役（Claude Code・Codex）で 1 回の返事を動かす橋（beat auth-runtime AR-7）。
// 分かれ道は ChatEngine#beginChat の中だけにあり、ここは「発言を渡す → 出来事を写して保存する」だけを持つ。実行役が動かした道具を、beat が動かし直すことはない。
// 道具の行は、名前を `<種類>:<道具>` にして beat の道具の登録に結び付かないようにし（: は beat の道具の名前に無い）、tool_calls・file_changes の表には書かない。
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GIT_ALERT_PARTS } from '../changes/git-print.ts';
import { sha256 } from '../changes/record.ts';
import { ALERT_MARKS, beginWatch, endWatch, saveRunChanges, type RunWatch, type RuntimeRunChanges } from '../changes/runtime.ts';
import { readRulePaths } from '../config/permissions.ts';
import type { AppConfig } from '../config/schema.ts';
import type { Conversations } from '../db/conversations.ts';
import { transaction } from '../db/database.ts';
import type { KV } from '../db/kv.ts';
import type { Runs } from '../db/runs.ts';
import type { AppPaths } from '../paths.ts';
import { readHead, stripInvisible } from '../projects/instructions.ts';
import { runProject } from '../projects/run.ts';
import type { PendingStore } from '../pending/store.ts';
import type { ProjectStore } from '../projects/store.ts';
import { usableCheck, type RuntimeChecks } from '../runtimes/checks.ts';
import { ownFolderOverlap } from '../runtimes/claude-code/adapter.ts';
import type { RuntimeRegistry } from '../runtimes/registry.ts';
import { mapApproval, type RefusalCode } from '../runtimes/approval-map.ts';
import { BLOCKING_ISSUES, permissionFor, type AgentRuntime, type BeatPlanTools, type RuntimeEvent, type RuntimeIssue, type RuntimeSession, type RuntimeStatus } from '../runtimes/types.ts';
import { previewJson } from '../shared/json-preview.ts';
import { languageOf } from '../shared/language.ts';
import type { MessageParams } from '../shared/messages/define.ts';
import { engineText, type EngineMessageKey } from '../shared/messages/engine.ts';
import { pendingText } from '../shared/messages/pending.ts';
import { providerText } from '../shared/messages/providers.ts';
import { plainBlock, plainLine } from '../shared/plain-text.ts';
import { redactExact, redactJsonValue, redactSecrets } from '../shared/redaction.ts';
import { RUNTIME_BUILD_KV } from '../shared/runtime-build.ts';
import { TOOL_INPUT_PREVIEW_CHARS, TOOL_OUTPUT_LIMIT } from '../tools/pipeline.ts';
import type { RunBus } from './bus.ts';
import { hidePlanBlocks, planBlocksOf, unreadPlanBlocks, type PlanBlockTool } from './runtime-plan-blocks.ts';
import type { RuntimeApprovals } from './runtime-approvals.ts';
import type { RuntimeTaskRun } from './runtime-task-tools.ts';
import type { ChatMessage, EngineErrorKind, EngineResult, RunGuarded, ToolGate } from './types.ts';
import { runtimeRequirementsText, type RuntimePlanChannel } from './workspace.ts';

export interface RuntimeTurnDeps {
  config: () => AppConfig;
  conversations: Conversations;
  runs: Runs;
  bus: RunBus;
  runtimes: { registry: RuntimeRegistry; checks: RuntimeChecks };
  paths: AppPaths;
  projects?: ProjectStore | undefined;
  log?: ((line: string) => void) | undefined;
  // 止めると言ってから、実行役が終わりの知らせを返すまで待つ時間（ミリ秒）。過ぎたら待たずに閉じる。試験で短くするためだけの上書き
  stopGraceMs?: number | undefined;
  // 実行役の承認の求めを持ち主へ回す先（Pending）と、答えを待つ控え。どちらかが無いときは、求めを全部断る（何も許さない）
  pending?: Pick<PendingStore, 'parkRuntime' | 'row'> | undefined;
  approvals?: RuntimeApprovals | undefined;
  // 返事のあいだに変わったファイルの一覧（AR-9。実行ごとに kv へ）の置き場。無ければ、変わったファイルは見張らない
  kv?: KV | undefined;
  // 計画モードの会話に渡す、beat 自身の計画の道具（AR-9b。中身は beat の道具の登録の側が動かす）。無ければ、計画モードの会話は今までどおり読むだけ
  planTools?: ((input: { runId: string; conversationId: string; projectId: string | null; signal: AbortSignal }) => BeatPlanTools | undefined) | undefined;
  // Build の回で、終え方が決まってから実行役の返事の終わりを待つ時間（ミリ秒。過ぎたら止める）。試験で短くするためだけの上書き
  taskEndGraceMs?: number | undefined;
}

export interface RuntimeTurnInput {
  runId: string;
  conversationId: string;
  // 製品（実行役の会話は、製品の会話だけ）
  projectId: string | null;
  runtimeId: string;
  // 設定の models[].id（beat のモデルの名前）と、実行役に渡すモデルの名前
  modelId: string;
  model: string;
  signal: AbortSignal;
  // Build のタスクの回（AR-11b）: beat の道具の組と、頼みの文に足す進め方。実行役自身の承認の求めは全部断り、beat の道具の呼び出しだけ通す（A6）
  task?: { id: string; run: RuntimeTaskRun; instructions: string } | undefined;
}

export interface RuntimeRefusal { key: EngineMessageKey; params?: MessageParams }

const STOP_GRACE_MS = 15_000;
const CLAUDE_MD_MAX_BYTES = 256 * 1024;
const OPEN_INPUT_LIMIT = 20_000;
const FAILURE_TEXT_MAX = 500;
const CLEAN_INPUT_MAX = 50_000;
const UNKNOWN_LOG_LIMIT = 5;
const TASK_END_GRACE_MS = 60_000;
// Build の 1 回で、実行役自身の求めをこの数だけ断ったら、その回を止める（R18）
const BUILD_DECLINE_LIMIT = 5;

// 実行役が言ってきた文（失敗・断りの理由）を、ログ・画面に渡す前に整える: 見えない文字・向きを変える文字・制御文字を消し、鍵を伏せ、そのあとで長さを切る
// （先に切ると、切り口にかかった鍵の頭だけが残る。整える前の長さの上限 CLEAN_INPUT_MAX は、鍵の長さより十分大きい）
export function cleanRuntimeText(text: string, secrets: readonly string[], max: number = FAILURE_TEXT_MAX): string {
  return plainBlock(redactSecrets(plainBlock(text, CLEAN_INPUT_MAX), secrets), max);
}

// 実行役を起こす作業フォルダ（製品のフォルダ）。製品が無い・フォルダが無い・beat 自身の入っている場所やデータのフォルダと重なるときは断る（理由つき）
export function runtimeFolder(deps: Pick<RuntimeTurnDeps, 'projects' | 'paths'>, projectId: string | null): { ok: true; root: string } | { ok: false; refusal: RuntimeRefusal } {
  const project = runProject(deps.projects, projectId);
  if (!project) return { ok: false, refusal: { key: 'runtime.no_project' } };
  if (!project.root) return { ok: false, refusal: { key: 'runtime.folder_gone' } };
  const overlap = ownFolderOverlap(project.root, deps.paths);
  if (overlap) return { ok: false, refusal: { key: 'runtime.folder_refused', params: { reason: overlap } } };
  return { ok: true, root: project.root };
}

function notReadyReason(status: RuntimeStatus): string {
  if (status.reason) return status.reason;
  if (status.login === 'other') return 'It is not signed in with a subscription login';
  if (!status.installed) return 'It is not installed';
  return 'It is not ready';
}

// 会話を始める前の事前の確かめ（同期。何も書く前に断れるように）。見つからない・切れている・覚えている確かめが「始められない」なら断り、その理由を状態の行に覚えさせる。
// 確かめをまだしていない実行役は、ここでは断らない（返事の始まりで 1 回確かめる）
export function runtimePreflight(deps: Pick<RuntimeTurnDeps, 'runtimes'>, config: AppConfig, runtimeId: string): RuntimeRefusal | undefined {
  const secrets = deps.runtimes.registry.secrets();
  const found = deps.runtimes.registry.find(config, runtimeId);
  if (!found.ok) return { key: 'runtime.unavailable', params: { id: runtimeId, reason: cleanRuntimeText(found.detail, secrets) } };
  const check = deps.runtimes.checks.get(runtimeId);
  if (check && !usableCheck(check.status)) {
    const blocking = (check.status.issues ?? []).find(issue => BLOCKING_ISSUES.has(issue.code));
    if (blocking) deps.runtimes.checks.report(runtimeId, blocking);
    return { key: 'runtime.not_ready', params: { id: runtimeId, reason: cleanRuntimeText(notReadyReason(check.status), secrets) } };
  }
  return undefined;
}

// 製品の CLAUDE.md の全文（持ち主の決め Q-AR-13）。ふつうのファイルだけ読む（リンク・別の種類は読まない）。大きすぎるときは頭だけ
function productInstructions(root: string, log: (line: string) => void): string | undefined {
  const path = join(root, 'CLAUDE.md');
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return undefined;
    const head = entry.isFile() ? readHead(path, CLAUDE_MD_MAX_BYTES) : 'refused';
    if (head === 'refused') {
      log(`[INFO] Did not pass CLAUDE.md in the product folder ${root} to the runtime: only a plain file is read`);
      return undefined;
    }
    if (!head.whole) log(`[WARN] CLAUDE.md in the product folder ${root} is longer than ${CLAUDE_MD_MAX_BYTES} bytes, so only its beginning was passed to the runtime`);
    const text = stripInvisible(head.text).trim();
    return text === '' ? undefined : text;
  } catch (error) {
    log(`[WARN] Could not read CLAUDE.md in the product folder ${root} (${(error as NodeJS.ErrnoException).code ?? 'error'}), so the runtime starts without it`);
    return undefined;
  }
}

// 返事を始める発言: 最後の返事（user 以外の行）より後の user の発言を、続けて 1 つにする
function unansweredText(conversations: Conversations, conversationId: string): string {
  const rows = conversations.messages(conversationId, 50);
  const tail: string[] = [];
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const message = rows[i]!.message;
    if (message.role !== 'user') break;
    tail.unshift(message.content);
  }
  return tail.join('\n\n');
}

interface OpenTool { callId: string; name: string; input: unknown; nested: boolean }

// 求めの ID（Claude Code は tool_use の id、Codex は項目の id）ごとの、beat が決めた印。道具の行を書くときに読む
// build_only: Build の回で、実行役自身の求め（beat の道具でないもの）を断った。build_ended: Build の回の終え方が決まったあとの求めを断った
type GuardCode = RefusalCode | 'plan_mode' | 'build_only' | 'build_ended';
type GateMark =
  | { kind: 'guard'; code: GuardCode; detail: string; name: string; input: unknown; used: boolean }
  | { kind: 'owner'; pendingId: number; used: boolean };

// 読めなかった計画の塊を、持ち主に見える名前で呼ぶ（行の名前 codex:plan_write はそのまま）
const PLAN_BLOCK_NAME: Record<PlanBlockTool, EngineMessageKey> = { plan_write: 'runtime.plan_block.plan', acceptance_write: 'runtime.plan_block.acceptance', acceptance_change: 'runtime.plan_block.acceptance_change' };

const GUARD_TEXT: Record<GuardCode, EngineMessageKey> = {
  plan_mode: 'runtime.plan_declined', build_only: 'runtime.guard.build_only', build_ended: 'runtime.guard.build_ended', secret: 'runtime.guard.secret', outside_write: 'runtime.guard.outside_write', outside_read: 'runtime.guard.outside_read', readonly_root: 'runtime.guard.readonly_root',
  link_write: 'runtime.guard.link_write', protect_files: 'runtime.guard.protect_files', outside_cwd: 'runtime.guard.outside_cwd', self_target: 'runtime.guard.self_target',
  shell_deny: 'runtime.guard.shell_deny',
};

// 実行役のモデルへ返す、beat が断った理由（英語）。持ち主に見せる行の文（GUARD_TEXT）とは別にしてある: あちらの「あなたには聞いていません」は持ち主へ向けた言い方で、実行役のモデルが読むと取り違える
const PLAN_MODE_NOTE = "beat declined this request: this conversation is in plan mode, where every request that needs approval is declined: changing files, running commands, and reading outside the product folder or reading protected paths such as secrets. Reading inside the product folder and writing the plan and the acceptance items through beat's plan tools are allowed. If the owner wants more than that, they can switch this conversation to Normal mode. Do not look for another way around this; tell the owner. The owner was not asked.";
const GUARD_NOTE: Record<RefusalCode, string> = {
  secret: 'it touches a path that may hold secrets or that beat protects',
  outside_write: 'it writes outside the product folder and the folders the owner allowed',
  outside_read: 'it reads outside the product folder and the folders the owner allowed, and the owner settings say not to allow that',
  readonly_root: 'it writes into a folder the owner set to read only',
  link_write: 'it writes through a symbolic link',
  protect_files: "it changes a file on the owner's protected list",
  outside_cwd: 'it runs outside the product folder',
  self_target: 'it talks to beat itself',
  shell_deny: "the same shell check that guards beat's own shell tool refuses this command",
};
const BUILD_ONLY_NOTE = "beat declined this request without asking the owner: in a Build, your own tools only read. Write files, run commands and read anything else only through beat's tools (mcp__beat__*): beat checks those calls and asks the owner when needed. Do not look for another way around this.";
const BUILD_ENDED_NOTE = 'beat declined this request: this Build turn already has its ending (task_complete, task_checkpoint or question_add was received). End your reply now.';
const declineNote = (code: GuardCode, detail: string): string =>
  code === 'plan_mode' ? `${PLAN_MODE_NOTE} [beat guard: plan_mode]` : code === 'build_only' ? `${BUILD_ONLY_NOTE} [beat guard: build_only]` : code === 'build_ended' ? `${BUILD_ENDED_NOTE} [beat guard: build_ended]` :`beat declined this request without asking the owner: ${GUARD_NOTE[code]}${detail !== '' ? ` (${detail})` : ''}. The owner was not asked. Do not look for another way around this; if the work needs it, tell the owner what is needed and why. [beat guard: ${code}]`;

type Outcome = { ok: true } | { ok: false; kind: EngineErrorKind; key: EngineMessageKey; params: MessageParams; cancelled?: true };

const AUTH_REASONS: ReadonlySet<string> = new Set(['auth', 'login_required', 'auth_mismatch']);
const issueOf = (reason: unknown): RuntimeIssue | undefined =>
  reason === 'sandbox_not_ready' ? { code: 'sandbox_not_ready' } : reason === 'version' ? { code: 'too_old' } : undefined;

export async function runRuntimeTurn(deps: RuntimeTurnDeps, input: RuntimeTurnInput): Promise<EngineResult> {
  const { runId, conversationId, runtimeId, signal } = input;
  const config = deps.config();
  const language = languageOf(config);
  const secrets = deps.runtimes.registry.secrets();
  const log = (line: string): void => deps.log?.(line);
  const clean = (text: string, max?: number): string => cleanRuntimeText(text, secrets, max);
  const flags = ['runtime'];

  const building = input.task;
  deps.runs.start(runId, building ? 'task' : 'chat', conversationId);
  // beat には、実行役が何を読んだか見えない。この実行も「外から読んだ」ものとして残す
  deps.runs.markTainted(runId);
  deps.bus.publish({ type: 'run.start', runId, conversationId, modelId: input.modelId });

  const fail = (kind: EngineErrorKind, key: EngineMessageKey, params: MessageParams = {}): Outcome => ({ ok: false, kind, key, params });
  const cancelled = (): Outcome => ({ ok: false, kind: 'cancelled', key: 'runtime.stopped_partway', params: {}, cancelled: true });

  // 実行役への呼びかけ（断る・止める・閉じる）を 1 つ出し、待つ時間は止める猶予まで。応えない実行役のせいで、止めた返事が終わらないままにしない。呼びかけは必ず出す。時間内に答えたかを返す
  const bounded = async (what: string, call: () => Promise<void>): Promise<boolean> => {
    let timer: NodeJS.Timeout | undefined;
    const limit = deps.stopGraceMs ?? STOP_GRACE_MS;
    const expiry = new Promise<'expired'>(resolve => { timer = setTimeout(() => resolve('expired'), limit); });
    const answered = (async () => call())().then(() => 'answered' as const, (error: unknown) => {
      log(`[WARN] Could not ${what} of runtime ${runtimeId}: ${clean((error as Error).message)}`);
      return 'answered' as const;
    });
    try {
      if (await Promise.race([answered, expiry]) === 'answered') return true;
      log(`[WARN] Gave up waiting for runtime ${runtimeId} to ${what} after ${limit} ms; its process may be left running`);
      return false;
    } finally { clearTimeout(timer); }
  };

  const held: { runtime: AgentRuntime | undefined; session: RuntimeSession | undefined } = { runtime: undefined, session: undefined };
  let launch: unknown;
  let permission = 'unknown';
  let effort: string | undefined;
  let sessionStart: string | undefined;
  let resumed = false;
  let previousSession: string | null = null;
  let toolCount = 0;
  let unknownCount = 0;
  let paragraph = '';
  let text = '';
  // 返事の文のうち、いちばん後ろの発言（実行役の 1 つのまとまり）が始まる位置。道具の前後と、実行役が発言の切れ目と言ったところで進む（AR-9b。計画の塊は、この最後の発言からだけ取り出す）
  let messageFrom = 0;
  const open = new Map<string, OpenTool>();
  const usedIds = new Set<string>();
  const gates = new Map<string, GateMark>();
  let planMode = false;
  // 計画モードの会話で、この返事に渡した計画の道具（AR-9b）と、実行役に見せた名前。渡す道は実行役ごとに違う（channel）
  let planSurface: BeatPlanTools | undefined;
  let planChannel: RuntimePlanChannel | null = null;
  const planOffered = new Set<string>();
  let workRoot = '';
  let timedOut = false;
  let planText = '';
  let watch: RunWatch | undefined;
  const turnStarted = Date.now();
  // Build の回: 渡した beat の道具の名前、実行役自身の求めを断った数（上限で止めた）、終え方が決まったあとに止めたか
  const buildOffered = new Set(building?.run.tools.specs.map(spec => spec.name) ?? []);
  let buildDeclines = 0;
  let declinedOut = false;
  let endStopped = false;

  const save = (message: ChatMessage): void => {
    const saved = deps.conversations.append(conversationId, message, runId);
    deps.bus.publish({ type: 'message.saved', runId, conversationId, messageId: saved.id, role: message.role });
  };
  const savePair = (assistant: ChatMessage, tool: ChatMessage): void => {
    const saved = transaction(deps.conversations.db, () => [deps.conversations.append(conversationId, assistant, runId), deps.conversations.append(conversationId, tool, runId)] as const);
    deps.bus.publish({ type: 'message.saved', runId, conversationId, messageId: saved[0].id, role: 'assistant' });
    deps.bus.publish({ type: 'message.saved', runId, conversationId, messageId: saved[1].id, role: 'tool' });
  };
  // hidePlans: 返事の終わりの片付け。最後の発言の中の、beat が読んで計画の欄などへ書く塊は、持ち主に見せる文では 1 行に置き換える（text には元のまま残す）
  const flushText = (stoppedPartway = false, hidePlans = false): void => {
    const content = redactExact(paragraph, secrets, true);
    paragraph = '';
    if (content.trim() === '') return;
    const from = Math.max(0, messageFrom - text.length);
    text += content;
    const shown = hidePlans ? content.slice(0, from) + hidePlanBlocks(content.slice(from), tool => engineText(language, 'runtime.plan_block_written', { block: engineText(language, PLAN_BLOCK_NAME[tool]) })) : content;
    save({ role: 'assistant', content: stoppedPartway ? `${shown}\n\n${engineText(language, 'runtime.stopped_partway')}` : shown });
  };
  // 実行役が言ってきた入力は、伏せてから保存し・画面へ出す（鍵らしい名前の値、環境の API キーの値、長すぎる入力）
  const shownInput = (value: unknown): unknown => {
    try {
      const redacted = redactJsonValue(value ?? null);
      const exact = JSON.parse(redactExact(JSON.stringify(redacted) ?? 'null', secrets)) as unknown;
      return JSON.stringify(exact).length > OPEN_INPUT_LIMIT ? previewJson(exact, TOOL_INPUT_PREVIEW_CHARS) : exact;
    } catch { return '[the input could not be read]'; }
  };
  const shownOutput = (output: string): string => {
    const redacted = redactSecrets(output, secrets, { keepLines: true });
    return redacted.length > TOOL_OUTPUT_LIMIT ? `${redacted.slice(0, TOOL_OUTPUT_LIMIT)}\n[output cut at ${TOOL_OUTPUT_LIMIT} characters]` : redacted;
  };
  const callIdFor = (rawId: string): string => {
    let id = `rt_${plainLine(rawId, 100) || 'tool'}`;
    while (usedIds.has(id)) id = `${id}_`;
    usedIds.add(id);
    return id;
  };
  const toolName = (name: string): string => `${held.runtime?.kind ?? 'runtime'}:${plainLine(name, 80) || 'tool'}`;
  const writeTool = (entry: OpenTool, output: string, isError: boolean, gate: ToolGate = { by: 'runtime' }, decision: 'allow' | 'deny' = 'allow'): void => {
    savePair(
      { role: 'assistant', content: '', toolCalls: [{ id: entry.callId, name: entry.name, arguments: entry.input }], runtime: true, ...(entry.nested ? { nested: true as const } : {}) },
      { role: 'tool', toolCallId: entry.callId, name: entry.name, content: output, ...(isError ? { isError: true } : {}), gate, runtime: true, ...(entry.nested ? { nested: true as const } : {}) },
    );
    deps.bus.publish({ type: 'tool.result', runId, conversationId, callId: entry.callId, name: entry.name, ok: !isError, decision, preview: output.slice(0, 1500), gate, ...(entry.nested ? { nested: true as const } : {}) });
  };
  const guardMessage = (mark: Extract<GateMark, { kind: 'guard' }>): string => engineText(language, GUARD_TEXT[mark.code], { detail: mark.detail });
  // 持ち主が決めた求めの結末。許した（answered・running）か、断った（rejected）か、持ち主の答えが出ないまま閉じた（古くなった・取り消された）か。待ったままの行は、実行役が自分で終えた求め（答えを待たずに道具が終わった）なので、古くして閉じる
  const ownerOutcome = (pendingId: number): { allowed: boolean; closed: boolean } => {
    const row = deps.pending?.row(pendingId);
    if (row?.status === 'waiting') deps.approvals?.release(pendingId, 'reply_closed');
    const allowed = row?.status === 'answered' || row?.status === 'running';
    return { allowed, closed: !allowed && row?.status !== 'rejected' };
  };
  // 実行役が終えた道具の行を書く。beat が断った求めは、実行役の結果の代わりに beat の文を 1 行だけ書く（実行役の「断られた」の結果と二重にしない）
  const finishTool = (rawId: string, entry: OpenTool, output: string, isError: boolean): void => {
    const mark = gates.get(rawId);
    if (mark) mark.used = true;
    if (mark?.kind === 'guard') { writeTool(entry, guardMessage(mark), true, { by: 'guard', key: mark.code }, 'deny'); return; }
    if (mark?.kind === 'owner') {
      const { allowed, closed } = ownerOutcome(mark.pendingId);
      writeTool(entry, output, isError, { by: 'owner', id: mark.pendingId, allowed, ...(closed ? { closed: true as const } : {}) }, allowed ? 'allow' : 'deny');
      return;
    }
    writeTool(entry, output, isError);
  };

  type ApprovalEvent = Extract<RuntimeEvent, { type: 'approval' }>;
  // 実行役への「断る・取り消す・（計画の道具だけ）許す」の答え。答えない実行役のせいで、ここで止まらない。note は断る理由の文（実行役のモデルへ届くもの）
  const answerNow = async (event: ApprovalEvent, decision: 'accept' | 'decline_by_beat' | 'cancel', note?: string): Promise<void> => {
    const { runtime, session } = held;
    if (!runtime || !session) return;
    const what = decision === 'cancel' ? 'cancel' : decision === 'accept' ? 'allow' : 'decline';
    await bounded(`${what} the approval request`, () => (note === undefined ? runtime.approve(session.id, event.requestId, decision) : runtime.approve(session.id, event.requestId, decision, note)));
  };
  // 道具の行と結ぶ ID: Claude Code の求めの ID は tool_use の id と同じ。Codex の求めの ID は別で、項目の id（itemId）が道具の行の id
  const gateKeyOf = (event: ApprovalEvent): string => {
    const itemId = held.runtime?.kind === 'codex' && typeof event.input === 'object' && event.input !== null ? (event.input as { itemId?: unknown }).itemId : undefined;
    return typeof itemId === 'string' && itemId !== '' ? itemId : event.requestId;
  };
  // 承認の求め 1 つ: 計画モードなら断る → 写して守りに当たれば断る → それ以外は持ち主へ。待たずに戻る（答えは持ち主が決めたとき、Pending の側から実行役へ返る）
  const approval = async (event: ApprovalEvent): Promise<void> => {
    const { runtime, session } = held;
    if (!runtime || !session) return;
    const tool = clean(plainLine(event.tool, 80) || 'tool', 80);
    const key = gateKeyOf(event);
    const refuseHere = async (code: GuardCode, detail: string): Promise<void> => {
      gates.set(key, { kind: 'guard', code, detail, name: toolName(event.tool), input: shownInput(event.input), used: false });
      log(`[INFO] Runtime ${runtimeId} asked for approval (${tool}); beat declined it without asking the owner (${code})`);
      await answerNow(event, 'decline_by_beat', declineNote(code, detail));
    };
    if (building) {
      // Build の回で通すのは、beat が渡した道具の呼び出しだけ（窓口が自分で確かめて印を付けたもの。中身は beat の道具の道で判定役・Pending・守りを通る）。実行役自身の求めは、持ち主にも聞かず全部断る（A6）
      if (event.beatTool !== undefined && buildOffered.has(event.beatTool)) {
        if (building.run.ended()) { await refuseHere('build_ended', ''); return; }
        await answerNow(event, 'accept');
        return;
      }
      buildDeclines += 1;
      await refuseHere('build_only', '');
      if (buildDeclines >= BUILD_DECLINE_LIMIT && !declinedOut) {
        declinedOut = true;
        log(`[WARN] Runtime ${runtimeId} asked for ${buildDeclines} of its own tools in one Build turn; beat stopped the turn`);
        await bounded('stop the reply', () => runtime.interrupt(session.id));
      }
      return;
    }
    if (planMode || deps.conversations.modeOf(conversationId) === 'plan') {
      // 計画モードで通すのは、beat が渡した計画の道具の呼び出しだけ（実行役の窓口が、それだと自分で確かめて印を付けたもの。呼ぶのは beat の道具の道）。ほかは持ち主にも聞かず断る
      if (event.beatTool !== undefined && planOffered.has(event.beatTool)) {
        log(`[INFO] Runtime ${runtimeId} asked for approval (${tool}); beat allowed it: it is one of beat's own plan tools`);
        await answerNow(event, 'accept');
        return;
      }
      await refuseHere('plan_mode', '');
      return;
    }
    const mapped = mapApproval({
      kind: runtime.kind, config: deps.config(), paths: deps.paths, root: workRoot, runId, conversationId,
      productRoots: [...(deps.projects?.list() ?? []), ...(deps.projects?.list({ archived: true }) ?? [])].map(p => p.root),
    }, event);
    if (mapped.decision === 'refuse') { await refuseHere(mapped.code, clean(mapped.detail, 300)); return; }
    if (!deps.pending || !deps.approvals) {
      log(`[WARN] Runtime ${runtimeId} asked for approval (${tool}), but there is no Pending to ask the owner in, so it was declined`);
      await answerNow(event, 'decline_by_beat');
      return;
    }
    let pendingId: number;
    try {
      pendingId = deps.pending.parkRuntime({
        runtimeId, tool: toolName(event.tool), requestId: event.requestId, title: mapped.card.title, body: mapped.card.body, cwd: mapped.card.cwd, extra: mapped.card.extra,
        reason: pendingText('en', 'runtime_reason', { runtime: runtime.kind === 'codex' ? 'Codex' : 'Claude Code', tool }),
        checks: [...mapped.checks, ...(mapped.checked ? [] : [pendingText('en', 'runtime_unchecked')])],
        reply: event.forReply === true && mapped.reply, root: workRoot, runId, conversationId, projectId: input.projectId,
      }).id;
    } catch (error) {
      log(`[WARN] Could not put the approval request of runtime ${runtimeId} (${tool}) in Pending, so it was declined: ${clean((error as Error).message)}`);
      await answerNow(event, 'decline_by_beat');
      return;
    }
    gates.set(key, { kind: 'owner', pendingId, used: false });
    deps.approvals.register({ pendingId, runtime, sessionId: session.id, requestId: event.requestId, runId, reply: event.forReply === true && mapped.reply, onTimeout: () => { timedOut = true; } });
  };

  // 1 つの出来事を写す。この返事をここで終えるなら、その結果を返す
  const handle = async (event: RuntimeEvent): Promise<Outcome | undefined> => {
    switch (event.type) {
      case 'text': {
        const delta = redactExact(event.delta, secrets, true);
        paragraph += event.delta;
        if (delta !== '') deps.bus.publish({ type: 'text.delta', runId, conversationId, text: delta });
        if (event.boundary) messageFrom = text.length + redactExact(paragraph, secrets, true).length;
        return undefined;
      }
      case 'tool_start': {
        if (open.has(event.id)) return undefined;
        flushText();
        messageFrom = text.length;
        const entry: OpenTool = { callId: callIdFor(event.id), name: toolName(event.name), input: shownInput(event.input), nested: event.nested === true };
        open.set(event.id, entry);
        toolCount += 1;
        deps.bus.publish({ type: 'tool.call', runId, conversationId, callId: entry.callId, name: entry.name, input: previewJson(entry.input, TOOL_INPUT_PREVIEW_CHARS), ...(entry.nested ? { nested: true as const } : {}) });
        return undefined;
      }
      case 'tool_end': {
        flushText();
        messageFrom = text.length;
        const started = open.get(event.id);
        open.delete(event.id);
        const entry: OpenTool = started ?? { callId: callIdFor(event.id), name: toolName('unknown'), input: {}, nested: event.nested === true };
        if (!started) { toolCount += 1; deps.bus.publish({ type: 'tool.call', runId, conversationId, callId: entry.callId, name: entry.name, input: '{}' }); }
        finishTool(event.id, entry, shownOutput(event.output), event.isError);
        return undefined;
      }
      case 'approval': await approval(event); return undefined;
      case 'issue': {
        deps.runtimes.checks.report(runtimeId, event.issue);
        log(`[WARN] Runtime ${runtimeId} reported a condition: ${event.issue.code}${event.issue.detail ? ` (${clean(event.issue.detail, 200)})` : ''}`);
        return undefined;
      }
      case 'unknown': {
        if (!flags.includes('runtime_unknown')) flags.push('runtime_unknown');
        unknownCount += 1;
        if (unknownCount <= UNKNOWN_LOG_LIMIT) log(`[WARN] Runtime ${runtimeId} sent an event beat does not know: ${clean(event.raw, 300)}`);
        return undefined;
      }
      case 'failed': {
        if (event.issue) deps.runtimes.checks.report(runtimeId, event.issue);
        const detail = clean(event.message);
        log(`[WARN] Runtime ${runtimeId} failed (${event.kind}): ${detail}`);
        return event.kind === 'auth' ? fail('auth', 'runtime.auth', { detail })
          : event.kind === 'rate_limit' ? fail('rate_limit', 'runtime.rate_limit', { detail })
            : fail('provider_error', 'runtime.process', { detail });
      }
      case 'done': return { ok: true };
    }
  };

  const waitMinutes = (): number => Math.max(1, Math.round((deps.approvals?.waitMs ?? 0) / 60_000));

  const stopped = new Promise<'stopped'>(resolve => { if (signal.aborted) resolve('stopped'); else signal.addEventListener('abort', () => resolve('stopped'), { once: true }); });

  const drive = async (): Promise<Outcome> => {
    let check = deps.runtimes.checks.get(runtimeId);
    if (!check) {
      // 最初の確かめは最長 60 秒かかる。止めると言われたら、確かめの終わりを待たずに終える
      const checked = await Promise.race([deps.runtimes.checks.check(config, runtimeId), stopped]);
      if (checked === 'stopped') return cancelled();
      if (!checked.ok) return fail('provider_error', 'runtime.unavailable', { id: runtimeId, reason: clean(checked.detail) });
      check = checked.check;
    }
    if (signal.aborted) return cancelled();
    if (!usableCheck(check.status)) {
      const blocking = (check.status.issues ?? []).find(issue => BLOCKING_ISSUES.has(issue.code));
      if (blocking) deps.runtimes.checks.report(runtimeId, blocking);
      return fail('provider_error', 'runtime.not_ready', { id: runtimeId, reason: clean(notReadyReason(check.status)) });
    }
    const found = deps.runtimes.registry.find(config, runtimeId);
    if (!found.ok) return fail('provider_error', 'runtime.unavailable', { id: runtimeId, reason: clean(found.detail) });
    held.runtime = found.runtime;
    // Build の回は、いまは Claude Code だけ（Codex に beat の道具を渡す道は AR-11p で決める）
    if (building && found.runtime.kind !== 'claude-code') return fail('provider_error', 'runtime.build_unsupported', { id: runtimeId });
    // 計画モードの会話と Build の回は、設定の許可より厳しい側（実行役ごとの一覧の先頭）で起こす。Claude Code の plan は選べる許可の一覧に無いので、default を使う
    const cautious = building !== undefined || deps.conversations.modeOf(conversationId) === 'plan';
    planMode = !building && cautious;
    permission = cautious ? permissionFor(found.runtime.kind, undefined) : found.permission;
    // 考える深さは、会話に覚えた値が、このモデルの一覧にあるときだけ渡す（無ければ実行役の既定）
    const stored = deps.conversations.get(conversationId)?.effort ?? null;
    effort = stored !== null && (config.models.find(m => m.id === input.modelId)?.efforts ?? []).includes(stored) ? stored : undefined;
    const folder = runtimeFolder(deps, input.projectId);
    if (!folder.ok) return fail('provider_error', folder.refusal.key, folder.refusal.params ?? {});
    workRoot = folder.root;
    const message = unansweredText(deps.conversations, conversationId);
    if (message.trim() === '') return fail('provider_error', 'runtime.start_failed', { detail: 'There is no message to send' });
    const previous = deps.conversations.runtimeOf(conversationId).session;
    previousSession = previous;
    resumed = previous !== null;
    // 計画モードの会話は、beat の計画の道具と計画の指示を実行役に渡す（AR-9b）。Claude Code は MCP の道具、Codex は返事の中の決まった塊（beat が取り出して、同じ道具で書く）
    if (planMode && deps.planTools) {
      const channel: RuntimePlanChannel = found.runtime.kind === 'claude-code' ? 'tools' : 'text';
      const surface = deps.planTools({ runId, conversationId, projectId: input.projectId, signal });
      planText = surface ? runtimeRequirementsText(deps.paths, folder.root, channel, input.projectId ? deps.projects?.get(input.projectId)?.doc_language : null) : '';
      if (surface && planText !== '') {
        planSurface = surface;
        planChannel = channel;
        if (channel === 'tools') for (const spec of surface.specs) planOffered.add(spec.name);
      }
    }
    const productText = found.runtime.kind === 'claude-code' ? productInstructions(folder.root, log) : undefined;
    const instructions = [productText, planSurface ? planText : undefined, building?.instructions].filter((part): part is string => part !== undefined && part !== '').join('\n\n---\n\n') || undefined;
    // 実行役が何かを書く前に、git の状態を取る（返事のあとの状態と比べて、変わったファイルを beat が自分で割り出す。実行役の自己申告は当てにしない）
    if (deps.kv && input.projectId) {
      const began = await Promise.race([beginWatch({ config, paths: deps.paths, root: folder.root, runId, conversationId }), stopped]);
      if (began === 'stopped') return cancelled();
      watch = began;
    }
    // Build の回は、返事の前の状態が取れないと、実行役が変えたファイルを見られない（済みにする前の見張りが効かない）。そのときは実行役を起こさない（黙って提供元へも移さない）
    if (building && !watch?.before.ok) {
      const state = watch && !watch.before.ok ? watch.before.state : 'unknown';
      return fail('provider_error', state === 'no_git' || state === 'git_unusable' ? 'runtime.build_unwatched' : state === 'too_many' ? 'runtime.build_unwatched_many' : 'runtime.build_unwatched_other', { state });
    }
    // Build の回が始まったことを残す（返事の途中で beat が止まったら、起動し直したときに見張りの代わりに持ち主待ちにする。ワーカーが回を終えるときに消す）
    if (building && deps.kv) {
      try { deps.kv.setJson(`${RUNTIME_BUILD_KV}${building.id}`, { run: runId, runtime: runtimeId }); } catch (error) { log(`[WARN] Could not mark the Build turn of task ${building.id} as started: ${clean((error as Error).message)}`); }
    }
    try {
      held.session = await deps.runtimes.registry.start(config, runtimeId, {
        conversationId, cwd: folder.root, model: input.model, signal, beatPort: config.server.port,
        ...(effort !== undefined ? { effort } : {}), ...(cautious ? { cautious: true as const } : {}),
        ...(instructions !== undefined ? { instructions } : {}), ...(planChannel === 'tools' && planSurface ? { planTools: planSurface } : {}), ...(building ? { build: building.run.tools, readDeny: readRulePaths(config, folder.root) } : {}), ...(previous !== null ? { resume: previous } : {}),
      });
    } catch (error) {
      if (signal.aborted) return cancelled();
      const reason = (error as { reason?: unknown }).reason;
      const issue = issueOf(reason);
      if (issue) deps.runtimes.checks.report(runtimeId, issue);
      const detail = clean((error as Error).message);
      log(`[WARN] Runtime ${runtimeId} could not be started: ${detail}`);
      if (typeof reason === 'string' && AUTH_REASONS.has(reason)) return fail('auth', 'runtime.auth', { detail });
      if (reason === 'build_unverified') return fail('provider_error', 'runtime.build_unverified', { detail });
      return fail('provider_error', resumed ? 'runtime.resume_failed' : 'runtime.start_failed', { detail });
    }
    const started = held.session;
    const active = found.runtime;
    sessionStart = started.runtimeSession;
    if (started.runtimeSession) deps.conversations.setRuntimeSession(conversationId, started.runtimeSession);
    const launchOf = (active as unknown as { launchOf?: (id: string) => unknown }).launchOf;
    launch = launchOf ? launchOf.call(active, started.id) : (started as unknown as { record?: unknown }).record;
    if (started.containReason !== undefined) {
      const reason = clean(started.containReason, 300);
      log(`[WARN] Runtime ${runtimeId} could not be put in a job: ${reason}`);
      deps.bus.publish({ type: 'warning', runId, conversationId, code: 'runtime_contain', message: engineText(language, 'warn.runtime_contain', { reason }), params: { reason } });
    }
    let graceTimer: NodeJS.Timeout | undefined;
    const grace = new Promise<'grace'>(resolve => {
      const onAbort = (): void => {
        void active.interrupt(started.id).catch(() => undefined);
        graceTimer = setTimeout(() => resolve('grace'), deps.stopGraceMs ?? STOP_GRACE_MS);
      };
      if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
    });
    // Build の回: 終え方が決まったら、返事が自分で終わるのを短く待ち、終わらなければ止める（A7）。止めたあとも終わりの知らせが来なければ、待たずにこの回を終える（止めたのは beat の決めで、失敗ではない）
    let endTimer: NodeJS.Timeout | undefined;
    const endWait = new Promise<'end'>(resolve => {
      building?.run.onEnded(() => {
        endTimer = setTimeout(() => {
          endStopped = true;
          log(`[INFO] Runtime ${runtimeId} kept going after the Build turn had its ending; beat stopped the turn`);
          void active.interrupt(started.id).catch(() => undefined);
          endTimer = setTimeout(() => resolve('end'), deps.stopGraceMs ?? STOP_GRACE_MS);
        }, deps.taskEndGraceMs ?? TASK_END_GRACE_MS);
      });
    });
    try {
      await active.send(started.id, { text: message });
      const iterator = active.events(started.id)[Symbol.asyncIterator]();
      for (;;) {
        const next = await Promise.race([iterator.next(), grace, endWait]);
        if (next === 'grace') return cancelled();
        if (next === 'end') return signal.aborted ? cancelled() : { ok: true };
        if (next.done) break;
        const ended = await handle(next.value);
        if (ended && !ended.ok && endStopped && !signal.aborted) return { ok: true };
        if (ended) return signal.aborted && ended.ok ? cancelled() : ended;
      }
      if (endStopped && !signal.aborted) return { ok: true };
      return signal.aborted ? cancelled() : fail('provider_error', 'runtime.process', { detail: 'The runtime ended without finishing the reply' });
    } catch (error) {
      if (signal.aborted) return cancelled();
      if (endStopped) return { ok: true };
      const detail = clean((error as Error).message);
      log(`[WARN] Runtime ${runtimeId} stopped with an error: ${detail}`);
      if ((error as { reason?: unknown }).reason === 'build_unverified') return fail('provider_error', 'runtime.build_unverified', { detail });
      return fail('provider_error', 'runtime.process', { detail });
    } finally { clearTimeout(graceTimer); clearTimeout(endTimer); }
  };

  let outcome: Outcome;
  try { outcome = await drive(); } catch (error) {
    const detail = clean((error as Error).message);
    log(`[ERROR] Runtime ${runtimeId} turn ${runId}: ${detail}`);
    outcome = fail('provider_error', 'runtime.process', { detail });
  }
  if (timedOut && !(!outcome.ok && outcome.cancelled === true)) outcome = fail('provider_error', 'runtime.approval_timeout', { minutes: waitMinutes() });
  if (declinedOut && !(!outcome.ok && outcome.cancelled === true)) outcome = fail('provider_error', 'runtime.build_declined', { count: buildDeclines });

  // 返事の終わりの片付け: 書きかけの文と、終わりの知らせが来なかった道具を残し、実行役を閉じる
  try {
    const stopped = !outcome.ok && outcome.cancelled === true;
    flushText(stopped, outcome.ok && planSurface !== undefined && planChannel === 'text');
    for (const [rawId, entry] of [...open]) finishTool(rawId, entry, engineText(language, 'runtime.tool_lost'), true);
    open.clear();
    // beat が断ったのに、実行役がその道具の行を出さなかった求め: 返事の終わりで、beat の文の行を 1 つだけ書く
    for (const [rawId, mark] of gates) {
      if (mark.kind !== 'guard' || mark.used) continue;
      const entry: OpenTool = { callId: callIdFor(rawId), name: mark.name, input: mark.input, nested: false };
      toolCount += 1;
      deps.bus.publish({ type: 'tool.call', runId, conversationId, callId: entry.callId, name: entry.name, input: previewJson(entry.input, TOOL_INPUT_PREVIEW_CHARS) });
      finishTool(rawId, entry, '', true);
    }
  } catch (error) { log(`[WARN] Could not save the last part of the reply of run ${runId}: ${clean((error as Error).message)}`); }
  // 計画の道具を MCP で渡せなかった実行役（Codex）: 返事の中の決まった塊を取り出し、実行役が道具を呼んだのと同じ形（行と結果）で、beat の道具に書かせる
  if (outcome.ok && planSurface && planChannel === 'text') {
    const surface = planSurface;
    const taken = planBlocksOf(text.slice(messageFrom));
    for (const block of [...taken, ...unreadPlanBlocks(text, taken)]) {
      try {
        const entry: OpenTool = { callId: callIdFor(`beat_${block.tool}`), name: toolName(block.tool), input: shownInput('input' in block ? block.input : {}), nested: false };
        toolCount += 1;
        deps.bus.publish({ type: 'tool.call', runId, conversationId, callId: entry.callId, name: entry.name, input: previewJson(entry.input, TOOL_INPUT_PREVIEW_CHARS) });
        if ('error' in block) { writeTool(entry, engineText(language, 'runtime.plan_block_unreadable', { block: engineText(language, PLAN_BLOCK_NAME[block.tool]), reason: engineText(language, `runtime.plan_block.${block.error}`) }), true); continue; }
        const result = await surface.call(block.tool, block.input);
        writeTool(entry, shownOutput(result.text), result.isError);
      } catch (error) { log(`[WARN] Could not save the ${block.tool} block of run ${runId}: ${clean((error as Error).message)}`); }
    }
  }
  try { deps.approvals?.closeRun(runId, !outcome.ok && outcome.cancelled === true ? 'stopped' : 'reply_closed'); } catch (error) { log(`[WARN] Could not close the approval requests of run ${runId}: ${clean((error as Error).message)}`); }
  const sessionEnd = held.session?.runtimeSession;
  // 閉じる呼びかけに時間内に答えなかった、またはジョブに入れられなかった実行役は、まだ動いているかもしれない: そのときは返事のあとのファイルを取らない（動いているあいだに取ると、あとで書かれるものを見落とす）
  let stillRunning = false;
  if (held.session && held.runtime) {
    const closing = { runtime: held.runtime, session: held.session };
    stillRunning = !(await bounded('close the runtime session', () => closing.runtime.close(closing.session.id))) || closing.session.containReason !== undefined;
  }
  if (sessionEnd) { try { deps.conversations.setRuntimeSession(conversationId, sessionEnd); } catch (error) { log(`[WARN] Could not remember the runtime session of ${conversationId}: ${clean((error as Error).message)}`); } }
  // 実行役を閉じたあと、前と比べて、この返事のあいだに変わったファイルの一覧を kv に実行ごとに残す（beat の道具の記録 tool_calls・元に戻す対象の file_changes には書かない）
  let changes: RuntimeRunChanges | undefined;
  if (watch && held.session && deps.kv && input.projectId) {
    try {
      const ended = await endWatch(watch, { stillRunning });
      changes = { v: 1, runId, conversationId, projectId: input.projectId, runtime: runtimeId, kind: held.runtime?.kind ?? null, at: deps.kv.now(), outcome: outcome.ok ? 'ok' : outcome.cancelled === true ? 'stopped' : 'failed', ...ended };
      saveRunChanges(deps.kv, changes);
    } catch (error) {
      changes = undefined;
      log(`[WARN] Could not record the files changed during run ${runId}: ${clean((error as Error).message)}`);
    }
  }
  // Build の回で、守りに当たる変化を見た、または見張りを始めたのに返事のあとの一覧が取れなかった: 受け取っていた task_complete は動かさず（関門のコマンドも流さない）、ワーカーに持ち主待ちを頼む（AR-11b-2）
  const lost = building !== undefined && watch !== undefined && held.session !== undefined && changes === undefined;
  // 持ち主の許しが要るファイル（製品の CLAUDE.md・AGENTS.md など。印 guarded）は、この回に beat の道具が書いた中身のまま（Pending で持ち主が通した書き込みを含む）でなければ守りの変化に数える
  const ownWrite = (path: string): boolean => {
    if (!building || !input.projectId || !workRoot) return false;
    try {
      const last = deps.conversations.db.prepare("SELECT after_hash FROM file_changes WHERE project_id = ? AND conversation_id = ? AND path = ? AND created_at >= ? AND action IN ('create', 'modify') ORDER BY id DESC LIMIT 1").get(input.projectId, conversationId, path, turnStarted) as { after_hash: string | null } | undefined;
      return last?.after_hash != null && last.after_hash === sha256(readFileSync(join(workRoot, ...path.split('/'))));
    } catch { return false; }
  };
  const alerted = (changes?.files ?? []).filter(file => file.marks.some(mark => ALERT_MARKS.has(mark)) || (file.marks.includes('guarded') && !ownWrite(file.path)));
  // 一覧は印の付いたものが先に並ぶので、書き切れなかった分（more）に印の付いたものがありうるのは、一覧の全部に印が付いているときだけ
  const overflow = changes && changes.more > 0 && changes.files.every(file => file.marks.length > 0) ? changes.more : 0;
  const commanded = (): boolean => {
    try {
      return deps.conversations.db.prepare("SELECT 1 FROM tool_calls WHERE run_id = ? AND tool = 'shell_run' AND decision = 'allow' UNION ALL SELECT 1 FROM pending_actions WHERE run_id = ? AND tool = 'shell_run' AND status IN ('ran', 'failed') LIMIT 1").get(runId, runId) !== undefined;
    } catch { return true; }
  };
  const guarded: RunGuarded | undefined = building && (changes?.alert || lost || alerted.length > 0) ? {
    paths: alerted.slice(0, 10).map(file => clean(file.path, 300)),
    more: Math.max(0, alerted.length - 10) + overflow,
    git: (changes?.git ?? []).filter(part => GIT_ALERT_PARTS.has(part)),
    unseen: changes ? changes.unseen : true,
    commanded: commanded(),
  } : undefined;
  if (guarded) {
    flags.push('runtime_build_guarded');
    if (building?.run.ended()) log(`[WARN] Did not run the task_complete of run ${runId}: files beat protects changed outside its tools during the turn`);
  }
  // Build の回: 実行役が閉じて、変わったファイルを取ったあとで、受け取っていた task_complete を beat が同じ文脈で本物の道具として動かす（関門のコマンドは beat が流す。A7）。止めた回では動かさない
  if (building && !guarded && !(!outcome.ok && outcome.cancelled === true)) {
    try {
      const finished = await building.run.finish();
      if (finished) {
        const entry: OpenTool = { callId: callIdFor(`beat_${finished.name}`), name: toolName(finished.name), input: shownInput(finished.input), nested: false };
        toolCount += 1;
        deps.bus.publish({ type: 'tool.call', runId, conversationId, callId: entry.callId, name: entry.name, input: previewJson(entry.input, TOOL_INPUT_PREVIEW_CHARS) });
        writeTool(entry, shownOutput(finished.text), finished.isError);
      }
    } catch (error) { log(`[WARN] Could not run the task_complete of run ${runId} after the reply: ${clean((error as Error).message)}`); }
    // 関門のあいだに止められた回は、止めた回として終える
    if (signal.aborted && outcome.ok) outcome = cancelled();
  }
  try {
    // 続きに使う会話の ID（beat が付けたもの・実行役が付けたもの）は、記録に残さない（起動の引数・thread の ID に入っていても伏せる）。一覧の API はこの記録をそのまま返す
    const sessionIds = [sessionStart, sessionEnd, previousSession].filter((id): id is string => typeof id === 'string' && id !== '');
    const seen = changes ? { state: changes.state, files: changes.files.length + changes.more, unchecked: changes.unchecked, git: changes.git, alert: changes.alert, unseen: changes.unseen } : null;
    const record = redactJsonValue({ runtime: runtimeId, kind: held.runtime?.kind ?? null, model: input.model, effort: effort ?? null, permission, resumed, contained: held.session ? held.session.containReason === undefined : null, launch: launch ?? null, plan: planSurface ? planChannel : null, build: building !== undefined, changes: seen });
    const hidden = sessionIds.reduce((json, id) => json.split(id).join('[session]'), redactExact(JSON.stringify(record), secrets));
    deps.runs.setRuntime(runId, JSON.parse(hidden) as unknown);
  } catch (error) { log(`[WARN] Could not record the runtime launch of run ${runId}: ${clean((error as Error).message)}`); }
  // 守りに当たる変更（守るファイル・安全に扱えないパス・リンク・製品の外・git の設定とフック）があれば、実行の記録に印を付け、画面に知らせる。止めも戻しもしない
  if (changes?.alert) {
    flags.push('runtime_changes_guarded');
    try {
      const marked = changes.files.filter(file => file.marks.some(mark => mark !== 'guarded'));
      if (marked.length) {
        const paths = clean(`${marked.slice(0, 3).map(file => file.path).join(', ')}${marked.length > 3 ? ', …' : ''}`, 400);
        deps.bus.publish({ type: 'warning', runId, conversationId, code: 'runtime_changes_guarded', message: engineText(language, 'warn.runtime_changes_guarded', { paths }), params: { paths } });
      }
      if (changes.unseen) deps.bus.publish({ type: 'warning', runId, conversationId, code: 'runtime_changes_unseen', message: engineText(language, 'warn.runtime_changes_unseen'), params: {} });
      for (const [part, key] of [['hooks', 'warn.runtime_git_hooks'], ['config', 'warn.runtime_git_config']] as const) {
        if (changes.git.includes(part)) deps.bus.publish({ type: 'warning', runId, conversationId, code: `runtime_git_${part}`, message: engineText(language, key), params: {} });
      }
      const hidden = changes.git.filter(part => GIT_ALERT_PARTS.has(part) && part !== 'hooks' && part !== 'config');
      if (hidden.length) {
        const parts = clean(hidden.join(', '), 100);
        deps.bus.publish({ type: 'warning', runId, conversationId, code: 'runtime_git_other', message: engineText(language, 'warn.runtime_git_other', { parts }), params: { parts } });
      }
    } catch (error) { log(`[WARN] Could not announce the changes seen in run ${runId}: ${clean((error as Error).message)}`); }
  }

  if (outcome.ok) {
    deps.runs.finish(runId, { ok: true, modelId: input.modelId, model: input.model, attempts: 1, stop: 'end_turn', iterations: 1, toolCalls: toolCount, flags });
    deps.bus.publish({ type: 'run.end', runId, conversationId, ok: true });
    return { ok: true, runId, text, modelId: input.modelId, usage: {}, stop: 'end_turn', workDone: 0, changeDone: 0, iterations: 1, ...(guarded ? { guarded } : {}) };
  }
  const code = outcome.cancelled ? 'provider.cancelled' : `engine.${outcome.key}`;
  const message = outcome.cancelled ? providerText(language, 'cancelled') : engineText(language, outcome.key, outcome.params);
  deps.runs.finish(runId, { ok: false, modelId: input.modelId, model: input.model, attempts: 1, iterations: 1, toolCalls: toolCount, errorKind: outcome.kind, errorMessage: message, flags });
  deps.bus.publish({ type: 'run.end', runId, conversationId, ok: false, errorKind: outcome.kind, errorMessage: message, errorCode: code, ...(outcome.cancelled ? {} : { errorParams: outcome.params }) });
  return { ok: false, runId, text: '', errorKind: outcome.kind, errorMessage: message, errorCode: code, ...(outcome.cancelled ? {} : { errorParams: outcome.params }), retryable: false, ...(guarded ? { guarded } : {}) };
}
