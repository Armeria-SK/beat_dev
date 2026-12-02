// 外の実行役 Claude Code（PLAN.md AR-5。形 A = Agent SDK）。使う人が自分で入れてログインした claude.exe を、SDK の pathToClaudeCodeExecutable で指して動かすだけ。
// beat は本体を同梱せず・書き換えず・ログインの情報（資格情報のファイルやトークン）を読まない。SDK の同梱の本体の部品は入れない（package.json の overrides）。
// 起こすのは process-manager の spawnForSdk だけ（環境の絞り・絶対パス・孫まで止める）。1 回の返事ごとに起こして閉じる（resume で続ける）。
// 許可のモードは毎回 default か acceptEdits を明示して渡す（bypassPermissions は渡せない）。製品のフォルダの .claude/settings.json と .mcp.json は読ませない（settingSources: ['user']）。
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import type { CanUseTool, Options, PermissionResult, PermissionUpdate, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { RuntimeConfig } from '../../config/schema.ts';
import { resolvePaths, type AppPaths } from '../../paths.ts';
import { redactSecrets } from '../../shared/redaction.ts';
import { isInside, isRemotePath, realish, windowsHazard } from '../../tools/hooks/scope.ts';
import { runtimeEnv, type LaunchRecord, type ProcessScope } from '../process-manager.ts';
import type { RuntimeDeps } from '../registry.ts';
import {
  PERMISSIONS, type AgentRuntime, type ApprovalDecision, type RuntimeCapabilities, type RuntimeEvent, type RuntimeInput, type RuntimeModel,
  type RuntimeRequest, type RuntimeSession, type RuntimeStatus,
} from '../types.ts';
import { BEAT_SERVER, beatToolName, buildBeatServer, buildBeatTaskServer } from './beat-tools.ts';
import { findClaudeExecutable } from './executable.ts';
import { answerFor, BUILD_ENV, BUILD_TOOLS, claudeMode, disallowedTools, isCodexPermission, KEPT_TOOLS, ownerReadDenyRules, sessionOnlyUpdates, STOPPED_ANSWER, toolHooks, type ClaudePermissionMode } from './permissions.ts';
import { apiKeyInUse, EventTranslator, MIN_CLAUDE_CODE_VERSION, safeText, VERIFIED_CLAUDE_CODE_VERSION, versionAtLeast, versionParts } from './protocol.ts';

export interface ClaudeCodeSdk {
  query(params: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }): Query;
}

export interface ClaudeCodeOptions {
  // 試験用: SDK の入れ替え。既定は本物の SDK を最初に使うときに読み込む（beat の起動では読み込まない）
  loadSdk?: () => Promise<ClaudeCodeSdk>;
  // 試験用: beat 自身のフォルダ・データのフォルダの場所
  paths?: () => AppPaths;
  initTimeoutMs?: number;
  // 試験用: 子の環境の元（既定は process.env）
  env?: NodeJS.ProcessEnv;
  // 試験用: 版・ログインの状態の問い合わせ（既定は process-manager で本体を 1 回きり起こす）
  ask?: (file: string, args: string[]) => Promise<string[] | undefined>;
}

export class ClaudeCodeError extends Error {
  readonly reason: 'cwd' | 'permission' | 'executable' | 'version' | 'auth' | 'aborted' | 'resume' | 'model' | 'startup' | 'busy' | 'input' | 'closed';
  constructor(reason: ClaudeCodeError['reason'], message: string) {
    super(message);
    this.name = 'ClaudeCodeError';
    this.reason = reason;
  }
}

// 起こしたときの設定。実行の記録（engine_runs.runtime）に残すもの。秘密は持たない（引数は伏せたもの、環境は名前だけ）
export interface ClaudeCodeLaunch {
  record: LaunchRecord | undefined;
  claudeCodeVersion: string | undefined;
  permission: ClaudePermissionMode;
  settingSources: readonly string[];
  model: string | undefined;
  resumed: boolean;
}

class AsyncQueue<T> implements AsyncIterable<T> {
  readonly #items: T[] = [];
  readonly #waiting: Array<(result: IteratorResult<T, undefined>) => void> = [];
  #ended = false;

  push(item: T): void {
    if (this.#ended) return;
    const waiter = this.#waiting.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.#items.push(item);
  }

  end(): void {
    this.#ended = true;
    for (const waiter of this.#waiting.splice(0)) waiter({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T, undefined> {
    return {
      next: (): Promise<IteratorResult<T, undefined>> => {
        if (this.#items.length > 0) return Promise.resolve({ value: this.#items.shift() as T, done: false });
        if (this.#ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise(resolve => this.#waiting.push(resolve));
      },
    };
  }
}

interface Pending {
  input: Record<string, unknown>;
  suggestions: readonly PermissionUpdate[] | undefined;
  resolve: (answer: PermissionResult) => void;
}

interface Session {
  id: string;
  info: RuntimeSession;
  scope: ProcessScope;
  query: Query;
  input: AsyncQueue<SDKUserMessage>;
  events: AsyncQueue<RuntimeEvent>;
  translator: EventTranslator;
  pending: Map<string, Pending>;
  // beat が計画の道具として渡した MCP の道具の名前（mcp__beat__<道具>）→ その道具の名前。計画モードの会話だけ
  beatTools: ReadonlyMap<string, string>;
  launch: ClaudeCodeLaunch;
  sent: boolean;
  terminal: boolean;
  closed: boolean;
  interrupting: boolean;
  tripped: boolean;
  detach: () => void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/u;
const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 15_000;

const CAPABILITIES: RuntimeCapabilities = {
  streaming: true, resume: true, interrupt: true, approvals: true, fileChanges: true, commandExecution: true, nativeTools: true,
  listsModels: true, externalApprovals: true, permissions: PERMISSIONS['claude-code'],
};

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new ClaudeCodeError('startup', `${what} did not answer within ${Math.round(ms / 1000)} seconds`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// 起こす作業フォルダが、beat 自身の入っているフォルダ・データのフォルダと重なるときの理由（両向きに見る。リンクの先も実体で見る）
export function ownFolderOverlap(cwd: string, paths: AppPaths): string | undefined {
  const target = realish(resolve(cwd));
  const own: Array<[string, string]> = [[resolve(paths.templates, '..'), 'the folder beat is installed in'], [paths.data, 'the beat data folder']];
  for (const [folder, name] of own) {
    const real = realish(resolve(folder));
    if (isInside(real, target) || isInside(target, real)) return `The working folder overlaps ${name}, so the runtime is not started there`;
  }
  return undefined;
}

class ClaudeCodeRuntime implements AgentRuntime {
  readonly id: string;
  readonly kind = 'claude-code' as const;
  readonly capabilities = CAPABILITIES;
  readonly #config: RuntimeConfig;
  readonly #deps: RuntimeDeps;
  readonly #options: ClaudeCodeOptions;
  readonly #sessions = new Map<string, Session>();
  #sdk: Promise<ClaudeCodeSdk> | undefined;
  #next = 0;

  constructor(config: RuntimeConfig, deps: RuntimeDeps, options: ClaudeCodeOptions) {
    this.id = config.id;
    this.#config = config;
    this.#deps = deps;
    this.#options = options;
  }

  #loadSdk(): Promise<ClaudeCodeSdk> {
    this.#sdk ??= (this.#options.loadSdk ?? (() => import('@anthropic-ai/claude-agent-sdk') as Promise<ClaudeCodeSdk>))();
    return this.#sdk.catch((error: unknown) => {
      this.#sdk = undefined;
      throw new ClaudeCodeError('startup', redactSecrets(`The Claude Agent SDK could not be loaded: ${(error as Error).message}`));
    });
  }

  #childEnv(): { env: Record<string, string>; dropped: string[] } { return runtimeEnv(this.#options.env ?? process.env); }

  async #executable(): Promise<string> {
    const found = findClaudeExecutable(this.#config.executablePath, this.#options.env ?? process.env);
    if ('reason' in found) throw new ClaudeCodeError('executable', found.reason);
    return found.path;
  }

  // 1 回きりの小さな起動（版・ログインの状態）。起こすのは process-manager だけ。標準出力の行を返す（読めなければ undefined）
  async #ask(file: string, args: string[]): Promise<string[] | undefined> {
    if (this.#options.ask) return this.#options.ask(file, args);
    const scope = await this.#deps.processes.open();
    try {
      const process = scope.spawn({ file, args, cwd: tmpdir(), ...(this.#options.env ? { env: this.#options.env } : {}) });
      const lines: string[] = [];
      const reading = (async () => { for await (const line of process.lines()) lines.push(line); })();
      let timer: NodeJS.Timeout | undefined;
      const finished = await Promise.race([reading.then(() => true), new Promise<false>(done => { timer = setTimeout(() => done(false), PROBE_TIMEOUT_MS); })]);
      clearTimeout(timer);
      return finished ? lines : undefined;
    } catch (error) {
      this.#deps.log(`[WARN] claude-code probe could not run: ${redactSecrets((error as Error).message)}`);
      return undefined;
    } finally {
      await scope.finish();
    }
  }

  async probe(): Promise<RuntimeStatus> {
    const found = findClaudeExecutable(this.#config.executablePath, this.#options.env ?? process.env);
    if ('reason' in found) return { installed: false, auth: 'unknown', reason: found.reason };
    const parts = versionParts((await this.#ask(found.path, ['--version']))?.join(' '));
    if (!parts) return { installed: true, auth: 'unknown', reason: 'The Claude Code version could not be read' };
    const version = parts.join('.');
    const verified = version === VERIFIED_CLAUDE_CODE_VERSION;
    if (!versionAtLeast(version)) return { installed: true, version, verified, auth: 'unknown', reason: `Claude Code ${MIN_CLAUDE_CODE_VERSION} or newer is needed. Update Claude Code`, issues: [{ code: 'too_old', detail: MIN_CLAUDE_CODE_VERSION }] };
    // ログインの状態と、どの認証かだけ読む（契約のログインは、authMethod が claude.ai で apiProvider が firstParty のときだけ。firstParty は API の送り先の名前で、Console のログインやキーでも firstParty になる。apiKeySource の 'none' は「キーが無い」だけで、ログインの証拠ではない。ログイン済みでこれ以外は other）。本人の情報（メール・組織など）は読み捨てる
    const raw = await this.#ask(found.path, ['auth', 'status', '--json']);
    let loggedIn: unknown;
    let provider: unknown;
    let method: unknown;
    try {
      const parsed = JSON.parse(raw?.join('\n') ?? '') as { loggedIn?: unknown; apiProvider?: unknown; authMethod?: unknown };
      loggedIn = parsed.loggedIn;
      provider = parsed.apiProvider;
      method = parsed.authMethod;
    } catch { loggedIn = undefined; }
    if (loggedIn === true) return { installed: true, version, verified, auth: 'ok', login: provider === 'firstParty' && method === 'claude.ai' ? 'subscription' : 'other' };
    if (loggedIn === false) return { installed: true, version, verified, auth: 'login_required', reason: 'Claude Code is not signed in. Run "claude auth login" in a terminal' };
    return { installed: true, version, verified, auth: 'unknown', reason: 'The Claude Code login state could not be read' };
  }

  // 出せるモデルの一覧。設定も MCP も読まず、発言なしで起こして SDK の supportedModels() だけ読む（モデルの枠を使わない）
  async models(): Promise<RuntimeModel[]> {
    const executable = await this.#executable();
    const sdk = await this.#loadSdk();
    const scope = await this.#deps.processes.open();
    const input = new AsyncQueue<SDKUserMessage>();
    let query: Query | undefined;
    try {
      query = sdk.query({
        prompt: input,
        options: {
          pathToClaudeCodeExecutable: executable, cwd: tmpdir(), env: this.#childEnv().env, permissionMode: 'default', settingSources: [], strictMcpConfig: true,
          disallowedTools: disallowedTools(), canUseTool: async () => STOPPED_ANSWER, spawnClaudeCodeProcess: options => scope.spawnForSdk(options),
        },
      });
      const list = await withTimeout(query.supportedModels(), this.#options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS, 'Claude Code');
      return list.map(model => ({ id: model.value, label: model.displayName, ...(model.supportedEffortLevels ? { efforts: model.supportedEffortLevels } : {}) }));
    } finally {
      input.end();
      try { query?.close(); } catch { /* 閉じるだけ */ }
      await scope.abort();
    }
  }

  async start(request: RuntimeRequest): Promise<RuntimeSession> {
    if (request.signal.aborted) throw new ClaudeCodeError('aborted', 'The reply was stopped before Claude Code started');
    // 別の実行役（Codex）の許可の値は、倒さずに断る（何も起こす前に）。それ以外の知らない値は、Claude Code の一覧への絞りで default に倒れる
    if (isCodexPermission(request.permission)) throw new ClaudeCodeError('permission', 'This permission value belongs to another runtime. Choose a Claude Code permission');
    // Build のタスクの回（AR-11b）は、会話の許可の設定を見ずに default で起こす（書く道具を渡さないので、聞かずに書ける場所は無い）
    const build = request.build;
    const permission = build ? 'default' : claudeMode(request.permission);
    const effort = EFFORT_LEVELS.find(level => level === request.effort);
    if (isRemotePath(request.cwd) || windowsHazard(request.cwd) !== undefined) throw new ClaudeCodeError('cwd', 'The working folder cannot be a network path or a device path');
    if (!isAbsolute(request.cwd) || !statSync(request.cwd, { throwIfNoEntry: false })?.isDirectory()) throw new ClaudeCodeError('cwd', 'The working folder must be an existing folder given as an absolute path');
    const overlap = ownFolderOverlap(request.cwd, (this.#options.paths ?? resolvePaths)());
    if (overlap) throw new ClaudeCodeError('cwd', overlap);
    if (request.resume !== undefined && !UUID.test(request.resume)) throw new ClaudeCodeError('resume', 'The saved Claude Code session id is not valid');
    if (request.model !== undefined && !MODEL_NAME.test(request.model)) throw new ClaudeCodeError('model', 'The Claude Code model name is not valid');
    const executable = await this.#executable();
    const sdk = await this.#loadSdk();
    // 計画モードの会話だけ、beat 自身の計画の道具を MCP の道具として見せる（渡された分だけ）。組み込みの道具の一覧（KEPT_TOOLS・disallowedTools）は変えない
    // Build のタスクの回は、計画の道具の代わりに Build の道具（beat の道具の組）を見せ、使う人の設定（フック・allow の決まり・agent・skill・MCP）を読まない
    const beatServer = build ? await buildBeatTaskServer(build) : request.planTools && request.planTools.specs.length > 0 ? await buildBeatServer(request.planTools) : undefined;
    const offered = build ? build.specs : beatServer ? request.planTools?.specs ?? [] : [];
    const beatTools: ReadonlyMap<string, string> = new Map(offered.map(spec => [beatToolName(spec.name), spec.name] as const));
    const settingSources: Array<'user'> = build ? [] : ['user'];
    const scope = await this.#deps.processes.open();
    const id = `claude-code-${this.#next += 1}`;
    const input = new AsyncQueue<SDKUserMessage>();
    const childEnv = this.#childEnv();
    // 新しい会話は beat が付けた ID で始める（続きに使う ID を、最初の知らせより前に持てる）。続きの会話は渡された ID
    const runtimeSession = request.resume ?? randomUUID();
    const info: RuntimeSession = { id, runtimeSession, ...(scope.containReason !== undefined ? { containReason: safeText(scope.containReason, 300) } : {}) };
    const launch: ClaudeCodeLaunch = { record: undefined, claudeCodeVersion: undefined, permission, settingSources, model: request.model, resumed: request.resume !== undefined };
    let session: Session;
    const canUseTool: CanUseTool = (toolName, toolInput, options) => new Promise<PermissionResult>(resolve => {
      const requestId = options.toolUseID;
      // 同じ求めの ID が待っているあいだに、もう 1 つ来たら断る（答えは ID ごとに 1 回だけ）
      if (session.closed || session.pending.has(requestId)) { resolve(STOPPED_ANSWER); return; }
      // 「この返事のあいだ聞かない」の決まりが、聞かれた操作より広くなるとき（suppressAlwaysAllowRule）は、決まりを残す提案を使わない
      const suggestions = options.suppressAlwaysAllowRule === true ? undefined : options.suggestions;
      session.pending.set(requestId, { input: toolInput, suggestions, resolve });
      options.signal.addEventListener('abort', () => { if (session.pending.delete(requestId)) resolve(STOPPED_ANSWER); }, { once: true });
      // beat が渡した計画の道具の呼び出しか: SDK が「beat が登録した、中で動くサーバー」と言い（source が sdk）、名前が渡した道具と同じときだけ。名前だけでは見分けない（設定にある同名のサーバーに化けられないように）。
      // ここは印を付けるだけで、許すかどうかは beat の橋が決める
      const beatTool = options.mcpServer?.source === 'sdk' && options.mcpServer.name === BEAT_SERVER ? session.beatTools.get(toolName) : undefined;
      session.events.push({ type: 'approval', requestId, tool: toolName, input: toolInput, ...(sessionOnlyUpdates(suggestions).length > 0 ? { forReply: true as const } : {}), ...(beatTool !== undefined ? { beatTool } : {}) });
    });
    let query: Query | undefined;
    try {
      query = sdk.query({
        prompt: input,
        options: {
          pathToClaudeCodeExecutable: executable,
          cwd: request.cwd,
          env: childEnv.env,
          permissionMode: permission,
          settingSources,
          systemPrompt: { type: 'preset', preset: 'claude_code', ...(request.instructions !== undefined && request.instructions !== '' ? { append: request.instructions } : {}) },
          tools: build ? [...BUILD_TOOLS] : [...KEPT_TOOLS],
          ...(build ? { strictMcpConfig: true } : {}),
          disallowedTools: [...disallowedTools(request.beatPort), ...(build && request.readDeny ? ownerReadDenyRules(request.readDeny) : [])],
          ...(beatServer ? { mcpServers: { [BEAT_SERVER]: beatServer } } : {}),
          hooks: toolHooks(),
          canUseTool,
          includePartialMessages: true,
          spawnClaudeCodeProcess: options => {
            const spawned = scope.spawnForSdk(options, build ? BUILD_ENV : undefined);
            // 落とした名前は、ここで先に落とした分（親の環境）と process-manager が落とした分（SDK が足した名前）の両方を記録に残す
            launch.record = { ...spawned.record, droppedEnv: [...new Set([...childEnv.dropped, ...spawned.record.droppedEnv])].sort() };
            return spawned;
          },
          ...(request.model !== undefined ? { model: request.model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(request.resume !== undefined ? { resume: request.resume } : { sessionId: runtimeSession }),
        },
      });
      session = {
        id, info, scope, query, input, launch, events: new AsyncQueue<RuntimeEvent>(), pending: new Map(), beatTools,
        translator: new EventTranslator({ expectedMode: permission, interrupted: () => session.interrupting, onSession: reported => { info.runtimeSession = reported; }, ...(build ? { build: true } : {}) }),
        sent: false, terminal: false, closed: false, interrupting: false, tripped: false, detach: () => undefined,
      };
      const initialized = await withTimeout(query.initializationResult(), this.#options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS, 'Claude Code');
      launch.claudeCodeVersion = initialized.claude_code_version;
      if (!versionAtLeast(initialized.claude_code_version)) throw new ClaudeCodeError('version', `Claude Code ${MIN_CLAUDE_CODE_VERSION} or newer is needed. Update Claude Code`);
      // 契約のログインで動かすつもりなので、API キーが使われているなら発言を渡す前に止める
      if (apiKeyInUse(initialized.account.apiKeySource)) throw new ClaudeCodeError('auth', 'Claude Code is set to use an API key, not the Claude login, so the reply was not started');
      // 送り先が契約のログインの firstParty 以外（Bedrock・Vertex・ゲートウェイなど）と言ってきたら、発言を渡す前に止める。言ってこないとき（読めない）は、apiKeySource の確かめだけで通す
      if (initialized.account.apiProvider !== undefined && initialized.account.apiProvider !== 'firstParty') throw new ClaudeCodeError('auth', 'Claude Code is not sending the conversation to Anthropic with the Claude login, so the reply was not started');
      // 起動の待ちのあいだに止められていたら、起こした本体を残さずに断る（止める合図は、まだ onAbort をつなぐ前なので、ここで見る）
      if (request.signal.aborted) throw new ClaudeCodeError('aborted', 'The reply was stopped while Claude Code was starting');
    } catch (error) {
      input.end();
      try { query?.close(); } catch { /* 閉じるだけ */ }
      await scope.abort();
      throw error instanceof ClaudeCodeError ? error : new ClaudeCodeError('startup', safeText(`Claude Code could not be started: ${(error as Error).message}`));
    }
    const onAbort = (): void => { void this.interrupt(id).catch(() => undefined); };
    request.signal.addEventListener('abort', onAbort, { once: true });
    session.detach = () => request.signal.removeEventListener('abort', onAbort);
    this.#sessions.set(id, session);
    this.#deps.log(`[INFO] claude-code session ${id} ready: version=${launch.claudeCodeVersion ?? '?'} permission=${permission} resumed=${launch.resumed}`);
    return info;
  }

  async send(sessionId: string, input: RuntimeInput): Promise<void> {
    const session = this.#session(sessionId);
    if (session.sent) throw new ClaudeCodeError('busy', 'A Claude Code session takes one message. Start a new session for the next reply');
    if (input.text.trim() === '') throw new ClaudeCodeError('input', 'The message is empty');
    session.sent = true;
    session.input.push({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: input.text }] }, parent_tool_use_id: null });
    void this.#pump(session);
  }

  async #pump(session: Session): Promise<void> {
    try {
      // for await の break は SDK の Query を閉じてしまうので、next() で読む
      const messages = session.query[Symbol.asyncIterator]();
      while (!session.terminal) {
        const next = await messages.next();
        if (next.done) break;
        for (const event of session.translator.translate(next.value)) this.#emit(session, event);
      }
      if (!session.terminal) this.#emit(session, { type: 'failed', kind: 'process', message: 'Claude Code ended without finishing the reply' });
    } catch (error) {
      if (!session.closed) this.#emit(session, { type: 'failed', kind: 'process', message: safeText(`Claude Code stopped: ${(error as Error).message}`) });
    }
  }

  #emit(session: Session, event: RuntimeEvent): void {
    if (session.terminal || session.closed) return;
    session.events.push(event);
    if (event.type !== 'done' && event.type !== 'failed') return;
    session.terminal = true;
    session.events.end();
    // 始まりの知らせが頼んだものと違った（API キー・許可のモード）ときは、モデルへの呼び出しが続かないよう、すぐ止める
    if (event.type === 'failed' && session.translator.guarded && !session.tripped) {
      session.tripped = true;
      this.#answerAll(session, STOPPED_ANSWER);
      void session.scope.abort();
    }
  }

  #answerAll(session: Session, answer: PermissionResult): void {
    const waiting = [...session.pending.values()];
    session.pending.clear();
    for (const pending of waiting) pending.resolve(answer);
  }

  async interrupt(sessionId: string): Promise<void> {
    const session = this.#session(sessionId);
    if (session.terminal) return;
    session.interrupting = true;
    this.#answerAll(session, STOPPED_ANSWER);
    await session.query.interrupt();
  }

  async approve(sessionId: string, requestId: string, decision: ApprovalDecision, note?: string): Promise<void> {
    const session = this.#session(sessionId);
    const pending = session.pending.get(requestId);
    if (!pending) throw new ClaudeCodeError('busy', 'There is no waiting approval with that id (it was already answered or is no longer waiting)');
    session.pending.delete(requestId);
    pending.resolve(answerFor(decision, pending.input, pending.suggestions, note));
  }

  events(sessionId: string): AsyncIterable<RuntimeEvent> { return this.#session(sessionId).events; }

  // 返事が終わっていれば、入力を閉じて待ち、残っていれば木ごと止める。途中なら待たずに木ごと止める。何度呼んでもよい
  async close(sessionId: string): Promise<void> {
    const session = this.#sessions.get(sessionId);
    if (!session) return;
    this.#sessions.delete(sessionId);
    const finishedTurn = session.terminal && !session.tripped;
    session.closed = true;
    session.detach();
    this.#answerAll(session, STOPPED_ANSWER);
    session.input.end();
    if (finishedTurn) await session.scope.finish();
    else await session.scope.abort();
    try { session.query.close(); } catch { /* 閉じるだけ */ }
    session.events.end();
  }

  // 実行の記録に残す、起こしたときの設定（AR-7 が engine_runs.runtime に書く）
  launchOf(sessionId: string): ClaudeCodeLaunch | undefined { return this.#sessions.get(sessionId)?.launch; }

  #session(sessionId: string): Session {
    const session = this.#sessions.get(sessionId);
    if (!session || session.closed) throw new ClaudeCodeError('closed', `There is no open Claude Code session ${sessionId}`);
    return session;
  }
}

export type { ClaudeCodeRuntime };

export function createClaudeCodeRuntime(config: RuntimeConfig, deps: RuntimeDeps, options: ClaudeCodeOptions = {}): ClaudeCodeRuntime {
  return new ClaudeCodeRuntime(config, deps, options);
}
