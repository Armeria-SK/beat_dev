import Anthropic from '@anthropic-ai/sdk';
import { DEFAULT_LANGUAGE, type Language, type ModelConfig, type ProviderConfig } from '../config/schema.ts';
import type { ChatMessage, ImageRef, StopReason, ThinkingBlock } from '../engine/types.ts';
import { redactSecrets } from '../shared/redaction.ts';
import { contextHint, errorProbeText, evaluateContext, serverNumber } from './context.ts';
import { checkBaseUrl, classifyHttpFailure, parseRetryAfter, providerSecrets, requireApiKey, UPSTREAM_KEEP } from './http.ts';
import { ProviderError, providerError, type Env, type FetchLike, type ModelRequest, type ProbeResult, type ProviderAdapter, type StreamEvent } from './types.ts';

type Block = Anthropic.ContentBlockParam;
const EPHEMERAL = { type: 'ephemeral' } as const;
const ANTHROPIC_URL = 'https://api.anthropic.com';
const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

// Models API の capabilities.effort から、そのモデルが受ける深さを弱い順に並べる。capabilities が無い（中継など）・effort.supported が偽なら undefined
function anthropicEfforts(capabilities: Anthropic.ModelCapabilities | null | undefined): string[] | undefined {
  const effort = capabilities?.effort;
  if (!effort?.supported) return undefined;
  const levels = EFFORT_LEVELS.filter(level => effort[level]?.supported === true);
  return levels.length ? levels : undefined;
}

const imageBlock = (img: ImageRef): Anthropic.ImageBlockParam => ({ type: 'image', source: { type: 'base64', media_type: img.mediaType as 'image/png', data: img.data } });

const thinkingParam = ({ at: _at, lead: _lead, ...block }: ThinkingBlock): Block => block;

// 返事の考える部分を、受け取った並びに戻して置く（lead は文より前、ほかは at 個目の道具の呼び出しのあと）
function withThinking(text: Block[], calls: Block[], blocks: readonly ThinkingBlock[]): Block[] {
  const at = (n: number, lead?: boolean) => blocks.filter(b => b.at === n && (lead === undefined || (b.lead === true) === lead)).map(thinkingParam);
  const out = [...at(0, true), ...text, ...at(0, false)];
  calls.forEach((call, i) => out.push(call, ...at(i + 1)));
  out.push(...blocks.filter(b => b.at > calls.length).map(thinkingParam));
  return out;
}

// replay: 送る先の提供元とモデル。考える部分は、それを書いた提供元とモデルが同じときだけ、受け取ったまま送り返す（ほかのモデル・提供元には送らない）
// tails: 発言に付けた tail（ChatMessage.tail）を、その発言の後ろに text ブロックとして置くか（S1）。区切りは tail より前の最後のブロックに付ける
export function toAnthropicMessages(messages: readonly ChatMessage[], vision: boolean, replay?: { provider: string; model: string }, tails = true): Anthropic.MessageParam[] {
  const out: Array<{ role: 'user' | 'assistant'; content: Block[] }> = [];
  const tailBlocks = new Set<Block>();
  const push = (role: 'user' | 'assistant', blocks: Block[]) => {
    if (!blocks.length) return;
    const last = out.at(-1);
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  const pushTail = (m: ChatMessage) => {
    if (!tails || m.role === 'assistant' || !m.tail) return;
    const block: Block = { type: 'text', text: m.tail };
    tailBlocks.add(block);
    push('user', [block]);
  };
  for (const m of messages) {
    if (m.role === 'user') {
      const blocks: Block[] = [];
      if (vision) for (const img of m.images ?? []) blocks.push(imageBlock(img));
      blocks.push({ type: 'text', text: m.content || '(empty message)' });
      push('user', blocks);
      pushTail(m);
    } else if (m.role === 'assistant') {
      const text: Block[] = m.content ? [{ type: 'text', text: m.content }] : [];
      const calls: Block[] = (m.toolCalls ?? []).map(call => {
        const input = call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments) ? call.arguments as Record<string, unknown> : {};
        return { type: 'tool_use', id: call.id, name: call.name, input };
      });
      if (!text.length && !calls.length) text.push({ type: 'text', text: '(empty reply)' });
      const thinking = replay && m.thinking?.provider === replay.provider && m.thinking.model === replay.model ? m.thinking.blocks : [];
      push('assistant', thinking.length ? withThinking(text, calls, thinking) : [...text, ...calls]);
    } else {
      const images = vision ? m.images ?? [] : [];
      const content = images.length ? [...(m.content ? [{ type: 'text' as const, text: m.content }] : []), ...images.map(imageBlock)] : m.content;
      push('user', [{ type: 'tool_result', tool_use_id: m.toolCallId, content, ...(m.isError ? { is_error: true } : {}) }]);
      pushTail(m);
    }
  }
  // 会話の末尾にキャッシュの区切りを置き、次のターンで前半を再利用できるようにする。最後の tail は区切りの後ろ（毎回の入力）に残す。
  // 前の呼び出しの区切りの位置（最後の assistant の前の user の発言）にも区切りを置く: API は区切りから 20 ブロックまでしか前の書き込みを探さないので、
  // 1 回で 20 ブロックより多く増えても前半を読めるように（区切りは道具・固定の system と合わせて 4 つまで）
  const mark = (message: { content: Block[] } | undefined) => {
    const block = message?.content.filter(b => !tailBlocks.has(b)).at(-1);
    if (block && block.type !== 'thinking' && block.type !== 'redacted_thinking') (block as { cache_control?: typeof EPHEMERAL }).cache_control = EPHEMERAL;
  };
  mark(out.at(-1));
  const lastAssistant = out.findLastIndex(m => m.role === 'assistant');
  if (out.at(-1)?.role === 'user' && lastAssistant > 0) mark(out[lastAssistant - 1]);
  return out;
}

// 考える部分を送り返すとき、tool_result 以外の文を user の発言に足すとキャッシュが外れ考える部分が消えるモデル
// （Opus 4.5 より前の Opus・Sonnet 4.6 より前の Sonnet・Haiku 5.5 より前の Haiku・Claude 3。prompt-caching の文書）。名前の分からないモデルは当てはめない
const PRESERVES_FROM: Record<string, number> = { opus: 4.5, sonnet: 4.6, haiku: 5.5 };
export function stripsThinkingOnText(model: string): boolean {
  if (/claude-3/u.test(model)) return true;
  const m = /claude-(opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?!\d)/u.exec(model);
  return m ? Number(m[2]) + Number(m[3] ?? 0) / 10 < PRESERVES_FROM[m[1]!]! : false;
}

// 送る本文（stream の有無を除く）。tail は、発言に付けた分をその発言の後ろに置く。最後が assistant のとき、
// または古い考えるモデルに考える部分を送り返すときだけ、tail の全体を system の後ろに置く（区切りは付けない）
export function anthropicBody(req: ModelRequest, replay?: { provider: string; model: string }) {
  const inMessages = !(replay && stripsThinkingOnText(req.model.model));
  const lastRole = req.messages.at(-1)?.role;
  const system: Anthropic.TextBlockParam[] = [];
  if (req.system.frozen) system.push({ type: 'text', text: req.system.frozen, cache_control: EPHEMERAL });
  if (req.system.dynamic) system.push({ type: 'text', text: req.system.dynamic });
  if (req.system.tail && (!inMessages || lastRole === 'assistant')) system.push({ type: 'text', text: req.system.tail });
  const tools: Anthropic.Tool[] = req.tools.map((t, i, all) => ({
    name: t.name, description: t.description, input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
    ...(i === all.length - 1 ? { cache_control: EPHEMERAL } : {}),
  }));
  return {
    model: req.model.model,
    max_tokens: req.maxOutputTokens,
    system,
    messages: toAnthropicMessages(req.messages, req.model.vision, replay, inMessages),
    ...(tools.length ? { tools } : {}),
    ...(req.model.temperature === undefined ? {} : { temperature: req.model.temperature }),
    ...(req.effort ? { output_config: { effort: req.effort as NonNullable<Anthropic.OutputConfig['effort']> } } : {}),
  };
}

function mapStop(reason: string | null | undefined): StopReason {
  if (reason === 'end_turn' || reason === 'stop_sequence') return 'end_turn';
  if (reason === 'tool_use') return 'tool_use';
  if (reason === 'max_tokens' || reason === 'model_context_window_exceeded') return 'max_tokens';
  return 'other';
}

// 開いたストリームの中で届く error イベントの型を、同じ失敗を HTTP で返すときの状態に置き換える表（Anthropic の errors の文書）。
// 知らない型は、OpenAI 互換の受け手と同じく 500（再試行する）として扱う
const STREAM_ERROR_STATUS: Record<string, number> = {
  invalid_request_error: 400, authentication_error: 401, billing_error: 402, permission_error: 403, not_found_error: 404,
  request_too_large: 413, rate_limit_error: 429, api_error: 500, timeout_error: 504, overloaded_error: 529,
};

export function classifyAnthropicError(error: unknown, signal: AbortSignal, secrets: readonly string[] = []): ProviderError {
  if (error instanceof ProviderError) return error;
  if (error instanceof Anthropic.APIUserAbortError || signal.aborted) return providerError('cancelled', 'cancelled', {}, { retryable: false });
  if (error instanceof Anthropic.APIConnectionTimeoutError) return providerError('timeout', 'anthropic.timeout');
  if (error instanceof Anthropic.APIConnectionError) return providerError('provider_error', 'anthropic.connect', {}, { retryable: true });
  if (error instanceof Anthropic.APIError) {
    const body = error.error as { error?: { type?: string; message?: string } } | undefined;
    // 本文はふつう { type: 'error', error: { type, message } }。中身だけのときはそれ自体を読む
    const detail: { type?: string; message?: string } | undefined = typeof body === 'object' && body ? body.error ?? body as { type?: string; message?: string } : undefined;
    // 状態が無い APIError は、SDK がストリームの中の error イベント（HTTP の状態は 200 のまま）から作ったもの。型を HTTP で返すときの状態に置き換える
    const type = detail?.type ?? '';
    const status = typeof error.status === 'number' ? error.status : Object.hasOwn(STREAM_ERROR_STATUS, type) ? STREAM_ERROR_STATUS[type]! : 500;
    const raw: unknown = error.error;
    const message = detail?.message ?? (typeof raw === 'string' ? raw : undefined) ?? error.message ?? '';
    if (status === 529 || detail?.type === 'overloaded_error') {
      const retryAfterMs = parseRetryAfter(error.headers?.get('retry-after'));
      return providerError('provider_error', 'anthropic.busy', {}, { retryable: true, status, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
    }
    return classifyHttpFailure(status, message, error.headers, secrets);
  }
  return providerError('internal', 'unexpected', {}, { retryable: false, upstream: redactSecrets(String((error as Error)?.message ?? error), secrets).slice(0, UPSTREAM_KEEP) });
}

// 送り返した考える部分を API が断ったと分かる文（署名が合わない・前の発言が変わって別の会話のものになった）。断りの文は、どの発言のどのブロックかを頭に付けて
// その thinking / redacted_thinking ブロックを名指しする（実際の API: "messages.1.content.0: Invalid `signature` in `thinking` block"）
const THINKING_REJECTED = /^messages\.\d+\.content\.\d+: .*`(?:redacted_)?thinking` block/u;
// 要求の形の誤り（400 の invalid_request_error）なら、考える部分を断ったと分かる文か（known）を返す。それ以外の失敗は undefined
function requestRejected(error: unknown): { known: boolean } | undefined {
  if (!(error instanceof Anthropic.APIError) || error.status !== 400) return undefined;
  const body = error.error as { error?: { type?: string; message?: string } } | undefined;
  if (body?.error?.type !== 'invalid_request_error') return undefined;
  return { known: THINKING_REJECTED.test(body.error.message ?? '') };
}

export class AnthropicAdapter implements ProviderAdapter {
  readonly provider: ProviderConfig;
  readonly #env: Env;
  readonly #fetch: FetchLike | undefined;
  // 考える部分を送り返して断られたモデル（このプロセスのあいだ送り返さない。毎回 400 を挟まないため）
  readonly #noReplay = new Set<string>();
  #client: Anthropic | undefined;
  #clientKey: string | undefined;
  constructor(provider: ProviderConfig, env: Env, fetchImpl?: FetchLike) {
    this.provider = provider; this.#env = env; this.#fetch = fetchImpl;
  }

  #secrets(): string[] { return providerSecrets(this.provider, this.#env); }

  #clientFor(): Anthropic {
    if (this.provider.baseUrl !== undefined) {
      const checked = checkBaseUrl(this.provider.baseUrl, true);
      if ('problem' in checked) throw new ProviderError('provider_error', `providers.${this.provider.id}.baseUrl: ${checked.problem}`, { retryable: false });
    }
    const key = requireApiKey({ ...this.provider, apiKeyEnv: this.provider.apiKeyEnv ?? 'ANTHROPIC_API_KEY' }, this.#env);
    if (!this.#client || this.#clientKey !== key) {
      this.#client = new Anthropic({
        apiKey: key ?? null,
        authToken: null,
        maxRetries: 0, // 再試行はエンジン側で一本化する（試行回数を engine_runs に正しく残すため）
        timeout: this.provider.timeoutMs,
        baseURL: this.provider.baseUrl ?? ANTHROPIC_URL,
        fetchOptions: { redirect: 'error' },
        ...(this.#fetch ? { fetch: this.#fetch } : {}),
      });
      this.#clientKey = key;
    }
    return this.#client;
  }

  async *stream(req: ModelRequest): AsyncGenerator<StreamEvent> {
    let client: Anthropic;
    try { client = this.#clientFor(); } catch (error) { throw classifyAnthropicError(error, req.signal, this.#secrets()); }
    const tooling: Record<string, { id: string; name: string; json: string }> = {};
    const thinking: Record<string, ThinkingBlock> = {};
    let calls = 0;
    let wrote = false;
    let stop: StopReason = 'other';
    let refused = false;
    let ended = false;
    try {
      const create = (replay: boolean) => client.messages.create({
        ...anthropicBody(req, replay ? { provider: this.provider.id, model: req.model.model } : undefined),
        stream: true,
      }, { signal: req.signal });
      const replay = !this.#noReplay.has(req.model.model) && req.messages.some(m => m.role === 'assistant' && m.thinking?.provider === this.provider.id && m.thinking.model === req.model.model && m.thinking.blocks.length > 0);
      let stream;
      try { stream = await create(replay); } catch (error) {
        // 考える部分を送り返した要求が 400（要求の形の誤り）で断られたら、断りの文に関わらず、外して 1 回だけ送り直す（新しいアカウントで前の発言の変化を断る文は確かめていないため）。
        // このモデルに以後送り返さないのは、外したら通ったとき、または考える部分を断ったと分かる文のとき。外しても断られたら、送り直しの誤りを返す
        const rejected = replay ? requestRejected(error) : undefined;
        if (!rejected) throw error;
        if (rejected.known) this.#noReplay.add(req.model.model);
        stream = await create(false);
        this.#noReplay.add(req.model.model);
        yield { type: 'replay_rejected' };
      }
      for await (const event of stream) {
        switch (event.type) {
          case 'message_start': {
            const u = event.message.usage;
            yield { type: 'usage', usage: {
              inputTokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
              ...(u.cache_read_input_tokens == null ? {} : { cacheReadTokens: u.cache_read_input_tokens }),
              ...(u.cache_creation_input_tokens == null ? {} : { cacheWriteTokens: u.cache_creation_input_tokens }),
            } };
            break;
          }
          case 'content_block_start': {
            const block = event.content_block;
            const place = { at: calls, ...(wrote ? {} : { lead: true as const }) };
            if (block.type === 'tool_use') { tooling[event.index] = { id: block.id, name: block.name, json: '' }; calls++; }
            else if (block.type === 'text') wrote = true;
            else if (block.type === 'thinking') thinking[event.index] = { type: 'thinking', thinking: block.thinking ?? '', signature: block.signature ?? '', ...place };
            else if (block.type === 'redacted_thinking') thinking[event.index] = { type: 'redacted_thinking', data: block.data, ...place };
            break;
          }
          case 'content_block_delta': {
            const th = thinking[event.index];
            if (event.delta.type === 'text_delta') yield { type: 'text', delta: event.delta.text };
            else if (event.delta.type === 'input_json_delta') { const t = tooling[event.index]; if (t) t.json += event.delta.partial_json; }
            else if (event.delta.type === 'thinking_delta') { if (th?.type === 'thinking') th.thinking += event.delta.thinking; yield { type: 'reasoning', delta: event.delta.thinking }; }
            else if (event.delta.type === 'signature_delta') { if (th?.type === 'thinking') th.signature = event.delta.signature; }
            break;
          }
          case 'content_block_stop': {
            const th = thinking[event.index];
            if (th) { delete thinking[event.index]; yield { type: 'thinking', block: th }; }
            const t = tooling[event.index];
            if (t) {
              let args: unknown;
              try { args = t.json.trim() ? JSON.parse(t.json) : {}; } catch { args = undefined; }
              yield { type: 'tool_call', call: { id: t.id, name: t.name, arguments: args, raw: t.json } };
              delete tooling[event.index];
            }
            break;
          }
          case 'message_delta':
            stop = mapStop(event.delta.stop_reason);
            refused = event.delta.stop_reason === 'refusal';
            if (typeof event.usage?.output_tokens === 'number') yield { type: 'usage', usage: { outputTokens: event.usage.output_tokens } };
            break;
          case 'message_stop': ended = true; break;
          default: break;
        }
      }
      if (!ended) throw req.signal.aborted ? new Anthropic.APIUserAbortError() : providerError('provider_error', 'anthropic.cut_off', {}, { retryable: true });
    } catch (error) { throw classifyAnthropicError(error, req.signal, this.#secrets()); }
    yield { type: 'done', stop, ...(refused ? { refused: true as const } : {}) };
  }

  async probe(model: ModelConfig, required: number, language: Language = DEFAULT_LANGUAGE): Promise<ProbeResult> {
    const facts = { modelId: model.id, server: 'anthropic', required, declared: model.contextLength, language };
    try {
      const info = await this.#clientFor().models.retrieve(model.model, undefined, { timeout: 10_000 });
      const modelMax = typeof info.max_input_tokens === 'number' ? info.max_input_tokens : undefined;
      const result = evaluateContext({ ...facts, modelMax, maxOutput: serverNumber(info.max_tokens), hint: contextHint(language, 'hosted', required), unmeasuredNote: modelMax === undefined ? 'probe.note.max_unavailable' : undefined });
      const efforts = anthropicEfforts(info.capabilities);
      return efforts ? { ...result, efforts } : result;
    } catch (error) {
      const e = classifyAnthropicError(error, new AbortController().signal, this.#secrets());
      const status = e.kind === 'auth' ? 'no_api_key' : e.status === 404 ? 'not_found' : e.status === undefined ? 'unreachable' : 'error';
      return { ...facts, status, ...errorProbeText(e, language), checkedAt: Date.now() };
    }
  }
}
