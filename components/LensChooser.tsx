import React from 'react';
import Glyph, { GlyphName } from './Glyph.tsx';
import { useBackToClose } from '../services/overlayStack';
import { useMyMonth, type Left, type MonthAllowance } from '../services/monthly.ts';
import { LENS_MODE_KEY } from '../services/lensMode.ts';

export type LensWay = 'observation' | 'conversation' | 'roll';

/** What is left this month, large enough to see before choosing. */
const Counter: React.FC<{ left: Left; one: string; many: string }> = ({ left, one, many }) => (
  <span className="shrink-0 self-center text-right pl-3 border-l border-stone-200 min-w-[76px]" data-left={left.left}>
    <span className="sr-only">{`. ${left.left} of ${left.limit} ${left.limit === 1 ? one : many} left this month`}</span>
    <span aria-hidden="true" className={`block font-display text-[30px] leading-none tabular ${left.left > 0 ? 'text-stone-900' : 'text-stone-500'}`}>{left.left}</span>
    <span aria-hidden="true" className="block text-xs leading-tight text-stone-600 mt-1">of {left.limit} {left.limit === 1 ? one : many}<br />left</span>
  </span>
);

const talkLine = (m: MonthAllowance | null) => {
  if (!m) return 'It answers out loud.';
  if (m.guest) return 'It answers out loud. Needs a free account.';
  if (m.needsEmail) return 'Confirm your email first: open the link in our letter.';
  const minutes = m.talk.seconds / 60;
  const long = Number.isInteger(minutes) ? `${minutes} minute${minutes === 1 ? '' : 's'}` : `${m.talk.seconds} seconds`;
  if (m.talk.resumable) return 'Pick up the talk you just left.';
  return m.talks.left > 0 ? `It answers out loud, for ${long}.` : `Back on ${m.resetsOn}.`;
};
const lookLine = (m: MonthAllowance | null) => (m && m.namings.left === 0
  ? 'Capture freely and name it yourself.'
  : 'Capture freely. Your guide names it after.');

/** How to begin with the Lens: shown each time the Lens is opened, the last way chosen marked. */
const LensChooser: React.FC<{ onClose: () => void; onPick: (how: LensWay) => void; onNeedAccount: () => void }> = ({ onClose, onPick, onNeedAccount }) => {
  const { close } = useBackToClose(true, onClose);
  const { month } = useMyMonth();
  let last = 'observation';
  try { last = localStorage.getItem(LENS_MODE_KEY) === 'conversation' ? 'conversation' : 'observation'; } catch { /* storage blocked */ }
  const talkOff = !!month && !month.guest && (month.needsEmail || (month.talks.left === 0 && !month.talk.resumable));
  const options: { how: LensWay; glyph: GlyphName; title: string; body: string; off?: boolean; counter?: React.ReactNode }[] = [
    { how: 'observation', glyph: 'eye', title: 'Look and capture', body: lookLine(month), counter: month && <Counter left={month.namings} one="naming" many="namings" /> },
    { how: 'conversation', glyph: 'mic', title: 'Talk with your guide', body: talkLine(month), off: talkOff, counter: month && !month.guest && <Counter left={month.talks} one="talk" many="talks" /> },
    { how: 'roll', glyph: 'gallery', title: 'Add from camera roll', body: 'Photos, clips or sounds. Uses the same namings.' },
  ];
  return (
    <div className="fixed inset-0 z-[150] flex items-end sm:items-center justify-center" role="dialog" aria-modal="true" aria-labelledby="lens-choice-title">
      <div className="absolute inset-0 ng-scrim" onClick={close} aria-hidden="true" />
      <div className="relative w-full sm:max-w-md max-h-[100dvh] overflow-y-auto ng-sheet px-6 pt-5 pb-[calc(env(safe-area-inset-bottom)+1.25rem)] animate-slide-up motion-reduce:animate-none">
        <header className="flex items-center justify-between">
          <h2 id="lens-choice-title" className="ng-subtitle">Open the Lens</h2>
          <button onClick={close} aria-label="Close" className="ng-icon-button -mr-2"><Glyph name="close" size={24} /></button>
        </header>
        <ul className="mt-3 flex flex-col gap-2" role="list">
          {options.map(o => (
            <li key={o.how}>
              <button
                onClick={() => (o.how === 'conversation' && month?.guest ? onNeedAccount() : onPick(o.how))}
                disabled={o.off}
                autoFocus={o.how === last && !o.off}
                className={`w-full text-left flex items-start gap-4 rounded-2xl border p-4 min-h-[88px] transition-colors hover:bg-stone-900/[0.03] disabled:hover:bg-transparent disabled:cursor-default ${o.how === last && !o.off ? 'border-stone-900' : 'border-stone-200'}`}
              >
                <span className={`mt-0.5 w-10 h-10 shrink-0 rounded-full bg-stone-100 flex items-center justify-center ${o.off ? 'text-stone-400' : 'text-stone-700'}`}><Glyph name={o.glyph} size={22} /></span>
                <span className="min-w-0 flex-1">
                  <span className={`block font-medium ${o.off ? 'text-stone-600' : 'text-stone-900'}`}>{o.title}</span>
                  <span className="block ng-small text-stone-600 mt-0.5">{o.body}</span>
                </span>
                {o.counter}
              </button>
            </li>
          ))}
        </ul>
        {/* The space is kept while the count loads, so the choices never jump */}
        <p className="ng-caption text-center mt-4 min-h-[1.5em]">{month && `This month's count starts again on ${month.resetsOn}.`}</p>
      </div>
    </div>
  );
};
export default LensChooser;
