/**
 * An explorer's age band and their parent's consent: private, in age_records/{uid}.
 *
 *   ageBand 'teen' | 'adult', adultFrom (teens), guardian (written by the server only), guardianOf (parents)
 *
 * They used to sit on users/{uid}, which every signed-in explorer can read. Until
 * scripts/move-private-details.mjs has moved an account's details they are still found there, so
 * every reader goes through here: the private record wins, then the profile. firestore.rules
 * (ageOf) follows the same order.
 */
import { FieldValue } from 'firebase-admin/firestore';

/** What moves off the public profile */
export const AGE_FIELDS = ['ageBand', 'adultFrom', 'guardian', 'guardianOf', 'graduatedAt'];
export const ageRef = (db, uid) => db.doc(`age_records/${uid}`);

/** The profile as the server sees it: the private record's details over whatever the profile still carries. */
export function withAge(profile, record) {
  if (!profile && !record) return null;
  const out = { ...(profile || {}) };
  if (record?.ageBand) {
    for (const k of ['ageBand', 'adultFrom', 'guardian']) {
      delete out[k];
      if (record[k] !== undefined) out[k] = record[k];
    }
  }
  const children = [...new Set([...(Array.isArray(out.guardianOf) ? out.guardianOf : []), ...(Array.isArray(record?.guardianOf) ? record.guardianOf : [])])];
  if (children.length) out.guardianOf = children; else delete out.guardianOf;
  return out;
}

/** Profile and age together. Throws when either can't be read: a teen must never pass for an adult by accident. */
export async function readProfile(db, uid) {
  const [p, a] = await Promise.all([db.doc(`users/${uid}`).get(), ageRef(db, uid).get()]);
  return p.exists ? withAge(p.data(), a.exists ? a.data() : null) : (a.exists && a.data().ageBand ? withAge(null, a.data()) : null);
}

/** Where this explorer's band lives now, and so where consent is written. */
export async function ageHome(db, uid) {
  const a = await ageRef(db, uid).get();
  return a.exists && a.data().ageBand ? ageRef(db, uid) : db.doc(`users/${uid}`);
}

/** Take a teen off their parent's list, in both places. */
export async function dropChild(db, batch, parentUid, teenUid) {
  const [p, a] = await Promise.all([db.doc(`users/${parentUid}`).get(), ageRef(db, parentUid).get()]);
  for (const s of [p, a]) if (s.exists && Array.isArray(s.data().guardianOf)) batch.update(s.ref, { guardianOf: FieldValue.arrayRemove(teenUid) });
}
