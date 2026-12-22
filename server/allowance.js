/**
 * What an account may do each month, in the words people read. Rupees never appear here.
 */
import { committed, resetWords } from './monthly.js';

const whole = (v, d) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : d);

/** The month's limits for this account: the same for every member, a small taste for guests. */
export function limitsFor(user, flags) {
  const a = flags?.allowances || {};
  const guest = user?.isAnonymous === true;
  return {
    guest,
    talks: guest ? 0 : whole(a.talksPerMonth, 3),
    talkSeconds: whole(a.talkSeconds, 120),
    namings: guest ? whole(a.guestNamingsPerMonth, 3) : whole(a.namingsPerMonth, 12),
    memberNamings: whole(a.namingsPerMonth, 12),
    shares: guest ? 0 : whole(a.sharesPerMonth, 4),
    privateSaves: Math.max(1, whole(a.privateSavesPerDay, 200)),
  };
}

/** The rupee side of the same limits. */
export const budgetFor = (settings, limits) => ({
  stop: Number(settings.caps.monthlyRupees) || 42,
  low: Number(settings.caps.lowDetailRupees) || 36,
  talkRupees: Number(settings.caps.talkRupees) || 7,
  talksLimit: limits.talks,
});

/** Talks need a confirmed email: the main guard against one person opening many accounts. */
export const needsEmail = (user) => !user.isAnonymous && !!user.email && user.emailVerified !== true;

const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
export const words = {
  naming: (l, now) => (l.guest
    ? `You've used your ${count(l.namings, 'guest naming', 'guest namings')} this month. A free account gives you ${l.memberNamings} a month. You can still name this yourself.`
    : `You've used this month's ${count(l.namings, 'naming', 'namings')}. They're back on ${resetWords(now)}. You can still save this and name it yourself.`),
  talk: (l, now) => `You've had your ${count(l.talks, 'talk', 'talks')} this month. They're back on ${resetWords(now)}. You can still look, capture and name.`,
  talkGuest: () => 'Talking with your guide needs a free account. You can still look, capture and name.',
  talkEmail: () => 'Confirm your email first: open the link in the letter we sent you. Then you can talk with your guide.',
  share: (l, now, canKeep = true) => `You've shared ${count(l.shares, 'sighting', 'sightings')} this month. ${canKeep ? `Save this one with "Only me" and share it from ${resetWords(now)}.` : `Sharing is back on ${resetWords(now)}.`}`,
  privateSaves: (l) => `You've saved ${l.privateSaves} sightings today, the most NatureGram keeps in one day. Keep this one as a draft and save it tomorrow.`,
  store: () => 'Your guide is unavailable for a moment. Please try again.',
  /** The close of a talk (at most 120 bytes: it travels as a websocket reason). */
  talkOver: (left, now) => (left > 0 ? `That's the end of this talk. You have ${left} more this month.` : `That was your last talk this month. They're back on ${resetWords(now)}.`),
};

/** What the app shows. If rupees run short before the counts do, the counts say so honestly. */
export function viewOf(d, limits, budget) {
  const room = budget.stop - committed(d, budget);
  const fit = (limit, used, each, space) => {
    const left = Math.max(0, Math.min(limit - used, Math.floor(Math.max(0, space) / each)));
    return { limit, used: Math.max(0, limit - left), left };
  };
  const usedTalks = Number(d?.talks) || 0;
  return {
    talks: fit(limits.talks, usedTalks, budget.talkRupees, room + Math.max(0, limits.talks - usedTalks) * budget.talkRupees),
    namings: fit(limits.namings, Number(d?.namings) || 0, 1, room),
    shares: fit(limits.shares, Number(d?.shares) || 0, 0.8, room),
  };
}
