import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { api, ApiError, type ChecklistItem, type ConversationTask, type WaitReason } from '../../api.ts';
import { formatRelative, useT } from '../../i18n/index.ts';
import { STATUS_KEY } from '../../task-meta.ts';
import { Conversation } from '../Conversation.tsx';
import { useNow } from '../hooks.ts';
import { latestOnly } from '../latest.ts';
import type { LiveDraft, RunNotice } from '../live-state.ts';
import type { PaneView } from '../panes.ts';
import { Button, EmptyState, Icon, Notice, Pill } from '../parts.tsx';
import { routeHash } from '../routes.ts';
import { runTaskOp } from '../task-ops.ts';
import { arrangeTasks, canStop, progressPercent, taskTone, waitingStep, type TaskFocus } from '../tasks-pane.ts';
import { waitText } from '../wait.ts';
import '../styles/tasks-pane.css';

const NO_NOTICES: RunNotice[] = [];
const noop = (): void => undefined;

export interface TaskPaneLive {
  drafts: readonly LiveDraft[];
  notices: ReadonlyMap<string, RunNotice[]>;
  revisions: ReadonlyMap<string, number>;
  checklists: ReadonlyMap<string, ChecklistItem[]>;
  epoch: number;
  aiName?: string | undefined;
  waits?: Record<string, WaitReason> | undefined;
  onClearNotices: (id: string, runId?: string) => void;
}

export interface TasksPaneProps {
  conversationId: string;
  revision: string;
  focus: TaskFocus | null;
  live: TaskPaneLive;
  views: readonly PaneView[];
  onOpenPane: (view: PaneView) => void;
  onFocusUsed?: (() => void) | undefined;
}

function Progress({ task }: { task: ConversationTask }) {
  const percent = progressPercent(task.progress);
  if (percent === null || !task.progress) return null;
  return (
    <span className="ui-taskpane__progress" data-progress={`${task.progress.done}/${task.progress.total}`}>
      <span className="bt-progress" role="progressbar" aria-valuemin={0} aria-valuemax={task.progress.total} aria-valuenow={task.progress.done}>
        <span className="bt-progress__fill" style={{ '--bt-progress': `${percent}%` } as CSSProperties} />
      </span>
      <span className="bt-meta">{task.progress.done} / {task.progress.total}</span>
    </span>
  );
}

function StatusPill({ task }: { task: ConversationTask }) {
  const t = useT();
  const tone = taskTone(task);
  return <Pill {...(tone ? { tone } : {})}>{task.check_state === 'awaiting' ? t('ui.kanban.col.check') : t(STATUS_KEY[task.status])}</Pill>;
}

function metaLine(t: ReturnType<typeof useT>, task: ConversationTask, now: number): string {
  return [task.status === 'ready' && task.wait ? waitText(task.wait, now) : null, t('ui.task.updated', formatRelative(task.updated_at, now))].filter(Boolean).join(' · ');
}

function Row({ task, now, onOpen }: { task: ConversationTask; now: number; onOpen: () => void }) {
  const t = useT();
  return (
    <li className={`bt-row bt-row--link ui-taskpane__row${task.status === 'running' ? ' bt-sheen' : ''}`} data-task={task.id}>
      <button type="button" className="ui-taskpane__open" onClick={onOpen}>
        <span className="bt-row__main">
          <span className="bt-row__title">{task.title}</span>
          <span className="bt-row__sub bt-meta">{metaLine(t, task, now)}</span>
          <Progress task={task} />
        </span>
        <span className="bt-row__end">
          {task.tainted && <span className="ui-taskpane__outside" data-mark="outside" title={t('ui.tasksPane.outside')}><Icon name="alert" /></span>}
          <StatusPill task={task} />
        </span>
      </button>
    </li>
  );
}

function Detail({ task, live, views, now, onBack, onOpenPane }: { task: ConversationTask; live: TaskPaneLive; views: readonly PaneView[]; now: number; onBack: () => void; onOpenPane: (view: PaneView) => void }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const step = waitingStep(task);
  const run = (op: 'cancel' | 'runNow') => async () => {
    if (busy) return;
    setBusy(true);
    try { await runTaskOp(op, task); } finally { setBusy(false); }
  };
  const open = (view: 'questions' | 'pending') => () => {
    if (views.includes(view)) onOpenPane(view); else location.hash = routeHash({ view });
  };
  const conversationId = task.conversation_id;
  return (
    <div className="ui-taskpane__detail" data-open-task={task.id}>
      <div className="bt-pane__bar ui-taskpane__bar">
        <Button variant="ghost" small icon="arrowL" onClick={onBack}>{t('ui.tasksPane.back')}</Button>
        <span className="bt-meta">{metaLine(t, task, now)}</span>
        <StatusPill task={task} />
      </div>
      <div className="ui-taskpane__head">
        <span className="bt-row__title ui-taskpane__title">{task.title}</span>
        <span className="ui-taskpane__actions">
          {step?.kind === 'questions' && <Button small onClick={open('questions')}>{t('ui.notifications.open.questions')}</Button>}
          {step?.kind === 'pending' && <Button small onClick={open('pending')}>{t('ui.notifications.open.pending')}</Button>}
          {step?.kind === 'runNow' && <Button small disabled={busy} onClick={() => void run('runNow')()}>{t('ui.tasksPane.runNow')}</Button>}
          {canStop(task.status) && <Button small variant="ghost" disabled={busy} onClick={() => void run('cancel')()}>{t('ui.task.cancel')}</Button>}
          {conversationId && <a className="bt-tool__link bt-meta" href={routeHash({ view: 'chat', id: conversationId })}>{t('ui.tasksPane.fullPage')}</a>}
          <a className="bt-tool__link bt-meta" href={routeHash({ view: 'task', id: task.id })}>{t('ui.tasksPane.taskPage')}</a>
        </span>
      </div>
      <Progress task={task} />
      {task.tainted && <p className="bt-meta ui-taskpane__note" data-mark="outside"><Icon name="alert" />{t('ui.tasksPane.outside')}</p>}
      <p className="bt-meta ui-taskpane__note">{t('ui.tasksPane.readOnly')}</p>
      {conversationId ? (
        <div className="ui-taskpane__thread">
          <Conversation
            key={conversationId} variant="pane" id={conversationId} listTitle={task.title} aiName={live.aiName}
            draft={live.drafts.find(d => d.conversationId === conversationId)}
            notices={live.notices.get(conversationId) ?? NO_NOTICES}
            liveChecklist={live.checklists.get(conversationId)}
            revision={(live.revisions.get(conversationId) ?? 0) + live.epoch}
            disconnected={false} onReconnect={noop} onClearNotices={live.onClearNotices} onInterrupt={noop} waits={live.waits}
            panes={{ open: true, onToggle: noop, onOpenPending: views.includes('pending') ? () => onOpenPane('pending') : undefined }}
          />
        </div>
      ) : <EmptyState title={t('ui.tasksPane.notStarted')} text={t('ui.tasksPane.notStartedText')} />}
    </div>
  );
}

export function TasksPane({ conversationId, revision, focus, live, views, onOpenPane, onFocusUsed }: TasksPaneProps) {
  const t = useT();
  const now = useNow(30_000);
  const [tasks, setTasks] = useState<ConversationTask[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [openId, setOpenId] = useState<string | null>(focus?.id ?? null);
  const [all, setAll] = useState(false);
  const loads = useRef(latestOnly());
  const load = useCallback(async () => {
    const ticket = loads.current.begin();
    try {
      const r = await api.conversationTasks(conversationId);
      if (!loads.current.isCurrent(ticket)) return;
      setTasks(r.tasks);
      setFailed(false);
    } catch (error) {
      if (!loads.current.isCurrent(ticket)) return;
      if (error instanceof ApiError && error.status === 404) setTasks([]); else setFailed(true);
    }
  }, [conversationId]);
  useEffect(() => { void load(); }, [load, revision]);
  useEffect(() => {
    if (!focus) return;
    setOpenId(focus.id);
    onFocusUsed?.();
  }, [focus, onFocusUsed]);

  if (failed && tasks === null) return <Notice tone="warn" icon="alert" title={t('ui.tasksPane.failed')} action={{ label: t('ui.fail.retry'), run: () => void load() }} />;
  if (tasks === null) return null;
  const opened = openId ? tasks.find(task => task.id === openId) : undefined;
  if (opened) return <Detail key={opened.id} task={opened} live={live} views={views} now={now} onBack={() => setOpenId(null)} onOpenPane={onOpenPane} />;
  if (!tasks.length) return <EmptyState title={t('ui.tasksPane.empty')} text={t('ui.tasksPane.emptyText')} />;
  const { rows, more } = arrangeTasks(tasks, all);
  return (
    <div className="ui-taskpane">
      <ul className="bt-list ui-taskpane__list">
        {rows.map(task => <Row key={task.id} task={task} now={now} onOpen={() => setOpenId(task.id)} />)}
      </ul>
      {more > 0 && <Button variant="ghost" small onClick={() => setAll(true)}>{t('ui.kanban.more', more)}</Button>}
    </div>
  );
}
