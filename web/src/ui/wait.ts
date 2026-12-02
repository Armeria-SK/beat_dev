import type { WaitReason } from '../api.ts';
import { formatDateTimeSmart, t } from '../i18n/index.ts';

const COPY = { cap: 'ui.wait.copy.cap', not_git: 'ui.wait.copy.not_git', off: 'ui.wait.copy.off', runtime: 'ui.wait.copy.runtime', ran_main: 'ui.wait.copy.ran_main' } as const;

export function waitText(reason: WaitReason, now = Date.now()): string {
  switch (reason.kind) {
    case 'owner': return t('ui.wait.owner');
    case 'off': return t('ui.wait.off');
    case 'paused': return t('ui.wait.paused');
    case 'chat': return t('ui.wait.chat');
    case 'budget': return t('ui.wait.budget', formatDateTimeSmart(reason.at, now));
    case 'children': return reason.at === null
      ? t('ui.wait.children', reason.ids.length, reason.title)
      : t('ui.wait.childrenAt', reason.ids.length, reason.title, formatDateTimeSmart(reason.at, now));
    case 'product': {
      const ids = reason.pending.map(id => `#${id}`).join(', ');
      const main = reason.hold === 'build' ? (ids ? t('ui.wait.buildPending', reason.title, ids) : t('ui.wait.build', reason.title))
        : reason.hold === 'changes' ? (ids ? t('ui.wait.changesPending', reason.title, ids) : reason.question ? t('ui.wait.changesQuestion', reason.title)
          : reason.at !== undefined ? t('ui.wait.changesAt', reason.title, formatDateTimeSmart(reason.at, now)) : t('ui.wait.changes', reason.title))
        : ids ? t('ui.wait.productPending', reason.title, ids) : t('ui.wait.product', reason.title);
      return reason.copy ? `${main} · ${t(COPY[reason.copy])}` : main;
    }
    case 'slots': return t('ui.wait.slots');
    case 'no_provider': return t('ui.wait.noProvider');
  }
}
