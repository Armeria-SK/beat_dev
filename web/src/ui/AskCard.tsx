import { useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { useT } from '../i18n/index.ts';
import { ANSWER_GUARD_MS, answerText, askStep, choose, emptyPick, type AskPick, type OpenAsk } from './ask.ts';
import { Button } from './parts.tsx';

const now = () => performance.now();

export function AskCard({ ask, busy, onAnswer, clock = now }: { ask: OpenAsk; busy: boolean; onAnswer: (text: string) => void; clock?: () => number }) {
  const t = useT();
  const name = useId();
  const card = useRef<HTMLElement>(null);
  const group = useRef<HTMLFieldSetElement>(null);
  const [picks, setPicks] = useState<AskPick[]>(() => ask.questions.map(emptyPick));
  const [step, setStep] = useState(0);
  const changedAt = useRef(-Infinity);
  const go = (to: number) => { changedAt.current = clock(); setStep(to); };
  const set = (index: number, next: AskPick) => setPicks(current => current.map((p, i) => (i === index ? next : p)));
  const s = askStep(ask.questions, picks, step);
  const qi = s.index;

  // 問いが替わったら、新しい問いの組へフォーカスを移す。押したボタンが消えても body に落ちず、
  // キーボードの連打の 2 回目が、同じ場所に残った（または出た）ボタンに当たらない。最初に出たときは動かさない。
  const shown = useRef(qi);
  useEffect(() => {
    if (shown.current === qi) return;
    shown.current = qi;
    group.current?.focus();
  }, [qi]);

  const other = picks[qi]?.other ?? false;
  const grown = useRef({ qi, other });
  useLayoutEffect(() => {
    if (grown.current.qi === qi && grown.current.other === other) return;
    grown.current = { qi, other };
    card.current?.scrollIntoView?.({ block: 'nearest' });
  }, [qi, other]);

  const q = ask.questions[qi];
  if (!q) return null;
  const pick = picks[qi] ?? emptyPick();
  const type = q.multiSelect ? 'checkbox' : 'radio';
  // Next のあと、Answer は同じ場所に出る。ダブルクリックやダブルタップの 2 回目がそこに当たって送らないよう、
  // 問いが替わってすぐ（ANSWER_GUARD_MS 以内）の押下と、ダブルクリックの 2 回目（detail 2）は受けない。
  // タップは detail が 1 のままのことがあるので、時間のほうが決め手。Next / Back も同じ（2 回目が次の問いの Next に当たって 1 問飛ばない）。
  const quick = (e: MouseEvent<HTMLButtonElement>) => e.detail > 1 || clock() - changedAt.current < ANSWER_GUARD_MS;
  const move = (e: MouseEvent<HTMLButtonElement>, to: number) => { if (!quick(e)) go(to); };
  const send = (e: MouseEvent<HTMLButtonElement>) => {
    if (quick(e)) return;
    onAnswer(answerText(ask.questions, picks, t('ui.ask.lead')));
  };
  return (
    <section ref={card} className="bt-card ui-ask bt-rise" aria-label={t('ui.ask.head')} data-ask={ask.key}>
      <div className="bt-card__head">
        <span className="bt-card__kind"><span className="bt-dot" aria-hidden="true" /><span className="bt-label">{t('ui.ask.head')}</span></span>
        {s.total > 1 && <span className="bt-meta ui-ask__step" aria-live="polite">{t('ui.ask.step', qi + 1, s.total)}</span>}
      </div>
      <div className="ui-ask__body">
        <div key={qi} className="bt-question ui-ask__q">
          <div className="ui-ask__chips"><span className="bt-label ui-ask__header">{q.header}</span>{q.multiSelect && <span className="bt-meta">{t('ui.ask.multi')}</span>}</div>
          <h3 className="bt-question__q">{q.question}</h3>
          <fieldset ref={group} tabIndex={-1} className="bt-choices" disabled={busy} aria-label={q.question}>
            {q.options.map(option => (
              <label key={option.label} className="bt-choice">
                <input type={type} name={`${name}-${qi}`} checked={pick.labels.includes(option.label)} onChange={() => set(qi, choose(q, pick, option.label))} />
                <span className="ui-ask__option"><span>{option.label}</span>{option.description && <span className="bt-meta">{option.description}</span>}</span>
              </label>
            ))}
            <label className="bt-choice">
              <input type={type} name={`${name}-${qi}`} checked={pick.other} onChange={() => set(qi, choose(q, pick, null))} />
              <span>{t('ui.q.other')}</span>
            </label>
            {pick.other && (
              <textarea className="bt-field ui-ask__other" aria-label={t('ui.q.otherField')} placeholder={t('ui.q.otherField')} rows={2} maxLength={4000} value={pick.text} onChange={e => set(qi, { ...pick, text: e.target.value })} />
            )}
          </fieldset>
        </div>
      </div>
      <div className="bt-card__actions ui-ask__actions">
        {!s.first && <Button key="back" variant="ghost" small disabled={busy} onClick={e => move(e, qi - 1)}>{t('ui.ask.back')}</Button>}
        {s.last ? (
          <Button key="answer" variant="primary" small disabled={busy || !s.canSend} onClick={send}>{t('ui.ask.answer')}</Button>
        ) : (
          <Button key="next" variant="primary" small disabled={busy || !s.canNext} onClick={e => move(e, qi + 1)}>{t('ui.ask.next')}</Button>
        )}
        <span className="bt-meta">{s.last ? t('ui.ask.consequence') : t('ui.ask.consequenceStep')}</span>
      </div>
    </section>
  );
}
