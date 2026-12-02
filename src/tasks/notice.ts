// タスクが終わった・持ち主を待ち始めたとき、そのタスクを作った会話に一言置く（task-pane R-3。Claude Code のサブエージェントの終わりの知らせに当たる）。
// 同じ状態では 1 回だけ（kv の印）。タスクがまた動き出したら印を消し、次の終わりでまた知らせる
import type { Language } from '../config/schema.ts';
import { redactSecrets } from '../shared/redaction.ts';
import { taskText } from '../shared/messages/tasks.ts';
import { resultLine, taskTainted, type GlanceDeps } from './glance.ts';
import { isScoutRun, NOTICE_KV, type Task } from './store.ts';

export interface NoticeDeps extends GlanceDeps {
  language: () => Language;
  // wake: 会話を起こす知らせか（R-4。取り消しは持ち主か会話の AI が自分でしたことなので起こさない）
  deliver: (conversationId: string, text: string, fetched: boolean, wake: boolean) => void;
}

function signature(task: Task): string | null {
  if (task.status === 'done' || task.status === 'failed' || task.status === 'cancelled') return task.status;
  if (task.status === 'waiting' && task.waiting_kind) return `waiting:${task.waiting_kind}`;
  return null;
}

export function taskNotice(deps: NoticeDeps, task: Task): void {
  const conversationId = task.created_in_conversation;
  if (conversationId === null || task.spawned_by !== null || isScoutRun(task)) return;
  const key = `${NOTICE_KV}${task.id}`;
  const sign = signature(task);
  if (sign === null) {
    if (task.status !== 'waiting') deps.kv.delete(key);
    return;
  }
  if (deps.kv.get(key) === sign) return;
  const row = deps.db.prepare('SELECT kind FROM conversations WHERE id = ?').get(conversationId) as { kind: string } | undefined;
  if (row?.kind !== 'chat') return;
  deps.kv.set(key, sign);
  const language = deps.language();
  const secrets = deps.secrets();
  const state = sign === 'waiting:question' ? 'question' : sign === 'waiting:approval' ? 'approval' : sign as 'done' | 'failed' | 'cancelled';
  const result = state === 'done' || state === 'failed' ? resultLine(deps, task.result_summary) : null;
  const text = [
    taskText(language, `notice.${state}`, { id: task.id.slice(0, 8), title: redactSecrets(task.title, secrets) }),
    ...(result ? [taskText(language, 'notice.result', { result })] : []),
    taskText(language, state === 'question' || state === 'approval' ? 'notice.owner_hint' : 'notice.hint'),
  ].join('\n');
  deps.deliver(conversationId, text, taskTainted(deps, task), state !== 'cancelled');
}
