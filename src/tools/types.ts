import type { DatabaseSync } from 'node:sqlite';
import type { TSchema } from '@sinclair/typebox';
import type { AppConfig, Language } from '../config/schema.ts';
import type { ImageRef, RunEvent, ToolGate } from '../engine/types.ts';
import type { MemoryStore } from '../memory/store.ts';
import type { ProductMemory } from '../memory/files.ts';
import type { TaskStore } from '../tasks/store.ts';
import type { CuriosityStore } from '../curiosity/store.ts';
import type { SkillStore } from './skills/store.ts';
import type { DownloadNetwork, PageNetwork } from './web/public-page.ts';
import type { SearchThrottle } from './web/search.ts';
import type { EngineHealth } from './web/search/health.ts';
import type { SearchImpersonation } from './web/search/impersonate.ts';
import type { BrowserSession } from './browser/session.ts';
import type { BackgroundJobs } from './shell/background.ts';
import type { AppPaths } from '../paths.ts';
import type { Decision } from './hooks/shell-guard.ts';
import type { Outbound } from './hooks/outbound.ts';
import type { ScopePolicy } from './hooks/scope.ts';
import type { ApprovalPath, PreviewFile } from './approvals.ts';
import type { JudgeFilesFact } from './judge-files.ts';
import type { ShellRuleShape } from './approval-rules.ts';
import type { PermissionMode } from '../shared/permission-mode.ts';
import type { PlanStore } from '../projects/plan.ts';
import type { AcceptanceStore } from '../projects/acceptance.ts';
import type { ProjectStore } from '../projects/store.ts';
import type { Mesh } from '../mesh/index.ts';
import type { QuestionStore } from '../questions/store.ts';
import type { PendingStore } from '../pending/store.ts';

export type ToolEffect = 'read' | 'write' | 'exec' | 'network' | 'meta';

// 確かめ（ask）になった理由の種類。パイプラインは、順 4（製品の中で動かす）と、人のいない実行の外を読んだあとの持ち主行きを、これで見分ける。
// precheck: 道具の事前の判定で、細かい種類が付いていない理由 / code: コードを動かす / policy: 道具ごとの方針の ask / hook: 実行前フック。
// 事前の判定が付ける細かい種類 — outside_read: 許可フォルダの外を読む / outside_write: 外に書く / risky_command: サービスの操作・リモートの設定 /
// egress: 外とやり取りする・外のコードを入れる・外を読んだあとの送信 / git_write: git が書く / opaque: 中身や行き先が判定できない / persona: 人格・スキルの書き込み /
// owner: 持ち主が書いた確かめ / web: Web の道具の事前の確かめ。
// 種類の付かない理由・知らない種類は、自動では通さない（新しい確かめを足したときに、黙って自動になることを防ぐ）
export type AskKind =
  | 'precheck' | 'code' | 'policy' | 'hook'
  | 'outside_read' | 'outside_write' | 'risky_command' | 'egress' | 'git_write' | 'opaque' | 'persona' | 'owner' | 'web';

// agent: 親の担当から任された子の担当の実行（agent_run が始める。深さ 1）
export type RunKind = 'chat' | 'task' | 'review' | 'agent';

export interface ToolOutput {
  content: string;
  isError?: boolean;
  fullRef?: string;
  // この結果の文に、相手側の文字が 1 つも入らないとき（アプリの決まった文と、自分が書いたものだけ）にだけ付ける。成功した結果でも「外から読んだ」印を付けない。相手の文字が 1 字でも入りうるなら付けない
  noRemoteContent?: boolean;
  // この結果が外の中身を持ち込んだ（実行の結果を見てからでないと分からないとき。file_search が downloads/ の下の行を返したときなど）。パイプラインは「外から読んだ」印を付ける。印を付ける向きにしか働かない（付けない・外す効果は無い）
  fetched?: boolean;
  // この結果に添える画像（image_view）。エンジンが道具の結果の発言に持たせて保存し、画像を読めるモデルにだけ渡す。失敗（isError）の結果の画像は保存しない。tool.result の出来事・tool_calls の行・output_preview には入れない（文字だけ）
  images?: ImageRef[];
  exitCode?: number;
  keepTail?: boolean;
  pushRefused?: boolean;
  pushCheckUnavailable?: boolean;
  timedOut?: boolean;
}

export interface PreCheck {
  decision: Decision;
  reasons: string[];
  details?: string[];
  // 見つけたパスごとの判定（details と同じ材料を構造で。Pending の再実行で、承認のあとに新しい確かめが出たかを比べるのに使う。recheckOf / newChecks）
  paths?: ApprovalPath[];
  pathsMore?: number;
  // ask の理由の種類（理由ごとに付ける。付けなければ pipeline が precheck とみなして、自動では通さない）
  askKinds?: AskKind[];
  // 確かめで見せるコードのファイル
  preview?: PreviewFile[];
  // 見せたファイルの中身の指紋。承認のあと実行の前にもう一度判定して、変わっていたら実行しない
  bind?: string;
  // 判定役に見せる、動かすファイルの伏せた写し（P2）。読めないなどで見せられなければ problem
  judgeFiles?: JudgeFilesFact;
  // シェル: コマンドの git がすべて、設定に core.hooksPath の無い 1 つのリポジトリのもので、そのリポジトリ自身のフックの置き場所。許されたときだけ、git のフックをここに向ける
  ownHooksDir?: string;
  // 事前の判定: この呼び出しが外の中身を持ち込む（シェルの取得・doc_read・downloads/ の下を読む道具など。シェルは git の fetch・pull・clone、パッケージの導入を含む）。実行したら、パイプラインは「外から読んだ」印を付ける（通信の道具と同じ）
  fetched?: boolean;
  // 事前の判定: この呼び出しが外へ送りうる / 消しうる。MCP の道具の申告（outbound.ts の outboundOfCall が読む）
  sends?: boolean;
  removes?: boolean;
  // 事前の判定: この呼び出しがページのフォームを送る（ブラウザの押す・入れるが、要素を調べて決める。9-1b）。送るに数え（outbound.ts）、会話の外では断って質問票へ（pipeline.ts）
  submits?: boolean;
  outbound?: Outbound;
  writes?: string[];
  cwd?: string;
  places?: string[];
  created?: string[];
  readPaths?: string[];
  pushes?: Array<{ dir: string | null; parsed?: boolean }>;
  gitStaging?: true;
  // シェル: どの文も、beat が書いたファイルを名指しで戻すだけの git restore（outbound.ts の onlyBeatOwnRestores）。判定役が切のとき、list.git_moves の確かめの種類 code を通してよい条件
  ownRestore?: true;
  // シェル: ref を消す・動かす git の文がある（no-judge.ts の movesGitRefs）。判定役が切のときは持ち主に聞く
  gitRefMove?: true;
  reasonKeys?: string[];
  productRun?: 'product-code' | 'product-git';
  ownerReason?: string;
  // シェルが触る場所に当たった、パスの ask の決まり（書かれたままの文字）。あれば、決まりの ask と同じく持ち主に聞く
  askRules?: string[];
  // J-5: the shape a "don't ask again in this product" rule would have (shell.ts only; built from the parsed statements, never from the model)
  ruleShape?: ShellRuleShape;
}

// 実行の直前に、パイプライン（承認なし）または Pending の再実行（replay.ts）が道具へ渡す、この 1 回の呼び出しの承認の結果
export interface ExecuteInfo {
  // 持ち主が、この呼び出しの「今回だけ」の確かめ（コードを動かす確かめ）を許した
  approvedOnce: boolean;
  // 許したときに持ち主に見せた事前の判定
  check?: PreCheck;
  // Pending で承認された呼び出しで、再実行の前の再判定が比べて一致した bind（承認のときに見せたものの指紋）。道具は実行の直前の探し直しで、同じ指紋になることをもう一度確かめて、違えば実行しない。
  bind?: string;
  // この呼び出しの id（モデルが付けたもの。agent_run が、画面の agent.state をどの呼び出しの行に結ぶかに使う）
  callId?: string;
  pushCheck?: { tips: readonly string[]; required: boolean };
  fetched?: boolean;
}

export interface ToolContext {
  runId: string;
  conversationId: string;
  kind: RunKind;
  signal: AbortSignal;
  stopSignal?: AbortSignal | undefined;
  config: AppConfig;
  paths: AppPaths;
  policy: ScopePolicy;
  workspace: string;
  home?: string | undefined;
  project?: { id: string; root?: string | undefined; productRoot?: string | undefined; worktree?: { branch: string } | undefined } | undefined;
  // beat 8-2: このタスクは beat の作業コピー（linked worktree）で動く。project.root はその作業コピー、productRoot は本体（この実行からは書けない）
  place?: RunPlace | undefined;
  // 振り返りの実行だけ: 記憶の道具が書く製品の id（振り返りの会話の製品。作業フォルダは渡さない）
  memoryProject?: string | undefined;
  // 振り返りの実行だけ: 依頼文の記録の中身（見出し・札を外したもの）と、持ち主の発言（添付を外したもの、1 発言 1 要素）。記憶の道具が、記録に触れていない記憶を直さない・消さないために照らす
  reviewEvidence?: { record: string; owner: readonly string[] } | undefined;
  taint: { tainted: boolean; sources: string[] };
  // この会話が、これまでの実行のどこかで「よそから来た文を読んだ」ことがあるか（taint はこの実行だけ。これは会話ぜんぶ。読めないときは「ある」側）。
  // 無いとき（試験など）は「ない」として扱う。browser_open の事前の確かめが、この実行で読んでいなくても、会話が読んだあとなら確かめるために見る
  conversationTainted?: (() => boolean) | undefined;
  // 持ち主が自分で書いた文の束（9-1b の D-7）。会話はその会話の持ち主の発言（添付を除く）、タスクは持ち主の頼み（owner_request）、子の担当は親のもの。
  // AI が書いた文・Web の中身・添付は入らない。ブラウザの押す・入れるが、持ち主が書いた URL のサイトかを見るのに使う。無い・読めないときは空とみなす
  ownerText?: (() => string[]) | undefined;
  // この実行で、検索が自動アクセスの判定（ボット判定）で続けて止められた回数（成功・別の失敗で 0 に戻る）
  searchBlocks?: number | undefined;
  // この実行で、task_create で作った・task_update で触ったタスクの id（会話の実行が終わるとき、会話で進んだ分を渡す先を決める）
  touchedTasks?: Set<string> | undefined;
  log: (line: string) => void;
  services?: {
    db: DatabaseSync; memory: MemoryStore; emit: (event: RunEvent) => void;
    tasks?: TaskStore | undefined; curiosity?: CuriosityStore | undefined; skills?: SkillStore | undefined; plans?: PlanStore | undefined; mesh?: Mesh | undefined;
    acceptance?: AcceptanceStore | undefined; projects?: ProjectStore | undefined; questions?: QuestionStore | undefined; memoryFiles?: ProductMemory | undefined;
    // 持ち主へのお知らせ（同じ dedupKey は 1 日に重ねない）
    notify?: ((input: { kind: 'info' | 'health_alert'; title: string; body?: string; link?: string; dedupKey: string }) => unknown) | undefined;
    web?: { network?: PageNetwork | undefined; download?: DownloadNetwork | undefined; throttle?: SearchThrottle | undefined; health?: EngineHealth | undefined; impersonation?: SearchImpersonation | undefined } | undefined;
    // ブラウザの道具（browser_*）が使う、全会話で 1 つのブラウザ。無ければ道具は「ブラウザが無い」で失敗する
    browser?: BrowserSession | undefined;
    background?: BackgroundJobs | undefined;
    pending?: Pick<PendingStore, 'row' | 'withdraw'> | undefined;
  } | undefined;
  task?: { id: string; control: TaskControl } | undefined;
  // 道具の結果を返せる量の上限（見積もりのトークン。モデルのコンテキストの残りに合わせて、エンジンが呼ぶたびに決める）。
  // 文字数の上限（pipeline.ts の TOOL_OUTPUT_LIMIT = 16,000 文字）とは別で、先に達した方で切る。無ければ文字数の上限だけ
  outputTokens?: number | undefined;
  contextAvailable?: number | undefined;
  // いまモデルを呼んでいる（この道具の結果を次に読む）モデル。エンジンが道具を呼ぶ直前に入れる（鎖で替わったら替わる）。vision は設定の models[].vision。無い（試験・ほかの呼び方）なら、画像を読めないとみなす
  model?: { id: string; vision: boolean } | undefined;
  // この実行では渡さず、呼ばれても拒否する道具の名前（例: 整理の振り返りでは memory_forget）
  forbiddenTools?: ReadonlySet<string> | undefined;
  // 会話のチャットの実行が始まったときの権限モード（段 8b）。無ければ auto。実行に効くのは、これと会話のいまのモードの厳しい方（pipeline.ts の effectiveMode）
  permissionMode?: PermissionMode | undefined;
  noteCreated?: ((path: string) => void) | undefined;
  isCreated?: ((path: string) => boolean) | undefined;
  toolWindow?: (() => () => void) | undefined;
  // agent_run: 子の担当を始めて、終わるまで待つ（チャット・許したタスクの実行にだけ付く。子の実行には付かない = 深さ 1）。結果は区切りで包んだ答え。失敗は isError
  agent?: ((input: AgentRunInput, callId?: string) => Promise<ToolOutput>) | undefined;
  runTool?: ((name: string, input: unknown) => Promise<ToolRunResult>) | undefined;
  reachable?: (() => ToolDef[]) | undefined;
  deferred?: { loaded: ReadonlySet<string>; sent: ReadonlySet<string>; list: () => ToolDef[]; load: (names: readonly string[]) => void } | undefined;
  // TE-6: この会話で読んだ・書いたファイルの中身の指紋（kv の file-reads:<会話>）。file_edit・上書きの file_write が、読んでいない・読んだあと変わったファイルを断るのに使う。無ければ ctx ごとのメモリ
  fileReads?: FileReadLog | undefined;
  // TE-6: いまモデルへ送っている発言にある道具の結果の呼び出しの id（エンジンが呼ぶたびに入れ直す。結果の無い呼び出しに足した「動かしていない」は入れない）
  sentCalls?: (() => ReadonlySet<string>) | undefined;
  // 子の担当の実行: 親の実行（権限・taint・承認の表示先の元）
  parent?: { runId: string; conversationId: string; kind: RunKind; title: string; taskId?: string | undefined } | undefined;
  scout?: true | undefined;
  scoutFetches?: { n: number } | undefined;
  // beat R (D1): 調べる実行の部分（見た URL・開けたページ・記録ごとの数）。Pending にも判定役にも回さない
  research?: import('../research/evidence.ts').ResearchSession | undefined;
  // beat 8-6a: 人のいない直す実行（その回だけの製品の写しで動く。place.kind は 'fix'）。Pending に積めないが、判定役は呼べる（D-11）
  fix?: true | undefined;
  // 直す実行のプロセスの入れ物（os/run-job.ts）。シェルが起こしたプロセスを入れる。直す実行でこれが無ければシェルは動かさない
  fixJob?: { add(child: import('node:child_process').ChildProcess): void } | undefined;
}

export interface FileReadLog { get(path: string): string | undefined; set(path: string, hash: string): void }

export interface RunPlace { kind: 'worktree' | 'fix'; id: string; productRoot: string; branch: string; base: string; ceiling: string }

export interface ToolRunResult { output: ToolOutput; decision: Decision; decidedBy: string; gate?: ToolGate }

export interface AgentRunInput { task: string; tools?: string[] | undefined; title?: string | undefined }

export type TaskControl =
  | { outcome: 'none' }
  | { outcome: 'complete'; summary: string; notify: boolean; held?: number[] }
  | { outcome: 'checkpoint'; note: string; nextAction: string }
  | { outcome: 'question'; question: string }
  | { outcome: 'yield'; reason: string }
  | { outcome: 'failed'; reason: string }
  | { outcome: 'await_pending'; ids: number[] };

// 説明を変える実行の場（beat 8-6b: 製品が Research and pre-fix か）
export interface DescribeScope { fixProduct?: boolean }

export interface HeldValue { source: string; value: string }

export interface ToolDef<I = any> {
  name: string;
  description: string;
  // 設定で変わる説明（モデルへ渡すときに description の代わりに使う）
  describe?: (config: AppConfig, scope?: DescribeScope) => string;
  input: TSchema;
  effect: ToolEffect;
  allowedIn: readonly RunKind[];
  preCheck?: (input: I, ctx: ToolContext) => PreCheck | Promise<PreCheck>;
  // 振り返りの実行が外から読んだ内容（Web・添付）のあとなら断る道具（記憶・スキルの書き込み。振り返りには承認する人がいない）。ほかの実行では、外を読んだことで聞き方を変えない
  denyInReviewAfterOutside?: boolean;
  // 効果は network のまま、ファイルも書く道具（web_download）。計画モードでは書き込みと同じに断り（planAllows）、振り返りでも断り（reviewAllows。効果が何でも）、外から読んだ内容のあとは書き込みと同じに確かめる
  writesFiles?: true;
  // この呼び出し（引数の確かめを通ったあと）が外へ出るか。true なら、効果が network でなくても、外から読んだ印（動かしたら付く）と、自動承認で外を読んだ会話の毎回の確かめを network と同じにする。効果・計画モード・振り返りの扱いは変えない。投げる・false 以外を返すときは外へ出るとみなす
  networkCall?: (input: I) => boolean;
  // 外の MCP サーバーの道具（src/mcp/tool.ts が付ける）。計画モードには渡さない（planAllows）
  mcp?: { server: string; tool: string };
  // ブラウザで押す・入れるなど、ページの中で送信になりうる操作の道具（6b の browser_click / browser_type）。計画モードには渡さない（planAllows）。
  // 送るに数えるか・会話の外で断るかは、事前の判定を持つ道具ではその PreCheck.submits で決める（9-1b）。持たない道具はこの印で決める（outbound.ts の submitsOf）
  submits?: true;
  planOk?: true;
  replayable?: false;
  redact?: (text: string) => string;
  // 承認の札で印に替える、beat が持っている鍵の値と、その出どころの名前（redact の代わりに使う。redact は形でも伏せ、実行される値を隠しうるため）
  held?: () => readonly HeldValue[];
  projectOnly?: true;
  // projectOnly の道具のうち、製品の会話・タスクの振り返り（memoryProject のある振り返り）でも使えるもの（製品の記憶の道具）
  productReview?: true;
  scoutOnly?: true;
  // beat R: 調べる実行（ctx.research）でだけ渡る道具
  researchOnly?: true;
  acceptanceState?: 'draft' | 'frozen';
  summarize?: (input: I, language: Language) => { title: string; body: string; cwd?: string };
  // 持ち主のフック（実行前・実行後）に渡す入力の形。値を渡してはいけない欄（browser の password）を伏せる。無ければ入力をそのまま渡す
  hookInput?: (input: I) => unknown;
  execute: (input: I, ctx: ToolContext, info?: ExecuteInfo) => Promise<ToolOutput>;
}
