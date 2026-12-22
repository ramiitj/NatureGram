import test from 'node:test';
import assert from 'node:assert/strict';
import { wordsEdited, plainWords, extraPhotosOf, picturesOf, cleanWords, editedWords, thumbnailOf } from '../publish.js';
import { nameProblem, claimUsername } from '../usernames.js';
import { groupOf } from '../seo.js';

test('tidying the guide\'s Markdown is not an edit; changing its words is', () => {
  const said = '**Greater coucal** (*Centropus sinensis*) walks the hedge.\n\n- It hunts `snails`.';
  assert.equal(wordsEdited(plainWords(said), said), false);
  assert.equal(wordsEdited('Greater coucal (Centropus sinensis) walks the hedge. It hunts snails.', said), false);
  assert.equal(wordsEdited('A crow walks the hedge.', said), true);
  assert.equal(wordsEdited('', said), false);
});

test('extra photos: a picture sighting lists its own first photo, a clip does not', () => {
  assert.deepEqual(extraPhotosOf({ mediaType: 'image', associatedImageUrls: ['a', 'b', 'c'] }), ['b', 'c']);
  assert.deepEqual(extraPhotosOf({ mediaType: 'video', associatedImageUrls: ['a', 'b'] }), ['a', 'b']);
  assert.deepEqual(extraPhotosOf({ mediaType: 'image' }), []);
  // Every picture people will see is checked, each once
  assert.deepEqual(picturesOf([{ mediaType: 'image', thumbSmallUrl: 's', imageUrl: 'm', associatedImageUrls: ['a', 'b'] }, { mediaType: 'image', imageUrl: 'n' }]), ['s', 'n', 'b']);
});

const post = () => ({
  title: 'Crow', labels: ['Crow', 'Corvus splendens', 'Neem'], communityVerified: true, idAgreeCount: 2, caption: 'hi',
  items: [{ labels: ['Crow', 'Corvus splendens', 'Neem'], aiProposedLabels: ['Crow'], nameSource: 'guide' }, { labels: ['Myna'] }],
});
test('a new name replaces the old Latin, keeps what else was seen, and drops others\' agreement', () => {
  const p = editedWords(post(), cleanWords({ name: ' Raven ' }));
  assert.deepEqual(p.items[0].labels, ['Raven', 'Neem']);
  assert.deepEqual(p.labels, ['Raven', 'Neem', 'Myna']);
  assert.equal(p.title, 'Raven');
  assert.equal(p.nameSource, 'explorer');
  assert.equal(p.communityVerified, false);
  assert.equal('caption' in p, false);
});
test('only the note, only the second capture, and clearing the note', () => {
  assert.deepEqual(editedWords(post(), cleanWords({ caption: '' })), { caption: null });
  const p = editedWords(post(), cleanWords({ item: 1, name: 'Bank myna', latin: 'Acridotheres ginginianus' }));
  assert.deepEqual(p.items[1].labels, ['Bank myna', 'Acridotheres ginginianus']);
  assert.equal('communityVerified' in p, false);
  assert.equal(p.items[0].labels[0], 'Crow');
});
test('older sightings without items, and an unnamed one', () => {
  assert.deepEqual(editedWords({ labels: [] }, cleanWords({ name: 'Newt' })).labels, ['Newt']);
  assert.equal(thumbnailOf('x', { labels: ['Newt'] }).labels[0], 'Newt');
});

test('usernames: shape and names kept for NatureGram', () => {
  assert.equal(nameProblem('fern.watcher_9'), null);
  for (const bad of ['ab', 'has space', 'x'.repeat(31), 'admin', 'NatureGram_Team', '']) assert.ok(nameProblem(bad), bad);
});

/** Just enough of Firestore for the username transaction. */
function fakeDb(seed) {
  const store = new Map(Object.entries(seed));
  const snap = (path) => ({ id: path.split('/').pop(), exists: store.has(path), data: () => store.get(path) });
  const doc = (path) => ({ path, get: async () => snap(path) });
  const db = {
    store, doc,
    collection: (c) => ({ where: (f, _op, v) => ({ limit: () => ({ get: async () => ({ docs: [...store.keys()].filter(k => k.startsWith(`${c}/`) && store.get(k)[f] === v).map(snap) }) }) }) }),
    runTransaction: (fn) => fn({
      get: (r) => r.get(), set: (r, d) => store.set(r.path, d), delete: (r) => store.delete(r.path),
      update: (r, d) => store.set(r.path, { ...store.get(r.path), ...d }),
    }),
  };
  return db;
}
test('one username, one explorer, whatever the capitals', async () => {
  const db = fakeDb({ 'users/a': { username: 'Fern', usernameLower: 'fern' }, 'users/b': { username: 'moss', usernameLower: 'moss' }, 'users/old': { username: 'Lichen' } });
  assert.deepEqual(await claimUsername(db, 'b', 'FERN'), { ok: false, code: 'taken' });
  assert.deepEqual(await claimUsername(db, 'b', 'Lichen'), { ok: false, code: 'taken' });
  assert.equal((await claimUsername(db, 'a', 'FERN')).ok, true); // their own, new capitals
  assert.equal((await claimUsername(db, 'a', 'bracken')).ok, true);
  assert.equal(db.store.has('usernames/fern'), false); // the old name is free again
  assert.equal((await claimUsername(db, 'b', 'fern')).ok, true);
  assert.equal(db.store.get('users/b').username, 'fern');
});

test('sightings named only in Latin join the right kind of life', () => {
  const want = {
    'Gazella bennettii': 'Mammals', 'Physeter macrocephalus': 'Mammals', 'Pardirallus nigricans': 'Birds', 'Ammoperdix heyi': 'Birds',
    'Bostrychia hagedash': 'Birds', 'Vanellus indicus': 'Birds', 'Calotes versicolor': 'Reptiles & amphibians', 'Danaus chrysippus': 'Insects',
    'Azadirachta indica': 'Plants', 'Amanita muscaria': 'Fungi', 'Channa striata': 'Water life', Fabaceae: 'Plants', Perciformes: 'Other life',
  };
  for (const [name, g] of Object.entries(want)) assert.equal(groupOf({ labels: [name] }), g, name);
});
