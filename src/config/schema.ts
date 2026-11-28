import { Type, type Static } from '@sinclair/typebox';
import { RESEARCH_LANGUAGES, RESEARCH_LIMIT_RANGE, RESEARCH_MODES, RESEARCH_WHEN } from '../shared/research-languages.ts';
import { DEFAULT_SEARCH_ENGINES, SEARCH_ENGINE_IDS } from '../shared/search-engines.ts';

export const ProviderKind = Type.Union([
  Type.Literal('anthropic'),
  Type.Literal('openai_compatible'),
]);

export const ServerKind = Type.Union([
  Type.Literal('lmstudio'),
  Type.Literal('llamacpp'),
  Type.Literal('vllm'),
  Type.Literal('tabbyapi'),
  Type.Literal('openrouter'),
  Type.Literal('openai'),
  Type.Literal('gemini'),
  Type.Literal('generic'),
]);

export const ProviderConfig = Type.Object({
  id: Type.String({ pattern: '^[a-z0-9][a-z0-9_-]{0,39}$' }),
  kind: ProviderKind,
  baseUrl: Type.Optional(Type.String({ maxLength: 2048 })),
  apiKeyEnv: Type.Optional(Type.String({ pattern: '^[A-Z][A-Z0-9_]{0,63}$' })),
  server: Type.Optional(ServerKind),
  maxParallel: Type.Integer({ minimum: 1, maximum: 8, default: 1 }),
  timeoutMs: Type.Integer({ minimum: 1000, maximum: 3_600_000, default: 600_000 }),
}, { additionalProperties: false });

const EFFORT_PATTERN = '^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$';

// 外の実行役（Claude Code・Codex など、モデルの呼び出しも道具の実行も自分でやる各社の公式のプログラム）の種類。窓口と、種類ごとの作り手の置き場は src/runtimes/registry.ts
export const RUNTIME_KINDS = ['claude-code', 'codex'] as const;
export const RuntimeKind = Type.Union(RUNTIME_KINDS.map(kind => Type.Literal(kind)));
export type RuntimeKind = (typeof RUNTIME_KINDS)[number];

// 提供元の ID と同じ書き方（誤りの文も、同じ pattern の文を使う）
const RUNTIME_ID_PATTERN = '^[a-z0-9][a-z0-9_-]{0,39}$';

export const RuntimeConfig = Type.Object({
  id: Type.String({ pattern: RUNTIME_ID_PATTERN }),
  kind: RuntimeKind,
  // 書かなければ切れている（使う人が入れて、確かめてから入れる）
  enabled: Type.Boolean({ default: false }),
  // 実行ファイルの場所（任意。絶対パス）。書かなければ PATH の名前から探す
  executablePath: Type.Optional(Type.String({ maxLength: 1024 })),
  // 起こすときの許可の設定。値は実行役ごとの決まった一覧（src/runtimes/types.ts の PERMISSIONS）だけ。無い・知らない値は既定の設定で起こす
  permission: Type.Optional(Type.String({ maxLength: 40 })),
}, { additionalProperties: false });

// モデルの 1 件は、提供元（provider）か外の実行役（runtime）のどちらか 1 つを指す（両方・どちらも無しは設定の誤り。store.ts の findings）。
// 形の検査は両方を任意にして、型のほうで 2 つの形の和にする。実行役のモデルは型の上で provider を持たないので、読み手が提供元の存在を前提にすると tsc が挙げる
export const ModelConfig = Type.Object({
  id: Type.String({ pattern: '^[a-z0-9][a-z0-9_.-]{0,63}$' }),
  label: Type.Optional(Type.String({ maxLength: 80 })),
  provider: Type.Optional(Type.String()),
  runtime: Type.Optional(Type.String()),
  model: Type.String({ minLength: 1, maxLength: 200 }),
  contextLength: Type.Optional(Type.Integer({ minimum: 1024, maximum: 10_000_000 })),
  maxOutputTokens: Type.Optional(Type.Integer({ minimum: 256, maximum: 200_000 })),
  vision: Type.Boolean({ default: false }),
  temperature: Type.Optional(Type.Number({ minimum: 0, maximum: 2 })),
  // 考える深さとして選べる値（OpenAI 互換は reasoning_effort、Anthropic は output_config.effort に送る）。書かなければ、確認で分かった値
  // （OpenAI 互換のサーバーの supported_reasoning_efforts、Anthropic の Models API の capabilities.effort）を使う
  efforts: Type.Optional(Type.Array(Type.String({ pattern: EFFORT_PATTERN }), { maxItems: 8 })),
}, { additionalProperties: false });

export const ServerConfig = Type.Object({
  host: Type.String({ default: '127.0.0.1' }),
  port: Type.Integer({ minimum: 1, maximum: 65535, default: 4777 }),
  origins: Type.Array(Type.String({ maxLength: 300 }), { default: [] }),
  tailscaleLogins: Type.Array(Type.String({ maxLength: 256 }), { default: [] }),
}, { additionalProperties: false });

export const RoutingConfig = Type.Object({
  chat: Type.Array(Type.String(), { default: [] }),
  background: Type.Array(Type.String(), { default: [] }),
  judge: Type.Optional(Type.Array(Type.String())),
  judgeMode: Type.Optional(Type.Union([Type.Literal('on'), Type.Literal('off')])),
  scout: Type.Optional(Type.Array(Type.String())),
  research: Type.Optional(Type.Array(Type.String())),
  retriesPerModel: Type.Integer({ minimum: 0, maximum: 5, default: 2 }),
}, { additionalProperties: false });

export const AVATAR_SHAPES = [
  'pebble', 'triangle', 'diamond', 'bean', 'cloud', 'droplet', 'heart', 'star', 'crescent', 'capsule',
  'square', 'puddle', 'ghost', 'bunny', 'cat', 'bear', 'mushroom', 'bell', 'peanut', 'comet',
] as const;

export const LANGUAGES = ['en'] as const;
export type Language = (typeof LANGUAGES)[number];
export const DEFAULT_LANGUAGE: Language = 'en';

export const RootConfig = Type.Object({
  path: Type.String({ minLength: 1, maxLength: 1024 }),
  mode: Type.Union([Type.Literal('read'), Type.Literal('write')]),
}, { additionalProperties: false });

export const CommandHookConfig = Type.Object({
  matcher: Type.String({ minLength: 1, maxLength: 200 }),
  command: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  timeoutMs: Type.Integer({ minimum: 100, maximum: 120_000, default: 30_000 }),
  onError: Type.Union([Type.Literal('deny'), Type.Literal('ask')], { default: 'deny' }),
  enabled: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

const ProtectPatterns = Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), { maxItems: 200 });

export const BuiltinHookConfig = Type.Object({
  matcher: Type.String({ minLength: 1, maxLength: 200 }),
  builtin: Type.Literal('protect-files'),
  always: ProtectPatterns,
  enabled: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

export const HookConfig = Type.Union([CommandHookConfig, BuiltinHookConfig]);

// tools.browser.sites の 1 件の書き方（小文字のホスト名。先頭の = は「そのホストだけ」）。画面の文（friendly.ts）も同じ式を使う
export const BROWSER_SITE_PATTERN = '^=?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z0-9-]{2,63}$';

export function ToolsConfig() {
  return Type.Object({
    roots: Type.Array(RootConfig, { default: [{ path: 'workspace', mode: 'write' }] }),


    // 許可の決まり（Claude Code と同じ「道具(指定)」の書き方。src/tools/permission-rules.ts）。deny → ask → allow の順に効く。
    // 今までの tools.deny・tools.outsideRoots・tools.shell.allow/ask/deny・tools.browser.sites は、読むときにここへ移す（config/legacy.ts。config/permissions.ts が同じ効き目の値を作る）
    permissions: Type.Object({
      allow: Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), { maxItems: 500, default: [] }),
      ask: Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), { maxItems: 500, default: [] }),
      deny: Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), { maxItems: 500, default: ['~/.ssh', '~/.aws', '~/.gnupg'].flatMap(p => [`file_read(${p})`, `file_write(${p})`]) }),
    }, { additionalProperties: false, default: {} }),
    shell: Type.Object({
      enabled: Type.Boolean({ default: true }),
      shell: Type.Union([Type.Literal('auto'), Type.Literal('pwsh'), Type.Literal('powershell'), Type.Literal('bash'), Type.Literal('sh')], { default: 'auto' }),
      timeoutSec: Type.Integer({ minimum: 1, maximum: 3600, default: 120 }),
      maxTimeoutSec: Type.Integer({ minimum: 1, maximum: 3600, default: 600 }),
      outputCapBytes: Type.Integer({ minimum: 1024, maximum: 4 * 1024 * 1024, default: 65536 }),



      envAllow: Type.Array(Type.String(), { default: [] }),
    }, { additionalProperties: false, default: {} }),
    hooks: Type.Object({
      preToolUse: Type.Array(HookConfig, { default: [] }),
      postToolUse: Type.Array(CommandHookConfig, { default: [] }),
    }, { additionalProperties: false, default: {} }),
    web: Type.Object({
      fetch: Type.Boolean({ default: true }),
      // auto: engines の先を少しずつ同時に試す（src/tools/web/search/metasearch.ts）
      search: Type.Union([Type.Literal('auto'), Type.Literal('off')], { default: 'auto' }),
      engines: Type.Array(Type.Union(SEARCH_ENGINE_IDS.map(id => Type.Literal(id))), { minItems: 1, maxItems: SEARCH_ENGINE_IDS.length, uniqueItems: true, default: [...DEFAULT_SEARCH_ENGINES] }),
      region: Type.String({ default: 'jp-jp', maxLength: 10 }),
      maxSearchesPerHour: Type.Integer({ minimum: 1, maximum: 600, default: 30 }),
      // auto: 検索の頼みを TLS まで Chrome に似せる（impit。読めなければ頭の行だけ）。off: impit を読み込まない
      impersonate: Type.Union([Type.Literal('auto'), Type.Literal('off')], { default: 'auto' }),
    }, { additionalProperties: false, default: {} }),
    // 道具ごとの方針（道具の名前 → allow / ask / block）。今の判定に厳しさを足すだけで、緩める道は無い。書かない道具は allow（src/tools/tool-policy.ts）
    policies: Type.Record(Type.String(), Type.Union([Type.Literal('allow'), Type.Literal('ask'), Type.Literal('block')]), { default: {} }),
    // 子の担当（agent_run）。既定は無効で、無効のあいだは今までと同じ（道具もモデルに渡らない）。深さは 1 で固定（設定にしない）
    agent: Type.Object({
      enabled: Type.Boolean({ default: false }),
      // タスクの実行からも使えるか（既定は会話だけ）
      inTasks: Type.Boolean({ default: false }),
      // 1 回の親の実行で始められる子の数
      maxPerRun: Type.Integer({ minimum: 1, maximum: 5, default: 3 }),
      // 子 1 本の時間の上限（秒）
      timeoutSec: Type.Integer({ minimum: 60, maximum: 3600, default: 600 }),
    }, { additionalProperties: false, default: {} }),
    // ブラウザの道具（browser_open など。src/tools/browser/）。既定は無効で、無効のあいだは今までと同じ（道具もモデルに渡らない）
    browser: Type.Object({
      enabled: Type.Boolean({ default: false }),
      // 使うブラウザ。auto は手元の Chrome。path は executablePath の実行ファイル（Chromium 系。Edge は使わない）
      channel: Type.Union([Type.Literal('auto'), Type.Literal('chrome'), Type.Literal('path')], { default: 'auto' }),
      executablePath: Type.String({ default: '', maxLength: 1024 }),
      headless: Type.Boolean({ default: true }),
      // 操作（クリック・入力）を許すサイトは、tools.permissions.allow の browser_act(domain:…)（config/permissions.ts の browserSitesOf）

      limits: Type.Object({
        maxTabs: Type.Integer({ minimum: 1, maximum: 8, default: 3 }),
        navigationTimeoutSec: Type.Integer({ minimum: 5, maximum: 120, default: 30 }),
        actionTimeoutSec: Type.Integer({ minimum: 1, maximum: 60, default: 10 }),
        idleCloseMinutes: Type.Integer({ minimum: 1, maximum: 120, default: 10 }),
        pageChars: Type.Integer({ minimum: 2000, maximum: 100_000, default: 20_000 }),
        maxMbPerMinute: Type.Integer({ minimum: 1, maximum: 500, default: 50 }),
      }, { additionalProperties: false, default: {} }),
    }, { additionalProperties: false, default: {} }),
  }, { additionalProperties: false, default: {} });
}

// 通知の種類（src/notify/notifications.ts の NotificationKind と同じ 7 つ。tests/notify-config.test.ts が一致を確かめる）
export const NOTIFICATION_KINDS = ['task_done', 'task_waiting', 'task_failed', 'approval_needed', 'question_new', 'health_alert', 'info'] as const;
export const NotificationKindSchema = Type.Union(NOTIFICATION_KINDS.map(k => Type.Literal(k)));
// 外の送り先へ送る種類の既定（持ち主の手が要るもの）
export const DEFAULT_NOTIFY_KINDS = ['task_waiting', 'task_failed', 'approval_needed', 'health_alert'] as const;

// 外の送り先（webhook）。URL と token は設定に書かず、環境変数の名前（urlEnv・tokenEnv）だけを書く。値は .env に入れる（画面から入れられる）
export const NotifyChannelConfig = Type.Object({
  id: Type.String({ pattern: '^[a-z][a-z0-9-]{0,23}$' }),
  kind: Type.Union([Type.Literal('webhook')]),
  urlEnv: Type.String({ pattern: '^[A-Z][A-Z0-9_]{0,63}$' }),
  tokenEnv: Type.Optional(Type.String({ pattern: '^[A-Z][A-Z0-9_]{0,63}$' })),
  kinds: Type.Array(NotificationKindSchema, { minItems: 1, maxItems: NOTIFICATION_KINDS.length, uniqueItems: true, default: [...DEFAULT_NOTIFY_KINDS] }),
  enabled: Type.Boolean({ default: true }),
  includeBody: Type.Boolean({ default: false }),
}, { additionalProperties: false });

// 固定の歯止め。範囲の外は丸めずに、読み込みで断る（範囲の端が絶対の上限）
export const NotifyConfig = Type.Object({
  channels: Type.Array(NotifyChannelConfig, { default: [], maxItems: 8 }),
  publicBaseUrl: Type.String({ default: '', maxLength: 2048 }),
  limits: Type.Object({
    maxChannels: Type.Integer({ minimum: 1, maximum: 8, default: 4 }),
    maxSendsPerHour: Type.Integer({ minimum: 1, maximum: 120, default: 30 }),
    timeoutMs: Type.Integer({ minimum: 1000, maximum: 15_000, default: 5000 }),
    retries: Type.Integer({ minimum: 0, maximum: 2, default: 1 }),
    failsBeforeAlert: Type.Integer({ minimum: 1, maximum: 10, default: 3 }),
  }, { additionalProperties: false, default: {} }),
}, { additionalProperties: false, default: {} });

// 外の MCP サーバー（道具を足す、別のプログラム。F8）。URL と秘密は設定に書かず、環境変数の名前（env・headers の右側）だけを書く。値は .env に入れる（画面から入れられる）。
// 道具の方針（allow / ask / block）は tools.policies の「mcp_<id>_<道具>」で持つ。この設定は、どの道具を登録するか（tools）と、どう確かめるか（effect・sends・removes）だけを持つ
export const MCP_ID_PATTERN = '^[a-z][a-z0-9]{0,15}$';
// __proto__ / constructor / prototype は、オブジェクトの継承と紛れるので使えない
export const MCP_TOOL_KEY_PATTERN = '^(?!(?:__proto__|constructor|prototype)$)[A-Za-z0-9_.-]{1,64}$';
export const MCP_ENV_NAME_PATTERN = '^[A-Za-z_][A-Za-z0-9_]{0,26}$';
export const MCP_HEADER_NAME_PATTERN = '^[A-Za-z][A-Za-z0-9-]{0,26}$';
const ENV_VAR_PATTERN = '^[A-Z][A-Z0-9_]{0,63}$';

export const McpToolEntry = Type.Object({
  // 道具の on / off。書かなければ on。設定に名前が無い道具は、登録しない（off と同じ）。
  // （Record の中の値には、TypeBox の既定値が入らないので、既定は読む側が「false でなければ on」と決める）
  enabled: Type.Optional(Type.Boolean()),
  // 持ち主の申告。書かなければ「外へ出る（network）・送りうる」として確かめる
  effect: Type.Optional(Type.Union([Type.Literal('read'), Type.Literal('write'), Type.Literal('network')])),
  sends: Type.Optional(Type.Boolean()),
  removes: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

// 1 つの MCP サーバー。transport ごとに使う項目が違う（stdio: command・cwd・env / http: url・headers）。
// 使わない項目や必須の項目は、形の検査（TypeBox の Union は既定値を入れないため、1 つの形にしている）の後の内容の検査（config/store.ts の mcpFindings）が確かめる
export const McpServerConfig = Type.Object({
  id: Type.String({ pattern: MCP_ID_PATTERN }),
  transport: Type.Union([Type.Literal('stdio'), Type.Literal('http')]),
  enabled: Type.Boolean({ default: true }),
  tools: Type.Record(Type.String({ pattern: MCP_TOOL_KEY_PATTERN }), McpToolEntry, { default: {}, maxProperties: 64 }),
  // stdio: [プログラム, 引数…]。シェルは通さない
  command: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), { minItems: 1, maxItems: 32 })),
  // stdio: 絶対パスだけ
  cwd: Type.Optional(Type.String({ maxLength: 1024 })),
  // stdio: 子に渡す環境変数（子での名前 → .env の変数名）
  env: Type.Record(Type.String({ pattern: MCP_ENV_NAME_PATTERN }), Type.String({ pattern: ENV_VAR_PATTERN }), { default: {}, maxProperties: 16 }),
  // http: https、またはこの PC（loopback）の http
  url: Type.Optional(Type.String({ maxLength: 500 })),
  // http: 見出し（名前 → .env の変数名）
  headers: Type.Record(Type.String({ pattern: MCP_HEADER_NAME_PATTERN }), Type.String({ pattern: ENV_VAR_PATTERN }), { default: {}, maxProperties: 8 }),
}, { additionalProperties: false });
// 固定の歯止め。範囲の外は丸めずに、読み込みで断る（範囲の端が絶対の上限）
export const McpConfig = Type.Object({
  servers: Type.Array(McpServerConfig, { default: [], maxItems: 8 }),
  limits: Type.Object({
    maxServers: Type.Integer({ minimum: 1, maximum: 8, default: 4 }),
    maxToolsPerServer: Type.Integer({ minimum: 1, maximum: 64, default: 32 }),
    callTimeoutMs: Type.Integer({ minimum: 5000, maximum: 300_000, default: 60_000 }),
    connectTimeoutMs: Type.Integer({ minimum: 2000, maximum: 60_000, default: 15_000 }),
    restartsPerHour: Type.Integer({ minimum: 0, maximum: 10, default: 3 }),
    resultMaxChars: Type.Integer({ minimum: 1000, maximum: 50_000, default: 15_000 }),
  }, { additionalProperties: false, default: {} }),
}, { additionalProperties: false, default: {} });

const limit = (key: keyof typeof RESEARCH_LIMIT_RANGE) => Type.Optional(Type.Integer({ minimum: RESEARCH_LIMIT_RANGE[key].min, maximum: RESEARCH_LIMIT_RANGE[key].max }));
const researchLanguages = Type.Optional(Type.Array(Type.Union(RESEARCH_LANGUAGES.map(l => Type.Literal(l))), { maxItems: RESEARCH_LANGUAGES.length, uniqueItems: true }));

export const ResearchConfig = Type.Object({
  when: Type.Optional(Type.Union(RESEARCH_WHEN.map(w => Type.Literal(w)))),
  mode: Type.Optional(Type.Union(RESEARCH_MODES.map(m => Type.Literal(m)))),
  limits: Type.Optional(Type.Object({ candidates: limit('candidates'), searches: limit('searches'), fetches: limit('fetches'), minutes: limit('minutes') }, { additionalProperties: false })),
  askLanguage: Type.Optional(Type.Boolean()),
  preferLanguages: researchLanguages,
  avoidLanguages: researchLanguages,
}, { additionalProperties: false });
export type ResearchConfig = Static<typeof ResearchConfig>;

export const AppConfig = Type.Object({
  $schema: Type.Optional(Type.String()),
  version: Type.Literal(1),
  timezone: Type.String({ default: 'Asia/Tokyo' }),
  server: ServerConfig,
  providers: Type.Array(ProviderConfig, { default: [] }),
  models: Type.Array(ModelConfig, { default: [] }),
  // 外の実行役。書かなければ無し（設定ファイルに書き足さない）
  runtimes: Type.Optional(Type.Array(RuntimeConfig, { maxItems: 8 })),
  routing: RoutingConfig,
  tools: ToolsConfig(),
  profile: Type.Object({
    name: Type.String({ minLength: 1, maxLength: 40, default: 'beat' }),
    shape: Type.Union(AVATAR_SHAPES.map(s => Type.Literal(s)), { default: 'pebble' }),
    color: Type.String({ pattern: '^#[0-9a-fA-F]{6}$', default: '#61B8A5' }),
    motion: Type.Union([Type.Literal('auto'), Type.Literal('none'), Type.Literal('float'), Type.Literal('sway'), Type.Literal('pulse')], { default: 'auto' }),
  }, { additionalProperties: false, default: {} }),
  ui: Type.Object({
    explainLanguage: Type.Union([Type.Literal('auto'), Type.Literal('en'), Type.Literal('ja')], { default: 'auto' }),
  }, { additionalProperties: false, default: {} }),
  worker: Type.Object({
    enabled: Type.Boolean({ default: true }),
    maxRunsPerHour: Type.Integer({ minimum: 1, maximum: 120, default: 6 }),
    maxParallel: Type.Integer({ minimum: 1, maximum: 4, default: 1 }),
    curiosityPerDay: Type.Integer({ minimum: 0, maximum: 48, default: 2 }),
    worktreeRoot: Type.Optional(Type.String({ maxLength: 1024 })),
    worktrees: Type.Optional(Type.Boolean()),
  }, { additionalProperties: false, default: {} }),
  memory: Type.Object({
    userMaxChars: Type.Optional(Type.Integer()),
    notesMaxChars: Type.Optional(Type.Integer()),
    review: Type.Boolean({ default: true }),
    reviewIdleMinutes: Type.Integer({ minimum: 5, maximum: 1440, default: 30 }),
  }, { additionalProperties: false, default: {} }),
  notify: NotifyConfig,
  mcp: McpConfig,
  skills: Type.Optional(Type.Object({
    grow: Type.Optional(Type.Boolean()),
    askBeforeRegister: Type.Optional(Type.Boolean()),
  }, { additionalProperties: false })),
  scout: Type.Optional(Type.Object({
    cloudRunsPerHour: Type.Integer({ minimum: 0, maximum: 60, default: 1 }),
    // 考える実行（まとめ役と、その子の調べ役）の考える深さ。書かなければモデルの既定（何も送らない）。そのモデルが受けない値も送らない
    effort: Type.Optional(Type.String({ pattern: EFFORT_PATTERN })),
  }, { additionalProperties: false })),
  research: Type.Optional(ResearchConfig),
}, { additionalProperties: false });

export type ProviderConfig = Static<typeof ProviderConfig>;
export type RuntimeConfig = Static<typeof RuntimeConfig>;
type ModelFields = Omit<Static<typeof ModelConfig>, 'provider' | 'runtime'>;
export type ProviderModelConfig = ModelFields & { provider: string };
export type RuntimeModelConfig = ModelFields & { runtime: string };
export type ModelConfig = ProviderModelConfig | RuntimeModelConfig;
export type AppConfig = Omit<Static<typeof AppConfig>, 'models'> & { models: ModelConfig[] };

// 外の実行役を指すモデルか。設定を読んだあとの値は、provider か runtime のどちらか 1 つだけを持つ
export function isRuntimeModel(model: ModelConfig): model is RuntimeModelConfig {
  return 'runtime' in model && typeof model.runtime === 'string';
}

// モデルの提供元。外の実行役を指すモデルには無い（提供元を前提にする読み手は、これを通して「無い」を扱う）
export function providerOf(config: Pick<AppConfig, 'providers'>, model: ModelConfig): ProviderConfig | undefined {
  return isRuntimeModel(model) ? undefined : config.providers.find(p => p.id === model.provider);
}

// 提供元を指すモデルだけ（外の実行役を指すモデルは、提供元のモデルの数に入らない）
export function providerModels(config: Pick<AppConfig, 'models'>): ProviderModelConfig[] {
  return config.models.filter((model): model is ProviderModelConfig => !isRuntimeModel(model));
}
// 切っていない実行役を指すモデル（AR-10: 提供元のモデルが 1 つも無いとき、会話の既定はこの先頭になる）
export function enabledRuntimeModels(config: Pick<AppConfig, 'models' | 'runtimes'>): RuntimeModelConfig[] {
  const on = new Set((config.runtimes ?? []).filter(runtime => runtime.enabled).map(runtime => runtime.id));
  return config.models.filter((model): model is RuntimeModelConfig => isRuntimeModel(model) && on.has(model.runtime));
}
export type ToolsConfig = Static<ReturnType<typeof ToolsConfig>>;
export type HookConfig = Static<typeof HookConfig>;
export type CommandHookConfig = Static<typeof CommandHookConfig>;
export type BuiltinHookConfig = Static<typeof BuiltinHookConfig>;
export type NotifyChannelConfig = Static<typeof NotifyChannelConfig>;
export type NotifyConfig = Static<typeof NotifyConfig>;
export type McpConfig = Static<typeof McpConfig>;
export type McpServerConfig = Static<typeof McpServerConfig>;
export type McpToolEntry = Static<typeof McpToolEntry>;
