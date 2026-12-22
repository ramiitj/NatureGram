/**
 * Shared live-session concurrency, across every server instance.
 *
 * Each open live session holds a lease document in `live_leases/{id}`:
 *   { uid, kind: 'proxy', instance, startedAt, heartbeatAt, expiresAt, expireAt }
 * The holder refreshes `expiresAt` every HEARTBEAT_MS; a lease whose `expiresAt` has passed is
 * ignored when counting (a crashed instance or a closed tab frees its slot within LEASE_TTL_MS).
 * Leases are deleted when the session ends. `expireAt` is a Firestore TTL field so forgotten
 * documents are cleaned up even if nothing deletes them.
 *
 * If the shared store is missing or refuses (for example PERMISSION_DENIED for the server's
 * service account), acquire() returns { ok: true, shared: false } and the caller relies on its
 * per-instance in-memory cap. Live never breaks because the shared count is unavailable.
 */
import crypto from 'crypto';
import { Timestamp } from 'firebase-admin/firestore';

export const HEARTBEAT_MS = 30_000;
export const LEASE_TTL_MS = 90_000;
const INSTANCE = process.env.K_REVISION ? `${process.env.K_REVISION}:${crypto.randomBytes(3).toString('hex')}` : `local:${process.pid}`;
const TIMEOUT_MS = 2500;

let db = null;
let degradedUntil = 0; // after a failure, skip the shared store briefly instead of waiting on it each time
let lastError = null;
const stats = { acquired: 0, refusedUser: 0, refusedGlobal: 0, fallback: 0 };

export const initLeases = (firestore) => { db = firestore; };
export const leaseHealth = () => ({ shared: Boolean(db) && Date.now() >= degradedUntil, lastError, instance: INSTANCE, ...stats });

const withTimeout = (p) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error('lease store timeout')), TIMEOUT_MS))]);
const degrade = (e) => {
  lastError = String(e?.message || e).slice(0, 160);
  degradedUntil = Date.now() + 60_000;
  stats.fallback++;
};
const live = (doc, now) => (doc.get('expiresAt')?.toMillis?.() || 0) > now;

/**
 * Take a slot. perUser and global are maxima (0 = no global cap).
 * Returns { ok, shared, id?, reason? }. reason is 'user' or 'global' when refused.
 */
export async function acquire(uid, { perUser = 1, global = 0, kind = 'proxy', extra = {} } = {}) {
  if (!db || Date.now() < degradedUntil) { stats.fallback++; return { ok: true, shared: false }; }
  const now = Date.now();
  try {
    if (global > 0) {
      const snap = await withTimeout(db.collection('live_leases').where('expiresAt', '>', Timestamp.fromMillis(now)).count().get());
      if (snap.data().count >= global) { stats.refusedGlobal++; return { ok: false, shared: true, reason: 'global' }; }
    }
    const ref = db.collection('live_leases').doc();
    const res = await withTimeout(db.runTransaction(async (tx) => {
      const mine = await tx.get(db.collection('live_leases').where('uid', '==', uid).limit(50));
      const active = mine.docs.filter(d => live(d, now));
      if (active.length >= perUser) return { ok: false, reason: 'user' };
      // Tidy this explorer's stale leases
      for (const d of mine.docs) if (!live(d, now)) tx.delete(d.ref);
      tx.set(ref, {
        uid, kind, instance: INSTANCE,
        startedAt: Timestamp.fromMillis(now), heartbeatAt: Timestamp.fromMillis(now),
        expiresAt: Timestamp.fromMillis(now + LEASE_TTL_MS),
        expireAt: Timestamp.fromMillis(now + 2 * 86_400_000),
        ...extra,
      });
      return { ok: true };
    }));
    if (!res.ok) { stats.refusedUser++; return { ok: false, shared: true, reason: res.reason }; }
    stats.acquired++;
    lastError = null;
    return { ok: true, shared: true, id: ref.id };
  } catch (e) {
    degrade(e);
    return { ok: true, shared: false };
  }
}

/** Keep a lease alive. Returns false if the lease is gone (or the store is unavailable). */
export async function heartbeat(id, uid = null) {
  if (!db || !id) return false;
  const now = Date.now();
  try {
    const ref = db.doc(`live_leases/${id}`);
    if (uid) {
      const snap = await withTimeout(ref.get());
      if (!snap.exists || snap.get('uid') !== uid) return false;
    }
    await withTimeout(ref.update({ heartbeatAt: Timestamp.fromMillis(now), lastBeatAt: Timestamp.fromMillis(now), expiresAt: Timestamp.fromMillis(now + LEASE_TTL_MS) }));
    return true;
  } catch { return false; }
}

/** Free the slot. */
export async function release(id) {
  if (!db || !id) return;
  try { await withTimeout(db.doc(`live_leases/${id}`).delete()); } catch { /* the lease expires on its own */ }
}

/** Starts a heartbeat for a server-held lease; returns a stop function that also releases it. */
export function hold(lease) {
  if (!lease?.shared || !lease.id) return () => {};
  const t = setInterval(() => { heartbeat(lease.id); }, HEARTBEAT_MS);
  t.unref?.();
  let stopped = false;
  return () => { if (stopped) return; stopped = true; clearInterval(t); release(lease.id); };
}
