/**
 * One username, one explorer.
 *
 *   GET  /api/username?name=fern   -> { ok, free, message? }  (asked while signing up; limited per network)
 *   POST /api/username { name }    -> takes the name for the signed-in explorer
 *
 * usernames/{lowercase name} = { uid } is the reservation, written only here (the database rules give
 * clients no access). Names in use before reservations existed are found by users.usernameLower, so an
 * existing explorer always keeps theirs, and the first change or sign-up after that reserves it.
 */
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { FieldValue } from 'firebase-admin/firestore';

export const NAME_RE = /^[a-zA-Z0-9_.]{3,30}$/;
/** Names that would look like NatureGram speaking */
const RESERVED = /^(admin|administrator|moderator|support|help|staff|official|system|naturegram.*|the_?naturegram)$/i;

/** null when the name can be used, else why not. */
export function nameProblem(name) {
  if (!NAME_RE.test(String(name || ''))) return 'Usernames can use 3 to 30 letters, numbers, dots or underscores.';
  if (RESERVED.test(name)) return 'Usernames like that one are kept for NatureGram. Please choose another.';
  return null;
}
export const TAKEN = 'That username is taken. Please choose another.';

/** Who has this name: a uid, or null. `get` reads a query or a document (a transaction's, when there is one). */
async function holderOf(db, name, get, exceptUid = null) {
  const lower = name.toLowerCase();
  const [held, users, exact] = await Promise.all([
    get(db.doc(`usernames/${lower}`)),
    get(db.collection('users').where('usernameLower', '==', lower).limit(5)),
    // Profiles from before usernameLower was kept
    get(db.collection('users').where('username', '==', name).limit(5)),
  ]);
  const other = [...users.docs, ...exact.docs].find(d => d.id !== exceptUid);
  if (other) return other.id;
  const uid = held.exists ? held.data().uid : null;
  if (!uid || uid === exceptUid) return null;
  // A reservation outlives its explorer only if the account or the name has gone
  const owner = await get(db.doc(`users/${uid}`));
  return owner.exists && String(owner.data().username || '').toLowerCase() === lower ? uid : null;
}

export async function claimUsername(db, uid, name) {
  const lower = name.toLowerCase();
  return db.runTransaction(async (tx) => {
    const get = (q) => tx.get(q);
    const mine = await get(db.doc(`users/${uid}`));
    if (!mine.exists) return { ok: false, code: 'profile' };
    if (await holderOf(db, name, get, uid)) return { ok: false, code: 'taken' };
    const old = String(mine.data().username || '').toLowerCase();
    const oldRef = old && old !== lower && NAME_RE.test(old) ? db.doc(`usernames/${old}`) : null;
    const oldSnap = oldRef ? await get(oldRef) : null;
    tx.set(db.doc(`usernames/${lower}`), { uid, at: FieldValue.serverTimestamp() });
    if (oldSnap?.exists && oldSnap.data().uid === uid) tx.delete(oldRef);
    tx.update(db.doc(`users/${uid}`), { username: name, usernameLower: lower });
    return { ok: true };
  });
}

export function mountUsernames(app, { verifyIdToken, bearer, log, db: getDb }) {
  const limiter = rateLimit({ windowMs: 60_000, max: 40, standardHeaders: true, legacyHeaders: false, message: { ok: false, message: 'Please wait a moment and try again.' } });

  app.get('/api/username', limiter, async (req, res) => {
    const name = String(req.query.name || '');
    const problem = nameProblem(name);
    if (problem) return res.json({ ok: true, free: false, message: problem });
    const db = getDb();
    if (!db) return res.status(503).json({ ok: false });
    try {
      const holder = await holderOf(db, name, (q) => q.get());
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, free: !holder, ...(holder ? { message: TAKEN } : {}) });
    } catch (e) {
      log('warn', 'username check failed', { error: String(e.message).slice(0, 120) });
      res.status(503).json({ ok: false });
    }
  });

  app.post('/api/username', limiter, express.json({ limit: '1kb' }), async (req, res) => {
    let user;
    try { user = await verifyIdToken(String(bearer(req))); } catch { return res.status(401).json({ ok: false, message: 'Please sign in again.' }); }
    if (user.isAnonymous) return res.status(403).json({ ok: false, message: 'Create a free account to choose a username.' });
    const name = String(req.body?.name || '').trim();
    const problem = nameProblem(name);
    if (problem) return res.status(422).json({ ok: false, code: 'invalid', message: problem });
    const db = getDb();
    const unavailable = { ok: false, code: 'unavailable', message: 'Usernames can\'t be changed just now. Please try again.' };
    if (!db) return res.status(503).json(unavailable);
    try {
      const r = await claimUsername(db, user.uid, name);
      if (r.ok) return res.json({ ok: true, username: name });
      return r.code === 'taken' ? res.status(409).json({ ok: false, code: 'taken', message: TAKEN }) : res.status(503).json(unavailable);
    } catch (e) {
      log('error', 'username claim failed', { error: String(e.message).slice(0, 160) });
      res.status(503).json(unavailable);
    }
  });
}
