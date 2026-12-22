/**
 * What one account has used this month: the single source of truth for every device.
 *
 *   ai_month/{uid}_{YYYY-MM}   { talks, namings, shares, inr, held: { id: { inr, at, field } }, lastTalk, openTalk }
 *   ai_carry/{hash}            the same counts for a deleted account, under a scrambled form of its email,
 *                              until the month ends, so deleting and rejoining doesn't start a new allowance
 *   ai_net/{hash}_{YYYY-MM}    namings by guests on one network (loose: schools and mobile networks share addresses)
 *   usage_global/{YYYY-MM}     rupees and calls for every account together
 *
 * A month starts at midnight India time on the 1st. Every AI request goes: reserve (the count and the
 * most it could cost, in one transaction, so two phones can't both use the last one), call Google,
 * settle (the real cost from Google's token counts; the count goes back if nothing came of it).
 * Fails closed: if the record can't be reached, the AI pauses and everything else keeps working.
 */
import crypto from 'crypto';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';

const FAIL_OPEN = process.env.QUOTA_FAIL_OPEN === 'true';
const IST_MS = 5.5 * 3_600_000;
/** A reservation nobody settled (a server that stopped halfway) counts as spent after this long. */
const HOLD_MS = 15 * 60_000;
/** A dropped talk can be picked up again within a minute as the same talk. */
export const RESUME_MS = 60_000;
/** A talk counts once the guide has spoken and this much time has passed. */
export const COUNTS_AFTER_MS = 20_000;

let db = null;
let onAlert = () => {};
export const initMonthly = (firestore, { alert } = {}) => { db = firestore; if (alert) onAlert = alert; };

export const monthOf = (now = Date.now()) => new Date(now + IST_MS).toISOString().slice(0, 7);
/** The first moment of next month in India, in milliseconds. */
export const monthResetMs = (now = Date.now()) => {
  const d = new Date(now + IST_MS);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - IST_MS;
};
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** "1 February": when the allowance returns. */
export const resetWords = (now = Date.now()) => `1 ${MONTHS[new Date(monthResetMs(now) + IST_MS).getUTCMonth()]}`;

const CARRY_KEY = process.env.CARRY_SALT || process.env.GEMINI_API_KEY || process.env.API_KEY || 'naturegram';
const scramble = (s) => crypto.createHmac('sha256', CARRY_KEY).update(s).digest('hex').slice(0, 40);
/** One inbox, one record: capitals, dots and +tags in a Gmail address don't make a new person. */
export function plainEmail(email) {
  const [name, host] = String(email || '').trim().toLowerCase().split('@');
  if (!name || !host) return null;
  const local = name.split('+')[0];
  return /^(gmail|googlemail)\.com$/.test(host) ? `${local.replace(/\./g, '')}@gmail.com` : `${local}@${host}`;
}
export const carryId = (email) => { const e = plainEmail(email); return e ? scramble(`carry|${e}`) : null; };

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const round = (v) => Math.round(v * 10_000) / 10_000;
const monthRef = (uid, now) => db.doc(`ai_month/${uid}_${monthOf(now)}`);
const COUNTS = ['talks', 'namings', 'shares'];
const heldTotal = (held) => Object.values(held || {}).reduce((n, h) => n + num(h?.inr), 0);

/** The record inside a transaction (all reads first), with abandoned reservations counted as spent. */
async function open(tx, user, now) {
  const ref = monthRef(user.uid, now);
  const snap = await tx.get(ref);
  let d = snap.exists ? snap.data() : null;
  if (!d) {
    const id = user.isAnonymous ? null : carryId(user.email);
    const carried = id ? await tx.get(db.doc(`ai_carry/${id}`)) : null;
    const c = carried?.exists && carried.get('month') === monthOf(now) ? carried.data() : {};
    d = { talks: num(c.talks), namings: num(c.namings), shares: num(c.shares), inr: num(c.inr) };
  }
  const held = {};
  let inr = num(d.inr);
  for (const [id, h] of Object.entries(d.held || {})) {
    if (now - num(h?.at) > (num(h?.keepMs) || HOLD_MS)) inr += num(h?.inr); else held[id] = h;
  }
  return { ref, d: { ...d, uid: user.uid, month: monthOf(now), inr, held } };
}
const save = (tx, ref, d, now) => tx.set(ref, {
  uid: d.uid, month: d.month, talks: num(d.talks), namings: num(d.namings), shares: num(d.shares), inr: round(num(d.inr)),
  held: d.held || {}, lastTalk: d.lastTalk || null, openTalk: d.openTalk || null, guest: d.guest === true,
  updatedAt: FieldValue.serverTimestamp(), expireAt: Timestamp.fromMillis(now + 100 * 86_400_000),
});

/** Rupees spoken for: spent, set aside, and kept back so the talks someone still has can be had. */
export const committed = (d, { talksLimit = 0, talkRupees = 0 } = {}) =>
  num(d?.inr) + heldTotal(d?.held) + Math.max(0, talksLimit - num(d?.talks)) * talkRupees;

const unavailable = () => (FAIL_OPEN ? { ok: true, id: null, used: 0 } : { ok: false, reason: 'store' });

/**
 * Take one use and set aside the most it could cost.
 * budget: { stop, low, talksLimit, talkRupees }. Returns { ok, id, used, low } or { ok:false, reason }:
 * 'count' (none left), 'spend' (the rupee stop) or 'store' (record unreachable).
 */
export async function reserve(user, { field = null, limit = 0, inr = 0, budget, now = Date.now() }) {
  if (!db) return unavailable();
  try {
    return await db.runTransaction(async (tx) => {
      const { ref, d } = await open(tx, user, now);
      if (field && num(d[field]) + 1 > limit) return { ok: false, reason: 'count', used: num(d[field]) };
      const before = committed(d, budget);
      if (before + inr > budget.stop) return { ok: false, reason: 'spend', used: field ? num(d[field]) : 0 };
      const id = crypto.randomBytes(8).toString('hex');
      if (field) d[field] = num(d[field]) + 1;
      d.held[id] = { inr: round(inr), at: now, field };
      d.guest = user.isAnonymous === true;
      save(tx, ref, d, now);
      return { ok: true, id, month: d.month, used: field ? d[field] : 0, low: before + inr >= budget.low };
    });
  } catch { return unavailable(); }
}

/** Replace what was set aside with the real cost. refund: nothing came of it, so the count goes back. */
export async function settle(user, taken, { inr = 0, refund = false } = {}) {
  if (inr > 0) addEveryone(inr);
  if (!db || !taken?.id) return;
  const ref = db.doc(`ai_month/${user.uid}_${taken.month}`);
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const held = { ...(snap.get('held') || {}) };
      const h = held[taken.id];
      if (!h) return; // settled already
      delete held[taken.id];
      const patch = { held, inr: round(num(snap.get('inr')) + inr), updatedAt: FieldValue.serverTimestamp() };
      if (refund && h.field) patch[h.field] = Math.max(0, num(snap.get(h.field)) - 1);
      tx.update(ref, patch);
    });
  } catch { /* the reservation counts as spent when it lapses */ }
}

/** Add to a count that costs nothing by itself (sharing), or give it back with -1. */
export async function take(user, field, amount, limit, now = Date.now()) {
  if (!db) return FAIL_OPEN ? { ok: true, used: 0, limit } : { ok: false, unavailable: true };
  try {
    return await db.runTransaction(async (tx) => {
      const { ref, d } = await open(tx, user, now);
      const used = num(d[field]);
      if (amount > 0 && used + amount > limit) return { ok: false, used, limit };
      d[field] = Math.max(0, used + amount);
      save(tx, ref, d, now);
      return { ok: true, used: d[field], limit };
    });
  } catch { return FAIL_OPEN ? { ok: true, used: 0, limit } : { ok: false, unavailable: true }; }
}

/** This month's record (counts only when nothing is used yet), or null when it can't be read. */
export async function monthFor(user, now = Date.now()) {
  if (!db) return FAIL_OPEN ? { talks: 0, namings: 0, shares: 0, inr: 0 } : null;
  try {
    return await db.runTransaction(async (tx) => (await open(tx, user, now)).d, { readOnly: true });
  } catch { return null; }
}

// ------------------------------------------------------------------------------------------ talks
/**
 * Begin a talk, or pick up one that dropped less than a minute ago as the same talk.
 * Returns { ok, id, leftMs, resumed, stopInr } or { ok:false, reason }.
 */
export async function beginTalk(user, { limit, talkMs, budget, now = Date.now() }) {
  if (!db) return FAIL_OPEN ? { ok: true, id: null, leftMs: talkMs, resumed: false, stopInr: budget.talkRupees } : { ok: false, reason: 'store' };
  try {
    return await db.runTransaction(async (tx) => {
      const { ref, d } = await open(tx, user, now);
      // One talk at a time per account, decided here with the count so two phones can't both start
      if (d.openTalk && d.held[d.openTalk.id] && num(d.openTalk.endsAt) > now) return { ok: false, reason: 'open' };
      const last = d.lastTalk;
      const resumed = !!last && now - num(last.endedAt) <= RESUME_MS && talkMs - num(last.usedMs) >= COUNTS_AFTER_MS;
      const already = resumed && last.counted === true;
      if (!already && num(d.talks) + 1 > limit) return { ok: false, reason: 'count', used: num(d.talks) };
      if (!already) d.talks = num(d.talks) + 1; // given back at the end if it never became a talk
      const carriedInr = resumed ? num(last.inr) : 0;
      const hold = Math.max(1, budget.talkRupees - carriedInr);
      const rest = committed(d, budget);
      if (rest + hold > budget.stop) return { ok: false, reason: 'spend', used: num(d.talks) };
      const id = crypto.randomBytes(8).toString('hex');
      const leftMs = resumed ? talkMs - num(last.usedMs) : talkMs;
      d.held[id] = { inr: round(hold), at: now, field: 'talks' };
      d.openTalk = { id, endsAt: now + leftMs, usedMs: talkMs - leftMs, spoke: resumed && last.spoke === true, counted: already, inr: carriedInr };
      save(tx, ref, d, now);
      // It may run past its share only as far as the account's own room allows
      return { ok: true, id, month: d.month, leftMs, resumed, stopInr: hold + Math.min(3, Math.max(0, budget.stop - rest - hold)) };
    });
  } catch { return FAIL_OPEN ? { ok: true, id: null, leftMs: talkMs, resumed: false, stopInr: budget.talkRupees } : { ok: false, reason: 'store' }; }
}

/** The end of a talk: it counts only once the guide has spoken and 20 seconds have passed. */
export async function endTalk(user, talk, { ms = 0, spoke = false, inr = 0, now = Date.now() } = {}) {
  if (inr > 0) addEveryone(inr);
  if (!db || !talk?.id) return { counted: false };
  const ref = db.doc(`ai_month/${user.uid}_${talk.month}`);
  try {
    return await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return { counted: false };
      const d = snap.data();
      const held = { ...(d.held || {}) };
      if (!held[talk.id]) return { counted: false };
      delete held[talk.id];
      const o = d.openTalk?.id === talk.id ? d.openTalk : {};
      const usedMs = num(o.usedMs) + ms;
      const spokeAny = o.spoke === true || spoke;
      const counted = o.counted === true || (spokeAny && usedMs >= COUNTS_AFTER_MS);
      tx.update(ref, {
        held, inr: round(num(d.inr) + inr), openTalk: null,
        talks: counted ? num(d.talks) : Math.max(0, num(d.talks) - 1),
        lastTalk: { endedAt: now, usedMs, spoke: spokeAny, counted, inr: round(num(o.inr) + inr) },
        updatedAt: FieldValue.serverTimestamp(),
      });
      return { counted };
    });
  } catch { return { counted: false }; }
}

// ------------------------------------------------------------------------------ guests on one network
/** One more guest naming from this network. Unknown (store down) never blocks: the account's own record does. */
export async function guestNetworkOk(ip, limit, now = Date.now()) {
  if (!db || !ip || !limit) return true;
  const ref = db.doc(`ai_net/${scramble(`net|${monthOf(now)}|${ip}`)}_${monthOf(now)}`);
  try {
    return await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const n = snap.exists ? num(snap.get('namings')) : 0;
      if (n >= limit) return false;
      tx.set(ref, { month: monthOf(now), namings: n + 1, updatedAt: FieldValue.serverTimestamp(), expireAt: Timestamp.fromMillis(monthResetMs(now)) });
      return true;
    });
  } catch { return true; }
}

// ------------------------------------------------------------------------------ everyone together
let everyone = { month: null, inr: 0, at: 0 };
let ceiling = 0;
/** The admin's monthly ceiling for all accounts, so the 80% notice can be sent as spending passes it. */
export const setCeiling = (v) => { ceiling = num(v); };
export async function everyoneThisMonth(now = Date.now()) {
  const m = monthOf(now);
  if (everyone.month === m && now - everyone.at < 15_000) return everyone.inr;
  if (!db) return 0;
  try {
    const snap = await db.doc(`usage_global/${m}`).get();
    everyone = { month: m, inr: snap.exists ? num(snap.get('inr')) : 0, at: now };
  } catch { everyone.at = now; }
  return everyone.month === m ? everyone.inr : 0;
}
async function addEveryone(inr, now = Date.now()) {
  const m = monthOf(now);
  if (everyone.month === m) everyone.inr += inr;
  if (!db) return;
  try {
    const ref = db.doc(`usage_global/${m}`);
    await ref.set({ month: m, inr: FieldValue.increment(round(inr)), calls: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    if (!ceiling || (await everyoneThisMonth(now)) < ceiling * 0.8) return;
    const first = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (num(snap.get('alertedFor')) === ceiling) return null;
      tx.update(ref, { alertedFor: ceiling });
      return num(snap.get('inr'));
    });
    if (first !== null) onAlert({ month: m, inr: first, ceiling });
  } catch { /* the next call adds and checks again */ }
}

// ------------------------------------------------------------------------------ leaving and tidying
/** Before an account is deleted: keep this month's counts under a scrambled email until the month ends. */
export async function keepForRejoin(firestore, uid, email, now = Date.now()) {
  const id = carryId(email);
  if (!id) return false;
  const [mine, before] = await Promise.all([
    firestore.doc(`ai_month/${uid}_${monthOf(now)}`).get(), firestore.doc(`ai_carry/${id}`).get(),
  ]);
  if (!mine.exists) return false; // nothing used, or already carried on an earlier try
  const old = before.exists && before.get('month') === monthOf(now) ? before.data() : {};
  const d = mine.data();
  const out = { month: monthOf(now), inr: Math.max(num(old.inr), num(d.inr) + heldTotal(d.held)), expireAt: Timestamp.fromMillis(monthResetMs(now)) };
  for (const k of COUNTS) out[k] = Math.max(num(old[k]), num(d[k]));
  await firestore.doc(`ai_carry/${id}`).set(out);
  return true;
}

/** Scrambled emails and network counts from earlier months are deleted, not just ignored. */
export async function sweepOldMonths(now = Date.now()) {
  if (!db) return 0;
  let n = 0;
  for (const name of ['ai_carry', 'ai_net']) {
    for (;;) {
      const snap = await db.collection(name).where('month', '<', monthOf(now)).limit(300).get();
      if (snap.empty) break;
      const batch = db.batch();
      snap.docs.forEach(d => batch.delete(d.ref));
      await batch.commit();
      n += snap.size;
      if (snap.size < 300) break;
    }
  }
  return n;
}

/** This month's accounts, most rupees first (for the admin console). */
export async function monthList(firestore, month, max = 100) {
  const snap = await firestore.collection('ai_month').where('month', '==', month).limit(1000).get();
  const items = snap.docs.map((s) => {
    const d = s.data();
    return { uid: d.uid, guest: d.guest === true, talks: num(d.talks), namings: num(d.namings), shares: num(d.shares), inr: round(num(d.inr)), held: round(heldTotal(d.held)) };
  }).sort((a, b) => b.inr - a.inr);
  return { month, explorers: items.length, truncated: snap.size === 1000, items: items.slice(0, max) };
}
