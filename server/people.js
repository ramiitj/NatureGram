/**
 * Finding explorers.
 *
 *   GET /api/explorers?q=fer      names that start like this
 *   GET /api/explorers?name=fern  exactly this name (an @mention)
 *
 * Asked here rather than of the database, so profiles can't be listed wholesale, and so teen explorers
 * can be left out of suggestions without anything on their profile saying they are one: a teen is only
 * suggested to themselves, their parent, and (once a parent has said yes) people who follow them.
 */
import { rateLimit } from 'express-rate-limit';
import { ageRef, withAge } from './ageRecord.js';
import { teenPolicy } from './guardian.js';

const MAX = 8;
/** What a list of explorers shows; nothing else leaves the server */
export const cardOf = (uid, p) => ({
  uid, username: p.username || '', avatarUrl: p.avatarUrl || null, bio: String(p.bio || '').slice(0, 300),
  stats: { observations: p.stats?.observations || 0, species: p.stats?.species || 0, ...(p.stats?.sightings != null ? { sightings: p.stats.sightings } : {}), ...(p.stats?.reconciledAt ? { reconciledAt: true } : {}) },
  followersCount: p.followersCount || 0, followingCount: p.followingCount || 0,
});

/** May `me` be shown this explorer in a search? `follows` says whether they follow them. */
export function suggestable(uid, profile, me, follows, now = Date.now()) {
  if (!profile || profile.isAnonymous) return false;
  const t = teenPolicy(profile, now);
  return !t.teen || uid === me || profile.guardian?.parentUid === me || (t.approved && follows === true);
}

export async function findExplorers(db, me, term) {
  const lower = term.toLowerCase();
  const starts = (field, v) => db.collection('users').orderBy(field).startAt(v).endAt(`${v}\uf8ff`).limit(MAX * 2).get();
  // Profiles from before usernameLower was kept are found by the name as written
  const snaps = await Promise.all([starts('usernameLower', lower), starts('username', term), ...(lower !== term ? [starts('username', lower)] : [])]);
  const found = new Map(snaps.flatMap(s => s.docs).map(d => [d.id, d.data()]));
  const ids = [...found.keys()];
  if (!ids.length) return [];
  const ages = await db.getAll(...ids.map(u => ageRef(db, u)));
  const people = ids.map((uid, i) => [uid, withAge(found.get(uid), ages[i].exists ? ages[i].data() : null)]);
  const teens = people.filter(([, p]) => teenPolicy(p).teen).map(([uid]) => uid);
  const follows = new Set(teens.length ? (await db.getAll(...teens.map(u => db.doc(`users/${me}/following/${u}`)))).filter(s => s.exists).map(s => s.id) : []);
  return people.filter(([uid, p]) => suggestable(uid, p, me, follows.has(uid))).slice(0, MAX).map(([uid, p]) => cardOf(uid, p));
}

export async function explorerNamed(db, name) {
  for (const [field, value] of [['usernameLower', name.toLowerCase()], ['username', name]]) {
    const s = await db.collection('users').where(field, '==', value).limit(1).get();
    if (!s.empty) return cardOf(s.docs[0].id, s.docs[0].data());
  }
  return null;
}

export function mountPeople(app, { verifyIdToken, bearer, log, db: getDb }) {
  const limiter = rateLimit({ windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false, message: { items: [], message: 'Please wait a moment and try again.' } });
  app.get('/api/explorers', limiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    let user;
    try { user = await verifyIdToken(String(bearer(req))); } catch { return res.status(401).json({ items: [], message: 'Please sign in again.' }); }
    const db = getDb();
    if (!db) return res.status(503).json({ items: [] });
    const clean = (v) => (typeof v === 'string' ? v.trim().replace(/^@/, '').slice(0, 40) : '');
    const name = clean(req.query.name);
    const q = clean(req.query.q);
    try {
      if (name) { const one = await explorerNamed(db, name); return res.json({ items: one ? [one] : [] }); }
      res.json({ items: q.length < 2 ? [] : await findExplorers(db, user.uid, q) });
    } catch (e) {
      log('warn', 'explorer search failed', { error: String(e.message).slice(0, 120) });
      res.status(503).json({ items: [] });
    }
  });
}
