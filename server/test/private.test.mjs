// Run: node --test server/test
import test from 'node:test';
import assert from 'node:assert/strict';
import { withAge, readProfile } from '../ageRecord.js';
import { suggestable, cardOf } from '../people.js';
import { teenPolicy } from '../guardian.js';
import { withAge as pushWithAge } from '../../functions/notifyPolicy.js';
import { exactPlaces, withoutExact, keepExact } from '../publish.js';

const later = { toMillis: () => Date.now() + 1e10 };
const teen = { ageBand: 'teen', adultFrom: later };

test('the private age record wins over what a profile still says', () => {
  assert.equal(teenPolicy(withAge({ username: 'a', ageBand: 'adult' }, teen)).teen, true);
  assert.equal(teenPolicy(withAge({ username: 'a', ...teen, guardian: { status: 'approved' } }, { ageBand: 'teen', adultFrom: later })).approved, false);
  // Not moved yet: the profile counts; a parent's record without a band doesn't hide it
  assert.equal(teenPolicy(withAge({ ...teen }, null)).teen, true);
  assert.equal(teenPolicy(withAge({ ...teen }, { guardianOf: ['x'] })).teen, true);
  assert.deepEqual(withAge({ guardianOf: ['x'] }, { guardianOf: ['x', 'y'] }).guardianOf, ['x', 'y']);
  assert.equal(withAge(null, null), null);
});

test('an age record that can\'t be read stops the request; it never means adult', async () => {
  const db = { doc: (p) => ({ get: async () => { if (p.startsWith('age_records')) throw new Error('down'); return { exists: true, data: () => ({ username: 'a' }) }; } }) };
  await assert.rejects(readProfile(db, 'a'));
});

test('teens are suggested only to themselves, their parent and people who follow them', () => {
  const ok = { username: 'tia', ...teen, guardian: { status: 'approved', parentUid: 'mum' } };
  assert.equal(suggestable('t', ok, 'stranger', false), false);
  assert.equal(suggestable('t', ok, 'friend', true), true);
  assert.equal(suggestable('t', ok, 'mum', false), true);
  assert.equal(suggestable('t', ok, 't', false), true);
  assert.equal(suggestable('t', { ...ok, guardian: { status: 'pending' } }, 'friend', true), false);
  assert.equal(suggestable('a', { username: 'ann' }, 'stranger', false), true);
  assert.equal(suggestable('g', { username: 'Explorer-1234', isAnonymous: true }, 'stranger', false), false);
});

test('a search result carries nothing private', () => {
  const card = cardOf('t', { username: 'tia', ...teen, guardian: { status: 'approved' }, guardianOf: ['x'], notifyPrefs: {}, email: 'x@y.z' });
  assert.deepEqual(Object.keys(card).sort(), ['avatarUrl', 'bio', 'followersCount', 'followingCount', 'stats', 'uid', 'username']);
});

test('exact coordinates: found on the sighting and its items, taken off, private notes kept', () => {
  const at = { lat: 1.5, lng: 2.5 }, other = { lat: 9, lng: 9 };
  assert.equal(exactPlaces({ caption: 'x', items: [{ a: 1 }] }), null);
  assert.deepEqual(exactPlaces({ rawLocation: at }), [at]);
  assert.deepEqual(exactPlaces({ rawLocation: at, items: [{ a: 1 }, { rawLocation: other }] }), [at, other]);
  assert.deepEqual(withoutExact([{ a: 1, rawLocation: at }, null]), [{ a: 1 }, null]);
  assert.deepEqual(keepExact([other, null], [at, at]), [other, at]);
  assert.deepEqual(keepExact(undefined, [at, null]), [at, null]);
});

test('push notifications read the age record the same way as the server', () => {
  const cases = [[{ username: 'a', ageBand: 'adult' }, teen], [{ ...teen }, null], [{ ...teen }, { guardianOf: ['x'] }], [{ username: 'a' }, null]];
  for (const [p, r] of cases) {
    const [a, b] = [pushWithAge(p, r), withAge(p, r)];
    assert.equal(a.ageBand, b.ageBand); assert.equal(a.adultFrom, b.adultFrom); assert.deepEqual(a.guardian, b.guardian);
  }
});
