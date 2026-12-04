import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, type ConversationTask } from '../../api.ts';
import { useT } from '../../i18n/index.ts';
import { useNow } from '../hooks.ts';
import { latestOnly } from '../latest.ts';
import type { PaneView } from '../panes.ts';
import { Button, EmptyState, Icon, Notice } from '../parts.tsx';
import { arrangeTasks, type TaskFocus } from '../tasks-pane.ts';
import { metaLine, Progress, StatusPill, TaskView } from './TaskView.tsx';
import '../styles/tasks-pane.css';

export interface TasksPaneProps {
  conversationId: string;
  revision: string;
  focus: TaskFocus | null;
  views: readonly PaneView[];
  onOpenPane: (view: PaneView) => void;
  onFocusUsed?: (() => void) | undefined;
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

export function TasksPane({ conversationId, revision, focus, views, onOpenPane, onFocusUsed }: TasksPaneProps) {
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
  if (opened) return <TaskView key={opened.id} id={opened.id} revision={revision} glance={opened} now={now} views={views} onBack={() => setOpenId(null)} onOpenPane={onOpenPane} />;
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
