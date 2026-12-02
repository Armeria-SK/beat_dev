// Codex app-server の使う口の型（auth-runtime AR-4）。
// 出どころ: `codex app-server generate-ts`（--experimental なし = 安定の面だけ）を codex-cli 0.172.0 から書き出し、beat が使う分だけを書き写して狭めたもの。
// 試験的な口（`capabilities.experimentalApi` で開くもの）は使わない。beat から送る値は、型の上で「聞く側・読むだけ／作業フォルダの中だけ」に閉じてある:
// 送れる approvalPolicy は on-request だけ（untrusted は公式の文で廃止、never・granular は聞かなくなる）、approvalsReviewer は user だけ、sandbox は read-only / workspace-write だけ。
// 返してよい承認の答えも閉じた一覧だけ（許しを残す答え = execpolicy・network policy の変更は型の上で作れない）。
import { PERMISSIONS, permissionFor, type RuntimePermission } from '../types.ts';

// 本物の確かめ（initialize・account/read・model/list・windowsSandbox/readiness）を 2026-11-26 にした版。1 往復の会話はこの PC では確かめられなかった（Windows の囲いが updateRequired）
export const VERIFIED_VERSION = '0.172.0';

export type RequestId = string | number;

export type JsonObject = { [key: string]: unknown };

// ---- 送るもの（beat → app-server） ----

export interface InitializeParams {
  clientInfo: { name: string; title: string | null; version: string };
  // experimentalApi は false の型だけ。true を書けない
  capabilities: { experimentalApi: false; requestAttestation: false };
}

export interface UserInputText { type: 'text'; text: string; text_elements: [] }

export type SentApprovalPolicy = 'on-request';
export type SentReviewer = 'user';
export type SentSandboxMode = 'read-only' | 'workspace-write';
export type SentSandboxPolicy =
  | { type: 'readOnly'; networkAccess: false }
  | { type: 'workspaceWrite'; writableRoots: []; networkAccess: false; excludeTmpdirEnvVar: false; excludeSlashTmp: false };

export interface PermissionParams {
  approvalPolicy: SentApprovalPolicy;
  approvalsReviewer: SentReviewer;
  sandbox: SentSandboxMode;
  sandboxPolicy: SentSandboxPolicy;
}

// 許可の設定 → 送る値。codex の一覧に無い値は既定（read-only + on-request）。どの値でも approvalPolicy は on-request、approvalsReviewer は user
export function wirePermission(permission: RuntimePermission | string | undefined): PermissionParams {
  const safe = permissionFor('codex', permission);
  if (safe === 'workspace-write') {
    return { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'workspace-write', sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false } };
  }
  return { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'read-only', sandboxPolicy: { type: 'readOnly', networkAccess: false } };
}

// Claude Code の値（default・acceptEdits）を Codex に渡さない。値の一覧は types.ts の PERMISSIONS だけが持つ
export function isClaudeCodePermission(value: unknown): boolean {
  return typeof value === 'string' && (PERMISSIONS['claude-code'] as readonly string[]).includes(value);
}

export interface ThreadStartParams extends Pick<PermissionParams, 'approvalPolicy' | 'approvalsReviewer' | 'sandbox'> {
  cwd: string;
  model?: string;
  ephemeral: false;
  // Build のときだけ（buildThreadConfig が作る形だけ）
  config?: BuildThreadConfig;
}

export interface ThreadResumeParams extends Pick<PermissionParams, 'approvalPolicy' | 'approvalsReviewer' | 'sandbox'> {
  threadId: string;
  cwd: string;
  model?: string;
  excludeTurns: true;
  config?: BuildThreadConfig;
}

// ---- Build（AR-11p）: Codex 自身の道具を切り、読む・書く・コマンドを beat の道具（beat の MCP の口）だけにする ----
// 0.172.0 の本物で確かめた（protocol-notes.md §9）。thread/start・thread/resume の config（安定の面の欄）で、その会話だけに効く。
// apply_patch を切る安定の設定は無い（include_apply_patch_tool は 0.172.0 で「無視」と警告される）→ 読むだけの囲いでは書き換えは必ず承認を求めてくるので、adapter が Build では必ず断る
export const BEAT_MCP_SERVER = 'beat';
// 回ごとの合言葉を Codex に渡す環境変数の名前（引数には載せない。process-manager の runEnv）
export const BEAT_MCP_TOKEN_ENV = 'BEAT_RUN_MCP_TOKEN';
// beat の shell_run の上限（tools.shell.maxTimeoutSec の最大 3600 秒）より長く待つ。Codex の MCP の道具の既定は 60 秒
export const BUILD_TOOL_TIMEOUT_SEC = 3660;
const BUILD_STARTUP_TIMEOUT_SEC = 20;

export const BUILD_LOCKDOWN = {
  'features.shell_tool': false, 'features.unified_exec': false, 'features.view_image': false, 'features.apps': false, 'features.plugins': false,
  'features.browser_use': false, 'features.computer_use': false, 'features.image_generation': false, 'features.multi_agent': false,
  'features.in_app_browser': false, 'features.tool_suggest': false, 'features.goals': false, 'features.sleep_tool': false, 'features.skill_search': false,
  'features.code_mode_host': false, 'features.hooks': false, 'features.memories': false,
  'agents.enabled': false,
  web_search: 'disabled',
} as const;

export interface BeatMcpServerEntry {
  url: string;
  bearer_token_env_var: typeof BEAT_MCP_TOKEN_ENV;
  enabled_tools: string[];
  // beat の道具は Codex の側では聞かせない（中の runToolCall が beat の守りで決める）
  default_tools_approval_mode: 'approve';
  required: true;
  startup_timeout_sec: number;
  tool_timeout_sec: number;
}
export type BuildThreadConfig = typeof BUILD_LOCKDOWN & { mcp_servers: Record<string, BeatMcpServerEntry | { enabled: false }> };

// userServers: 使う人の設定（と信頼した製品の .codex）にある MCP サーバーの名前。どれも、その会話だけ切る
export function buildThreadConfig(url: string, toolNames: readonly string[], userServers: readonly string[]): BuildThreadConfig {
  const off = Object.fromEntries(userServers.filter(name => name !== BEAT_MCP_SERVER).map(name => [name, { enabled: false as const }]));
  return {
    ...BUILD_LOCKDOWN,
    mcp_servers: {
      ...off,
      [BEAT_MCP_SERVER]: {
        url, bearer_token_env_var: BEAT_MCP_TOKEN_ENV, enabled_tools: [...toolNames], default_tools_approval_mode: 'approve', required: true,
        startup_timeout_sec: BUILD_STARTUP_TIMEOUT_SEC, tool_timeout_sec: BUILD_TOOL_TIMEOUT_SEC,
      },
    },
  };
}

// Build の回に来たら止める項目（Codex 自身のシェル・Web・画像・子の担当・動的な道具。切ってあるはずのもの）
export const BUILD_FORBIDDEN_ITEMS: ReadonlySet<string> = new Set(['commandExecution', 'webSearch', 'collabAgentToolCall', 'subAgentActivity', 'dynamicToolCall', 'imageView', 'imageGeneration']);
export const MCP_STARTUP_STATUS = 'mcpServer/startupStatus/updated';
// Build の番の前に来たら Build を出さない注意: beat が会話ごとに渡した設定（Codex は session-flags と書く）を読み飛ばした、と言うもの。
// 持ち主の config.toml の知らない名前（user (...) と書かれる）は Build の閉じ方と関係ないので止めない（0.172.0 で確かめた書き方）
export const BUILD_REFUSING_WARNINGS: ReadonlySet<string> = new Set(['configWarning', 'warning']);
export const BUILD_OVERRIDE_IGNORED = /\bsession-flags:/u;

// turn/start は sandbox（モード）でなく sandboxPolicy（形）を取る。毎回の番にも許可の設定を渡す（番の上書きは次の番の既定にもなるため）
export interface TurnStartParams extends Pick<PermissionParams, 'approvalPolicy' | 'approvalsReviewer' | 'sandboxPolicy'> {
  threadId: string;
  input: UserInputText[];
  cwd: string;
  model?: string;
  effort?: string;
}

export interface ClientMethods {
  initialize: { params: InitializeParams; result: unknown };
  'account/read': { params: { refreshToken: false }; result: unknown };
  'windowsSandbox/readiness': { params: undefined; result: unknown };
  'model/list': { params: { cursor?: string; limit: number }; result: unknown };
  // Build の前に、切る MCP サーバーの名前だけを読む（値は読み捨てる。何も起こさない）
  'config/read': { params: { includeLayers: false; cwd: string }; result: unknown };
  'thread/start': { params: ThreadStartParams; result: unknown };
  'thread/resume': { params: ThreadResumeParams; result: unknown };
  'turn/start': { params: TurnStartParams; result: unknown };
  'turn/interrupt': { params: { threadId: string; turnId: string }; result: unknown };
}
export type ClientMethod = keyof ClientMethods;

// ---- 返す答え（beat → app-server の求めへの返事）。閉じた一覧だけ ----

export type CommandDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel';
export type FileChangeDecision = CommandDecision;
export interface CommandApprovalAnswer { decision: CommandDecision }
export interface FileChangeApprovalAnswer { decision: FileChangeDecision }
// 求められた分だけ、その回だけ（scope は turn だけ。session は返さない）。何も足さないときは permissions が空
export interface PermissionsApprovalAnswer { permissions: { network?: { enabled: boolean | null }; fileSystem?: JsonObject }; scope: 'turn' }
export interface ElicitationDeclineAnswer { action: 'decline'; content: null; _meta: null }
// Build で、beat の口の道具の呼び出しの確かめにだけ返す（中身は beat の runToolCall が決める）
export interface ElicitationAcceptAnswer { action: 'accept'; content: null; _meta: null }
export interface UserInputEmptyAnswer { answers: Record<string, never> }

// ---- 受けるもの（app-server → beat）。形は信用せず、読む側が確かめる。ここは使う欄の名前だけ ----

export const SERVER_REQUEST = {
  command: 'item/commandExecution/requestApproval',
  fileChange: 'item/fileChange/requestApproval',
  permissions: 'item/permissions/requestApproval',
  userInput: 'item/tool/requestUserInput',
  elicitation: 'mcpServer/elicitation/request',
} as const;

// 聞かれても beat の持ち主へは出さず、読み捨てるだけの知らせ（版が上がっても増えるだけで、beat の動きには関わらない）
export const IGNORED_NOTIFICATIONS: ReadonlySet<string> = new Set([
  'thread/started', 'thread/status/changed', 'thread/readState/changed', 'thread/tokenUsage/updated', 'thread/settings/updated', 'thread/name/updated',
  'thread/compacted', 'thread/closed', 'thread/queue/changed', 'thread/goal/updated', 'thread/goal/cleared', 'thread/prediction/updated',
  'turn/started', 'turn/diff/updated', 'turn/plan/updated', 'turn/moderationMetadata',
  'item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded', 'item/reasoning/textDelta', 'item/plan/delta',
  'item/commandExecution/outputDelta', 'item/commandExecution/terminalInteraction', 'item/fileChange/outputDelta', 'item/mcpToolCall/progress',
  'item/autoApprovalReview/started', 'item/autoApprovalReview/completed', 'autoApprovalReview/strictReviewRequired',
  'rawResponseItem/completed', 'rawResponse/completed', 'hook/started', 'hook/completed', 'skills/changed',
  'account/updated', 'account/rateLimits/updated', 'remoteControl/status/changed', 'mcpServer/startupStatus/updated', 'mcpServer/oauthLogin/completed',
  'model/rerouted', 'model/verification', 'model/safetyBuffering/updated', 'app/list/updated', 'fs/changed',
  'modelProvider/authRecoveryStarted', 'modelProvider/authRecoveryCompleted',
]);

// 記録だけして続ける知らせ（文は伏せて 1 行）
export const WARNING_NOTIFICATIONS: ReadonlySet<string> = new Set(['warning', 'configWarning', 'guardianWarning', 'deprecationNotice', 'windows/worldWritableWarning']);

// 道具として扱う項目の種類（item/started・item/completed）。ほかの種類は読み捨てるか、知らない出来事として残す
export const TOOL_ITEM_TYPES: ReadonlySet<string> = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'collabAgentToolCall', 'subAgentActivity']);
export const QUIET_ITEM_TYPES: ReadonlySet<string> = new Set([
  'agentMessage', 'userMessage', 'reasoning', 'plan', 'contextCompaction', 'hookPrompt', 'functionCallOutput', 'imageView', 'imageGeneration', 'sleep', 'enteredReviewMode', 'exitedReviewMode',
]);

export type WindowsSandboxStatus = 'ready' | 'notConfigured' | 'updateRequired';
