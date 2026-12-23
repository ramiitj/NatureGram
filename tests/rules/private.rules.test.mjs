// Details others mustn't read: age records, lists of explorers and clips; and counts that only move with their note.
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import { readFileSync } from 'fs';
import { doc, setDoc, getDoc, getDocs, updateDoc, deleteDoc, writeBatch, collection, query, where, limit, serverTimestamp, Timestamp } from 'firebase/firestore';

const env = await initializeTestEnvironment({ projectId: 'demo-ng6', firestore: { rules: readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8'), host: '127.0.0.1', port: Number(process.env.FIRESTORE_PORT || 8080) } });
const member = (uid) => env.authenticatedContext(uid, { firebase: { sign_in_provider: 'password' } }).firestore();
const guest = env.authenticatedContext('guest', { firebase: { sign_in_provider: 'anonymous' } }).firestore();
const nobody = env.unauthenticatedContext().firestore();
const FUTURE = Timestamp.fromMillis(Date.now() + 365 * 86_400_000);
const PAST = Timestamp.fromMillis(Date.now() - 86_400_000);

await env.withSecurityRulesDisabled(async (ctx) => {
  const db = ctx.firestore();
  for (const u of ['parent', 'other', 'tw', 'ty', 'told', 'tlie', 'legacy', 'n2']) await setDoc(doc(db, `users/${u}`), { uid: u, username: u });
  await setDoc(doc(db, 'age_records/parent'), { guardianOf: ['ty'] });
  await setDoc(doc(db, 'age_records/tw'), { ageBand: 'teen', adultFrom: FUTURE, guardian: { status: 'pending' } });
  await setDoc(doc(db, 'age_records/ty'), { ageBand: 'teen', adultFrom: FUTURE, guardian: { status: 'approved', parentUid: 'parent' } });
  await setDoc(doc(db, 'age_records/told'), { ageBand: 'teen', adultFrom: PAST, guardian: { status: 'pending' } });
  // The private record decides, whatever the profile says
  await setDoc(doc(db, 'users/tlie'), { uid: 'tlie', username: 'tlie', ageBand: 'adult' });
  await setDoc(doc(db, 'age_records/tlie'), { ageBand: 'teen', adultFrom: FUTURE });
  await setDoc(doc(db, 'users/legacy'), { uid: 'legacy', username: 'legacy', ageBand: 'teen', adultFrom: FUTURE });
  await setDoc(doc(db, 'guardian_consents/known'), { teenUid: 'known', status: 'pending' });
  for (const [x, y] of [['other', 'ty'], ['ty', 'other'], ['other', 'tw'], ['tw', 'other']]) await setDoc(doc(db, `users/${x}/following/${y}`), { at: 1 });
  for (const p of ['ecosystem_feed/p1', 'feed_thumbnails/p1']) await setDoc(doc(db, p), { userId: 'other', isPublic: true, caption: 'x', commentCount: 1, likes: [], likeCount: 0, showLocation: false, locationArea: '' });
  await setDoc(doc(db, 'ecosystem_feed/p1/comments/old'), { userId: 'parent', text: 'first' });
  await setDoc(doc(db, 'ecosystem_feed/typ'), { userId: 'ty', isPublic: true, caption: 'x', likes: [], likeCount: 0, commentCount: 0, showLocation: false, locationArea: '' });
  // Every lookup a letter can need, at once: switches present, a teen, and someone with no band anywhere
  await setDoc(doc(db, 'app_config/flags'), { lettersEnabled: true });
  await setDoc(doc(db, 'media_variants/videos|other|a.webm'), { mp4Url: 'x' });
});

const results = [];
const t = async (name, p) => { try { await p; results.push(['PASS', name]); } catch (e) { results.push(['FAIL', name, String(e.message).slice(0, 160)]); } };
const rec = (d, uid) => doc(d, `age_records/${uid}`);

// Who can read an age record
await t('a teen reads their own', assertSucceeds(getDoc(rec(member('ty'), 'ty'))));
await t('their parent reads it', assertSucceeds(getDoc(rec(member('parent'), 'ty'))));
await t('X another explorer', assertFails(getDoc(rec(member('other'), 'ty'))));
await t('X a guest', assertFails(getDoc(rec(guest, 'ty'))));
await t('X signed out', assertFails(getDoc(rec(nobody, 'ty'))));
await t('X a parent reads another teen\'s', assertFails(getDoc(rec(member('parent'), 'tw'))));
await t('X listing them', assertFails(getDocs(query(collection(member('other'), 'age_records'), where('ageBand', '==', 'teen')))));
await t('own record that does not exist yet', assertSucceeds(getDoc(rec(member('n0'), 'n0'))));

// Setting the band, once
await t('teen signs up', assertSucceeds(setDoc(rec(member('n1'), 'n1'), { ageBand: 'teen', adultFrom: FUTURE }, { merge: true })));
await t('adult signs up', assertSucceeds(setDoc(rec(member('n2'), 'n2'), { ageBand: 'adult' }, { merge: true })));
await t('a parent without a band sets theirs', assertSucceeds(setDoc(rec(member('parent'), 'parent'), { ageBand: 'adult' }, { merge: true })));
await t('X teen without adultFrom', assertFails(setDoc(rec(member('n3'), 'n3'), { ageBand: 'teen' })));
await t('X no band', assertFails(setDoc(rec(member('n3'), 'n3'), { adultFrom: FUTURE })));
await t('X with consent already in it', assertFails(setDoc(rec(member('n3'), 'n3'), { ageBand: 'teen', adultFrom: FUTURE, guardian: { status: 'approved' } })));
await t('X for someone else', assertFails(setDoc(rec(member('n3'), 'n4'), { ageBand: 'adult' })));
await t('X teen turns adult', assertFails(setDoc(rec(member('tw'), 'tw'), { ageBand: 'adult' })));
await t('X teen moves adultFrom', assertFails(updateDoc(rec(member('tw'), 'tw'), { adultFrom: PAST })));
await t('X teen approves themselves', assertFails(updateDoc(rec(member('tw'), 'tw'), { 'guardian.status': 'approved' })));
await t('X teen deletes the record', assertFails(deleteDoc(rec(member('tw'), 'tw'))));
await t('X known teen signs up again as adult', assertFails(setDoc(rec(member('known'), 'known'), { ageBand: 'adult' })));
await t('X a teen not moved yet writes an adult record', assertFails(setDoc(rec(member('legacy'), 'legacy'), { ageBand: 'adult' })));

// Teen mode follows the private record
const convo = (a, b) => ({ participants: [a, b].sort(), participantInfo: {}, lastMessage: null, updatedAt: serverTimestamp() });
const letter = (from, a, b) => setDoc(doc(member(from), `conversations/${[a, b].sort().join('_')}`), convo(a, b));
await t('X waiting teen writes a letter', assertFails(letter('tw', 'tw', 'other')));
await t('X someone writes to a waiting teen', assertFails(letter('other', 'tw', 'other')));
await t('approved teen writes to a mutual follow', assertSucceeds(letter('ty', 'ty', 'other')));
await t('X stranger writes to an approved teen', assertFails(letter('n2', 'ty', 'n2')));
const line = (from, cid, id) => setDoc(doc(member(from), `conversations/${cid}/messages/${id}`), { senderId: from, text: 'hi', createdAt: serverTimestamp() });
await env.withSecurityRulesDisabled(async (ctx) => {
  await setDoc(doc(ctx.firestore(), 'conversations/other_tw'), { participants: ['other', 'tw'] });
  await setDoc(doc(ctx.firestore(), 'conversations/n2_ty'), { participants: ['n2', 'ty'] });
});
await t('and then a line in it', assertSucceeds(line('ty', 'other_ty', 'm1')));
await t('the mutual follow answers', assertSucceeds(line('other', 'other_ty', 'm2')));
await t('X a line to a waiting teen', assertFails(line('other', 'other_tw', 'm1')));
await t('X a line from a waiting teen', assertFails(line('tw', 'other_tw', 'm2')));
await t('X a stranger\'s line to a teen', assertFails(line('n2', 'n2_ty', 'm1')));
await t('grown up since: writes like any adult', assertSucceeds(letter('told', 'told', 'n2')));
await t('X profile says adult, record says teen', assertFails(letter('tlie', 'tlie', 'n2')));
await t('X teen shows where', assertFails(updateDoc(doc(member('ty'), 'ecosystem_feed/typ'), { showLocation: true, locationArea: 'Jodhpur' })));
await t('X teen switches quiet hours off', assertFails(updateDoc(doc(member('ty'), 'users/ty'), { notifyPrefs: { quietHours: false } })));
await t('adult switches quiet hours off', assertSucceeds(updateDoc(doc(member('other'), 'users/other'), { notifyPrefs: { quietHours: false } })));

// No collecting explorers or clips
await t('a profile can be opened', assertSucceeds(getDoc(doc(guest, 'users/other'))));
await t('X profiles can\'t be listed', assertFails(getDocs(query(collection(member('other'), 'users'), limit(5)))));
await t('X nor by a guest', assertFails(getDocs(query(collection(guest, 'users'), limit(5)))));
await t('a clip can be looked up', assertSucceeds(getDoc(doc(nobody, 'media_variants/videos|other|a.webm'))));
await t('X clips can\'t be listed', assertFails(getDocs(query(collection(nobody, 'media_variants'), limit(5)))));
await t('the rules say they are live', assertSucceeds(getDoc(doc(nobody, 'rules_check/private-ages'))));

// Field-note counts
const step = (d, id, n, note, on = ['ecosystem_feed/p1', 'feed_thumbnails/p1']) => { const b = writeBatch(d); note?.(b); on.forEach(p => b.update(doc(d, p), { commentCount: n, lastCommentId: id })); return b.commit(); };
const at = (d, id) => doc(d, `ecosystem_feed/p1/comments/${id}`);
const mine = member('n2');
await t('a note and its count together', assertSucceeds(step(mine, 'c1', 2, b => b.set(at(mine, 'c1'), { userId: 'n2', userName: 'n2', text: 'lovely' }))));
await t('X count without a note', assertFails(step(mine, 'c2', 3)));
await t('X count for a note already counted', assertFails(step(mine, 'c1', 3)));
await t('X two at once', assertFails(step(mine, 'c3', 4, b => b.set(at(mine, 'c3'), { userId: 'n2', userName: 'n2', text: 'more' }))));
await t('X the old way, on its own', assertFails(updateDoc(doc(mine, 'ecosystem_feed/p1'), { commentCount: 3 })));
await t('X lowered without removing a note', assertFails(step(mine, 'c1', 1)));
await t('X guest', assertFails(step(guest, 'g1', 3, b => b.set(at(guest, 'g1'), { userId: 'guest', userName: 'g', text: 'x' }))));
await t('X removing someone else\'s note', assertFails(step(mine, 'old', 1, b => b.delete(at(mine, 'old')))));
await t('a note removed with its count', assertSucceeds(step(mine, 'c1', 1, b => b.delete(at(mine, 'c1')))));

for (const r of results) console.log(r.join(' | '));
const failed = results.filter(r => r[0] === 'FAIL').length;
console.log(`${results.length - failed}/${results.length} passed`);
await env.cleanup();
process.exit(failed ? 1 : 0);
