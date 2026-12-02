// 会話の AI が、その会話で作ったタスクを動かす道具（task-pane R-2。Claude Code の TaskStop・SendMessage に当たる）。
// 持ち主だけの決め（提案の承認・質問の答え・Pending・持ち主が取り消したタスクと終わった Build の再開）はしない。
// task_run_now は worker.requestRun を使わない（1 時間の上限・Build の仲間の上限を飛ばさず、持ち主の Run now の印を付けない）
import { Type } from '@sinclair/typebox';
import { transaction } from '../../db/database.ts';
import { KV } from '../../db/kv.ts';
import { languageOf } from '../../shared/language.ts';
import { toolText } from '../../shared/messages/tools.ts';
import { MESSAGE_EVENT, NOTICE_KV, SEND_MARK_EVENT, type Task, type TaskStore } from '../../tasks/store.ts';
import type { ToolContext, ToolDef, ToolOutput } from '../types.ts';
import { conversationTask, NotHere, notHere, stateText, taskFail, taskStore } from './task-status.ts';

const FINISHED: readonly Task['status'][] = ['done', 'failed', 'cancelled'];
const STATUSES = ['inbox', 'ready', 'running', 'waiting', 'scheduled', 'done', 'failed', 'cancelled'] as const;
const isTemplate = (task: Task): boolean => task.cron !== null && task.parent_id === null;
const isBuild = (task: Task): boolean => task.acceptance_items !== null && task.spawned_by === null;
const short = (task: Task): string => task.id.slice(0, 8);
const BUILD_DEPTH = 8;

// 終わった Build の中のタスクか（Build そのものか、spawned_by をたどった元が終わった Build）。Q3 の「終わった Build」は子も含む
function finishedBuild(s: TaskStore, task: Task): boolean {
  let root = task;
  for (let depth = 0; root.spawned_by !== null && depth < BUILD_DEPTH; depth++) {
    const up = s.get(root.spawned_by);
    if (!up) break;
    root = up;
  }
  return isBuild(root) && FINISHED.includes(root.status);
}

// 持ち主の答えを待つ開いた質問（止める質問か、行き詰まり・確かめの失敗）。開き直すとこれを AI が決めることになるので断る
function openOwnerQuestion(ctx: ToolContext, taskId: string): number | undefined {
  const row = ctx.services!.db.prepare("SELECT id FROM questions WHERE task_id = ? AND status = 'open' AND (blocking = 1 OR kind IN ('stuck', 'check_failed')) ORDER BY id DESC LIMIT 1").get(taskId) as { id: number } | undefined;
  return row?.id;
}

const ownerQuestion = (task: Task, ctx: ToolContext): ToolOutput | undefined => {
  const question = openOwnerQuestion(ctx, task.id);
  return question === undefined ? undefined : fail(toolText(languageOf(ctx.config), 'task_control.question', { id: short(task), question }));
};

// 会話が外の文を読んだか。DB の印を待たず、この実行の印と会話の印をその場で見る。外の実行役に結ばれた会話（Claude Code・Codex）は中身が見えないので、いつも読んだ扱い
export function chatTainted(ctx: ToolContext): boolean {
  if (ctx.taint.tainted || ctx.conversationTainted?.() === true) return true;
  const row = ctx.services?.db.prepare('SELECT ever_tainted, runtime_id FROM conversations WHERE id = ?').get(ctx.conversationId) as { ever_tainted: number; runtime_id: string | null } | undefined;
  return row === undefined || row.ever_tainted !== 0 || row.runtime_id !== null;
}

const fail = (content: string): ToolOutput => ({ content, isError: true });

function ownerOnlyWait(task: Task, ctx: ToolContext): ToolOutput | undefined {
  const language = languageOf(ctx.config);
  if (task.status === 'inbox') return fail(toolText(language, 'task_control.proposal', { id: short(task) }));
  if (task.status === 'waiting' && task.waiting_kind !== 'approval') {
    const question = ctx.services?.questions?.waitingQuestion(task.id);
    return fail(question ? toolText(language, 'task_control.question', { id: short(task), question: question.id }) : toolText(language, 'task_control.question_unknown', { id: short(task) }));
  }
  return undefined;
}

const statusText = (task: Task, ctx: ToolContext): string => {
  const language = languageOf(ctx.config);
  return (STATUSES as readonly string[]).includes(task.status) ? toolText(language, `task.status.${task.status as (typeof STATUSES)[number]}`) : task.status;
};

const stateSuffix = (task: Task, ctx: ToolContext): string => {
  const state = stateText(task, ctx);
  return state ? toolText(languageOf(ctx.config), 'task_status.state', { state }) : '';
};

function guarded(ctx: ToolContext, id: string, work: (task: Task) => ToolOutput): ToolOutput {
  try { return work(conversationTask(ctx, id)); } catch (error) {
    if (error instanceof NotHere) return notHere(ctx, id);
    return taskFail(error, ctx);
  }
}

export const taskStop: ToolDef<{ id: string }> = {
  name: 'task_stop',
  description: [
    'Stop a task this conversation created.',
    'Its running run stops and the task is marked cancelled; it does not start again by itself. The owner can undo this, and task_send continues it later.',
    'id is the [xxxxxxxx] from task_status.',
  ].join(' '),
  input: Type.Object({ id: Type.String({ minLength: 6, maxLength: 64 }) }, { additionalProperties: false }),
  effect: 'meta',
  allowedIn: ['chat'],
  async execute(input, ctx) {
    return guarded(ctx, input.id, task => {
      const s = taskStore(ctx);
      const language = languageOf(ctx.config);
      if (task.status === 'inbox') return fail(toolText(language, 'task_control.proposal', { id: short(task) }));
      if (FINISHED.includes(task.status)) return { content: toolText(language, 'task_stop.already', { id: short(task), status: statusText(task, ctx) }) };
      const asked = task.status === 'waiting' && task.waiting_kind === 'question' ? ownerOnlyWait(task, ctx) : ownerQuestion(task, ctx);
      if (asked) return asked;
      new KV(ctx.services!.db).set(`${NOTICE_KV}${task.id}`, 'cancelled');
      let stopped = false;
      try { s.finish(task.id, 'cancelled', toolText(language, 'task_stop.summary'), 'beat', ctx.runId); } finally { stopped = s.stopRun?.(task.id) ?? false; }
      return { content: toolText(language, 'task_stop.done', { id: short(task), title: task.title, was: stopped ? toolText(language, 'task_stop.was_running') : '' }) };
    });
  },
};

export const taskSend: ToolDef<{ id: string; message: string }> = {
  name: 'task_send',
  description: [
    'Send more instructions to a task this conversation created.',
    'A running task reads the message at its next step; a queued one at its next run. A task you stopped, or one that finished (except a Build), is reopened and goes on with the message.',
    "It cannot answer the task's questions, decide its Pending items, or restart a task the owner cancelled: those are the owner's.",
    'id is the [xxxxxxxx] from task_status.',
  ].join(' '),
  input: Type.Object({
    id: Type.String({ minLength: 6, maxLength: 64 }),
    message: Type.String({ minLength: 1, maxLength: 4000 }),
  }, { additionalProperties: false }),
  effect: 'meta',
  allowedIn: ['chat'],
  async execute(input, ctx) {
    return guarded(ctx, input.id, task => {
      const s = taskStore(ctx);
      const language = languageOf(ctx.config);
      const id = short(task);
      const refused = ownerOnlyWait(task, ctx);
      if (refused) return refused;
      const asked = ownerQuestion(task, ctx);
      if (asked) return asked;
      if (isTemplate(task)) return fail(toolText(language, 'task_send.template', { id }));
      const finished = FINISHED.includes(task.status);
      if (finished && task.status === 'cancelled' && s.cancelledBy(task.id) !== 'beat') return fail(toolText(language, 'task_send.owner_cancelled', { id }));
      if (finishedBuild(s, task)) return fail(toolText(language, 'task_send.build_finished', { id }));
      if (task.status === 'done' && task.check_state === 'awaiting') return fail(toolText(language, 'task_send.awaiting_check', { id }));
      const tainted = chatTainted(ctx);
      transaction(ctx.services!.db, () => {
        if (finished) s.reopen(task.id, 'beat');
        s.event(task.id, MESSAGE_EVENT, 'beat', input.message, ctx.runId);
        if (tainted) {
          s.markUntrusted(task.id, 'beat', toolText(language, 'task_send.event_untrusted'));
          s.event(task.id, SEND_MARK_EVENT, 'beat', null, ctx.runId);
        }
      });
      const after = s.get(task.id) ?? task;
      let content: string;
      if (after.status === 'running' && after.conversation_id) {
        s.deliver?.(after.conversation_id, toolText(language, 'task_send.note', { message: input.message }), tainted);
        content = toolText(language, 'task_send.running', { id });
      } else if (after.status === 'waiting') {
        content = toolText(language, 'task_send.approval', { id, ids: after.waiting_text ?? '' });
      } else if (finished) {
        content = toolText(language, 'task_send.reopened', { id, status: statusText(task, ctx), state: stateSuffix(after, ctx) });
      } else {
        content = toolText(language, 'task_send.queued', { id, state: stateSuffix(after, ctx) });
      }
      return { content: tainted ? `${content}${toolText(language, 'task_send.untrusted')}` : content };
    });
  },
};

export const taskRunNow: ToolDef<{ id: string }> = {
  name: 'task_run_now',
  description: [
    'Run a task this conversation created now.',
    'For a task set to start later, or a repeating task (makes one run of it now). The hourly run limit and the other waits still apply; the result says why a task still waits.',
    'id is the [xxxxxxxx] from task_status.',
  ].join(' '),
  input: Type.Object({ id: Type.String({ minLength: 6, maxLength: 64 }) }, { additionalProperties: false }),
  effect: 'meta',
  allowedIn: ['chat'],
  async execute(input, ctx) {
    return guarded(ctx, input.id, task => {
      const s = taskStore(ctx);
      const language = languageOf(ctx.config);
      const id = short(task);
      const refused = ownerOnlyWait(task, ctx);
      if (refused) return refused;
      if (finishedBuild(s, task)) return fail(toolText(language, 'task_send.build_finished', { id }));
      if (task.status === 'running') return { content: toolText(language, 'task_run_now.running', { id }) };
      if (task.status === 'waiting') return fail(toolText(language, 'task_run_now.waiting', { id, state: stateText(task, ctx) }));
      if (FINISHED.includes(task.status)) return fail(toolText(language, 'task_run_now.finished', { id, status: statusText(task, ctx) }));
      if (isTemplate(task)) {
        const run = s.spawnNow(task.id, 'beat');
        if (!run) return fail(toolText(language, 'task_run_now.previous_open', { id }));
        s.event(run.id, 'run_now', 'beat', null, ctx.runId);
        return { content: toolText(language, 'task_run_now.spawned', { id, run: short(run), state: stateSuffix(s.get(run.id) ?? run, ctx) }) };
      }
      if (task.attempts >= task.max_attempts) return fail(toolText(language, 'task_run_now.used_up', { id }));
      if (task.run_at !== null && task.run_at > s.now()) s.update(task.id, { runAt: null }, 'beat');
      s.event(task.id, 'run_now', 'beat', null, ctx.runId);
      return { content: toolText(language, 'task_run_now.queued', { id, state: stateSuffix(s.get(task.id) ?? task, ctx) }) };
    });
  },
};
