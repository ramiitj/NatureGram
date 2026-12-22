import { useCallback, useEffect, useState } from 'react';
import { auth } from '../firebaseConfig.ts';
import { apiUrl } from './apiOrigin';

/**
 * What an explorer has left this month. The server keeps the only count (server/monthly.js), so it is
 * the same on every phone and browser; the app only shows it.
 */
export interface Left { limit: number; used: number; left: number }
export interface MonthAllowance {
  available: boolean;
  /** "1 January": when it all starts again */
  resetsOn: string;
  guest: boolean;
  /** Talking waits until the email is confirmed */
  needsEmail: boolean;
  memberNamings: number;
  talks: Left;
  namings: Left;
  shares: Left;
  talk: { seconds: number; openMs: number | null; resumable: boolean };
}

const load = async (token: string | null): Promise<MonthAllowance | null> => {
  const res = await fetch(apiUrl('/api/me/allowance'), { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout?.(8000) });
  if (!res.ok) return null;
  const j = await res.json();
  return j?.available && j.namings ? j : null;
};

/** null when it can't be read: the screens then say nothing rather than guess. */
export const getMyMonth = async (): Promise<MonthAllowance | null> => {
  try {
    const user = auth.currentUser;
    const m = await load((await user?.getIdToken()) || null);
    // The email may have been confirmed on another device since this sign-in was issued
    if (m?.needsEmail && user) {
      await user.reload();
      if (user.emailVerified) { await user.getIdToken(true); return await load(await user.getIdToken()); }
    }
    return m;
  } catch { return null; }
};

const CHANGED = 'ng:month-changed';
/** Something was used: counters on screen read the server again. */
export const monthChanged = () => { try { window.dispatchEvent(new Event(CHANGED)); } catch { /* not in a browser */ } };

export const useMyMonth = (on = true) => {
  const [month, setMonth] = useState<MonthAllowance | null>(null);
  const [asked, setAsked] = useState(false);
  const refresh = useCallback(() => getMyMonth().then(m => { setMonth(m); setAsked(true); return m; }), []);
  useEffect(() => {
    if (!on) return;
    let alive = true;
    const read = () => { getMyMonth().then(m => { if (alive) { setMonth(m); setAsked(true); } }); };
    read();
    window.addEventListener(CHANGED, read);
    return () => { alive = false; window.removeEventListener(CHANGED, read); };
  }, [on]);
  return { month, asked, refresh };
};

const things = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** The whole allowance in one sentence: said once, in the welcome tour or its note for existing members. */
export const allowanceSentence = (m: MonthAllowance | null): string | null => (m && !m.guest
  ? `Each month: ${things(m.talks.limit, 'talk', 'talks')} with your guide, ${things(m.namings.limit, 'naming', 'namings')} and ${things(m.shares.limit, 'shared sighting', 'shared sightings')}. Looking and saving are always free.`
  : m ? `As a guest you get ${things(m.namings.limit, 'naming', 'namings')} a month. Looking is always free.` : null);

const TOLD_KEY = 'naturegram_month_told';
export const wasToldMonth = (): boolean => { try { return !!localStorage.getItem(TOLD_KEY); } catch { return true; } };
export const rememberToldMonth = () => { try { localStorage.setItem(TOLD_KEY, '1'); } catch { /* storage blocked */ } };
