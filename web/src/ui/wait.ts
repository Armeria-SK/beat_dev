import type { WaitReason } from '../api.ts';
import { formatDateTimeSmart, t } from '../i18n/index.ts';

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
    case 'product': return reason.pending.length
      ? t('ui.wait.productPending', reason.title, reason.pending.map(id => `#${id}`).join(', '))
      : t('ui.wait.product', reason.title);
    case 'slots': return t('ui.wait.slots');
    case 'no_provider': return t('ui.wait.noProvider');
  }
}
