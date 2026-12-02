import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { api, ApiError, type ConversationTask, type Task, type TaskEvent } from '../../api.ts';
import { formatRelative, useT } from '../../i18n/index.ts';
import { Markdown } from '../../Markdown.tsx';
import { STATUS_KEY } from '../../task-meta.ts';
import { awaitsCheck } from '../kanban.ts';
import { latestOnly } from '../latest.ts';
import type { PaneView } from '../panes.ts';
import { Button, EmptyState, Icon, Notice, Pill } from '../parts.tsx';
import { routeHash } from '../routes.ts';
import { runTaskOp, type TaskOp } from '../task-ops.ts';
import { firstTab, isFinished, progressPercent, taskDescription, taskTone, taskViewOps, waitingStep, type TaskTab } from '../tasks-pane.ts';
import { waitText } from '../wait.ts';
import { CheckSection, listChanged } from './TaskCheck.tsx';
import '../styles/tasks-pane.css';

export interface TaskViewProps {
  id: string;
  revision: string;
  glance?: ConversationTask | undefined;
  now: number;
  views: readonly PaneView[];
  onOpenPane: (view: PaneView) => void;
  onBack?: (() => void) | undefined;
}

export function Progress({ task }: { task: Pick<ConversationTask, 'progress'> }) {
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

export function StatusPill({ task }: { task: Pick<ConversationTask, 'status' | 'check_state'> }) {
  const t = useT();
  const tone = taskTone(task);
  return <Pill {...(tone ? { tone } : {})}>{task.check_state === 'awaiting' ? t('ui.kanban.col.check') : t(STATUS_KEY[task.status])}</Pill>;
}

export function metaLine(t: ReturnType<typeof useT>, task: Pick<ConversationTask, 'status' | 'updated_at'> & { wait?: ConversationTask['wait'] }, now: number): string {
  return [task.status === 'ready' && task.wait ? waitText(task.wait, now) : null, t('ui.task.updated', formatRelative(task.updated_at, now))].filter(Boolean).join(' · ');
}

const TABS: readonly TaskTab[] = ['details', 'result'];
const TAB_KEY = { details: 'ui.task.details', result: 'ui.task.result' } as const;

export function TaskView({ id, revision, glance, now, views, onOpenPane, onBack }: TaskViewProps) {
  const t = useT();
  const [task, setTask] = useState<Task | null>(null);
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [missing, setMissing] = useState(false);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<TaskTab | null>(null);
  const loads = useRef(latestOnly());
  const load = useCallback(async () => {
    const ticket = loads.current.begin();
    try {
      const detail = await api.task(id);
      if (!loads.current.isCurrent(ticket)) return;
      setTask(detail.task); setEvents(detail.events); setMissing(false); setFailed(false);
    } catch (error) {
      if (!loads.current.isCurrent(ticket)) return;
      if (error instanceof ApiError && error.status === 404) { setTask(null); setMissing(true); } else setFailed(true);
    }
  }, [id]);
  useEffect(() => { void load(); }, [load, revision]);

  const back = onBack && <Button variant="ghost" small icon="arrowL" onClick={onBack}>{t('ui.tasksPane.back')}</Button>;
  if (missing) return <div className="ui-taskpane__detail">{back}<EmptyState title={t('ui.task.deleted')} text={t('ui.task.deletedText')} /></div>;
  const shown = task ?? glance;
  if (!shown) return failed ? <Notice tone="warn" icon="alert" title={t('ui.kanban.loadFailed')} action={{ label: t('ui.fail.retry'), run: () => void load() }} /> : null;

  const state = { status: shown.status, check_state: shown.check_state ?? null, updated_at: shown.updated_at, wait: glance?.wait };
  const ops = taskViewOps(shown.status);
  const step = waitingStep({ status: shown.status, waiting_kind: shown.waiting_kind ?? null });
  const tab = picked ?? firstTab(shown.status);
  const act = async (op: TaskOp) => {
    if (busy || !task) return;
    setBusy(true);
    try { if (await runTaskOp(op, task)) await load(); } finally { setBusy(false); }
  };
  const open = (view: 'questions' | 'pending') => () => {
    if (views.includes(view)) onOpenPane(view); else location.hash = routeHash({ view });
  };
  const description = task ? taskDescription(task) : '';
  return (
    <div className="ui-taskpane__detail" data-open-task={id}>
      <div className="bt-pane__bar ui-taskpane__bar">
        {back}
        <span className="bt-meta">{metaLine(t, state, now)}</span>
        <StatusPill task={state} />
      </div>
      <div className="ui-taskpane__head">
        <span className="bt-row__title ui-taskpane__title">{shown.title}</span>
        <span className="ui-taskpane__actions">
          {ops.run && <Button small disabled={busy || !task} onClick={() => void act(ops.run!)}>{t(ops.run === 'retry' ? 'ui.task.retry' : 'ui.tasksPane.runNow')}</Button>}
          {ops.remove && <Button small variant="ghost" disabled={busy || !task} onClick={() => void act(ops.remove!)}>{t('ui.taskView.delete')}</Button>}
        </span>
      </div>
      <div className="bt-seg ui-taskview__tabs" role="group" aria-label={t('ui.taskView.tabs')}>
        {TABS.map(name => <button key={name} type="button" className="bt-seg__opt" data-tasktab={name} aria-pressed={tab === name} onClick={() => setPicked(name)}>{t(TAB_KEY[name])}</button>)}
      </div>
      {tab === 'details' ? (
        <div className="ui-taskview__panel" data-taskpanel="details">
          {description && <p className="ui-taskview__text">{description}</p>}
          {glance && <Progress task={glance} />}
          {step && step.kind !== 'runNow' && (
            <p className="ui-taskpane__note" data-waiting-you>
              <span>{t('ui.kanban.waiting')}</span>
              <Button small onClick={open(step.kind)}>{t(step.kind === 'questions' ? 'ui.notifications.open.questions' : 'ui.notifications.open.pending')}</Button>
            </p>
          )}
        </div>
      ) : (
        <div className="ui-taskview__panel" data-taskpanel="result">
          {task && awaitsCheck(task) && listChanged(events) && <Notice tone="warn" icon="alert" title={t('ui.check.listChanged')} text={t('ui.check.listChangedText')} />}
          {task && awaitsCheck(task) && <CheckSection task={task} onDone={load} />}
          {task?.result_summary && isFinished(task.status)
            ? <div className="ui-task__result"><Markdown text={task.result_summary} /></div>
            : task && <p className="bt-meta">{t(isFinished(task.status) ? 'ui.taskView.noResultLeft' : 'ui.taskView.noResult')}</p>}
        </div>
      )}
      {glance?.tainted && <p className="bt-meta ui-taskpane__note" data-mark="outside"><Icon name="alert" />{t('ui.tasksPane.outside')}</p>}
      {failed && <Notice tone="warn" icon="alert" title={t('ui.task.reloadFailed')} action={{ label: t('ui.fail.retry'), run: () => void load() }} />}
    </div>
  );
}
