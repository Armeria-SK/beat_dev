import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { Value } from '@sinclair/typebox/value';
import type { App } from '../app.ts';
import { AppConfig, isRuntimeModel, providerOf } from '../config/schema.ts';
import { ConfigError, parseConfig, resetConfig } from '../config/store.ts';
import { candidateModelIds, chatOrderIds, type SendChoice } from '../engine/chat.ts';
import { modelEfforts } from '../engine/efforts.ts';
import { defaultTexts } from '../engine/workspace.ts';
import { languageOf } from '../shared/language.ts';
import { isPermissionMode, PERMISSION_MODES } from '../shared/permission-mode.ts';
import { engineText } from '../shared/messages/engine.ts';
import { previewJson } from '../shared/json-preview.ts';
import { redactJsonValue, redactSecrets } from '../shared/redaction.ts';
import { eraseConversation } from '../db/erase.ts';
import { readChecklist } from '../tools/builtin/checklist-core.ts';
import { SCOUT_RUN } from '../tasks/store.ts';
import { judgeStats } from '../tools/judge-stats.ts';
import { judgeOff } from '../tools/pipeline.ts';
import { searchHistory } from '../memory/history.ts';
import { dirname, join } from 'node:path';
import { MemoryError, planBooks } from '../memory/store.ts';
import { httpText } from '../shared/messages/http.ts';
import { configProblem, domainProblem, HttpProblem, problem, readBody, readJson, requireObject, requireString, Router, sendJson } from './http.ts';
import { attachmentBlock, MAX_ATTACHMENTS, MAX_UPLOAD_BYTES, stripAttachments, UploadError } from '../uploads/store.ts';
import type { AttachmentMeta, ImageRef } from '../engine/types.ts';
import { registerKeyRoutes } from './routes-keys.ts';
import { registerRuntimeRoutes } from './routes-runtimes.ts';
import { registerMcpRoutes } from './routes-mcp.ts';
import { registerBrowserRoutes } from './routes-browser.ts';
import { registerBackgroundRoutes } from './routes-background.ts';
import { registerNotifyRoutes } from './routes-notify.ts';
import { registerOnboardingRoutes } from './routes-onboarding.ts';
import { projectFilterOf, projectProblem, registerProjectRoutes, usableProjectId } from './routes-projects.ts';
import { ProjectError } from '../projects/store.ts';
import { projectFolderGone } from '../projects/run.ts';
import { projectOfSql, projectWhere, registerReviewRoutes, todayCount, todayStart } from './routes-review.ts';
import type { RunRow } from '../db/runs.ts';
import { registerTaskRoutes } from './routes-tasks.ts';
import { registerPendingRoutes } from './routes-pending.ts';
import { registerRuleRoutes } from './routes-rules.ts';
import { registerQuestionRoutes } from './routes-questions.ts';
import { registerGrowthRoutes } from './routes-growth.ts';
import { registerMemoryRoutes } from './routes-memory.ts';
import { registerChangeRoutes } from './routes-changes.ts';
import { registerResearchRoutes } from './routes-research.ts';
import { OwnerAct } from '../research/run.ts';
import { registerFilesRoutes } from './routes-files.ts';
import { createListener, ServerHost, type ApplyFailure } from './server-host.ts';
import { LiveStreams } from './sse.ts';
import { serveStatic } from './static.ts';

const MAX_MESSAGE_CHARS = 100_000;
// 会話を消すとき、動いている振り返りを止めて待つのを繰り返す回数の上限（超えたら 409 で消さない）
const MAX_REVIEW_STOP_ROUNDS = 10;
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export interface WebServer {
  // いま待ち受けているサーバー。画面から server の設定を反映して入れ替えたあとは、新しい方を指す
  readonly server: Server;
  streams: LiveStreams;
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  // 試験用: 待ち受けの場所は変えず、許す origin だけを入れ替える
  setOrigins: (origins: readonly string[]) => void;
  // 待ち受けを始める（起動で使う。場所は起動したときの server の設定。始められなければ reject）。override は試験用
  listen: (override?: { host: string; port: number }) => Promise<void>;
  // 終了: いまの待ち受けと開いている流れを閉じる
  close: () => void;
}

function applyProblem(failure: ApplyFailure): HttpProblem {
  switch (failure.code) {
    case 'nothing_to_apply': return problem(409, 'nothing_to_apply', 'nothing_to_apply');
    case 'busy': return problem(409, 'busy', 'apply_busy');
    case 'host_not_loopback': return problem(409, 'invalid_server', 'host_not_loopback', { params: { host: failure.host } });
    case 'bad_server': return problem(409, 'invalid_server', 'bad_server');
    case 'listen_failed': return problem(409, 'listen_failed', 'listen_failed', { params: { host: failure.host, port: failure.port, errno: failure.errno } });
    case 'would_lock_out': return problem(409, 'would_lock_out', `lockout_${failure.reason}`, { params: failure.params });
  }
}

function settingsView(app: App) {
  const config = app.config();
  const env = app.env;
  const keys = [...new Set(config.providers.map(p => p.apiKeyEnv ?? (p.kind === 'anthropic' ? 'ANTHROPIC_API_KEY' : undefined)).filter((k): k is string => Boolean(k)))];
  return {
    config,
    apiKeys: Object.fromEntries(keys.map(k => [k, Boolean(env[k]?.trim())])),
    configError: app.configStore.lastError ? { message: app.configStore.lastError.message, problems: app.configStore.lastError.problems, issues: app.configStore.lastError.issues } : null,
    restartRequired: app.restartRequired(),
    configPath: app.configStore.path,
  };
}

// task-pane P-2: タスクの会話の行には、そのタスクと、タスクを作った会話（Runs の Open in pane の行き先）を付ける
function paneTaskSql(conversation: string): string {
  const task = `FROM tasks pt WHERE pt.conversation_id = ${conversation} AND pt.created_in_conversation IS NOT NULL AND pt.proposed_by IS NOT '${SCOUT_RUN}' ORDER BY pt.created_at DESC LIMIT 1`;
  return `(SELECT pt.id ${task}) AS pane_task_id, (SELECT pt.created_in_conversation ${task}) AS pane_home`;
}

function autoReasonOf(reasons: string | null): string | null {
  if (reasons === null) return null;
  try {
    const list = JSON.parse(reasons) as unknown;
    return Array.isArray(list) && typeof list.at(-1) === 'string' ? list.at(-1) as string : null;
  } catch { return null; }
}

function modelsView(app: App) {
  const config = app.config();
  // An empty conversation list means "every provider model" for the engine; send the order the engine goes through as chatOrder so the screen follows it (not routing.chat: config.routing.chat keeps what was stored)
  const chat = chatOrderIds(config);
  return {
    chatOrder: chat,
    models: config.models.map(m => {
      const { capacity, maxOutput } = app.status.limits(m);
      const probe = app.status.get(m.id);
      return {
        id: m.id, label: m.label ?? m.id, provider: isRuntimeModel(m) ? '' : m.provider, runtime: isRuntimeModel(m) ? m.runtime : null, model: m.model,
        providerKind: providerOf(config, m)?.kind,
        contextLength: m.contextLength, maxOutputTokens: m.maxOutputTokens,
        limits: {
          context: capacity > 0 ? capacity : null,
          maxOutput: capacity > 0 || m.maxOutputTokens !== undefined ? maxOutput : null,
          required: probe?.required ?? null,
        },
        inChat: chat.includes(m.id),
        efforts: modelEfforts(m, probe),
        probe: probe ?? null,
        cooldown: app.status.coolingDown(m.id) ?? null,
        recentFailures: app.health.failures(m.id),
      };
    }),
  };
}

// モデルと考える深さ・権限モードの選び方（PATCH と送信で共通）。設定にあるモデルだけ、そのモデルで選べる値だけを受ける。
// モデルだけを替えて、今の考える深さが新しいモデルに無いときは、null に戻して effortReset で知らせる。何も書く前に検査を終える
function readChoice(app: App, body: Record<string, unknown>, current: { id?: string; model_id: string | null; effort: string | null; runtime_id?: string | null; project_id?: string | null } | undefined): { choice: SendChoice; effortReset: boolean } {
  const choice: SendChoice = {};
  if (body.permissionMode !== undefined) {
    if (!isPermissionMode(body.permissionMode)) throw problem(400, 'invalid_field', 'bad_enum', { field: 'permissionMode', params: { field: 'permissionMode', values: PERMISSION_MODES.join(' / ') } });
    choice.permissionMode = body.permissionMode;
  }
  const text = (field: 'modelId' | 'effort'): string | null | undefined => {
    const value = body[field];
    if (value === undefined || value === null) return value;
    if (typeof value !== 'string' || !value.trim()) throw problem(400, 'invalid_field', 'required', { field, params: { field } });
    return value;
  };
  const modelId = text('modelId');
  const effort = text('effort');
  if (modelId !== undefined) {
    if (modelId !== null && !app.config().models.some(m => m.id === modelId)) throw problem(400, 'invalid_field', 'unknown_model', { field: 'modelId', params: { id: modelId } });
    // 外の実行役の会話は、最初の 1 回で行き先が決まって替わらない（エンジンの送信と同じ決まり）
    const chosen = modelId === null ? undefined : app.config().models.find(m => m.id === modelId);
    const chosenRuntime = chosen && isRuntimeModel(chosen) ? chosen.runtime : undefined;
    if (current?.runtime_id && modelId !== null && chosenRuntime !== current.runtime_id) throw problem(409, 'conflict', 'runtime_fixed', { params: { id: current.runtime_id } });
    if (chosenRuntime !== undefined && !current?.runtime_id && current?.id !== undefined && app.conversations.messages(current.id, 1).length > 0) throw problem(409, 'conflict', 'runtime_not_fresh', { params: { id: chosenRuntime } });
    choice.modelId = modelId;
  }
  if (effort !== undefined) choice.effort = effort;
  // A product conversation with no messages and no runtime yet, with no model chosen, sends to the first runtime model: check the effort against what the screen shows for it
  const inProduct = current ? (current.project_id ?? null) !== null : typeof body.projectId === 'string';
  const fresh = (current?.id === undefined || app.conversations.messages(current.id, 1).length === 0) && !current?.runtime_id;
  const { efforts } = app.engine.effortChoices(modelId !== undefined ? modelId : current?.model_id ?? null, current?.runtime_id ?? null, inProduct && fresh);
  if (effort) {
    if (!efforts.includes(effort)) throw problem(400, 'invalid_field', 'bad_effort', { field: 'effort', params: { effort, values: efforts.join(' / ') || '-' } });
    return { choice, effortReset: false };
  }
  const kept = effort === undefined ? current?.effort ?? null : null;
  if (modelId !== undefined && kept !== null && !efforts.includes(kept)) { choice.effort = null; return { choice, effortReset: true }; }
  return { choice, effortReset: false };
}

export function createWebServer(app: App): WebServer {
  const streams = new LiveStreams(app.bus);
  const router = new Router();
  // 待ち受けと認証は ServerHost が持つ（起動したときの server の設定から。画面からの反映で入れ替わる）
  const host = new ServerHost({
    running: app.bootServer, create: createListener((req, res) => handle(req, res)), closeStreams: () => streams.closeAll(),
    accept: server => app.markServerApplied(server), log: line => app.log(line),
  });

  router.add('GET', '/api/health', ({ res }) => sendJson(res, 200, {
    ok: true, bootId: app.bus.bootId, now: Date.now(), activeRuns: app.engine.activeRuns().length,
    configError: Boolean(app.configStore.lastError), restartRequired: app.restartRequired(),
  }));

  router.add('GET', '/api/events', ({ req, res, url }) => streams.open(req, res, url));

  // ── 会話 ──
  // ?archived=1 でアーカイブした会話（q は題の部分一致）
  router.add('GET', '/api/conversations', ({ res, url }) => {
    const archived = ['1', 'true'].includes(url.searchParams.get('archived') ?? '');
    const query = (url.searchParams.get('q') ?? '').slice(0, 100);
    const search = query.trim() ? { query } : {};
    if (archived) { sendJson(res, 200, { conversations: app.conversations.list(200, { archived, ...search }) }); return; }
    const project = projectFilterOf(url);
    if (project === undefined) { sendJson(res, 200, app.conversations.listByProject(search)); return; }
    const limit = Math.min(Math.max(Math.trunc(Number(url.searchParams.get('limit') ?? 100)) || 100, 1), 200);
    const conversations = app.conversations.list(limit, { ...search, project });
    const over = query.trim() ? 0 : app.conversations.countChats(project) - conversations.length;
    sendJson(res, 200, { conversations, more: over > 0 ? { [project ?? 'none']: over } : {} });
  });
  router.add('POST', '/api/conversations', async ({ req, res }) => {
    const body = requireObject(await readJson(req));
    const title = requireString(body, 'title', { optional: true, max: 200 });
    sendJson(res, 201, { conversation: app.conversations.create(title ? { title } : {}) });
  });
  router.add('PATCH', '/api/conversations/:id', async ({ req, res, params }) => {
    const id = params[0]!;
    const current = app.conversations.get(id);
    if (!current) throw problem(404, 'not_found', 'conversation_missing');
    const body = requireObject(await readJson(req));
    if (body.projectId !== undefined) throw projectProblem(400, new ProjectError('fixed_on_conversation'));
    const title = requireString(body, 'title', { optional: true, max: 200 });
    if (body.archived !== undefined && typeof body.archived !== 'boolean') {
      throw problem(400, 'invalid_field', 'bad_bool', { field: 'archived', params: { field: 'archived' } });
    }
    const { choice, effortReset } = readChoice(app, body, current);
    const changed = (change: 'renamed' | 'archived' | 'unarchived') => app.bus.publish({ type: 'conversation.changed', conversationId: id, change, projectId: current.project_id });
    if (title) { app.conversations.rename(id, title); changed('renamed'); }
    app.conversations.setChoice(id, choice);
    if (body.archived === true) { app.conversations.archive(id); changed('archived'); }
    if (body.archived === false) { app.conversations.unarchive(id); changed('unarchived'); }
    const { runtime_session: _session, ...meta } = app.conversations.get(id)!;
    sendJson(res, 200, { conversation: { ...meta, archived_at: app.conversations.archivedAt(id) }, ...(effortReset ? { effortReset: true } : {}) });
  });
  // 要約（読むだけ）。要約が無い会話は summary が null
  router.add('GET', '/api/conversations/:id/summary', ({ res, params }) => {
    const id = params[0]!;
    if (!app.conversations.get(id)) throw problem(404, 'not_found', 'conversation_missing');
    sendJson(res, 200, app.conversations.summaryOf(id));
  });
  // 作業の一覧（読むだけ。書く・消す口は作らない）。一覧が無い会話は空の一覧を返す
  router.add('GET', '/api/conversations/:id/checklist', ({ res, params }) => {
    const id = params[0]!;
    if (!app.conversations.get(id)) throw problem(404, 'not_found', 'conversation_missing');
    sendJson(res, 200, readChecklist(app.kv, id) ?? { items: [], tainted: false, updatedAt: null });
  });
  // 会話を消す（元に戻せない。画面は消えるものと残るものを見せて確かめてから呼ぶ）。返事を作っている最中の会話と、チャット以外の会話（タスク・振り返り）は断る。
  // この会話を材料にした振り返りが動いていれば、止めて終わるのを待ってから消す（その会話から作った振り返りの会話も、いっしょに消える）。
  // モデルの道具からは呼べない（道具を足していない）
  router.add('DELETE', '/api/conversations/:id', async ({ res, params }) => {
    const id = params[0]!;
    const conversation = app.conversations.get(id);
    if (!conversation) throw problem(404, 'not_found', 'conversation_missing');
    if (conversation.kind !== 'chat') throw problem(409, 'conflict', 'conversation_not_deletable');
    const running = () => app.engine.activeRuns().some(r => r.conversationId === id);
    if (running()) throw problem(409, 'conflict', 'conversation_running');
    // beat R（R3.13 の 2）: この会話を元にした調べる記録を止めて、終わるのを待つ（写した持ち主の文が、あとの部分に残らないように）
    await app.research.stopForSource(id);
    // 振り返りを止めて待つあいだに、次の振り返りが始まらないよう、毎回、待っている振り返りを先に外してから、動いているものを止める。動いているものが無くなるまで繰り返す。
    // 最後の確かめと消すところのあいだには await が無いので、そのあいだに振り返りは始まらない
    for (let round = 0; ; round++) {
      app.reviews.dropPendingFor(id);
      const reviewConversations = new Set(app.reviews.runningFor(id).map(j => j.review_conversation_id));
      const reviewRuns = app.engine.activeRuns().filter(r => r.kind === 'review' && reviewConversations.has(r.conversationId));
      if (!reviewRuns.length) break;
      if (round >= MAX_REVIEW_STOP_ROUNDS) throw problem(409, 'conflict', 'conversation_running');
      for (const run of reviewRuns) app.engine.stop(run.runId);
      await Promise.all(reviewRuns.map(run => app.engine.wait(run.runId)));
    }
    for (let round = 0; app.background.list({ conversationId: id }).some(job => job.state === 'running'); round++) {
      if (round >= MAX_REVIEW_STOP_ROUNDS) throw problem(409, 'conflict', 'conversation_running');
      await app.background.stopWhere({ conversationId: id });
    }
    // 待つあいだにボタンから始まった調べる記録も止める。ここから消すまで await は無い
    for (let round = 0; app.research.store.bySource(id).some(r => r.status === 'running'); round++) {
      if (round >= MAX_REVIEW_STOP_ROUNDS) throw problem(409, 'conflict', 'conversation_running');
      await app.research.stopForSource(id);
    }
    if (!app.conversations.get(id)) throw problem(404, 'not_found', 'conversation_missing');
    if (running()) throw problem(409, 'conflict', 'conversation_running');
    for (const job of app.background.list({ conversationId: id })) app.background.forget(job.id, id);
    const erased = eraseConversation({ db: app.db, uploadsDir: app.paths.uploads, toolOutputsDir: join(app.paths.data, 'tool_outputs'), markDeleted: ids => app.conversations.markDeleted(ids) }, id);
    if (conversation.project_id) erased.files.failed.push(...app.plans.forget(conversation.project_id, id));
    if (erased.files.failed.length) app.log(`[WARN] Some files could not be deleted after deleting the conversation: ${erased.files.failed.join(', ')}`);
    app.bus.publish({ type: 'conversation.changed', conversationId: id, change: 'deleted', projectId: conversation.project_id });
    sendJson(res, 200, { deleted: true, ...erased });
  });
  router.add('GET', '/api/conversations/:id/messages', ({ res, params }) => {
    const id = params[0]!;
    const conversation = app.conversations.get(id);
    if (!conversation) throw problem(404, 'not_found', 'conversation_missing');
    const { snapshot: _snapshot, runtime_session: _session, ...meta } = conversation;
    const active = app.engine.activeRuns().find(r => r.conversationId === id);
    sendJson(res, 200, {
      conversation: meta,
      messages: app.conversations.messages(id, 500).map(m => ({
        id: m.id, role: m.role, runId: m.run_id, createdAt: m.created_at,
        text: m.message.role === 'user' ? stripAttachments(m.message.content) : m.message.content,
        ...(m.message.role === 'user' && m.message.attachments?.length ? { attachments: m.message.attachments } : {}),
        ...(m.message.role === 'user' && m.message.note ? { note: m.message.note } : {}),
        ...(m.message.role === 'user' && m.message.generated ? { generated: true } : {}),
        ...(m.message.role === 'assistant' && m.message.toolCalls?.length
          ? { toolCalls: m.message.toolCalls.map(c => ({ id: c.id, name: c.name, input: previewJson(redactJsonValue(c.arguments ?? c.raw ?? null), c.name === 'ask_owner' ? 16_000 : 2000) })) } : {}),
        ...(m.message.role === 'tool' ? { toolName: m.message.name, toolCallId: m.message.toolCallId, isError: Boolean(m.message.isError), ...(m.message.gate ? { gate: m.message.gate } : {}) } : {}),
        ...((m.message.role === 'assistant' || m.message.role === 'tool') && m.message.runtime ? { runtime: true } : {}),
        ...((m.message.role === 'assistant' || m.message.role === 'tool') && m.message.nested ? { nested: true } : {}),
      })),
      pending: app.engine.pending(id),
      builds: app.tasks.buildsFrom(id).map(task => {
        const list = task.conversation_id ? readChecklist(app.kv, task.conversation_id) : undefined;
        const summary = task.status === 'done' || task.status === 'failed' ? redactSecrets(task.result_summary ?? '', app.registry.secrets()) || null : null;
        const summaryTainted = summary !== null && (app.tasks.textTainted(task.id) || (task.conversation_id !== null && app.runs.anyTaintedTask(task.conversation_id)));
        return { id: task.id, status: task.status, waiting_kind: task.waiting_kind, check_state: task.check_state, project_id: task.project_id, created_at: task.created_at, updated_at: task.updated_at, checklist: { items: list?.items ?? [], tainted: list?.tainted ?? false }, conversation_id: task.conversation_id, summary, summary_tainted: summaryTainted };
      }),
      activeRun: active ? { runId: active.runId, draft: app.bus.drafts().find(d => d.runId === active.runId)?.text ?? '' } : null,
    });
  });
  // 次に送るときの量。何も書かない（まだ無い会話を作らず、system も固定しない）
  router.add('GET', '/api/conversations/:id/context', ({ res, params, url }) => {
    const id = params[0]!;
    const existing = app.conversations.get(id);
    if (existing && existing.kind !== 'chat') throw problem(409, 'conflict', 'not_chat_conversation');
    const outcome = app.engine.contextUsage(id, url.searchParams.get('modelId') || undefined);
    if (!outcome.ok) { const { ok: _ok, httpStatus, ...error } = outcome; sendJson(res, httpStatus, { error: error.errorKind, ...error }); return; }
    const { ok: _ok, ...usage } = outcome;
    sendJson(res, 200, usage);
  });
  router.add('POST', '/api/conversations/:id/messages', async ({ req, res, params }) => {
    const id = params[0]!;
    const body = requireObject(await readJson(req));
    const ids = body.attachments === undefined ? [] : body.attachments;
    if (!Array.isArray(ids) || !ids.every(a => typeof a === 'string') || ids.length > MAX_ATTACHMENTS) {
      throw problem(400, 'invalid_field', 'bad_attachments', { field: 'attachments', params: { max: MAX_ATTACHMENTS } });
    }
    const text = ids.length && (body.text === undefined || body.text === '') ? '' : requireString(body, 'text', { max: MAX_MESSAGE_CHARS })!;
    const uploads = ids.map(uid => {
      const upload = app.uploads.get(uid);
      if (!upload) throw problem(400, 'invalid_field', 'attachment_missing', { field: 'attachments' });
      return upload;
    });
    if (body.interrupt !== undefined && typeof body.interrupt !== 'boolean') throw problem(400, 'invalid_field', 'bad_bool', { field: 'interrupt', params: { field: 'interrupt' } });
    const interrupt = body.interrupt === true;
    if (body.generated !== undefined && typeof body.generated !== 'boolean') throw problem(400, 'invalid_field', 'bad_bool', { field: 'generated', params: { field: 'generated' } });
    const existing = app.conversations.get(id);
    const { choice, effortReset } = readChoice(app, body, existing);
    const images: ImageRef[] = [];
    const blocks: string[] = [];
    for (const upload of uploads) {
      if (upload.kind === 'image') images.push(app.uploads.image(upload)); else blocks.push(attachmentBlock(upload, languageOf(app.config())));
    }
    if (images.length) {
      const config = app.config();
      // 会話でモデルを選んでいれば、画像を読めるかはそのモデルで決める
      const pinned = choice.modelId !== undefined ? choice.modelId : existing?.model_id ?? null;
      const candidates = pinned ? [pinned] : candidateModelIds(config, 'chat');
      // 候補が 1 つも無い（モデルが 0 個）ときは画像の話の前に、エンジンの「使えるモデルがない」案内に任せる
      const vision = candidates.some(mid => config.models.find(m => m.id === mid)?.vision && app.status.usable(mid));
      if (candidates.length && !vision) throw problem(409, 'no_vision', 'no_vision');
    }
    const attachments: AttachmentMeta[] = uploads.map(u => ({ id: u.id, name: u.name, kind: u.kind }));
    const content = [text || engineText(languageOf(app.config()), images.length ? 'attachment.image' : 'attachment.file'), ...blocks].join('\n\n');
    // 画面が決めた id へ最初の発言を送ると、受け付けたときに会話ができる。作られる id は UUID の形だけ。タスク・振り返りの会話には、ここから送らせない
    if (existing && existing.kind !== 'chat') throw problem(409, 'conflict', 'not_chat_conversation');
    if (!existing && !CONVERSATION_ID.test(id)) throw problem(400, 'invalid_id', 'invalid_id');
    const projectId = usableProjectId(app, body.projectId);
    if (existing && projectId !== undefined && existing.project_id !== projectId) throw projectProblem(409, new ProjectError('mismatch'));
    if (projectFolderGone(app.projects, projectId ?? existing?.project_id)) throw projectProblem(409, new ProjectError('folder_missing'));
    const outcome = app.engine.send(id, content, images, attachments, choice, { interrupt, projectId, generated: body.generated === true });
    if (!outcome.ok) { const { ok: _ok, httpStatus, ...error } = outcome; sendJson(res, httpStatus, { error: error.errorKind, ...error }); return; }
    // beat R（R3.12 (a)）: 持ち主が製品の会話に送ったら、新しい製品のときだけ調べる記録を始める（送信の実行が終わってから。待たない）
    const researchProject = projectId ?? existing?.project_id ?? null;
    if (researchProject && body.generated !== true) {
      app.research.autoStart({ projectId: researchProject, sourceConversationId: id, owner: new OwnerAct(), afterRunId: outcome.runId })
        .catch(error => app.log(`[WARN] Research could not start: ${(error as Error).message}`));
    }
    // 実行中だったときは待たせた（queued）。今の実行が次の区切りで読む。取り消すときは pendingId
    // 考える深さを新しいモデルに無いので戻したときは、effortReset で知らせる（PATCH と同じ）
    const reset = effortReset ? { effortReset: true } : {};
    sendJson(res, 202, outcome.queued ? { runId: outcome.runId, queued: true, pendingId: outcome.pendingId, ...reset } : { runId: outcome.runId, messageId: outcome.messageId, ...reset });
  });
  // 待っている発言を、差し込まれる前に取り消す
  router.add('DELETE', '/api/conversations/:id/pending/:pid', ({ res, params }) => {
    if (!app.engine.cancelPending(params[0]!, params[1]!)) throw problem(404, 'not_found', 'pending_gone');
    sendJson(res, 200, { cancelled: true });
  });
  router.add('POST', '/api/conversations/:id/retry', ({ res, params }) => {
    // 子の担当（agent_run）の会話は読むだけ。やり直しで普通の会話として動かさない
    const conversation = app.conversations.get(params[0]!);
    if (conversation && (conversation.parent_run_id || conversation.kind !== 'chat')) throw problem(409, 'conflict', 'not_chat_conversation');
    if (projectFolderGone(app.projects, conversation?.project_id)) throw projectProblem(409, new ProjectError('folder_missing'));
    const outcome = app.engine.retry(params[0]!);
    if (!outcome.ok) { const { ok: _ok, httpStatus, ...error } = outcome; sendJson(res, httpStatus, { error: error.errorKind, ...error }); return; }
    sendJson(res, 202, { runId: outcome.runId });
  });

  // ── 添付ファイル ──
  router.add('POST', '/api/uploads', async ({ req, res, url }) => {
    const name = (url.searchParams.get('name') ?? 'file').slice(0, 200);
    const body = await readBody(req, MAX_UPLOAD_BYTES);
    try { sendJson(res, 201, { upload: app.uploads.save({ name, mime: String(req.headers['content-type'] ?? ''), body }) }); }
    catch (error) {
      if (error instanceof UploadError) throw domainProblem(error.status, 'upload', error);
      throw error;
    }
  });

  // ── 実行 ──
  router.add('POST', '/api/runs/:id/stop', ({ res, params }) => sendJson(res, 200, { stopped: app.engine.stop(params[0]!) }));
  router.add('GET', '/api/runs/active', ({ res }) => sendJson(res, 200, { drafts: app.bus.drafts() }));
  router.add('GET', '/api/runs', ({ res, url }) => {
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 100) || 100, 1), 500);
    const project = projectFilterOf(url);
    const filter = projectWhere('engine_runs', project);
    // beat 8-6b: 直す番の実行（Think · pre-fix）には、その直しのブランチ fix_branch を付ける。ほかは null
    const rows = app.db.prepare(`SELECT engine_runs.*, ${projectOfSql('engine_runs')} AS project_id,
      (SELECT w.branch FROM worktrees w JOIN tasks t ON t.id = w.task_id WHERE w.kind = 'fix' AND t.conversation_id = engine_runs.conversation_id LIMIT 1) AS fix_branch,
      ${paneTaskSql('engine_runs.conversation_id')}
      FROM engine_runs WHERE 1 = 1${filter.sql} ORDER BY started_at DESC LIMIT ?`)
      .all(...filter.args, limit) as unknown as Array<RunRow & { project_id: string | null; fix_branch: string | null }>;
    sendJson(res, 200, { runs: rows.map(r => ({ ...r, flags: JSON.parse(r.flags) as string[] })), total: todayCount(app, 'engine_runs', undefined, project), judged: app.pending.judged(todayStart(app), project), judgeOff: judgeOff(app.config()) });
  });

  router.add('GET', '/api/judge/stats', ({ res, url }) => {
    const days = Math.min(Math.max(Math.floor(Number(url.searchParams.get('days') ?? 7)) || 7, 1), 90);
    const project = projectFilterOf(url);
    const now = Date.now();
    sendJson(res, 200, judgeStats(app.db, { since: todayStart(app, now - (days - 1) * 86_400_000), until: now + 1, project, timezone: app.config().timezone }));
  });

  // ── ツールの記録 ──
  router.add('GET', '/api/tool-calls', ({ res, url }) => {
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 100) || 100, 1), 500);
    // 自動承認が許した呼び出しには、判定役の短い理由 autoReason を添える（承認の記録 scope = 'auto' の reasons の最後の要素。ほかは null）。
    const project = projectFilterOf(url);
    const filter = projectWhere('tool_calls', project, 't');
    const rows = app.db.prepare(`SELECT t.*, ${projectOfSql('tool_calls', 't')} AS project_id, ${paneTaskSql('t.conversation_id')}, a.reasons AS approval_reasons, a.scope AS approval_scope FROM tool_calls t LEFT JOIN approvals a ON a.id = t.approval_id
      WHERE 1 = 1${filter.sql} ORDER BY t.created_at DESC LIMIT ?`).all(...filter.args, limit) as Array<Record<string, unknown> & { approval_reasons: string | null; approval_scope: string | null }>;
    sendJson(res, 200, { toolCalls: rows.map(({ approval_reasons, approval_scope, ...row }) => ({ ...row, autoReason: approval_scope === 'auto' ? autoReasonOf(approval_reasons) : null })), total: todayCount(app, 'tool_calls', undefined, project) });
  });

  // ── 記憶と履歴 ──
  const memoryProblem = (error: unknown) => {
    if (error instanceof MemoryError) throw domainProblem(400, 'memory', error);
    throw error;
  };
  const memoryId = (raw: string) => {
    const id = Number(raw);
    if (!Number.isSafeInteger(id) || id < 1) throw problem(400, 'invalid_id', 'invalid_id');
    return id;
  };
  router.add('GET', '/api/memories', ({ res }) => {
    const items = app.memory.list();
    const budget = app.engine.memoryBudget();
    const plan = planBooks(items, languageOf(app.config()), budget);
    sendJson(res, 200, {
      books: {
        user: { used: app.memory.used('user'), items: items.filter(m => m.book === 'user') },
        notes: { used: app.memory.used('notes'), items: items.filter(m => m.book === 'notes') },
      },
      context: app.botMemory ? { tokens: plan.tokens, budget: budget ?? null, omitted: plan.omitted.length } : null,
    });
  });
  router.add('POST', '/api/memories', async ({ req, res }) => {
    const body = requireObject(await readJson(req));
    const book = body.book;
    if (book !== 'user' && book !== 'notes') throw problem(400, 'invalid_field', 'bad_book', { field: 'book' });
    const content = requireString(body, 'content', { max: 600 })!;
    try { sendJson(res, 201, app.memory.save({ book, content, actor: 'user', origin: 'user' })); } catch (error) { memoryProblem(error); }
  });
  router.add('PATCH', '/api/memories/:id', async ({ req, res, params }) => {
    const content = requireString(requireObject(await readJson(req)), 'content', { max: 600 })!;
    try { sendJson(res, 200, app.memory.update(memoryId(params[0]!), content, 'user')); } catch (error) { memoryProblem(error); }
  });
  router.add('DELETE', '/api/memories/:id', ({ res, params }) => {
    try { sendJson(res, 200, app.memory.forget(memoryId(params[0]!), 'user', httpText(languageOf(app.config()), 'memory_deleted_note'))); } catch (error) { memoryProblem(error); }
  });
  router.add('GET', '/api/memories/:id/events', ({ res, params }) => sendJson(res, 200, { events: app.memory.events(memoryId(params[0]!)) }));
  router.add('GET', '/api/memory-events', ({ res }) => sendJson(res, 200, { events: app.memory.events(undefined, 100) }));
  router.add('POST', '/api/memory-events/:id/undo', ({ res, params }) => {
    try { sendJson(res, 200, { memory: app.memory.undo(memoryId(params[0]!)) }); } catch (error) { memoryProblem(error); }
  });
  router.add('GET', '/api/history', ({ res, url }) => {
    const q = (url.searchParams.get('q') ?? '').slice(0, 200);
    const days = Number(url.searchParams.get('days') ?? '') || undefined;
    sendJson(res, 200, { hits: searchHistory(app.db, q, { days, limit: 50 }) });
  });

  // ── 製品・フォルダの一覧 ──
  registerProjectRoutes(router, app);
  registerMemoryRoutes(router, app);
  registerChangeRoutes(router, app);
  registerResearchRoutes(router, app);
  registerFilesRoutes(router, app);
  // ── タスク・ワーカー・通知・プロフィール ──
  registerTaskRoutes(router, app);
  registerPendingRoutes(router, app);
  registerRuleRoutes(router, app);
  registerBackgroundRoutes(router, app);
  registerQuestionRoutes(router, app);
  registerGrowthRoutes(router, app);
  // ── スキル・レビュー・好奇心・振り返り ──
  registerReviewRoutes(router, app);
  // ── はじめの設定・名前と話し方（SOUL.md / USER.md）・.env の読み直し ──
  registerOnboardingRoutes(router, app);

  // ── 設定とモデル ──
  registerKeyRoutes(router, app);
  registerRuntimeRoutes(router, app);
  registerNotifyRoutes(router, app);
  registerMcpRoutes(router, app);
  registerBrowserRoutes(router, app);
  router.add('GET', '/api/settings', ({ res }) => sendJson(res, 200, settingsView(app)));
  router.add('GET', '/api/settings/schema', ({ res }) => sendJson(res, 200, AppConfig));
  router.add('PUT', '/api/settings', async ({ req, res }) => {
    const body = requireObject(await readJson(req));
    let next;
    try { next = parseConfig(Value.Clone(body.config), { dataDir: dirname(app.paths.config) }); }
    catch (error) {
      if (error instanceof ConfigError) throw configProblem(error);
      throw error;
    }
    try { await app.applyConfig(next); }
    catch (error) {
      if (error instanceof ConfigError) throw configProblem(error);
      throw error;
    }
    sendJson(res, 200, { ...settingsView(app), ...modelsView(app) });
  });
  router.add('GET', '/api/settings/reset', ({ res }) => sendJson(res, 200, { config: resetConfig(app.config()) }));
  router.add('POST', '/api/settings/reset', async ({ req, res }) => {
    requireObject(await readJson(req));
    const next = resetConfig(app.config());
    let backup: string;
    try { backup = app.configStore.backup(app.paths.backups); }
    catch (error) { throw problem(409, 'reset_no_backup', 'reset_no_backup', { params: { reason: (error as NodeJS.ErrnoException).code ?? 'unknown' } }); }
    await app.applyConfig(next);
    app.log(`[INFO] Reset the settings to the defaults (the previous settings file was copied to ${backup})`);
    sendJson(res, 200, { backup, ...settingsView(app), ...modelsView(app) });
  });
  router.add('GET', '/api/templates', ({ res }) => {
    sendJson(res, 200, defaultTexts(app.paths));
  });
  router.add('GET', '/api/models', ({ res }) => sendJson(res, 200, modelsView(app)));
  router.add('POST', '/api/models/probe', async ({ res }) => {
    await app.status.probeAll(app.config());
    sendJson(res, 200, modelsView(app));
  });
  // サーバーの設定（待ち受けと認証）を、プロセスを止めずに入れ替える。書き込みなので、ほかの書き込みと同じく Host・Origin・Sec-Fetch-Site を通った要求だけ。
  // 反映する設定は、ここで 1 回だけ読む。モデルのシェルからこの API を呼ぶ形は、この PC の中のサーバーへの接続（code.loopback）として、毎回、中身を見せて人の承認を求める（今回だけ。人が拒否すれば呼ばれない）。確かめなしでは通らない
  router.add('POST', '/api/server/apply', async ({ req, res }) => {
    const body = requireObject(await readJson(req));
    if (body.force !== undefined && typeof body.force !== 'boolean') throw problem(400, 'invalid_field', 'bad_bool', { field: 'force', params: { field: 'force' } });
    const outcome = await host.apply(req, structuredClone(app.config().server), body.force === true);
    if (!outcome.ok) throw applyProblem(outcome.failure);
    // 応答を返し終えてから、古い待ち受けを閉じる（この応答そのものを切らないため）
    res.once('finish', outcome.retire);
    res.once('close', outcome.retire);
    sendJson(res, 200, { applied: outcome.changed, server: { host: outcome.server.host, port: outcome.server.port }, url: outcome.url, restartRequired: app.restartRequired() });
  });

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const verdict = host.auth.check(req);
    if (!verdict.ok) { sendJson(res, 403, { error: 'forbidden', reason: verdict.reason }); return; }
    if (!url.pathname.startsWith('/api/')) {
      if (!serveStatic(app.paths.webDist, req, res)) sendJson(res, 404, { error: 'not_found' });
      return;
    }
    const match = router.match(req.method ?? 'GET', url.pathname);
    if (!match) { sendJson(res, 404, { error: 'not_found' }); return; }
    if (match === 'method_not_allowed') { sendJson(res, 405, { error: 'method_not_allowed' }); return; }
    try { await match.handler({ req, res, params: match.params, url, local: verdict.local }); }
    catch (error) {
      if (error instanceof HttpProblem) { sendJson(res, error.status, error.render(languageOf(app.config()))); return; }
      app.log(`[ERROR] ${req.method} ${url.pathname}: ${(error as Error).stack ?? error}`);
      sendJson(res, 500, { error: 'internal', message: httpText(languageOf(app.config()), 'internal'), code: 'http.internal' });
    }
  };

  return {
    get server() { return host.server; },
    streams, handle,
    setOrigins: origins => host.setOrigins(origins),
    listen: override => host.listen(override),
    close: () => host.close(),
  };
}
