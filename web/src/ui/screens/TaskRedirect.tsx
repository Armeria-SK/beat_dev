import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../../api.ts';
import { useT } from '../../i18n/index.ts';
import { EmptyState, Icon, Notice } from '../parts.tsx';
import { routeHash } from '../routes.ts';
import { taskRoute } from '../tasks-pane.ts';

export function TaskRedirect({ id }: { id: string }) {
  const t = useT();
  const [state, setState] = useState<'loading' | 'missing' | 'failed'>('loading');
  const load = useCallback(() => {
    let live = true;
    setState('loading');
    api.task(id).then(
      ({ task }) => { if (live) location.replace(routeHash(taskRoute(task))); },
      error => { if (live) setState(error instanceof ApiError && error.status === 404 ? 'missing' : 'failed'); },
    );
    return () => { live = false; };
  }, [id]);
  useEffect(() => load(), [load]);
  if (state === 'loading') return null;
  return (
    <div className="bt-screen__inner">
      <a className="bt-meta ui-task__back" href="#/kanban"><Icon name="arrowL" />{t('ui.nav.kanban')}</a>
      {state === 'missing'
        ? <EmptyState title={t('ui.task.deleted')} text={t('ui.task.deletedText')} />
        : <Notice tone="warn" icon="alert" title={t('ui.kanban.loadFailed')} action={{ label: t('ui.fail.retry'), run: () => { load(); } }} />}
    </div>
  );
}
