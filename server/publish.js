/**
 * Publishing goes through the server, so every sighting gets the same checks with no exceptions:
 *
 *  1. Signed-in member (not a guest), not suspended, network not blocked, uploads switched on.
 *  2. Media must already be in the explorer's own storage folders (no outside links).
 *  3. Captions, titles, notes and tags carry no links, contact details or promotions.
 *  4. Each photo (or video poster) is checked for people, faces, number plates and screens,
 *     and for whether a plant, animal, fungus or natural sound is the subject. A held capture
 *     comes back with words that say how to fix it. The explorer can instead ask for a review:
 *     the sighting is saved to their journal and the admin decides.
 *  5. The guide's words on a post are only the words the guide actually returned
 *     (looked up by ngResultId), never text sent from the phone.
 *  6. The daily allowance (same for everyone, set by the admin) is charged last: sharing to the feed
 *     uses postsPerDay; an "Only me" save uses the separate, generous privateSavesPerDay cap and is
 *     charged to postsPerDay only if it is shared later (/api/posts/:id/visibility).
 *
 * Writes use the Admin SDK; the database rules stop clients creating posts directly.
 */
import https from 'https';
import crypto from 'crypto';
import express from 'express';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { getFlags, getSettings } from './settings.js';
import { charge, usageFor, logAi, addGlobalTokens } from './ledger.js';
import { reserve, settle, take, monthFor, resetWords } from './monthly.js';
import { limitsFor, budgetFor, words as allowanceWords } from './allowance.js';
import { ask } from './gemini.js';
import { estimateRupees } from './aiCost.js';
import { moderationBody, policyText, findPolicyBreach, safetyRefusal } from './aiGovernance.js';
import { textFlags } from './moderationText.js';
import { searchTokensFor } from './searchTokens.js';
import { appCheckMiddleware } from './appCheck.js';
import { teenPolicy, profileWithBand } from './guardian.js';
import { queueIndexNow } from './indexNow.js';
import { previewFields, serverPreview, hasSharp } from './media.js';
import { recomputeUserStats } from './userStats.js';

// When the image check cannot run (model error, timeout), publish normally and queue the sighting
// for an after-the-fact look instead of holding it. MODERATION_FAIL_OPEN=false restores holding.
export const MODERATION_FAIL_OPEN = process.env.MODERATION_FAIL_OPEN !== 'false';
// Privacy problems the explorer can fix (crop or retake) vs safety problems the admin decides
export const PRIVACY_REASONS = ['faces', 'people', 'plates', 'screen', 'notNature'];
export const SAFETY_REASONS = ['unsafe', 'words', 'spam'];

const MAX_ITEMS = 10;
/** Pictures looked at per sighting: every main picture, then the extra photos kept with it */
const MODERATE_PICTURES = 16;
const SPAM = /https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|xyz|io|in|co|me|link|site|shop)\b|@[a-z0-9-]+\.[a-z]{2,}|(?:\+?\d[\s-]?){10,}|\b(whatsapp|telegram|dm me|follow me|promo|discount|coupon|giveaway|buy now|free followers)\b/i;

const str = (v, max) => (typeof v === 'string' ? v.replace(/\u0000/g, '').trim().slice(0, max) : '');
const strList = (v, n, max) => (Array.isArray(v) ? v.map(x => str(x, max)).filter(Boolean).slice(0, n) : []);
const numOr = (v, d = null) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

/** The storage path behind a Firebase download URL, or null if it isn't one. */
export function storagePathOf(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'https:') return null;
    if (u.hostname === 'firebasestorage.googleapis.com') {
      const m = /^\/v0\/b\/[^/]+\/o\/(.+)$/.exec(u.pathname);
      return m ? decodeURIComponent(m[1]) : null;
    }
    if (u.hostname === 'storage.googleapis.com') {
      const m = /^\/[^/]+\/(.+)$/.exec(u.pathname);
      return m ? decodeURIComponent(m[1]) : null;
    }
  } catch { /* not a URL */ }
  return null;
}

/**
 * Storage paths of a post's clips and recordings (post and items). The poster function finds the
 * posts that use a clip by this list (array-contains), so it is written on every new post.
 */
export function mediaPathsOf(post) {
  const p = post && typeof post === 'object' ? post : {};
  const out = new Set();
  for (const i of [p, ...(Array.isArray(p.items) ? p.items : [])]) {
    for (const u of [i?.videoUrl, i?.audioUrl]) {
      const path = u ? storagePathOf(u) : null;
      if (path && !path.includes('..') && /^(videos|audio|drafts)\/[^/]+\/[^/]+$/.test(path)) out.add(path);
    }
  }
  return [...out].slice(0, 24);
}

/** Media may only come from the explorer's own folders. */
export function ownMedia(url, uid, kinds) {
  if (url == null || url === '') return true;
  const p = storagePathOf(url);
  if (!p || p.includes('..')) return false;
  return kinds.some(k => p.startsWith(`${k}/${uid}/`));
}

/** When the photo was taken (EXIF), only if it is after 1990 and in the past. */
const MIN_OBSERVED_MS = Date.UTC(1990, 0, 1);
export function observedAtOf(ms, now = Date.now()) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  if (ms <= MIN_OBSERVED_MS || ms > now) return null;
  return Timestamp.fromMillis(Math.round(ms));
}

export const textBreach =(...texts) => texts.some(t => t && SPAM.test(String(t)));

function cleanItem(it, uid) {
  const i = it && typeof it === 'object' ? it : {};
  for (const k of ['imageUrl', 'originalImageUrl']) if (!ownMedia(i[k], uid, ['snapshots'])) throw Object.assign(new Error('media'), { code: 'media' });
  // A clip's still may be the one the poster function made beside it in videos/
  for (const k of ['thumbnailUrl', 'thumbSmallUrl']) if (!ownMedia(i[k], uid, ['snapshots', 'videos'])) throw Object.assign(new Error('media'), { code: 'media' });
  if (!ownMedia(i.videoUrl, uid, ['videos'])) throw Object.assign(new Error('media'), { code: 'media' });
  if (!ownMedia(i.audioUrl, uid, ['audio', 'videos'])) throw Object.assign(new Error('media'), { code: 'media' });
  const assoc = Array.isArray(i.associatedImageUrls) ? i.associatedImageUrls.slice(0, 8) : [];
  if (!assoc.every(u => ownMedia(u, uid, ['snapshots']))) throw Object.assign(new Error('media'), { code: 'media' });
  const mediaType = ['image', 'video', 'audio'].includes(i.mediaType) ? i.mediaType : 'image';
  return {
    imageUrl: i.imageUrl || null, thumbnailUrl: i.thumbnailUrl || null, thumbSmallUrl: i.thumbSmallUrl || null,
    originalImageUrl: i.originalImageUrl || null, videoUrl: i.videoUrl || null, audioUrl: i.audioUrl || null,
    associatedImageUrls: assoc, mediaType,
    // Blur-up preview, main colour and size, made on the phone (checked: small data URL, hex, integers)
    ...previewFields(i, mediaType),
    labels: strList(i.labels, 12, 80),
    behavior: str(i.behavior, 1000) || 'Observation.',
    showLocation: i.showLocation === true,
    locationArea: i.showLocation === true ? str(i.locationArea, 120) : '',
    rotation: [0, 90, 180, 270].includes(i.rotation) ? i.rotation : 0,
    timeToRecordMs: numOr(i.timeToRecordMs),
    humanDelta: i.humanDelta === true,
    sessionRetakes: numOr(i.sessionRetakes),
    aiResultId: typeof i.aiResultId === 'string' && /^[A-Za-z0-9]{10,40}$/.test(i.aiResultId) ? i.aiResultId : null,
    // Field notes as the explorer signed them off (may be the guide's words, edited or not)
    aiInsight: str(i.aiInsight, 2000) || null,
    // Filled from the server's own record of what the guide said:
    aiConfidence: null, aiProposedLabels: null, aiModel: null, aiInsightEdited: false,
    // From the phone, only flags that make things stricter are believed
    aiFlags: { sensitiveSpecies: i.aiFlags?.sensitiveSpecies === true, peopleVisible: i.aiFlags?.peopleVisible === true, isNatureSubject: i.aiFlags?.isNatureSubject !== false },
    needsExpertReview: i.needsExpertReview === true,
    // Who named it: 'guide' only when the server's own record of the guide's answer agrees (below);
    // the phone may say 'explorer' (never believed the other way)
    nameSource: i.nameSource === 'explorer' ? 'explorer' : null,
    observedAt: observedAtOf(i.takenAtMs),
  };
}

const sameName = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
/**
 * 'guide' when the explorer kept the name the guide suggested, 'explorer' when they changed it (or
 * said so), null when there is no record of the guide's answer to compare with.
 */
export function nameSourceOf(item, guideLabels) {
  if (item?.nameSource === 'explorer') return 'explorer';
  const guide = Array.isArray(guideLabels) ? guideLabels.filter(Boolean) : [];
  if (!guide.length) return null;
  const named = Array.isArray(item?.labels) ? item.labels[0] : null;
  if (!named) return null;
  return sameName(named, guide[0]) ? 'guide' : 'explorer';
}

function fetchImage(url, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: 15_000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`media ${res.statusCode}`)); }
      const type = String(res.headers['content-type'] || '').split(';')[0];
      if (!/^image\/(jpeg|png|webp|gif)$/.test(type)) { res.resume(); return reject(new Error('not an image')); }
      const chunks = []; let n = 0;
      res.on('data', (c) => { n += c.length; if (n > maxBytes) { req.destroy(new Error('too large')); return; } chunks.push(c); });
      res.on('end', () => resolve({ data: Buffer.concat(chunks).toString('base64'), mimeType: type }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/** The guide's words as the phone shows them: the marks of Markdown gone (mirrors plainText in utils.ts). */
export function plainWords(s) {
  return String(s ?? '')
    .replace(/```\w*\n?/g, '').replace(/`([^`]+)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '').replace(/^\s{0,3}>\s?/gm, '').replace(/^\s*[-*+•]\s+/gm, '')
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/(^|[^\p{L}\p{N}*_])([*_])(?=\S)([^*_\n]*?\S)\2(?![\p{L}\p{N}])/gu, '$1$3')
    .replace(/\*{2,}|_{3,}/g, '').trim();
}
/** Did the explorer change the guide's words? Formatting and spacing alone are not a change. */
export function wordsEdited(shown, original) {
  if (!shown || !original) return false;
  const flat = (t) => plainWords(t).replace(/\s+/g, ' ').trim();
  // The stored text is capped at 2000 characters, so compare no more than that
  return flat(shown).slice(0, 1900) !== flat(original).slice(0, 1900);
}

/**
 * The extra photos kept with an item. A combined picture sighting lists its own main picture first,
 * so that one is left out.
 */
export const extraPhotosOf = (i) => (Array.isArray(i?.associatedImageUrls) ? i.associatedImageUrls : []).slice(i?.mediaType === 'image' ? 1 : 0).filter(Boolean);

/** Every picture people will see in a sighting: main pictures first, then the extra photos. */
export function picturesOf(items) {
  return Array.from(new Set([...items.map(i => i.thumbSmallUrl || i.thumbnailUrl || i.imageUrl), ...items.flatMap(extraPhotosOf)].filter(Boolean)));
}

/**
 * One look at every picture of a sighting together. Returns { reasons } or throws when the check could
 * not run. `spend` is the account the rupees belong to; over its monthly stop it throws with code 'spend'.
 */
async function moderateImages(deps, user, items, settings, budget) {
  const urls = picturesOf(items).slice(0, MODERATE_PICTURES);
  if (!urls.length) return { reasons: [] };
  const started = Date.now();
  const images = await Promise.all(urls.map(u => fetchImage(u)));
  const taken = await reserve(user, { inr: estimateRupees(settings, settings.models.moderate, { images: images.length, detail: 'medium', textTokens: 1200, outTokens: 200 }), budget });
  if (!taken.ok && taken.reason === 'spend') throw Object.assign(new Error('monthly stop'), { code: 'spend' });
  let r = null;
  try {
    r = await ask(deps, settings, { task: 'moderate', body: moderationBody(settings, images), level: settings.thinking.moderate, detail: 'medium', log: deps.log });
  } finally {
    await settle(user, taken, { inr: r?.inr || 0 });
  }
  addGlobalTokens(r.usage.total);
  const found = r.blocked ? ['unsafe'] : [r.out?.unsafe === true && 'unsafe', r.out?.people && 'people', r.out?.faces && 'faces', r.out?.plates && 'plates', r.out?.screen && 'screen', r.out?.naturalSubject === false && 'notNature'].filter(Boolean);
  logAi({ uid: user.uid, task: 'moderate', model: r.model, status: r.out || r.blocked ? 200 : r.status >= 400 ? r.status : 422, ms: Date.now() - started, pictures: images.length,
    promptTokens: r.usage.prompt, outputTokens: r.usage.output, thinkingTokens: r.usage.thoughts, totalTokens: r.usage.total || null, inr: r.inr, attempts: r.attempts,
    finishReason: r.finish, blockReason: r.blocked || null, flags: Object.fromEntries(found.map(x => [x, true])) });
  // A safety block is an answer, not an error: the pictures themselves tripped the filters
  if (!r.blocked && !r.out) throw new Error(`no moderation answer (${r.status} ${r.finish || r.error || ''})`);
  return { reasons: found };
}

/**
 * Whether an allowance stops this save, with words that only suggest what would work.
 * month: this month's record; day: today's (private saves). Returns null or { code, message }.
 */
export function allowanceProblem({ wantsFeed, month, day, limits, now = Date.now() }) {
  const saves = day?.privateSaves || 0;
  const canKeep = saves < limits.privateSaves;
  if (wantsFeed && (month?.shares || 0) >= limits.shares) return { code: 'allowance', message: allowanceWords.share(limits, now, canKeep) };
  if (!wantsFeed && !canKeep) return { code: 'private-allowance', message: allowanceWords.privateSaves(limits) };
  return null;
}

/** A private save's pictures are looked at only when it is shared. */
export const needsFirstCheck = (post) => !!post && post.moderation?.status === 'clear' && post.moderation?.imageChecked === false && post.moderation?.notNeeded === true;

const laterWords = (limits) => `You've shared ${limits.shares} sighting${limits.shares === 1 ? '' : 's'} this month. This one stays safe in your journal, and you can share it from ${resetWords()}.`;

export function mountPublish(app, deps) {
  const { verifyIdToken, bearer, gate, clientIp, log } = deps;

  app.post('/api/publish', appCheckMiddleware(log, '/api/publish'), express.json({ limit: '256kb' }), async (req, res) => {
    const say = (status, code, message, extra = {}) => res.status(status).json({ ok: false, code, message, ...extra });
    const db = deps.db();
    if (!db) return say(503, 'unavailable', 'Publishing is unavailable for a moment. Please try again.');

    let user;
    try { user = await verifyIdToken(String(bearer(req))); } catch { return say(401, 'auth', 'Please sign in again.'); }
    if (user.isAnonymous) return say(403, 'guest', 'Create a free account to share sightings.');

    const [flags, settings] = await Promise.all([getFlags(), getSettings()]);
    if (!flags.uploadsEnabled) return say(503, 'paused', 'Sharing is paused right now. Your capture is safe on this device.');
    // Same switches as the AI: blocked networks and suspended accounts. AI being paused doesn't stop publishing.
    const blocked = await gate(user, clientIp(req), { live: false }).then(b => (b && b.status === 403 ? b : null));
    if (blocked) return say(403, 'blocked', blocked.message);

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const g = settings.guidance;
    // Teen mode: until a parent approves, sightings stay in the journal; after, never where
    let profile;
    try { profile = await profileWithBand(db, user.uid) || {}; } catch { return say(503, 'unavailable', 'Unavailable for a moment. Please try again.'); }
    const teen = teenPolicy(profile);

    // Shared with everyone (counts against the month's shares) or kept to "Only me" (its own generous cap)
    const wantsFeed = body.feed === true && (!teen.teen || teen.approved);
    const limits = limitsFor(user, flags);
    const budget = budgetFor(settings, limits);

    // Allowance first (read only), so nobody waits through checks they can't use
    const [month, day] = await Promise.all([monthFor(user), usageFor(user.uid)]);
    if (month === null || day === null) return say(503, 'unavailable', 'Publishing is unavailable for a moment. Please try again.');
    const over = allowanceProblem({ wantsFeed, month, day, limits });
    if (over) return say(429, over.code, over.message);

    let items;
    try {
      const raw = Array.isArray(body.items) ? body.items.slice(0, MAX_ITEMS) : [];
      if (!raw.length) return say(400, 'empty', 'Nothing to share.');
      items = raw.map(i => cleanItem(i, user.uid));
    } catch {
      return say(400, 'media', 'This capture has media from outside NatureGram. Capture it again in the app to share it.');
    }
    if (!items.some(i => i.imageUrl || i.videoUrl || i.audioUrl)) return say(400, 'empty', 'Nothing to share.');

    // The same share sent twice (a slow line, then "try again") is answered with the first one
    const key = typeof body.shareKey === 'string' && /^[A-Za-z0-9_-]{8,200}$/.test(body.shareKey) ? body.shareKey : null;
    const ref = key
      ? db.collection('ecosystem_feed').doc(`s${crypto.createHash('sha256').update(`${user.uid}|${key}`).digest('hex').slice(0, 27)}`)
      : db.collection('ecosystem_feed').doc();
    const already = key ? await ref.get().catch(() => null) : null;
    if (already?.exists && already.data().userId === user.uid) {
      const p = already.data();
      return res.json({ ok: true, id: ref.id, repeated: true, held: ['pending', 'held'].includes(p.moderation?.status), isPublic: p.isPublic === true, url: p.imageUrl || undefined, videoUrl: p.videoUrl || undefined, audioUrl: p.audioUrl || undefined });
    }

    const caption = str(body.caption, 2200);
    const title = str(body.title, 200);
    const description = str(body.description, 5000);
    const behavior = str(body.behavior, 1000);
    const tags = Array.from(new Set(strList(body.tags, 30, 40).map(t => (t.startsWith('#') ? t : `#${t}`).toLowerCase().replace(/\s+/g, '')))).slice(0, 30);
    if (textBreach(caption, title, description, behavior, ...tags, ...items.flatMap(i => [i.behavior, i.aiInsight, ...i.labels]))) {
      return say(422, 'caption', g.caption, { fix: 'text' });
    }
    const breach = [caption, title, description, behavior, ...items.flatMap(i => [i.behavior, i.aiInsight])].map(t => findPolicyBreach(t)).find(Boolean);
    if (breach) {
      // Name the words that tripped the rule and how to say it instead (g.safety stays as the general rule)
      return say(422, 'safety', safetyRefusal(breach), { fix: 'text', phrase: breach, rule: g.safety });
    }

    // The guide's own words, by reference
    await Promise.all(items.map(async (i) => {
      if (!i.aiResultId) return;
      const snap = await db.doc(`ai_results/${i.aiResultId}`).get().catch(() => null);
      const r = snap?.exists ? snap.data() : null;
      if (!r || r.uid !== user.uid) { i.aiResultId = null; return; }
      // Provenance: keep what the guide said and whether the explorer changed it
      i.aiInsightEdited = wordsEdited(i.aiInsight, r.ecologic);
      if (!i.aiInsight) i.aiInsight = plainWords(r.ecologic) || null;
      i.aiConfidence = r.confidence || null;
      const f = r.flags || {};
      i.aiFlags = {
        isNatureSubject: f.isNatureSubject !== false && i.aiFlags?.isNatureSubject !== false,
        fungi: !!f.fungi, dangerous: !!f.dangerous,
        sensitiveSpecies: !!f.sensitiveSpecies || !!i.aiFlags?.sensitiveSpecies,
        peopleVisible: !!f.peopleVisible || !!i.aiFlags?.peopleVisible,
      };
      i.aiProposedLabels = Array.isArray(r.labels) ? r.labels : null;
      i.aiModel = r.model || null;
      i.needsExpertReview = i.needsExpertReview || r.confidence === 'low';
      i.nameSource = nameSourceOf(i, i.aiProposedLabels);
    }));
    const sensitive = items.some(i => i.aiFlags?.sensitiveSpecies);
    if (teen.teen) items.forEach(i => { i.locationArea = ''; i.showLocation = false; });
    if (sensitive) items.forEach(i => { i.locationArea = ''; i.showLocation = false; });

    // Words: abuse and spam heuristics (no AI). A hit keeps the sighting out of the feed until reviewed.
    const safety = new Set(textFlags([caption, title, description, behavior, ...tags, ...items.flatMap(i => [i.behavior, i.aiInsight, ...i.labels])], { extraWords: settings.moderationWords || [] }));

    // Image check, once per shared sighting (re-run only if a picture is edited later). A private save is
    // seen by nobody else, so its pictures are checked if and when it is shared.
    let reasons = [];
    let unchecked = false;
    if (items.some(i => i.aiFlags?.isNatureSubject === false)) reasons.push('notNature');
    if (items.some(i => i.aiFlags?.peopleVisible)) reasons.push('people');
    if (wantsFeed) try {
      const m = await moderateImages({ ...deps, log }, user, items, settings, budget);
      for (const r of m.reasons) (SAFETY_REASONS.includes(r) ? safety.add(r) : reasons.push(r));
      reasons = Array.from(new Set(reasons));
    } catch (e) {
      if (e.code === 'spend') return say(429, 'allowance', allowanceWords.share({ shares: month.shares || 0 }, Date.now(), true).replace(/^You've shared [^.]*\./, "You've reached this month's sharing."));
      unchecked = true;
      log('warn', 'publish check unavailable', { uid: user.uid, failOpen: MODERATION_FAIL_OPEN, error: String(e.message).slice(0, 120) });
    }
    const safetyReasons = [...safety];

    const requestReview = body.requestReview === true;
    if (reasons.length && !requestReview) {
      const first = PRIVACY_REASONS.find(r => reasons.includes(r));
      return say(422, first, g[first], { reasons, fix: first === 'notNature' || first === 'screen' ? 'retake' : 'crop', canRequestReview: true });
    }

    // Charge the allowance (atomic, same limit for everyone)
    const giveBack = () => (wantsFeed ? take(user, 'shares', -1, limits.shares) : charge(user.uid, 'privateSaves', -1, limits.privateSaves)).catch(() => {});
    const charged = wantsFeed ? await take(user, 'shares', 1, limits.shares) : await charge(user.uid, 'privateSaves', 1, limits.privateSaves);
    if (charged.unavailable) return say(503, 'unavailable', 'Publishing is unavailable for a moment. Please try again.');
    if (!charged.ok) {
      const p = allowanceProblem({ wantsFeed, month: wantsFeed ? { shares: limits.shares } : month, day: wantsFeed ? day : { privateSaves: limits.privateSaves }, limits });
      return say(429, p.code, p.message);
    }

    // pending: safety flags, the admin decides. held: privacy review the explorer asked for (or an
    // unchecked image when fail-open is off). Unchecked with fail-open: published, queued for a look.
    const pending = safetyReasons.length > 0;
    const held = pending || reasons.length > 0 || (unchecked && !MODERATION_FAIL_OPEN);
    const lookLater = !held && unchecked;
    const primary = items[0];
    // Older apps send no preview: make one here when the server can (sharp installed), never delaying long
    if (!primary.lqip && await hasSharp()) {
      const still = primary.thumbSmallUrl || primary.thumbnailUrl || primary.imageUrl;
      const made = still ? await Promise.race([
        fetchImage(still).then(img => serverPreview(Buffer.from(img.data, 'base64'))),
        new Promise(r => setTimeout(() => r(null), 2500)),
      ]).catch(() => null) : null;
      if (made) Object.assign(primary, Object.fromEntries(Object.entries(made).filter(([k]) => !(k in primary))));
    }
    const preview = previewFields(primary, primary.mediaType);
    const labels = Array.from(new Set(items.flatMap(i => i.labels))).slice(0, 20);
    const post = {
      userId: user.uid,
      userName: str(profile.username, 40) || `Explorer-${user.uid.slice(0, 4)}`,
      userAvatar: profile.avatarUrl || null,
      imageUrl: primary.imageUrl, thumbnailUrl: primary.thumbnailUrl, thumbSmallUrl: primary.thumbSmallUrl,
      originalImageUrl: primary.originalImageUrl, videoUrl: primary.videoUrl, audioUrl: primary.audioUrl,
      associatedImageUrls: primary.associatedImageUrls, mediaType: primary.mediaType,
      ...preview,
      labels,
      behavior: behavior || description || primary.behavior,
      aiInsight: primary.aiInsight, aiConfidence: primary.aiConfidence,
      aiPolicyVersion: policyText(settings).match(/v([\d.-]+)/)?.[1] || null,
      needsExpertReview: items.some(i => i.needsExpertReview),
      // "Suggested by the guide" or "Named by you" (left out when it can't be told)
      ...(primary.nameSource ? { nameSource: primary.nameSource } : {}),
      aiFlags: {
        isNatureSubject: items.every(i => i.aiFlags?.isNatureSubject !== false),
        fungi: items.some(i => i.aiFlags?.fungi), dangerous: items.some(i => i.aiFlags?.dangerous),
        sensitiveSpecies: sensitive, peopleVisible: items.some(i => i.aiFlags?.peopleVisible),
      },
      locationArea: primary.locationArea, showLocation: primary.showLocation,
      tags, caption: caption || null,
      timestamp: FieldValue.serverTimestamp(),
      likes: [], likeCount: 0, commentCount: 0,
      isPublic: wantsFeed && !held,
      isJournal: body.journal !== false || held || (body.feed === true && !wantsFeed),
      reportStatus: 'safe', reportCount: 0,
      // An "Only me" save is charged to the sharing allowance only if it is shared later
      ...(wantsFeed ? {} : { privateSave: true }),
      // The extra photos went through the image check too, so everyone may see them (older ones: the author only)
      ...(items.some(i => extraPhotosOf(i).length) && picturesOf(items).length <= MODERATE_PICTURES ? { extrasShown: true } : {}),
      isHybrid: items.length > 1 || items.some(i => i.associatedImageUrls.length > 0),
      items: items.map(({ aiResultId, observedAt, ...rest }) => ({ ...rest, aiResultId, ...(observedAt ? { observedAt } : {}) })),
      ...(items.find(i => i.observedAt) ? { observedAt: items.find(i => i.observedAt).observedAt } : {}),
      rotation: primary.rotation, timeToRecordMs: primary.timeToRecordMs, sessionRetakes: primary.sessionRetakes,
      humanDelta: items.some(i => i.humanDelta),
      moderation: pending
        ? { status: 'pending', reasons: [...safetyReasons, ...reasons], requestedFeed: wantsFeed, imageChecked: wantsFeed && !unchecked, at: FieldValue.serverTimestamp() }
        : held
          ? { status: 'held', reasons: unchecked && !reasons.length ? ['unchecked'] : reasons, requestedFeed: wantsFeed, imageChecked: wantsFeed && !unchecked, at: FieldValue.serverTimestamp() }
          : { status: 'clear', ...(unchecked ? { unchecked: true } : {}), ...(wantsFeed ? {} : { notNeeded: true }), imageChecked: wantsFeed && !unchecked, at: FieldValue.serverTimestamp() },
    };
    post.searchTokens = searchTokensFor({ ...post, title });
    const mediaPaths = mediaPathsOf(post);
    if (mediaPaths.length) post.mediaPaths = mediaPaths;
    if (title) post.title = title;
    if (description) post.description = description;

    const batch = db.batch();
    batch.create(ref, post);
    if (post.isPublic) batch.set(db.doc(`feed_thumbnails/${ref.id}`), thumbnailOf(ref.id, post));
    if (held || lookLater) {
      batch.set(db.doc(`review_queue/${ref.id}`), {
        kind: pending ? 'safety' : lookLater ? 'unchecked' : 'privacy',
        postId: ref.id, userId: user.uid, reasons: lookLater ? ['unchecked'] : post.moderation.reasons, requestedFeed: wantsFeed, published: post.isPublic,
        requestedByExplorer: requestReview, note: str(body.reviewNote, 300) || null,
        thumb: primary.thumbSmallUrl || primary.thumbnailUrl || primary.imageUrl || null,
        createdAt: FieldValue.serverTimestamp(), status: 'open',
      });
    }
    const raw = Array.isArray(body.rawLocations) ? body.rawLocations.slice(0, MAX_ITEMS) : [];
    const coords = raw.map(c => (c && numOr(c.lat) !== null && numOr(c.lng) !== null && Math.abs(c.lat) <= 90 && Math.abs(c.lng) <= 180 ? { lat: c.lat, lng: c.lng } : null));
    if (coords.some(Boolean)) batch.set(db.doc(`users/${user.uid}/private/obs_${ref.id}`), { postId: ref.id, rawLocations: coords, createdAt: FieldValue.serverTimestamp() });
    batch.set(db.doc(`users/${user.uid}`), { stats: { observations: FieldValue.increment(items.length) } }, { merge: true });
    try {
      await batch.commit();
    } catch (e) {
      if (key && Number(e?.code) === 6) {
        // The first try got there while this one was being checked
        await giveBack();
        return res.json({ ok: true, id: ref.id, repeated: true, held, isPublic: post.isPublic });
      }
      log('error', 'publish write failed', { uid: user.uid, error: String(e.message).slice(0, 160) });
      await giveBack();
      return say(503, 'unavailable', 'Publishing is unavailable for a moment. Please try again.');
    }

    log('info', 'published', { uid: user.uid, postId: ref.id, held, pending, unchecked, reasons: post.moderation.reasons || [] });
    // One true count: species and sightings from public sightings (never delays the explorer)
    if (post.isPublic) recomputeUserStats(db, user.uid, FieldValue).catch(e => log('warn', 'stats recount failed', { uid: user.uid, error: String(e.message).slice(0, 120) }));
    // Search engines hear about a new public sighting at once (never a teen's: they stay out of search)
    if (post.isPublic && !teen.teen) queueIndexNow([`https://${deps.publicHost}/post/${ref.id}`], { host: deps.publicHost, log });
    res.json({
      ok: true, id: ref.id, held, isPublic: post.isPublic,
      url: primary.imageUrl || undefined, videoUrl: primary.videoUrl || undefined, audioUrl: primary.audioUrl || undefined,
      message: teen.teen && !teen.approved ? 'Saved to your journal. Sharing opens once a grown-up says yes.' : held ? 'Saved to your journal. It will appear in the feed once it has been reviewed.' : undefined,
      note: sensitive ? g.sensitive : undefined,
      // Shares left this month (unchanged by an "Only me" save), and private saves left today
      left: Math.max(0, limits.shares - (wantsFeed ? charged.used : (month.shares || 0))),
      privateLeft: Math.max(0, limits.privateSaves - (wantsFeed ? (day.privateSaves || 0) : charged.used)),
    });
  });

  // The author changes a sighting's words after sharing: its name, scientific name and their note.
  // The same word checks as publishing; the picture, the place and the guide's record stay as they were.
  app.post('/api/posts/:id/words', appCheckMiddleware(log, '/api/posts/words'), express.json({ limit: '16kb' }), async (req, res) => {
    const say = (status, code, message, extra = {}) => res.status(status).json({ ok: false, code, message, ...extra });
    const db = deps.db();
    if (!db) return say(503, 'unavailable', 'Unavailable for a moment. Please try again.');
    let user;
    try { user = await verifyIdToken(String(bearer(req))); } catch { return say(401, 'auth', 'Please sign in again.'); }
    const id = String(req.params.id || '');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return say(400, 'bad', 'Bad request');
    const blocked = await gate(user, clientIp(req), { live: false }).then(b => (b && b.status === 403 ? b : null));
    if (blocked) return say(403, 'blocked', blocked.message);
    const settings = await getSettings();
    const words = cleanWords(req.body);
    const texts = [words.name, words.latin, words.caption].filter(Boolean);
    if (textBreach(...texts)) return say(422, 'caption', settings.guidance.caption, { fix: 'text' });
    const breach = texts.map(t => findPolicyBreach(t)).find(Boolean);
    if (breach) return say(422, 'safety', safetyRefusal(breach), { fix: 'text', phrase: breach });
    if (textFlags(texts, { extraWords: settings.moderationWords || [] }).length) return say(422, 'caption', settings.guidance.caption, { fix: 'text' });

    const ref = db.doc(`ecosystem_feed/${id}`);
    const thumbRef = db.doc(`feed_thumbnails/${id}`);
    const out = await db.runTransaction(async (tx) => {
      const [snap, thumb] = await Promise.all([tx.get(ref), tx.get(thumbRef)]);
      const post = snap.exists ? snap.data() : null;
      if (!post || post.userId !== user.uid) return null;
      const patch = editedWords(post, words);
      patch.searchTokens = searchTokensFor({ ...post, ...patch });
      tx.update(ref, patch);
      if (thumb.exists) {
        const { labels, caption, title, nameSource, searchTokens, communityVerified, idAgreeCount } = { ...post, ...patch };
        tx.update(thumbRef, Object.fromEntries(Object.entries({ labels, caption, title: title || null, nameSource, searchTokens, communityVerified, idAgreeCount }).filter(([, v]) => v !== undefined)));
      }
      return { patch, isPublic: post.isPublic === true };
    }).catch((e) => { log('error', 'words write failed', { uid: user.uid, error: String(e.message).slice(0, 160) }); return undefined; });
    if (out === undefined) return say(503, 'unavailable', 'Could not save your words just now. Please try again.');
    if (!out) return say(404, 'missing', 'This sighting is no longer here.');
    if (out.isPublic && 'labels' in out.patch) recomputeUserStats(db, user.uid, FieldValue).catch(e => log('warn', 'stats recount failed', { uid: user.uid, error: String(e.message).slice(0, 120) }));
    const { searchTokens, ...shown } = out.patch;
    res.json({ ok: true, updates: shown });
  });

  // Share a journal-only sighting to the feed later (only one that passed the checks)
  app.post('/api/posts/:id/visibility', appCheckMiddleware(log, '/api/posts/visibility'), express.json({ limit: '4kb' }), async (req, res) => {
    const db = deps.db();
    if (!db) return res.status(503).json({ ok: false, message: 'Unavailable for a moment.' });
    let user;
    try { user = await verifyIdToken(String(bearer(req))); } catch { return res.status(401).json({ ok: false, message: 'Please sign in again.' }); }
    const id = String(req.params.id || '');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return res.status(400).json({ ok: false, message: 'Bad request' });
    const ref = db.doc(`ecosystem_feed/${id}`);
    const snap = await ref.get();
    const post = snap.exists ? snap.data() : null;
    if (!post || post.userId !== user.uid) return res.status(404).json({ ok: false, message: 'Not found' });
    const makePublic = req.body?.isPublic === true;
    let recheck = null;
    let lookLater = false;
    // An edited first picture: the sighting's own full-size copy follows it (the phone may only change the item's)
    const first = Array.isArray(post.items) && post.items[0]?.mediaType === 'image' ? post.items[0] : null;
    const fullSize = post.moderation?.status === 'edited' && first?.originalImageUrl && first.originalImageUrl !== post.originalImageUrl && ownMedia(first.originalImageUrl, user.uid, ['snapshots'])
      ? { originalImageUrl: first.originalImageUrl, associatedImageUrls: (first.associatedImageUrls || []).filter(u => ownMedia(u, user.uid, ['snapshots'])).slice(0, 8) } : {};
    let teen = { teen: false };
    if (makePublic) {
      try { teen = teenPolicy(await profileWithBand(db, user.uid)); } catch { return res.status(503).json({ ok: false, message: 'Unavailable for a moment. Please try again.' }); }
    }
    if (makePublic && teen.teen && !teen.approved) return res.status(403).json({ ok: false, code: 'guardian', message: 'Sharing opens once a grown-up says yes. Your sighting is safe in your journal.' });
    if (makePublic) {
      // Every picture, clip and sound must still be the explorer's own upload
      const urls = [post, ...(Array.isArray(post.items) ? post.items : [])].flatMap(i => [
        [i?.imageUrl, ['snapshots']], [i?.thumbnailUrl, ['snapshots', 'videos']], [i?.thumbSmallUrl, ['snapshots', 'videos']],
        ...extraPhotosOf(i).map(u => [u, ['snapshots']]), [i?.posterUrl, ['videos']], [i?.videoUrl, ['videos']], [i?.audioUrl, ['audio', 'videos']]]);
      if (!urls.every(([u, kinds]) => ownMedia(u, user.uid, kinds))) {
        return res.status(400).json({ ok: false, message: 'This sighting has media from outside NatureGram, so it can only stay in your journal.' });
      }
    }
    const [flags, settings] = makePublic ? await Promise.all([getFlags(), getSettings()]) : [null, null];
    const limits = makePublic ? limitsFor(user, flags) : null;
    const firstShare = makePublic && post.isPublic !== true && post.privateSave === true;
    if (firstShare) {
      // Before any check is paid for: is there a share left this month?
      const month = await monthFor(user);
      if (!month) return res.status(503).json({ ok: false, message: 'Unavailable for a moment. Please try again.' });
      if (month.shares >= limits.shares) return res.status(429).json({ ok: false, code: 'allowance', message: laterWords(limits) });
    }
    if (makePublic && (post.moderation?.status === 'edited' || !post.moderation || needsFirstCheck(post))) {
      // The picture changed after publishing, or was private until now: check it before it joins the feed
      try {
        // Every picture as it is now: the edited one may have an older small copy beside it
        const now = [post, ...(Array.isArray(post.items) ? post.items : [])];
        const { reasons } = await moderateImages({ ...deps, log }, user, needsFirstCheck(post) ? now : [...now, ...now.flatMap(i => [{ imageUrl: i.imageUrl }, { imageUrl: i.thumbnailUrl }])], settings, budgetFor(settings, limits));
        const unsafe = reasons.filter(r => SAFETY_REASONS.includes(r));
        if (unsafe.length) {
          // Not something the explorer can crop away: the admin decides
          const batch = db.batch();
          batch.update(ref, { isPublic: false, moderation: { status: 'pending', reasons, requestedFeed: true, imageChecked: true, at: FieldValue.serverTimestamp() } });
          batch.set(db.doc(`review_queue/${id}`), {
            kind: 'safety', postId: id, userId: user.uid, reasons, requestedFeed: true, published: false, requestedByExplorer: false, note: null,
            thumb: post.thumbSmallUrl || post.thumbnailUrl || post.imageUrl || null, createdAt: FieldValue.serverTimestamp(), status: 'open',
          });
          await batch.commit();
          return res.status(202).json({ ok: false, code: 'pending', message: 'Saved to your journal. It will appear in the feed once it has been reviewed.' });
        }
        if (reasons.length) {
          const first = PRIVACY_REASONS.find(r => reasons.includes(r));
          return res.status(422).json({ ok: false, code: first, message: settings.guidance[first], reasons });
        }
        recheck = { status: 'clear', imageChecked: true, at: FieldValue.serverTimestamp() };
      } catch (e) {
        if (e.code === 'spend') return res.status(429).json({ ok: false, code: 'allowance', message: `You've reached this month's sharing. It stays safe in your journal, and you can share it from ${resetWords()}.` });
        log('warn', 'share check unavailable', { uid: user.uid, error: String(e.message).slice(0, 120) });
        // The same rule as a new share: when the check can't run, share now and look afterwards
        if (needsFirstCheck(post) && MODERATION_FAIL_OPEN) { recheck = { status: 'clear', unchecked: true, imageChecked: false, at: FieldValue.serverTimestamp() }; lookLater = true; }
        else return res.status(503).json({ ok: false, message: 'Could not check the new picture just now. Please try again.' });
      }
    }
    if (makePublic && !recheck && post.moderation?.status !== 'clear') {
      return res.status(409).json({ ok: false, message: 'This sighting is waiting for review before it can join the feed.' });
    }
    if (makePublic && post.reportStatus === 'hidden') return res.status(409).json({ ok: false, message: 'This sighting was removed from the feed.' });
    // An "Only me" save uses one of the month's shares when it is shared (once)
    let chargedShare = null;
    if (firstShare) {
      chargedShare = await take(user, 'shares', 1, limits.shares);
      if (chargedShare.unavailable) return res.status(503).json({ ok: false, message: 'Unavailable for a moment. Please try again.' });
      if (!chargedShare.ok) return res.status(429).json({ ok: false, code: 'allowance', message: laterWords(limits) });
    }
    const batch = db.batch();
    // An older sighting may still carry its exact coordinates: they move to the explorer's private notes first
    const exact = makePublic ? exactPlaces(post) : null;
    const bare = exact ? { rawLocation: FieldValue.delete(), ...(Array.isArray(post.items) ? { items: withoutExact(post.items) } : {}) } : {};
    if (exact) {
      const obsRef = db.doc(`users/${user.uid}/private/obs_${id}`);
      const kept = (await obsRef.get()).data()?.rawLocations;
      batch.set(obsRef, { postId: id, rawLocations: keepExact(kept, exact), movedAt: FieldValue.serverTimestamp() }, { merge: true });
    }
    // A teen's sighting joins the feed without its place
    const hidePlace = makePublic && teen.teen ? { showLocation: false, locationArea: '' } : {};
    batch.update(ref, { ...(recheck ? { isPublic: true, moderation: recheck } : { isPublic: makePublic }), ...fullSize, ...bare, ...hidePlace, ...(chargedShare ? { privateSave: false } : {}) });
    if (makePublic) batch.set(db.doc(`feed_thumbnails/${id}`), thumbnailOf(id, { ...post, ...hidePlace, isPublic: true }));
    else batch.delete(db.doc(`feed_thumbnails/${id}`));
    if (lookLater) {
      batch.set(db.doc(`review_queue/${id}`), {
        kind: 'unchecked', postId: id, userId: user.uid, reasons: ['unchecked'], requestedFeed: true, published: true, requestedByExplorer: false, note: null,
        thumb: post.thumbSmallUrl || post.thumbnailUrl || post.imageUrl || null, createdAt: FieldValue.serverTimestamp(), status: 'open',
      });
    }
    try {
      await batch.commit();
    } catch (e) {
      if (chargedShare?.ok) await take(user, 'shares', -1, limits.shares).catch(() => {});
      throw e;
    }
    if ((post.isPublic === true) !== makePublic) {
      recomputeUserStats(db, user.uid, FieldValue).catch(e => log('warn', 'stats recount failed', { uid: user.uid, error: String(e.message).slice(0, 120) }));
    }
    res.json({ ok: true, isPublic: makePublic });
  });
}

/** Exact coordinates still written on a sighting, one per item (null when there are none at all). */
export function exactPlaces(post) {
  const items = Array.isArray(post?.items) && post.items.length ? post.items : [null];
  const at = items.map(i => i?.rawLocation || null);
  if (!at[0] && post?.rawLocation) at[0] = post.rawLocation;
  const written = 'rawLocation' in (post || {}) || items.some(i => i && 'rawLocation' in i);
  return written ? at : null;
}
export const withoutExact = (items) => items.map(i => { if (!i || typeof i !== 'object') return i; const { rawLocation, ...rest } = i; return rest; });
/** What the private notes already hold stays; only gaps are filled. */
export const keepExact = (kept, found) => Array.from({ length: Math.max(kept?.length || 0, found.length) }, (_, i) => kept?.[i] || found[i] || null);

/** The words of an edit, trimmed to size. A part that wasn't sent is left alone (undefined). */
export function cleanWords(body) {
  const b = body && typeof body === 'object' ? body : {};
  const part = (v, max) => (typeof v === 'string' ? str(v, max) : undefined);
  const item = Number.isInteger(b.item) && b.item >= 0 && b.item < MAX_ITEMS ? b.item : 0;
  return { item, name: part(b.name, 80), latin: part(b.latin, 80), caption: part(b.caption, 2200) };
}

/**
 * What an edit changes on a stored sighting. Names after the first two ("Also in view") are kept.
 * A new name is the explorer's own: other explorers' agreement was with the old one, so it starts again.
 */
export function editedWords(post, { item = 0, name, latin, caption }) {
  const patch = {};
  if (caption !== undefined) patch.caption = caption || null;
  if (name === undefined && latin === undefined) return patch;
  const items = Array.isArray(post.items) ? post.items.map(i => ({ ...i })) : [];
  const target = items[item] || items[0] || null;
  const before = ((target ? target.labels : post.labels) || []).map(l => String(l || '').trim()).filter(Boolean);
  const hadLatin = !!before[1] && /^[A-Z][a-z]+ [a-z]+/.test(before[1]);
  const newName = name !== undefined && name ? name : before[0] || '';
  const newLatin = latin !== undefined ? latin : (hadLatin && newName === before[0] ? before[1] : '');
  const labels = Array.from(new Set([newName, newLatin, ...before.slice(hadLatin ? 2 : 1)].filter(Boolean))).slice(0, 12);
  if (JSON.stringify(labels) === JSON.stringify(before)) return patch;
  const renamed = sameWord(newName) !== sameWord(before[0]);
  if (target) {
    target.labels = labels;
    target.humanDelta = true;
    if (renamed) target.nameSource = nameSourceOf(target, target.aiProposedLabels) || 'explorer';
    patch.items = items;
    patch.labels = Array.from(new Set(items.flatMap(i => i.labels || []))).slice(0, 20);
  } else patch.labels = labels;
  patch.humanDelta = true;
  if (post.title && before[0] && sameWord(post.title) === sameWord(before[0])) patch.title = newName;
  if (renamed && (!target || target === items[0])) {
    patch.nameSource = target?.nameSource || 'explorer';
    if (post.communityVerified === true || post.idAgreeCount) Object.assign(patch, { communityVerified: false, idAgreeCount: 0 });
  }
  return patch;
}
const sameWord = (s) => String(s || '').trim().toLowerCase();

export function thumbnailOf(id, post) {
  return {
    id, mediaType: post.mediaType || 'image',
    thumbnailUrl: post.thumbnailUrl || post.imageUrl || '', thumbSmallUrl: post.thumbSmallUrl || null,
    videoUrl: post.videoUrl || null,
    title: post.title || null, caption: post.caption || null, description: post.description || null,
    timestamp: post.timestamp || FieldValue.serverTimestamp(),
    userId: post.userId, userName: post.userName || null, userAvatar: post.userAvatar || null,
    likes: post.likes || [], likeCount: post.likeCount || 0, commentCount: post.commentCount || 0,
    isPublic: true, tags: post.tags || [], labels: post.labels || [], behavior: post.behavior || '',
    aiInsight: post.aiInsight || null, aiConfidence: post.aiConfidence || null,
    ...(post.needsExpertReview === true ? { needsExpertReview: true } : {}),
    ...(post.nameSource === 'guide' || post.nameSource === 'explorer' ? { nameSource: post.nameSource } : {}),
    locationArea: post.showLocation === false ? '' : (post.locationArea || ''),
    isHybrid: !!post.isHybrid,
    searchTokens: Array.isArray(post.searchTokens) ? post.searchTokens : [],
    // The tile paints at its size with a blurred preview before the picture arrives
    ...previewFields(post, post.mediaType),
    ...(typeof post.posterUrl === 'string' && post.posterUrl ? { posterUrl: post.posterUrl } : {}),
    ...(post.communityVerified === true ? { communityVerified: true, idAgreeCount: post.idAgreeCount || 2 } : {}),
  };
}
