// 会話のモデルに毎回伝える tail の節 `tasks`（task-pane R-5）: この会話から作った、まだ開いているタスクの短い一覧。
// 終わったタスクは知らせ（notice.ts）が運ぶので入れない。結果・Checklist・待ちの文は入れず、題は外を読んだタスクなら印だけ
import { redactSecrets } from '../shared/redaction.ts';
import type { GlanceProgress } from './glance.ts';
import type { Task, TaskStatus } from './store.ts';

export const OPEN_TASK_STATUSES: readonly TaskStatus[] = ['inbox', 'ready', 'running', 'waiting', 'scheduled'];
export const TASKS_SECTION_MAX = 10;
const TITLE_MAX = 80;
// 会話の返事そのものや枠の埋まりで毎回変わる待ちは載せない（一覧が往復ごとに揺れて tail が増えるため）
const QUIET_WAITS: ReadonlySet<string> = new Set(['chat', 'slots']);

export interface OpenTaskLine {
  id: string;
  status: TaskStatus;
  waitingKind: Task['waiting_kind'];
  wait: string | null;
  progress: GlanceProgress | null;
  title: string;
  tainted: boolean;
}

const HEADING = 'Open tasks started from this conversation (finished ones arrive as task notices; task_status gives details):';

function stateOf(line: OpenTaskLine): string {
  switch (line.status) {
    case 'running': return 'running';
    case 'waiting': return line.waitingKind === 'approval' ? "waiting for the owner's decision in Pending" : "waiting for the owner's answer";
    case 'scheduled': return 'scheduled';
    case 'inbox': return 'proposed, waiting for the owner to approve';
    default: return line.wait && !QUIET_WAITS.has(line.wait) ? `queued (${line.wait})` : 'queued';
  }
}

function titleOf(line: OpenTaskLine, secrets: readonly string[]): string {
  if (line.tainted) return '(title not shown: this task read outside text)';
  const one = redactSecrets(line.title, secrets).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  return JSON.stringify(one.length > TITLE_MAX ? `${one.slice(0, TITLE_MAX)}…` : one);
}

// 呼ぶ側が古い順に並べた開いているタスク。新しい TASKS_SECTION_MAX 件だけ載せ、残りは数だけ。無ければ空文字（節を送らない）
export function tasksSection(lines: readonly OpenTaskLine[], secrets: readonly string[] = []): string {
  if (!lines.length) return '';
  const shown = lines.slice(-TASKS_SECTION_MAX);
  const rows = shown.map(line => {
    const progress = line.progress ? ` · ${line.progress.done}/${line.progress.total}` : '';
    return `- [${line.id.slice(0, 8)}] ${stateOf(line)}${progress} · ${titleOf(line, secrets)}`;
  });
  const more = lines.length - shown.length;
  return [HEADING, ...rows, ...(more > 0 ? [`(${more} older open tasks not listed)`] : [])].join('\n');
}
