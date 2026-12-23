#!/usr/bin/env node
/**
 * Moves details that shouldn't be readable by others into private records. Nothing is deleted:
 * each detail is written to its new, private place and taken off the old one in the same step.
 *
 *   node scripts/move-private-details.mjs           (shows what would move; changes nothing)
 *   node scripts/move-private-details.mjs --apply
 *
 *  1. Exact coordinates written on older sightings -> users/{uid}/private/obs_{sighting}
 *  2. Age band and parent's consent on profiles     -> age_records/{uid}
 *     (only once the new database rules are live, since the old ones look for them on the profile)
 *
 * Prints counts only, never the details. Safe to run again. Needs server credentials for the Firebase
 * project (in Cloud Shell the signed-in account is used), or FIREBASE_SERVICE_ACCOUNT as JSON.
 */
import fs from 'node:fs';
import admin from 'firebase-admin';
import { getFirestore, FieldPath, FieldValue } from 'firebase-admin/firestore';
import { AGE_FIELDS, ageRef } from '../server/ageRecord.js';
import { exactPlaces, withoutExact, keepExact } from '../server/publish.js';

const apply = process.argv.includes('--apply');
const projectId = process.env.FIREBASE_PROJECT || 'biostream-6490a';
const sa = process.env.FIREBASE_SERVICE_ACCOUNT ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT) : null;
admin.initializeApp(sa ? { credential: admin.credential.cert(sa), projectId } : { projectId });
const db = getFirestore();

async function each(name, fn) {
  let last = null;
  for (;;) {
    let q = db.collection(name).orderBy(FieldPath.documentId()).limit(300);
    if (last) q = q.startAfter(last);
    const snap = await q.get();
    for (const d of snap.docs) await fn(d);
    if (snap.size < 300) return;
    last = snap.docs[snap.size - 1].id;
  }
}
/** The new rules answer "not found" here; the old ones refuse. */
async function newRulesLive() {
  const emulator = process.env.FIRESTORE_EMULATOR_HOST;
  const key = JSON.parse(fs.readFileSync(new URL('../firebase-applet-config.json', import.meta.url), 'utf8')).apiKey;
  const res = await fetch(`${emulator ? `http://${emulator}` : 'https://firestore.googleapis.com'}/v1/projects/${projectId}/databases/(default)/documents/rules_check/private-ages?key=${key}`);
  return res.status === 404;
}

// ---------------------------------------------------------------- 1. exact coordinates
const places = { sightings: 0, public: 0, moved: 0, skipped: 0 };
await each('ecosystem_feed', async (d) => {
  if (!exactPlaces(d.data())) return;
  places.sightings++;
  if (d.data().isPublic === true && exactPlaces(d.data()).some(Boolean)) places.public++;
  const uid = d.data().userId;
  if (typeof uid !== 'string' || !uid || uid.includes('/')) { places.skipped++; return; }
  if (!apply) return;
  await db.runTransaction(async (tx) => {
    const obs = db.doc(`users/${uid}/private/obs_${d.id}`);
    const [now, kept] = await Promise.all([tx.get(d.ref), tx.get(obs)]);
    const at = now.exists ? exactPlaces(now.data()) : null;
    if (!at) return;
    const had = kept.data()?.rawLocations;
    const differs = at.some((p, i) => p && had?.[i] && (p.lat !== had[i].lat || p.lng !== had[i].lng));
    // Private notes that say something else are kept as they are, with these beside them
    if (at.some(Boolean)) tx.set(obs, { postId: d.id, rawLocations: keepExact(had, at), ...(differs ? { fromSighting: at } : {}), movedAt: FieldValue.serverTimestamp() }, { merge: true });
    tx.update(d.ref, { rawLocation: FieldValue.delete(), ...(Array.isArray(now.data().items) ? { items: withoutExact(now.data().items) } : {}) });
  });
  places.moved++;
});
console.log(`Sightings with a coordinates field: ${places.sightings} (${places.public} public ones hold real coordinates)`);
if (places.skipped) console.log(`  left alone, no explorer on them: ${places.skipped}`);
if (apply) console.log(`  moved to private notes: ${places.moved}`);

// ---------------------------------------------------------------- 2. age and consent
const ages = { profiles: 0, teens: 0, moved: 0 };
const live = await newRulesLive().catch(() => false);
const carries = (p) => AGE_FIELDS.some(k => k in p);
await each('users', async (d) => {
  if (!carries(d.data())) return;
  ages.profiles++;
  if (d.data().ageBand === 'teen') ages.teens++;
  if (!apply || !live) return;
  await db.runTransaction(async (tx) => {
    const [now, rec] = await Promise.all([tx.get(d.ref), tx.get(ageRef(db, d.id))]);
    if (!now.exists || !carries(now.data())) return;
    const p = now.data();
    const r = rec.data() || {};
    const out = {};
    // The private record's band wins; a parent's answer written to the profile meanwhile is the newer one
    if (!r.ageBand) for (const k of ['ageBand', 'adultFrom', 'graduatedAt']) if (p[k] !== undefined) out[k] = p[k];
    if (p.guardian !== undefined) out.guardian = p.guardian;
    if (Array.isArray(p.guardianOf)) out.guardianOf = [...new Set([...(r.guardianOf || []), ...p.guardianOf])];
    if (Object.keys(out).length) tx.set(ageRef(db, d.id), out, { merge: true });
    tx.update(d.ref, Object.fromEntries(AGE_FIELDS.filter(k => k in p).map(k => [k, FieldValue.delete()])));
  });
  ages.moved++;
});
console.log(`Profiles carrying age or consent details: ${ages.profiles} (${ages.teens} teen)`);
if (apply && live) console.log(`  moved to private records: ${ages.moved}`);
if (!live) console.log('  The new database rules are not live yet, so these stay where they are. Deploy the rules, then run this again.');
if (!apply) console.log('\nNothing was changed. Add --apply to move them.');
process.exit(apply && !live ? 1 : 0);
