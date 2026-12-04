import { Agent, fetch as undiciFetch } from 'undici';
import { redactExact, redactSecrets } from '../shared/redaction.ts';
import { ProviderError, providerError, type Env, type FetchLike } from './types.ts';
import type { ProviderConfig } from '../config/schema.ts';

export { checkBaseUrl, isLoopbackHost } from '../shared/url.ts';

export function joinUrl(base: string, path: string): URL {
  return new URL(path.replace(/^\/+/u, ''), `${base.replace(/\/+$/u, '')}/`);
}

export function apiKey(provider: ProviderConfig, env: Env): string | undefined {
  if (!provider.apiKeyEnv) return undefined;
  const value = env[provider.apiKeyEnv];
  return value && value.trim() ? value.trim() : undefined;
}

// このプロバイダの API キーの値。相手のサーバーが返した本文から、鍵そのものを伏せるのに使う
export function providerKeyName(provider: ProviderConfig): string | undefined {
  return provider.apiKeyEnv ?? (provider.kind === 'anthropic' ? 'ANTHROPIC_API_KEY' : undefined);
}

export function providerSecrets(provider: ProviderConfig, env: Env): string[] {
  const name = providerKeyName(provider);
  const value = name ? env[name]?.trim() : undefined;
  return value ? [value] : [];
}

export function requireApiKey(provider: ProviderConfig, env: Env): string | undefined {
  const key = apiKey(provider, env);
  if (provider.apiKeyEnv && !key) {
    throw providerError('auth', 'key.missing', { env: provider.apiKeyEnv }, { retryable: false });
  }
  return key;
}

export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 3_600_000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, Math.min(date - now, 3_600_000)) : undefined;
}

const CONTEXT_PATTERNS = /context[ _-]?length|context window|maximum context|max(?:imum)?_?model_?len|too many tokens|exceeds? the (?:available )?context|prompt is too long|context_length_exceeded|n_ctx|num_ctx|input is too long/i;

// 実行の記録に残す相手の本文の上限。切り取る前に鍵を伏せる（切ったあとでは、境目をまたいだ鍵に一致しない）
export const UPSTREAM_KEEP = 2000;
// 提供元のアカウントのクレジット切れ・請求の断りの本文（斥候の休みの判定用）。本文は依頼の中身を返すことがあるので「billing」の語だけでは当てない。HTTP 400 を billing にするのは CREDIT_400 だけ
export const CREDIT_ERROR = /your credit balance is too low|insufficient_quota/iu;
// Anthropic がクレジット切れを 400 で返すときの文。400 の本文は相手が依頼の中身をそのまま返すことがある（FastAPI など）ので、ここは狭く取る
const CREDIT_400 = /^\s*your credit balance is too low/iu;
const UPSTREAM_SHOWN = 200;

const SNIPPET_READ_BYTES = 64 * 1024;

async function readHead(response: Response): Promise<{ text: string; cut: boolean }> {
  if (!response.body) return { text: await response.text(), cut: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < SNIPPET_READ_BYTES) {
    const { done, value } = await reader.read();
    if (done) return { text: Buffer.concat(chunks).toString('utf8'), cut: false };
    chunks.push(value);
    total += value.length;
  }
  await reader.cancel().catch(() => undefined);
  return { text: new TextDecoder().decode(Buffer.concat(chunks).subarray(0, SNIPPET_READ_BYTES), { stream: true }), cut: true };
}

const SPACE = /\s/u;

function endsInPart(text: string, from: number, form: string): boolean {
  let j = 0;
  let k = from;
  while (k < text.length) {
    if (j >= form.length) return false;
    if (SPACE.test(form[j]!)) {
      if (!SPACE.test(text[k]!)) return false;
      while (j < form.length && SPACE.test(form[j]!)) j++;
      while (k < text.length && SPACE.test(text[k]!)) k++;
      continue;
    }
    if (text[k] !== form[j]) return false;
    j++;
    k++;
  }
  return true;
}

function withoutCutSecret(text: string, secrets: readonly string[]): string {
  const forms = secrets.filter(secret => secret.trim() !== '').flatMap(secret => [secret, JSON.stringify(secret).slice(1, -1)]);
  if (forms.length === 0) return text;
  const window = Math.max(...forms.map(form => form.length)) * 2 + 1024;
  for (let i = Math.max(0, text.length - window); i < text.length; i++) {
    if (forms.some(form => endsInPart(text, i, form))) return text.slice(0, i);
  }
  return text;
}

// 本文を読む。secrets は、読んだ本文からまず伏せる（切り取りの前）
export async function readSnippet(response: Response, secrets: readonly string[] = [], max = UPSTREAM_KEEP): Promise<string> {
  try {
    const head = await readHead(response);
    const masked = redactExact(head.text, secrets);
    const text = (head.cut ? withoutCutSecret(masked, secrets) : masked).slice(0, max);
    try {
      const json = JSON.parse(text) as { error?: unknown; message?: unknown };
      const error = json.error;
      if (typeof error === 'string') return error;
      if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') return (error as { message: string }).message;
      if (typeof json.message === 'string') return json.message;
    } catch { }
    return text;
  } catch { return ''; }
}

// 実行の記録に書く相手の本文。鍵を伏せてから、空白を 1 つにそろえて 200 文字に切る（この順）。raw は classify が持たせた upstream
export function upstreamText(raw: string, secrets: readonly string[]): string {
  return redactSecrets(raw, secrets).replace(/\s+/gu, ' ').trim().slice(0, UPSTREAM_SHOWN);
}

export function classifyHttpFailure(status: number, snippet: string, headers?: Headers, secrets: readonly string[] = []): ProviderError {
  // 相手のサーバーの本文は、画面に出す文にも値にも入れない。実行ログ用に、秘密を伏せた本文だけ upstream に持たせる（空白をそろえて短く切るのは、書くとき = upstreamText）
  const shown = redactSecrets(snippet, secrets).trim().slice(0, UPSTREAM_KEEP);
  const upstream = shown ? { upstream: shown } : {};
  const retryAfterMs = parseRetryAfter(headers?.get('retry-after'));
  if (CONTEXT_PATTERNS.test(snippet)) {
    return providerError('context_overflow', 'http.context_overflow', { status }, {
      retryable: false, status, detail: { reason: 'prompt_exceeds' }, ...upstream,
    });
  }
  if (status === 402 || (status === 400 && CREDIT_400.test(snippet))) return providerError('billing', 'http.credit', { status }, { retryable: false, status, ...upstream });
  if (status === 401 || status === 403) return providerError('auth', 'http.auth', { status }, { retryable: false, status, ...upstream });
  if (status === 429) return providerError('rate_limit', 'http.rate_limit', {}, { status, ...upstream, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
  if (status === 404) return providerError('provider_error', 'http.not_found', {}, { retryable: false, status, ...upstream });
  if (status === 408 || status === 409 || status >= 500) {
    return providerError('provider_error', 'http.server', { status }, { retryable: true, status, ...upstream, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
  }
  return providerError('provider_error', 'http.rejected', { status }, { retryable: false, status, ...upstream });
}

export function classifyFetchError(error: unknown, signal: AbortSignal, timeoutSignal?: AbortSignal): ProviderError {
  if (error instanceof ProviderError) return error;
  if (signal.aborted && !timeoutSignal?.aborted) return providerError('cancelled', 'cancelled', {}, { retryable: false });
  if (timeoutSignal?.aborted) return providerError('timeout', 'timeout');
  const code = (error as { cause?: { code?: string } })?.cause?.code;
  if (code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') return providerError('timeout', 'timeout');
  return code ? providerError('provider_error', 'connect.code', { code }, { retryable: true }) : providerError('provider_error', 'connect', {}, { retryable: true });
}

// Node 標準の fetch は返事の頭・本文を 300 秒待って切る。手元のモデルの長い待ちが設定の timeoutMs まで続くよう、頭・本文の待ちを timeoutMs にした fetch（同じ undici の fetch と Agent の組）
export function longWaitFetch(timeoutMs: number): FetchLike {
  let dispatcher: Agent | undefined;
  return (input, init) => undiciFetch(input as Parameters<typeof undiciFetch>[0], {
    ...(init as Parameters<typeof undiciFetch>[1]),
    dispatcher: (dispatcher ??= new Agent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs })),
  }) as unknown as Promise<Response>;
}

export function withTimeout(signal: AbortSignal, timeoutMs: number): { signal: AbortSignal; timeout: AbortSignal } {
  const timeout = AbortSignal.timeout(timeoutMs);
  return { signal: AbortSignal.any([signal, timeout]), timeout };
}

export async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/u, '');
        buffer = buffer.slice(index + 1);
        yield line;
      }
    }
    buffer += decoder.decode();
    if (buffer) yield buffer.replace(/\r$/u, '');
  } finally {
    reader.releaseLock();
  }
}

export async function* readSseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  let data: string[] = [];
  for await (const line of readLines(body)) {
    if (line === '') {
      if (data.length) { yield data.join('\n'); data = []; }
      continue;
    }
    if (line.startsWith(':')) continue;
    if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /u, ''));
  }
  if (data.length) yield data.join('\n');
}
