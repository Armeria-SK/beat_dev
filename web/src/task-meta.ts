import type { TaskStatus } from './api.ts';
import type { PlainKey } from './i18n/types.ts';

// タスクの表示の、画面を使わない部分（状態の名前・行の補足の 1 行）。文字は辞書のキーで持ち、表示のときに引く。

export const STATUS_KEY: Record<TaskStatus, PlainKey> = {
  inbox: 'task.status.inbox', ready: 'task.status.ready', running: 'task.status.running', waiting: 'task.status.waiting',
  scheduled: 'task.status.scheduled', done: 'task.status.done', failed: 'task.status.failed', cancelled: 'task.status.cancelled',
};
// 行の補足の 1 行。Markdown や改行は平らにして、長い本文も 1 行に収まる長さで切る。
export function plainLine(text: string | null | undefined, max = 160): string {
  if (!text) return '';
  const line = text
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/^[\s#>*+-]+/gmu, '')
    .replace(/[*_`~]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  return [...line].length > max ? `${[...line].slice(0, max).join('')}…` : line;
}
