// Codex の Build に beat の道具を渡す、1 回の返事だけの MCP の口（auth-runtime AR-11p。PLAN.md の planner-deep の確認 3 の決まり）。
// 安定の面に dynamicTools が無い（0.172.0 では thread/start の dynamicTools は試験的の側だけ）ので、Codex の MCP の口（streamable HTTP）につなぐ。
// 決まり: 127.0.0.1 だけ・回ごとに空いた番号・回ごとに 32 バイトの合言葉（Codex へは環境変数で渡す）・Host は 127.0.0.1:<番号> そのもの・Origin があれば断る・
// 1 つの道・POST だけ・大きさの上限・メソッドは initialize / tools/list / tools/call / ping だけ・道具は回の始めに beat が決めた一覧だけ・
// 道具の文脈は beat が決めた call の中にあり、要求からは道具の名前と引数しか受け取らない・呼び出しは 1 つずつ・要求の中身はログに書かない・回の終わりに閉じる。
// beat の画面のサーバーには載せない（別の待ち受け）
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { BeatToolResult, BeatToolSpec } from '../types.ts';

// inputSchema: 道具の入力の JSON Schema。AR-11b-1 の TypeBox → 形の変換ができるまでは、呼ぶ側が渡す試しの形
export interface CodexToolSpec extends BeatToolSpec { inputSchema: Record<string, unknown> }
// call は beat の道具の道（runToolCall）を、beat が回の始めに決めた文脈で動かすもの。ここは名前と引数を渡して文を返すだけ
// signal は回の終わり（close）で止まる。止まったら道具を動かさない
export interface CodexBuildTools { specs: readonly CodexToolSpec[]; call(name: string, input: unknown, signal: AbortSignal): Promise<BeatToolResult> }

export const MCP_PATH = '/mcp';
const BODY_LIMIT = 1024 * 1024;
const PROTOCOL_VERSIONS: ReadonlySet<string> = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL = '2025-06-18';

export interface BeatMcpEndpoint {
  readonly url: string;
  readonly port: number;
  // 待ち受けている番地（127.0.0.1 のはず）
  readonly address: string;
  // 子の環境変数にだけ渡す。記録・ログ・引数には出さない
  readonly token: string;
  // 道具の呼び出しの数（受け付けて動かしたもの）
  readonly calls: number;
  // 断った要求の数（中身を読む前に断ったもの）
  readonly refused: number;
  close(): Promise<void>;
}

type Reply = { status: number; body?: unknown };

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

function rpcError(id: unknown, code: number, message: string): Reply {
  return { status: 200, body: { jsonrpc: '2.0', id, error: { code, message } } };
}

export async function openBeatMcp(tools: CodexBuildTools, log: (line: string) => void = () => undefined): Promise<BeatMcpEndpoint> {
  const token = randomBytes(32).toString('base64url');
  const expected = digest(`Bearer ${token}`);
  const byName = new Map(tools.specs.map(spec => [spec.name, spec] as const));
  const listed = tools.specs.map(spec => ({ name: spec.name, description: spec.description, inputSchema: spec.inputSchema }));
  let host = '';
  let closed = false;
  let calls = 0;
  // 1 回の実行の中では 1 つずつ動かす（変えたファイルの記録と関門の取り合いを避ける。API の道も 1 つずつ）
  let queue: Promise<unknown> = Promise.resolve();
  const aborter = new AbortController();
  // 断った要求は数えるだけにし、閉じるときに 1 行にまとめて書く（要求ごとに書くとログが溢れる）
  const refusals = new Map<string, number>();
  let refused = 0;
  const refuse = (reason: string): void => { refused += 1; refusals.set(reason, (refusals.get(reason) ?? 0) + 1); };
  const ended: BeatToolResult = { text: 'The run has ended, so beat did not run the tool', isError: true };

  async function call(id: unknown, params: Record<string, unknown> | undefined): Promise<Reply> {
    const name = typeof params?.name === 'string' ? params.name : undefined;
    const args = params?.arguments ?? {};
    if (name === undefined || !byName.has(name)) return rpcError(id, -32602, `beat has no tool named ${(name ?? '').slice(0, 80)}`);
    if (typeof args !== 'object' || args === null || Array.isArray(args)) return rpcError(id, -32602, 'The tool arguments must be an object');
    calls += 1;
    const run = queue.then(() => (closed || aborter.signal.aborted ? ended : tools.call(name, args, aborter.signal)));
    queue = run.catch(() => undefined);
    let result: BeatToolResult;
    try {
      result = await run;
    } catch {
      result = { text: 'beat could not run the tool', isError: true };
    }
    return { status: 200, body: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: result.text }], isError: result.isError } } };
  }

  async function handle(body: Buffer): Promise<Reply> {
    let message: unknown;
    try { message = JSON.parse(body.toString('utf8')); } catch { return rpcError(null, -32700, 'The request is not JSON'); }
    if (typeof message !== 'object' || message === null || Array.isArray(message)) return rpcError(null, -32600, 'Send one JSON-RPC request at a time');
    const { id, method, params } = message as { id?: unknown; method?: unknown; params?: Record<string, unknown> };
    if (typeof method !== 'string') return rpcError(id ?? null, -32600, 'The request has no method');
    // 知らせ（id 無し）は受け取るだけ
    if (id === undefined) return { status: 202 };
    if (typeof id !== 'string' && typeof id !== 'number') return rpcError(null, -32600, 'The request id must be a string or a number');
    switch (method) {
      case 'initialize': {
        const asked = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
        return { status: 200, body: { jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOL_VERSIONS.has(asked) ? asked : DEFAULT_PROTOCOL, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'beat', version: '0.1.0' } } } };
      }
      case 'ping': return { status: 200, body: { jsonrpc: '2.0', id, result: {} } };
      case 'tools/list': return { status: 200, body: { jsonrpc: '2.0', id, result: { tools: listed } } };
      case 'tools/call': return call(id, params);
      default: return rpcError(id, -32601, 'beat does not handle this method');
    }
  }

  function send(res: ServerResponse, reply: Reply): void {
    if (reply.body === undefined) { res.writeHead(reply.status).end(); return; }
    const text = JSON.stringify(reply.body);
    res.writeHead(reply.status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }).end(text);
  }

  const server = createServer((req, res) => {
    // 順番: 閉じた → Host → Origin → 道 → 合言葉 → メソッド → 形 → 大きさ。どれも中身を読む前に断る
    if (closed) { refuse('closed'); res.writeHead(503).end(); req.resume(); return; }
    if (req.headers.host !== host) { refuse('host'); res.writeHead(403).end(); req.resume(); return; }
    if (req.headers.origin !== undefined) { refuse('origin'); res.writeHead(403).end(); req.resume(); return; }
    if (req.url !== MCP_PATH) { refuse('path'); res.writeHead(404).end(); req.resume(); return; }
    const auth = req.headers.authorization;
    if (typeof auth !== 'string' || !timingSafeEqual(digest(auth), expected)) { refuse('token'); res.writeHead(401).end(); req.resume(); return; }
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); req.resume(); return; }
    if (!/^application\/json\b/iu.test(req.headers['content-type'] ?? '')) { refuse('content type'); res.writeHead(415).end(); req.resume(); return; }
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (chunk: Buffer) => {
      if (over) return;
      size += chunk.length;
      if (size > BODY_LIMIT) { over = true; refuse('too large'); res.writeHead(413, { connection: 'close' }).end(); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (over) return;
      handle(Buffer.concat(chunks)).then(reply => send(res, reply), () => send(res, rpcError(null, -32603, 'beat could not answer')));
    });
  });
  server.requestTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => { server.off('error', reject); resolve(); });
  });
  const bound = server.address() as AddressInfo;
  const port = bound.port;
  host = `127.0.0.1:${port}`;
  let closing: Promise<void> | undefined;
  return {
    url: `http://${host}${MCP_PATH}`,
    port,
    address: bound.address,
    token,
    get calls() { return calls; },
    get refused() { return refused; },
    close() {
      closed = true;
      aborter.abort();
      closing ??= new Promise<void>(resolve => {
        if (refused > 0) log(`[WARN] beat's tool endpoint for Codex refused ${refused} request(s) (${[...refusals].map(([reason, count]) => `${reason} ${count}`).join(', ')})`);
        server.close(() => resolve());
        server.closeAllConnections();
      });
      return closing;
    },
  };
}
