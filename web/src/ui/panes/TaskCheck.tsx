import { useEffect, useState, type FormEvent } from 'react';
import { api, type Acceptance, type AcceptanceItem, type Task, type TaskEvent } from '../../api.ts';
import { useT } from '../../i18n/index.ts';
import { checkLabel, evidenceLines, remainingItems, stateLabel, stateTone } from '../acceptance.ts';
import { useUnsaved } from '../Discard.tsx';
import { Button, Pill } from '../parts.tsx';
import { checkOp, type CheckChoice } from '../task-ops.ts';
import { SCREEN_EDITS } from '../unsaved.ts';

const GATE_AFTER = new Set(['gate_list_changed', 'gate_passed', 'gate_refused', 'gate_closed', 'item_check_failed']);
export const listChanged = (events: readonly TaskEvent[]): boolean => events.find(e => GATE_AFTER.has(e.kind))?.kind === 'gate_list_changed';

function CheckRow({ id, item, busy, onCheck }: { id: string; item: AcceptanceItem | null; busy: boolean; onCheck: (choice: CheckChoice) => Promise<boolean> }) {
  const t = useT();
  const [noting, setNoting] = useState(false);
  const [note, setNote] = useState('');
  useUnsaved(`${SCREEN_EDITS}check:${id}`, note.trim() !== '');
  const evidence = item ? evidenceLines(item.evidence ?? [], { short: true }) : [];
  const tone = item ? stateTone(item.state) : undefined;
  const send = (e: FormEvent) => { e.preventDefault(); void onCheck({ item: id, result: 'insufficient', note }).then(ok => { if (ok) { setNoting(false); setNote(''); } }); };
  return (
    <li className="bt-row ui-acc__row" data-item={id}>
      <span className="bt-tag ui-acc__id">{id}</span>
      <div className="bt-row__main">
        <span className="ui-acc__text">{item?.result ?? ''}</span>
        {item && <span className="ui-acc__tags"><span className="bt-chip">{t(checkLabel(item.check))}</span></span>}
        <span className="ui-check__text">
          {evidence.length === 0 && <span className="bt-meta">{t('ui.check.noEvidence')}</span>}
          {evidence.map((line, i) => (
            <span key={i} className="ui-check__ev">
              <span className="bt-meta">{line.text}</span>
              {line.output && <pre className="ui-check__out">{line.output}</pre>}
            </span>
          ))}
        </span>
        {noting ? (
          <form className="ui-check__note" onSubmit={send} onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setNoting(false); } }}>
            <input className="bt-field" autoFocus value={note} maxLength={1000} aria-label={t('ui.check.note')} placeholder={t('ui.check.note')} onChange={e => setNote(e.target.value)} />
            <span className="ui-field__buttons">
              <Button type="submit" variant="primary" small disabled={busy || !item}>{t('ui.check.send')}</Button>
              <Button variant="ghost" small onClick={() => setNoting(false)}>{t('ui.cancel')}</Button>
            </span>
          </form>
        ) : (
          <span className="ui-field__buttons">
            <Button small disabled={busy || !item} onClick={() => void onCheck({ item: id, result: 'checked' })}>{t('ui.check.checked')}</Button>
            <Button variant="ghost" small disabled={busy || !item} onClick={() => setNoting(true)}>{t('ui.check.notEnough')}</Button>
          </span>
        )}
      </div>
      {item && <span className="bt-row__end"><Pill {...(tone ? { tone } : {})}>{t(stateLabel(item.state))}</Pill></span>}
    </li>
  );
}

export function CheckSection({ task, onDone }: { task: Task; onDone: () => Promise<void> }) {
  const t = useT();
  const [list, setList] = useState<Acceptance | null>(null);
  const [busy, setBusy] = useState(false);
  const [reads, setReads] = useState(0);
  const projectId = task.project_id ?? null;
  useEffect(() => {
    if (!projectId) return undefined;
    let live = true;
    void api.acceptance(projectId).then(r => { if (live) setList(r.acceptance); }, () => { if (live) setList(null); });
    return () => { live = false; };
  }, [projectId, task.updated_at, reads]);
  const run = async (choice?: CheckChoice): Promise<boolean> => {
    if (busy || !list) return false;
    setBusy(true);
    try {
      const ok = await checkOp(task, list.version, choice);
      if (!ok) setReads(n => n + 1);
      await onDone();
      return ok;
    } finally { setBusy(false); }
  };
  const items = task.items;
  return (
    <section className="bt-section ui-check" aria-label={t('ui.kanban.col.check')}>
      <div className="bt-section__head">
        <span className="bt-section__kind"><span className="bt-dot" aria-hidden="true" /><span className="bt-label">{t('ui.kanban.col.check')}</span></span>
        {items && <span className="bt-meta">{t('ui.check.met', items.met, items.owned)}</span>}
        <Button variant="primary" small disabled={busy || !list} onClick={() => void run()}>{t('ui.check.markChecked')}</Button>
      </div>
      <p className="bt-meta">{t('ui.check.text')}</p>
      <ul className="bt-list">
        {remainingItems(task, list).map(({ id, item }) => <CheckRow key={id} id={id} item={item} busy={busy || !list} onCheck={choice => run(choice)} />)}
      </ul>
    </section>
  );
}
