// One username, one explorer: a name can only be changed to one the server reserved for its owner.
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import { readFileSync } from 'fs';
import { doc, setDoc, getDoc, updateDoc } from 'firebase/firestore';

const env = await initializeTestEnvironment({ projectId: 'demo-ng5', firestore: { rules: readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8'), host: '127.0.0.1', port: Number(process.env.FIRESTORE_PORT || 8080) } });
const member = (uid) => env.authenticatedContext(uid, { firebase: { sign_in_provider: 'password' } }).firestore();
await env.withSecurityRulesDisabled(async (ctx) => {
  const db = ctx.firestore();
  await setDoc(doc(db, 'users/ann'), { uid: 'ann', username: 'Ann Field', usernameLower: 'ann field' });
  await setDoc(doc(db, 'users/old'), { uid: 'old', username: 'Old Fern' });
  await setDoc(doc(db, 'usernames/new.fern'), { uid: 'ann' });
  await setDoc(doc(db, 'usernames/ben_walks'), { uid: 'ben' });
});
let pass = 0, fail = 0;
const t = async (name, p) => { try { await p; pass++; console.log('ok  ', name); } catch (e) { fail++; console.log('FAIL', name, e.message.slice(0, 200)); } };
const A = member('ann');
await t('cannot take a name reserved for someone else', assertFails(updateDoc(doc(A, 'users/ann'), { username: 'Ben_Walks', usernameLower: 'ben_walks' })));
await t('cannot take a name nobody reserved', assertFails(updateDoc(doc(A, 'users/ann'), { username: 'freebie', usernameLower: 'freebie' })));
await t('cannot show one name and search as another', assertFails(updateDoc(doc(A, 'users/ann'), { username: 'New.Fern', usernameLower: 'ben_walks' })));
await t('cannot change only the search key', assertFails(updateDoc(doc(A, 'users/ann'), { usernameLower: 'ben_walks' })));
await t('can take the name reserved for them', assertSucceeds(updateDoc(doc(A, 'users/ann'), { username: 'New.Fern', usernameLower: 'new.fern' })));
await t('can still edit a bio without touching the name', assertSucceeds(updateDoc(doc(A, 'users/ann'), { bio: 'Slow walks.' })));
await t('an older profile can add its missing search key', assertSucceeds(updateDoc(doc(member('old'), 'users/old'), { usernameLower: 'old fern' })));
await t('nobody writes reservations from the app', assertFails(setDoc(doc(A, 'usernames/x.y'), { uid: 'ann' })));
await t('nobody reads reservations from the app', assertFails(getDoc(doc(A, 'usernames/ben_walks'))));
console.log(`\n${pass} passed, ${fail} failed`);
await env.cleanup();
process.exit(fail ? 1 : 0);
