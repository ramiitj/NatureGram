// The monthly allowance: counts, rupees, talks, the words people read, and asking Gemini.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { initMonthly, monthOf, monthResetMs, resetWords, plainEmail, carryId, committed, reserve, settle, take, monthFor, beginTalk, endTalk, guestNetworkOk, keepForRejoin, sweepOldMonths, everyoneThisMonth, setCeiling } from '../monthly.js';
import { rupeesFor, estimateRupees, talkMeter } from '../aiCost.js';
import { ask, BACKUP_MODEL } from '../gemini.js';
import { limitsFor, budgetFor, viewOf, needsEmail, words } from '../allowance.js';
import { runTalk, sizeProblem } from '../liveTalk.js';
import { DEFAULT_SETTINGS as S, DEFAULT_FLAGS, retiredModel } from '../settings.js';

/** Just enough of Firestore: documents in a map, one transaction at a time. */
function fakeDb() {
  const docs = new Map(); let chain = Promise.resolve();
  const isInc = (v) => v && typeof v === 'object' && /Increment/.test(v.constructor?.name || '') ;
  const snap = (ref) => { const d = docs.get(ref.path); return { exists: !!d, ref, data: () => structuredClone(d), get: (k) => (d ? structuredClone(d[k]) : undefined) }; };
  const clean = (v, old = {}) => Object.fromEntries(Object.entries(v).filter(([k]) => !['updatedAt', 'expireAt'].includes(k)).map(([k, x]) => [k, isInc(x) ? (old[k] || 0) + x.operand : structuredClone(x)]));
  const write = { set: (r, v, o) => docs.set(r.path, { ...(o?.merge ? docs.get(r.path) : {}), ...clean(v, docs.get(r.path)) }), update: (r, v) => { if (!docs.has(r.path)) throw new Error('missing'); docs.set(r.path, { ...docs.get(r.path), ...clean(v, docs.get(r.path)) }); }, delete: (r) => docs.delete(r.path) };
  const doc = (path) => { const r = { path }; r.get = async () => snap(r); r.set = async (v, o) => write.set(r, v, o); return r; };
  const query = (name, tests = []) => ({
    where: (k, op, v) => query(name, [...tests, (d) => (op === '==' ? d[k] === v : d[k] < v)]), limit: () => query(name, tests),
    get: async () => { const list = [...docs].filter(([p, d]) => p.startsWith(`${name}/`) && tests.every(t => t(d))).map(([p]) => snap(doc(p))); return { docs: list, size: list.length, empty: !list.length }; },
  });
  return {
    docs, doc, collection: (n) => query(n),
    batch: () => { const ops = []; return { delete: (r) => ops.push(() => write.delete(r)), commit: async () => ops.forEach(f => f()) }; },
    runTransaction: (fn) => { const run = chain.then(async () => { const ops = []; const out = await fn({ get: async (r) => snap(r), set: (r, v, o) => ops.push(() => write.set(r, v, o)), update: (r, v) => ops.push(() => write.update(r, v)) }); ops.forEach(f => f()); return out; }); chain = run.catch(() => {}); return run; },
  };
}
const NOW = Date.UTC(2026, 11, 22, 6);
const asha = { uid: 'asha', email: 'asha@example.com', isAnonymous: false };
const L = limitsFor(asha, DEFAULT_FLAGS);
const B = budgetFor(S, L);
const fresh = (o) => { const db = fakeDb(); initMonthly(db, o); return db; };
const rec = (db, uid = 'asha') => db.docs.get(`ai_month/${uid}_2026-12`);

test('a month begins at midnight in India', () => {
  assert.equal(monthOf(Date.UTC(2026, 11, 31, 18, 29)), '2026-12');
  assert.equal(monthOf(Date.UTC(2026, 11, 31, 18, 30)), '2027-01');
  assert.equal(new Date(monthResetMs(NOW)).toISOString(), '2026-12-31T18:30:00.000Z');
  assert.equal(resetWords(NOW), '1 January');
});

test('two phones asking at once cannot both take the last naming', async () => {
  const db = fresh();
  const got = await Promise.all(Array.from({ length: 15 }, () => reserve(asha, { field: 'namings', limit: 12, inr: 1, budget: { stop: 42, low: 36 }, now: NOW })));
  assert.equal(got.filter(g => g.ok).length, 12);
  assert.ok(got.filter(g => !g.ok).every(g => g.reason === 'count'));
  assert.equal(rec(db).namings, 12);
});

test('a naming that comes to nothing goes back, but what Google charged stays', async () => {
  const db = fresh();
  const t = await reserve(asha, { field: 'namings', limit: 12, inr: 1.2, budget: B, now: NOW });
  await settle(asha, t, { inr: 0.8, refund: true });
  await settle(asha, t, { inr: 0.8, refund: true }); // settling twice changes nothing
  assert.deepEqual([rec(db).namings, rec(db).inr, Object.keys(rec(db).held).length], [0, 0.8, 0]);
});

test('no account passes the rupee stop, and talks still owed are kept back', async () => {
  const db = fresh();
  assert.equal(committed({}, B), 21);
  let n = 0; let low = 0;
  for (;;) {
    const t = await reserve(asha, { inr: 1.2, budget: B, now: NOW });
    if (!t.ok) { assert.equal(t.reason, 'spend'); break; }
    if (t.low) low++;
    await settle(asha, t, { inr: 1.2 }); n++;
  }
  assert.ok(rec(db).inr <= 21 && n === 17 && low > 0);
  for (let i = 0; i < 3; i++) {
    const k = await beginTalk(asha, { limit: 3, talkMs: 120_000, budget: B, now: NOW + i * 1e6 });
    assert.equal(k.ok, true, `talk ${i + 1}`);
    assert.ok(k.stopInr <= 10);
    await endTalk(asha, k, { ms: 120_000, spoke: true, inr: 7, now: NOW + i * 1e6 + 120_000 });
  }
  assert.ok(rec(db).inr <= 42);
});

test('a talk that overruns can never take an account past the stop', async () => {
  const db = fresh();
  db.docs.set('ai_month/asha_2026-12', { uid: 'asha', month: '2026-12', talks: 2, namings: 12, shares: 4, inr: 34.5, held: {} });
  const k = await beginTalk(asha, { limit: 3, talkMs: 120_000, budget: B, now: NOW });
  assert.ok(34.5 + k.stopInr <= 42);
});

test('a talk counts after 20 seconds with the guide, and a dropped one resumes', async () => {
  const db = fresh();
  const begin = (now) => beginTalk(asha, { limit: 3, talkMs: 120_000, budget: B, now });
  let k = await begin(NOW);
  assert.equal(rec(db).talks, 1);
  assert.deepEqual(await endTalk(asha, k, { ms: 8000, spoke: true, inr: 0.2, now: NOW + 8000 }), { counted: false });
  assert.equal(rec(db).talks, 0);
  k = await begin(NOW + 200_000);
  assert.equal((await endTalk(asha, k, { ms: 50_000, spoke: true, inr: 2, now: NOW + 250_000 })).counted, true);
  k = await begin(NOW + 270_000); // back within a minute: the same talk, with what was left
  assert.deepEqual([k.resumed, k.leftMs, rec(db).talks], [true, 70_000, 1]);
  await endTalk(asha, k, { ms: 70_000, spoke: true, inr: 3, now: NOW + 340_000 });
  assert.equal(rec(db).talks, 1);
  k = await begin(NOW + 350_000); // that talk is over: this is a new one
  assert.deepEqual([k.resumed, rec(db).talks], [false, 2]);
});

test('one talk at a time, even when two phones start together', async () => {
  const db = fresh();
  const two = await Promise.all([1, 2].map(() => beginTalk(asha, { limit: 3, talkMs: 120_000, budget: B, now: NOW })));
  assert.deepEqual(two.map(t => t.ok ? 'ok' : t.reason).sort(), ['ok', 'open']);
  assert.equal(rec(db).talks, 1);
  // A server that stopped halfway doesn't lock anyone out for longer than the talk itself
  assert.equal((await beginTalk(asha, { limit: 3, talkMs: 120_000, budget: B, now: NOW + 121_000 })).ok, true);
});

test('leaving and rejoining keeps the month\'s counts; another month starts clean', async () => {
  const db = fresh();
  await take(asha, 'shares', 4, 4, NOW);
  assert.equal((await take(asha, 'shares', 1, 4, NOW)).ok, false);
  assert.equal(plainEmail('A.sha+x@Gmail.com'), 'asha@gmail.com');
  assert.equal(carryId('a.sha@gmail.com'), carryId('Asha+new@googlemail.com'));
  assert.equal(await keepForRejoin(db, 'asha', asha.email, NOW), true);
  assert.ok(![...db.docs.keys()].some(k => k.startsWith('ai_carry') && k.includes('asha')));
  const back = { ...asha, uid: 'asha2' };
  assert.equal((await monthFor(back, NOW)).shares, 4);
  assert.equal((await monthFor(back, Date.UTC(2027, 0, 5))).shares, 0);
  assert.equal(await sweepOldMonths(Date.UTC(2027, 0, 5)), 1);
});

test('when the record cannot be read, AI pauses instead of running uncounted', async () => {
  initMonthly({ doc: (p) => ({ path: p }), runTransaction: async () => { throw new Error('down'); } });
  assert.equal((await reserve(asha, { field: 'namings', limit: 12, inr: 1, budget: B })).reason, 'store');
  assert.equal((await take(asha, 'shares', 1, 4)).unavailable, true);
  assert.equal(await monthFor(asha), null);
  assert.equal((await beginTalk(asha, { limit: 3, talkMs: 1, budget: B })).reason, 'store');
});

test('guests on one network share a loose limit, and everyone together has a ceiling', async () => {
  const alerts = []; fresh({ alert: (a) => alerts.push(a) });
  assert.equal(await guestNetworkOk('1.2.3.4', 2, NOW), true);
  assert.equal(await guestNetworkOk('1.2.3.4', 2, NOW), true);
  assert.equal(await guestNetworkOk('1.2.3.4', 2, NOW), false);
  assert.equal(await guestNetworkOk('5.6.7.8', 2, NOW), true);
  setCeiling(10);
  for (let i = 0; i < 9; i++) { const t = await reserve(asha, { inr: 1, budget: B }); await settle(asha, t, { inr: 1 }); }
  await new Promise(r => setTimeout(r, 20));
  assert.equal(await everyoneThisMonth(), 9);
  assert.equal(alerts.length, 1);
  setCeiling(0);
});

test('rupees follow Google\'s own token counts, thinking included', () => {
  const one = rupeesFor(S, 'gemini-helium', { promptTokenCount: 1_000_000, candidatesTokenCount: 0 });
  assert.equal(one, 1.5 * S.rates.inrPerUsd);
  assert.equal(rupeesFor(S, 'gemini-helium', { promptTokenCount: 0, candidatesTokenCount: 400_000, thoughtsTokenCount: 600_000 }), 7.5 * S.rates.inrPerUsd);
  assert.ok(estimateRupees(S, 'gemini-helium', { images: 1 }) < 1.5);
  assert.ok(estimateRupees(S, 'gemini-helium', { images: 1, detail: 'low' }) < estimateRupees(S, 'gemini-helium', { images: 1 }));
  const m = talkMeter(S, S.models.live);
  const u = (n) => ({ promptTokenCount: n, responseTokenCount: 0, promptTokensDetails: [{ modality: 'AUDIO', tokenCount: n }] });
  m.usage(u(1000)); m.usage(u(2000)); m.turnDone(); m.usage(u(3000));
  assert.ok(Math.abs(m.rupees() - rupeesFor(S, S.models.live, u(5000))) < 1e-9);
  assert.equal(talkMeter(S, S.models.live).final(60_000, 120_000, 7), 3.5); // nothing reported: by the clock
});

test('the allowance in words: numbers, dates, never rupees or tokens', () => {
  assert.deepEqual([L.talks, L.talkSeconds, L.namings, L.shares], [3, 120, 12, 4]);
  const g = limitsFor({ isAnonymous: true }, DEFAULT_FLAGS);
  assert.deepEqual([g.talks, g.namings, g.shares], [0, 3, 0]);
  assert.equal(words.talk(L, NOW), "You've had your 3 talks this month. They're back on 1 January. You can still look, capture and name.");
  assert.ok(/12 namings.*1 January/.test(words.naming(L, NOW)) && /free account/.test(words.naming(g, NOW)));
  for (const t of [words.talk(L), words.naming(L), words.naming(g), words.share(L), words.talkOver(1), words.talkOver(0)]) assert.ok(!/₹|rupee|token/i.test(t));
  assert.ok(Buffer.byteLength(words.talkOver(0, Date.UTC(2026, 7, 5))) <= 120);
  assert.equal(needsEmail({ email: 'a@b.c', emailVerified: false }), true);
  assert.equal(needsEmail({ email: null, isAnonymous: true }), false);
});

test('the numbers shown are ones that can really be used', () => {
  assert.deepEqual(viewOf({}, L, B).talks, { limit: 3, used: 0, left: 3 });
  assert.equal(viewOf({ namings: 3, talks: 1, inr: 9 }, L, B).namings.left, 9);
  const nearlySpent = viewOf({ namings: 3, talks: 3, inr: 40.5 }, L, B);
  assert.equal(nearlySpent.namings.left, 1); // the rupee stop is close: promise only what fits
  assert.equal(viewOf({ namings: 3, talks: 3, inr: 42 }, L, B).namings.left, 0);
});

const good = { candidates: [{ content: { parts: [{ text: '{"ok":true}' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 10, totalTokenCount: 160 } };
const asker = (replies) => { const sent = []; return { sent, post: async (_d, model, _m, body) => { sent.push({ model, gen: body.generationConfig }); const r = replies.shift(); if (r instanceof Error) throw r; return r; } }; };
const go = (d) => ask(d, S, { task: 'identify', body: { contents: [], generationConfig: { maxOutputTokens: 1200 } }, level: 'minimal', detail: 'low' });

test('asking Gemini: thinking level sent, optional settings dropped if refused, backup if gone', async () => {
  let d = asker([{ status: 200, json: good }]); let r = await go(d);
  assert.deepEqual([r.out, d.sent[0].gen.thinkingConfig, d.sent[0].gen.mediaResolution, d.sent[0].model], [{ ok: true }, { thinkingLevel: 'MINIMAL' }, 'MEDIA_RESOLUTION_LOW', 'gemini-helium']);
  assert.ok(r.inr > 0);
  d = asker([{ status: 400, json: { error: { message: 'thinking level not supported' } } }, { status: 200, json: good }]); r = await go(d);
  assert.deepEqual([r.out, d.sent[1].gen.thinkingConfig], [{ ok: true }, undefined]);
  d = asker([{ status: 404, json: {} }, { status: 200, json: good }]); r = await go(d);
  assert.deepEqual([r.model, d.sent[1].gen.thinkingConfig.thinkingLevel], [BACKUP_MODEL, 'LOW']);
  const cut = { ...good, candidates: [{ content: { parts: [{ text: '{"ok":' }] }, finishReason: 'MAX_TOKENS' }] };
  d = asker([{ status: 200, json: cut }, { status: 200, json: good }]); r = await go(d);
  assert.deepEqual([r.out, d.sent[1].gen.maxOutputTokens, r.usage.total], [{ ok: true }, 2400, 320]); // both are paid for
  d = asker([{ status: 402, json: { error: { message: 'credit' } } }]); r = await go(d);
  assert.deepEqual([r.status, d.sent.length], [402, 1]);
  d = asker([new Error('timeout'), new Error('timeout')]); r = await go(d);
  assert.deepEqual([r.status, r.out], [502, null]);
});

test('models that are closing or rising in price are never used', () => {
  for (const m of Object.values(S.models)) assert.equal(retiredModel(m), false, m);
  for (const m of ['gemini-3.5-flash', 'gemini-2.5-pro', 'models/gemini-3.1-flash-live-preview', 'gemini-4-argon']) assert.equal(retiredModel(m), true, m);
});

class Sock extends EventEmitter {
  constructor() { super(); this.readyState = 1; this.sent = []; }
  send(d) { this.sent.push(JSON.parse(d)); }
  close(code, reason) { if (this.readyState !== 1) return; this.readyState = 3; this.closed = [code, reason]; this.emit('close', code, Buffer.from(reason || '')); }
  terminate() { this.close(1006, ''); }
}
const talk = (o = {}) => {
  const client = new Sock(); const dialled = []; const ends = [];
  runTalk({ clientWs: client, settings: S, leftMs: 400, talkMs: 400, stopInr: 10, talkRupees: 7, idleMs: 5000, overWords: () => 'over', onEnd: (r) => ends.push(r),
    dial: () => { const s = new Sock(); dialled.push(s); setImmediate(() => s.emit('open')); return s; }, ...o });
  client.emit('message', JSON.stringify({ setup: { model: 'x' } }));
  return { client, dialled, ends };
};
const tick = (ms = 5) => new Promise(r => setTimeout(r, ms));
const say = (s, o) => s.emit('message', Buffer.from(JSON.stringify(o)), false);

test('a talk: starts when the guide answers, ends on time, once', async () => {
  const { client, dialled, ends } = talk();
  await tick(); assert.equal(dialled[0].sent[0].setup.model, S.models.live);
  say(dialled[0], { setupComplete: {} });
  say(dialled[0], { serverContent: { modelTurn: { parts: [{ inlineData: {} }] } } });
  say(dialled[0], { usageMetadata: { promptTokenCount: 1000, responseTokenCount: 100, totalTokenCount: 1100 } });
  await tick(450);
  assert.deepEqual(client.closed, [4408, 'over']);
  assert.equal(ends.length, 1);
  assert.ok(ends[0].spoke && ends[0].ms >= 390 && ends[0].inr > 0 && ends[0].inr < 7);
});

test('a talk: refused setups are retried more plainly, then on the backup, at no charge', async () => {
  const { client, dialled, ends } = talk();
  await tick(); dialled[0].close(1007, 'bad voice');
  await tick(); assert.equal(dialled[1].sent[0].setup.generationConfig.speechConfig, undefined);
  dialled[1].close(1008, 'model not found');
  await tick(); assert.equal(dialled[2].sent[0].setup.model, 'models/gemini-live-1');
  dialled[2].close(1011, 'no');
  await tick();
  assert.deepEqual([client.closed[0], ends.length, ends[0].ms, ends[0].inr], [1011, 1, 0, 0]);
});

test('a talk: closes at its rupee stop; oversized and odd messages are refused', async () => {
  const a = talk({ leftMs: 60_000, stopInr: 0.5 }); await tick();
  say(a.dialled[0], { usageMetadata: { promptTokenCount: 5_000_000, responseTokenCount: 0 } });
  assert.equal(a.client.closed[0], 4408);
  const b = talk({ leftMs: 60_000 }); await tick();
  b.client.emit('message', JSON.stringify({ setup: { model: 'again' } }));
  assert.equal(b.client.closed[0], 1008); assert.equal(b.ends[0].offTask, true);
  assert.equal(sizeProblem({ clientContent: { turns: [{ parts: [{ text: 'x'.repeat(5000) }] }] } }), true);
  assert.equal(sizeProblem({ realtimeInput: { text: 'hello' } }), false);
  a.dialled.concat(b.dialled).forEach(s => s.close(1000));
});

test('a talk: only so many pictures go through', async () => {
  const { client, dialled } = talk({ leftMs: 60_000 }); await tick();
  say(dialled[0], { setupComplete: {} });
  for (let i = 0; i < 10; i++) client.emit('message', JSON.stringify({ realtimeInput: { video: { mimeType: 'image/jpeg', data: 'AA' } } }));
  assert.equal(dialled[0].sent.filter(m => m.realtimeInput).length, 1);
  client.close(1000, '');
});
