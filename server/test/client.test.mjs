import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { build } from 'esbuild';

const load = async (entry) => {
  const out = await build({ entryPoints: [new URL(`../../services/${entry}`, import.meta.url).pathname], bundle: true, write: false, format: 'esm', platform: 'node' });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
};
const { closeness, editDistance } = await load('fuzzy.ts');
const { groupOf, namesOf } = await load('lifeList.ts');
const { slidesOf } = await load('slides.ts');

test('close spellings are found, different animals are not', () => {
  assert.equal(editDistance('cocal', 'coucal'), 1);
  assert.equal(editDistance('pecaock', 'peacock'), 1); // two letters swapped
  assert.notEqual(closeness(['cocal'], ['Greater coucal']), null);
  assert.notEqual(closeness(['kingfsher'], ['White-throated kingfisher']), null);
  assert.equal(closeness(['cocal'], ['House sparrow', 'Jaipur']), null);
  assert.equal(closeness(['owl'], ['Cow']), null); // short words must match as typed
  assert.equal(closeness(['grater', 'sparrow'], ['Greater coucal']), null); // every word counts
});

test('a sighting\'s own name decides its kind of life, before its tags', () => {
  assert.equal(groupOf({ labels: ['Neem tree'], tags: ['#birds'] }), 'Plants');
  assert.equal(groupOf({ labels: ['Chinkara', 'Gazella bennettii'], tags: ['#birds'] }), 'Mammals');
  assert.equal(groupOf({ labels: ['Something'], tags: ['#birds'] }), 'Birds');
  assert.equal(groupOf({ labels: ['Vanellus indicus'] }), 'Birds');
});

test('the app and the server keep the same Latin names', () => {
  const list = (f) => /const LATIN[^=]*= (\[[\s\S]*?\n\]);/.exec(fs.readFileSync(new URL(f, import.meta.url), 'utf8'))[1];
  assert.equal(list('../../services/lifeList.ts'), list('../seo.js'));
});

test('extra photos are shown once, and older unchecked ones only to their author', () => {
  const item = { mediaType: 'image', imageUrl: 'm', associatedImageUrls: ['main', 'x', 'y'] };
  const post = { id: 'p', userId: 'ann', items: [item, { mediaType: 'audio', associatedImageUrls: ['z'] }] };
  assert.equal(slidesOf(post, 'ben').length, 2);
  assert.deepEqual(slidesOf(post, 'ann').map(s => s.photo), [undefined, 'x', 'y', undefined, 'z']);
  assert.deepEqual(slidesOf({ ...post, extrasShown: true }, null).map(s => s.index), [0, 0, 0, 1, 1]);
  assert.deepEqual(slidesOf(null), []);
});

test('an English name shaped like a Latin one keeps its scientific name beside it', () => {
  assert.deepEqual(namesOf({ labels: ['Brahminy starling', 'Sturnia pagodarum'] }), { common: 'Brahminy starling', latin: 'Sturnia pagodarum' });
  assert.equal(namesOf({ labels: ['Vanellus indicus', 'Sturnia pagodarum'] }).latin, undefined); // two species, not one
  assert.deepEqual(namesOf({ labels: ['Indian Peafowl', 'Pavo cristatus'] }), { common: 'Indian Peafowl', latin: 'Pavo cristatus' });
});
