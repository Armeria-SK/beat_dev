import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppConfig, ModelConfig, ProviderConfig } from '../src/config/schema.ts';
import { defaultConfig } from '../src/config/store.ts';
import type { ModelRequest, ProbeResult, ProviderAdapter, StreamEvent } from '../src/providers/types.ts';
import type { ToolCall } from '../src/engine/types.ts';
import { isCore } from '../src/tools/registry.ts';
import { DEFERRED_HEADER } from '../src/tools/builtin/tool-search.ts';

// 許可の刷新 第 1 弾: 古い許可の鍵（tools.shell.allow・ask・deny、tools.deny、tools.outsideRoots、tools.browser.sites）の代わりに、tools.permissions へ決まりを足す
export interface PermissionRules { allow?: readonly string[]; ask?: readonly string[]; deny?: readonly string[] }
export function addRules(config: Pick<AppConfig, 'tools'>, rules: PermissionRules): void {
  const p = config.tools.permissions;
  config.tools.permissions = { allow: [...p.allow, ...(rules.allow ?? [])], ask: [...p.ask, ...(rules.ask ?? [])], deny: [...p.deny, ...(rules.deny ?? [])] };
}
// 古い tools.shell.allow・ask・deny の「git status」→ shell_run(git status *)
export const shellRules = (commands: readonly string[]): string[] => commands.map(command => `shell_run(${command} *)`);
// 古い tools.deny の 1 行 → file_read と file_write の deny（相対は、製品のフォルダから。製品が無ければ作業フォルダから）
export const pathDenyRules = (paths: readonly string[]): string[] => paths.map(path => path.replaceAll('\\', '/')).flatMap(path => [`file_read(${path})`, `file_write(${path})`]);
// 古い tools.browser.sites を、そのまま置き換える（browser_act(domain:…) の allow）
export function setSites(config: Pick<AppConfig, 'tools'>, sites: readonly string[]): void {
  const p = config.tools.permissions;
  config.tools.permissions = { ...p, allow: [...p.allow.filter(rule => !rule.startsWith('browser_act(domain:')), ...sites.map(site => `browser_act(domain:${site})`)] };
}

// T-1: 渡っていない核でない道具は、本物のモデルと同じく、一覧に名前があれば同じ往復の前に tool_search で読み込んでから呼ぶ（tool_search が渡る実行だけ）
export function withLoad(call: ToolCall, req: Pick<ModelRequest, 'tools' | 'system'>): ToolCall[] {
  const names = req.tools.map(tool => tool.name);
  if (isCore({ name: call.name }) || names.includes(call.name) || !names.includes('tool_search') || !offered(req).includes(call.name)) return [call];
  return [{ id: `load_${call.id}`, name: 'tool_search', arguments: { query: call.name } }, call];
}

// T-1: モデルに「渡る」道具の名前。毎回渡る道具と、system の毎回の部分の一覧（あとで読み込む道具）の両方
export function offered(req: Pick<ModelRequest, 'tools' | 'system'>): string[] {
  const section = req.system.dynamic.split('\n\n').find(part => part.startsWith(DEFERRED_HEADER)) ?? '';
  return [...req.tools.map(tool => tool.name), ...[...section.matchAll(/^- ([a-z0-9_]+):/gmu)].map(m => m[1]!)];
}

// T-1: 保存した発言のうち、tool_search の結果でない道具の結果
export const notSearch = (m: { role: string; message: { role: string; name?: string } }): boolean => m.role === 'tool' && !(m.message.role === 'tool' && m.message.name === 'tool_search');

// Windows では、消す瞬間にほかのプロセス（止めた直後の子・ウイルス対策の読み取り）がファイルを開いていると EPERM・EBUSY で断られる。
// rmSync の maxRetries は Node 24 で EPERM を待ち直さないので、ここで決まった時間だけ待ち直す。それを過ぎても開いたままなら、そのまま落とす（本当の取り残しは隠さない）
const BUSY = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES']);
export async function removeDir(dir: string, waitMs = 10_000): Promise<void> {
  const until = Date.now() + waitMs;
  for (;;) {
    try { rmSync(dir, { recursive: true, force: true }); return; } catch (error) {
      if (!BUSY.has((error as NodeJS.ErrnoException).code ?? '') || Date.now() >= until) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

// 試験を始めたプロセスが終わるとき、まだ残っている tempDir のフォルダを消す。
// 同期の試験は t を持たないので `tempDir({ after: () => undefined })` と書かれ、後片付けが登録されないまま一時置き場にたまっていた（backlog 379）。
// 試験の後片付け（removeDir）が先に済んだフォルダは、ここに残らない。消せなかったもの（開いたままのファイルなど）は、あきらめて次へ進む
const untidy = new Set<string>();
let sweeping = false;
function sweepUntidy(): void {
  for (const dir of untidy) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 開いたままなら、次の掃除に任せる */ }
  }
}

// beat-test-* の一時フォルダを作り、プロセスが終わるときの掃除に載せる。試験の後片付けは呼ぶ側が自分の順で行う（アプリを止めてから消す、など）。
// 後片付けの前に試験が落ちても、中身入りのフォルダが一時置き場にたまらない。tests/ では beat-test-* をこれか tempDir でだけ作る（tests/bl-early-tempdirs.test.ts）
export function trackedTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'beat-test-'));
  untidy.add(dir);
  if (!sweeping) { sweeping = true; process.on('exit', sweepUntidy); }
  return dir;
}

export function tempDir(t: { after: (fn: () => void | Promise<void>) => void }): string {
  const dir = trackedTempDir();
  t.after(async () => { await removeDir(dir); untidy.delete(dir); });
  return dir;
}

// 初期値（defaultConfig）はモデルを持たないので、モデルが要るテストはこの設定から始める。
export function testConfig(): AppConfig {
  const base = defaultConfig();
  return {
    ...base,
    // 試験の偽の Web は DuckDuckGo の html の形だけを返すので、検索先はその 1 つにする（複数の先の試験は tests/search-metasearch.test.ts）
    tools: { ...base.tools, web: { ...base.tools.web, engines: ['duckduckgo-html'] } },
    providers: [...defaultConfig().providers, { id: 'local', kind: 'openai_compatible', baseUrl: 'http://127.0.0.1:11434/v1', server: 'generic', maxParallel: 1, timeoutMs: 600_000 }],
    models: [
      { id: 'claude-sonnet', label: 'Claude Sonnet 5.5', provider: 'anthropic', model: 'claude-sonnet-5-5', maxOutputTokens: 8192, vision: true },
      { id: 'claude-haiku', label: 'Claude Haiku 5.5', provider: 'anthropic', model: 'claude-haiku-5-5', maxOutputTokens: 8192, vision: true },
      { id: 'local', label: 'ローカル', provider: 'local', model: 'qwen3:32b', contextLength: 65536, maxOutputTokens: 8192, vision: false },
    ],
    // 判定役の既定は切（許可の刷新 第 1 弾）。今までの試験は判定役に回る動きを確かめているので、試験の設定ではオンと書く。既定の切を確かめる試験は鍵を消す
    routing: { chat: ['claude-sonnet'], background: ['claude-haiku'], retriesPerModel: 2, judgeMode: 'on' },
    research: { when: 'off' },
  };
}

export interface FakeServer { url: string; requests: Array<{ method: string; path: string; body: any; headers: IncomingMessage['headers'] }>; close: () => Promise<void> }

export async function fakeServer(handler: (req: IncomingMessage, body: any, res: ServerResponse) => void | Promise<void>): Promise<FakeServer> {
  const requests: FakeServer['requests'] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: any = raw;
    try { body = raw ? JSON.parse(raw) : undefined; } catch { }
    requests.push({ method: req.method ?? 'GET', path: req.url ?? '/', body, headers: req.headers });
    await handler(req, body, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`, requests,
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

export function sse(res: ServerResponse, chunks: unknown[], options: { done?: boolean; event?: (c: any) => string | undefined } = {}): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const c of chunks) {
    const name = options.event?.(c);
    res.write(`${name ? `event: ${name}\n` : ''}data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`);
  }
  if (options.done ?? true) res.write('data: [DONE]\n\n');
  res.end();
}

export type Script = (req: ModelRequest) => AsyncGenerator<StreamEvent>;

// TE-6: file_edit・上書きの file_write は、この会話で読んでからでないと断られる。同じ返事の中で file_read してから書く
export function readThen(name: string, args: { path: string } & Record<string, unknown>, read: { limit?: number } = {}): Script {
  return async function* (req) {
    const id = Math.random().toString(36).slice(2);
    for (const c of withLoad({ id: `read_${id}`, name: 'file_read', arguments: { path: args.path, ...read } }, req)) yield { type: 'tool_call', call: c };
    for (const c of withLoad({ id: `call_${id}`, name, arguments: args }, req)) yield { type: 'tool_call', call: c };
    yield { type: 'done', stop: 'tool_use' };
  };
}

export class FakeAdapter implements ProviderAdapter {
  readonly provider: ProviderConfig;
  readonly calls: ModelRequest[] = [];
  scripts: Script[];
  probeResult: Partial<ProbeResult> = {};
  readonly probeLanguages: Array<string | undefined> = [];
  // Anthropic と同じに、結果の無い道具の呼び出しが残る頼みを 400 で断る（opt-in）
  strictToolPairs = false;
  constructor(provider: ProviderConfig, scripts: Script[] = []) { this.provider = provider; this.scripts = scripts; }
  async *stream(req: ModelRequest): AsyncGenerator<StreamEvent> {
    this.calls.push(req);
    const unpaired = this.strictToolPairs ? unpairedToolCall(req.messages) : undefined;
    if (unpaired) throw new Error(`400 messages: tool_use ids were found without tool_result blocks immediately after: ${unpaired}`);
    const script = this.scripts.shift() ?? reply('（台本なし）');
    yield* script(req);
  }
  async probe(model: ModelConfig, required: number, language?: string): Promise<ProbeResult> {
    this.probeLanguages.push(language);
    const effective = model.contextLength ?? 200_000;
    return { modelId: model.id, server: 'fake', required, declared: model.contextLength, effective, status: effective >= required ? 'ok' : 'too_small', message: 'fake', checkedAt: Date.now(), ...this.probeResult };
  }
}

export function unpairedToolCall(messages: ModelRequest['messages']): string | undefined {
  for (const [i, m] of messages.entries()) {
    if (m.role === 'tool') {
      let j = i - 1;
      while (messages[j]?.role === 'tool') j--;
      const owner = messages[j];
      if (owner?.role !== 'assistant' || !owner.toolCalls?.some(c => c.id === m.toolCallId)) return m.toolCallId;
    }
    if (m.role !== 'assistant' || !m.toolCalls?.length) continue;
    const open = new Set(m.toolCalls.map(c => c.id));
    for (let j = i + 1; messages[j]?.role === 'tool'; j++) open.delete((messages[j] as { toolCallId: string }).toolCallId);
    if (open.size) return [...open][0];
  }
  return undefined;
}

export const isJudgeRequest = (req: ModelRequest): boolean => req.tools.length === 0 && req.system.frozen.includes('safety checker');
export const judgeTextOf = (req: ModelRequest): string => JSON.stringify(req.messages) + req.system.frozen + req.system.dynamic;

export class JudgeAdapter extends FakeAdapter {
  judgeAnswer = '{"decision":"ask","reason":"check"}';
  readonly judged: ModelRequest[] = [];
  override async *stream(req: ModelRequest): AsyncGenerator<StreamEvent> {
    if (!isJudgeRequest(req)) { yield* super.stream(req); return; }
    this.judged.push(req);
    yield { type: 'text', delta: this.judgeAnswer };
    yield { type: 'done', stop: 'end_turn' };
  }
}

export function reply(text: string, usage: { inputTokens?: number; outputTokens?: number } = {}): Script {
  return async function* () {
    for (const part of text.match(/.{1,5}/gsu) ?? []) yield { type: 'text', delta: part };
    if (Object.keys(usage).length) yield { type: 'usage', usage };
    yield { type: 'done', stop: 'end_turn' };
  };
}

export function fail(error: Error, partial = ''): Script {
  return async function* () {
    if (partial) yield { type: 'text', delta: partial };
    throw error;
  };
}

// PowerShell の書くコマンドレット（別名つき）は、パスが決まっていても常に今回だけ（security-self-api.md §11.13）。
// 書き込み先のパスの調べ（守る場所・禁止・外・ワイルドカード）だけを確かめるテストは、持ち主が tools.shell.allow に書いたものとして渡す。パイプを受けるものとリダイレクトは、書いていても今回だけ
export const PS_WRITER_ALLOW: readonly string[] = [
  'New-Item', 'ni', 'mkdir', 'md', 'Set-Content', 'Add-Content', 'ac', 'Clear-Content', 'clc', 'Out-File', 'Tee-Object', 'tee', 'Copy-Item', 'copy', 'cp', 'cpi',
  'Move-Item', 'move', 'mv', 'mi', 'Rename-Item', 'ren', 'rni', 'Remove-Item', 'rm', 'del', 'erase', 'rd', 'rmdir', 'ri', 'Compress-Archive',
  // ファイルに保存するダウンロードも、保存先の調べだけを確かめるテストでは、持ち主が書いたものとして渡す
  'Invoke-WebRequest', 'iwr', 'Invoke-RestMethod', 'irm', 'curl.exe',
];

// 会話の枠の取り置き（chat.ts #backgroundLimit）を外して、裏の実行だけで提供元を埋めた形を作る（会話の鎖を、いったん無いモデルへ向ける）。返す関数で元に戻す
export function withoutChatReserve(app: { config: () => AppConfig }): () => void {
  const read = app.config.bind(app);
  app.config = () => { const config = read(); return { ...config, routing: { ...config.routing, chat: ['no-chat-model'] } }; };
  return () => { app.config = read; };
}
