import { apiUrl } from './apiOrigin';
import { appCheckHeaders } from './appCheck';
import { videoKeyframes, geminiMime, geminiCanRead, plainText } from '../utils';
import { auth } from "../firebaseConfig";
import { signInAnonymously } from "firebase/auth";
import type { EthologicalDescriptors } from "../types";
import { monthChanged } from './monthly.ts';

/**
 * Governed AI analysis for NatureGram.
 *
 * Contract (see docs/AI_GOVERNANCE.md):
 *  - Every result carries a calibrated confidence, the evidence used, and safety flags.
 *  - The model abstains to a broader rank instead of guessing a species.
 *  - The model never invents a location; location comes only from the device.
 *  - Failures throw. Nothing fabricated is ever returned as an analysis.
 *  - Model choice is resolved server-side from aliases (ng-identify, ng-synthesize),
 *    so models can be changed or rolled back without shipping a new client.
 */

export const AI_PROMPT_VERSION = 'identify-2026.11-2';
const MODEL_IDENTIFY = 'ng-identify';
const MODEL_SYNTHESIZE = 'ng-synthesize';
const MAX_INLINE_BYTES = 18 * 1024 * 1024;
/** The largest file (or set of files) the guide can look at; larger ones can still be named by the explorer. */
export const AI_MAX_BYTES = MAX_INLINE_BYTES;
/** True when these files are too large for the guide to look at (checked before anything is sent). */
/** Videos above this are identified from frames taken through them, not sent whole. */
const VIDEO_WHOLE_MAX = 12 * 1024 * 1024;
/** Too large for the guide even after that: only sounds and photos can be (videos become frames). */
export const tooLargeToAnalyse = (blobs: (Blob | null | undefined)[]) =>
  blobs.filter(b => !(b && /^video\//.test(b.type || ''))).reduce((n, b) => n + (b?.size || 0), 0) > MAX_INLINE_BYTES;
const TIMEOUT_MS = 90_000;

export type Confidence = 'high' | 'medium' | 'low';

export interface Identification {
  commonName: string;
  scientificName: string;
  rank: 'species' | 'genus' | 'family' | 'order' | 'class' | 'kingdom' | 'other';
  confidence: Confidence;
  evidence: string;
}

export interface AnalysisFlags {
  isNatureSubject: boolean;
  fungi: boolean;
  dangerous: boolean;
  sensitiveSpecies: boolean;
  peopleVisible: boolean;
}

export interface AnalysisResult {
  /** Display labels for the organisms present (common names first). Back-compatible with `labels`. */
  taxonomy: string[];
  /** Behaviour + ecology narrative. */
  ecologic: string;
  hashtags: string[];
  /** Location is never inferred by the model: this is the device-provided area (or ""). */
  location: string;
  confidence: Confidence;
  identifications: Identification[];
  flags: AnalysisFlags;
  needsExpertReview: boolean;
  safetyNote: string;
  model: string;
  promptVersion: string;
  /** The server's record of this answer; lets a published post keep the guide's own words. */
  resultId?: string;
}

export class AiError extends Error {
  constructor(message: string, public readonly kind: 'quota' | 'busy' | 'too_large' | 'auth' | 'unavailable' | 'invalid' | 'timeout' | 'offline') {
    super(message);
  }
}

/**
 * A real sign-in token for the guide's server. Someone who arrived straight at an inner page (a
 * search result, a link) may not have a guest sign-in yet: make one quietly instead of failing
 * with "Please sign in again".
 */
export const getApiKey = async (): Promise<string> => {
  try { await (auth as any).authStateReady?.(); } catch { /* older SDK */ }
  if (!auth.currentUser) {
    try { await signInAnonymously(auth); } catch { /* offline or blocked: the server will say so */ }
  }
  const currentUser = auth.currentUser;
  if (currentUser) {
    try { return await currentUser.getIdToken(); } catch { /* fall through */ }
  }
  return "PROXY";
};

/**
 * A few lines of fetch instead of the full Gemini SDK (about 280 KB), so the feed loads fast on
 * slow connections. The server decides prompts, models and limits; the app only names the task.
 */
const client = async () => {
  const token = await getApiKey();
  return {
    models: {
      generateContent: async ({ model, contents }: { model: string; contents: string | { parts: any[] } }) => {
        const parts = typeof contents === 'string' ? [{ text: contents }] : contents.parts;
        const res = await fetch(apiUrl(`/api-proxy/v1beta/models/${encodeURIComponent(model)}:generateContent`), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(await appCheckHeaders()) },
          body: JSON.stringify({ contents: [{ role: 'user', parts }] }),
        });
        const json: any = await res.json().catch(() => ({}));
        if (!res.ok) throw Object.assign(new Error(json?.error?.message || `Request failed (${res.status})`), { status: res.status, reason: json?.error?.reason });
        const text = (json?.candidates?.[0]?.content?.parts || []).map((p: any) => p?.text || '').join('');
        return { text };
      },
    },
  };
};

const toBase64 = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

const classify = (e: any): AiError => {
  const msg = String(e?.message || e || '');
  const status = e?.status || e?.code || (msg.match(/"code":\s*(\d{3})/)?.[1] ? Number(msg.match(/"code":\s*(\d{3})/)![1]) : 0);
  if (e instanceof AiError) return e;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return new AiError("You're offline, so your guide can't look just now.", 'offline');
  // The server's own words for a used-up month (they say what still works and when it returns)
  if (e?.reason === 'allowance') return new AiError(msg, 'quota');
  if (e?.reason === 'unreadable') return new AiError(msg, 'invalid');
  if (status === 429) return new AiError('Your guide is busy just now. Try again in a minute, or name it yourself.', 'busy');
  if (status === 503 && msg) return new AiError(msg, 'unavailable');
  if (status === 413 || /too large/i.test(msg)) return new AiError(/^This clip/.test(msg) ? msg : 'This file is too large to analyse. Try a shorter clip.', 'too_large');
  if (status === 401 || status === 403) return new AiError('Please sign in again to use AI identification.', 'auth');
  // Out of credit or billing switched off upstream: no point retrying; say so plainly
  if (status === 402 || /prepayment credits|billing/i.test(msg)) return new AiError("Your guide can't name things right now. You can still name sightings yourself.", 'unavailable');
  if (/timeout|aborted/i.test(msg)) return new AiError('The analysis took too long. Please try again.', 'timeout');
  // Say what actually went wrong upstream, so it can be put right instead of guessed at
  if (status === 404 || /not found|is not supported|does not exist/i.test(msg)) return new AiError("Your guide's AI model isn't available. You can still name sightings yourself; an admin can change the model in Admin, The guide.", 'unavailable');
  if (status === 400 && msg) return new AiError(`Your guide couldn't read this one (${msg.slice(0, 120)}). You can still name it yourself.`, 'invalid');
  return new AiError('AI identification is temporarily unavailable.', 'unavailable');
};

/** Retries transient failures (busy, 5xx, network) with backoff; never retries quota/auth/size. */
async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let last: AiError | null = null;
  for (let i = 0; i < attempts; i++) {
    try {
      return await Promise.race([
        fn(),
        new Promise<T>((_, rej) => setTimeout(() => rej(new Error('timeout')), TIMEOUT_MS)),
      ]);
    } catch (e) {
      last = classify(e);
      // The server may still be working on it: asking again would pay twice
      if (e instanceof Error && e.message === 'timeout') break;
      const noCredit = last.message.startsWith("Your guide can't name things right now") || last.message.startsWith("Your guide's AI model isn't available") || last.kind === 'invalid';
      if (last.kind === 'auth' || last.kind === 'too_large' || last.kind === 'offline' || last.kind === 'quota' || noCredit) break;
      if (i < attempts - 1) await new Promise(r => setTimeout(r, 800 * Math.pow(2, i) + Math.random() * 300));
    }
  }
  throw last || new AiError('AI identification is temporarily unavailable.', 'unavailable');
}

const normalize = (raw: any, location?: string): AnalysisResult => {
  const ids: Identification[] = (Array.isArray(raw?.identifications) ? raw.identifications : [])
    .filter((i: any) => i && (i.commonName || i.scientificName))
    .slice(0, 6)
    .map((i: any) => ({
      commonName: String(i.commonName || i.scientificName).trim().slice(0, 80),
      scientificName: String(i.scientificName || '').trim().slice(0, 80),
      rank: i.rank || 'other',
      confidence: (['high', 'medium', 'low'].includes(i.confidence) ? i.confidence : 'low') as Confidence,
      evidence: String(i.evidence || '').slice(0, 300),
    }));
  const confidence: Confidence = ['high', 'medium', 'low'].includes(raw?.overallConfidence) ? raw.overallConfidence : (ids[0]?.confidence || 'low');
  const flags: AnalysisFlags = {
    isNatureSubject: raw?.flags?.isNatureSubject !== false,
    fungi: !!raw?.flags?.fungi,
    dangerous: !!raw?.flags?.dangerous,
    sensitiveSpecies: !!raw?.flags?.sensitiveSpecies,
    peopleVisible: !!raw?.flags?.peopleVisible,
  };
  const taxonomy = ids.map(i => i.commonName);
  if (ids[0]?.scientificName && ids[0].scientificName.toLowerCase() !== ids[0].commonName.toLowerCase()) {
    taxonomy.splice(1, 0, ids[0].scientificName);
  }
  const tags = new Set<string>((Array.isArray(raw?.hashtags) ? raw.hashtags : []).map((t: string) => String(t).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')).filter(Boolean));
  ids.slice(0, 2).forEach(i => {
    [i.commonName, i.scientificName].forEach(n => { const t = n.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''); if (t) tags.add(t); });
  });
  return {
    taxonomy: taxonomy.length ? taxonomy : [],
    ecologic: plainText(raw?.ecologic).slice(0, 2000),
    hashtags: [...tags].slice(0, 8),
    location: location && !/^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(location) ? location : '',
    confidence,
    identifications: ids,
    flags,
    needsExpertReview: !!raw?.needsExpertReview || confidence === 'low',
    safetyNote: plainText(raw?.safetyNote).slice(0, 200),
    model: MODEL_IDENTIFY,
    promptVersion: AI_PROMPT_VERSION,
    resultId: typeof raw?.ngResultId === 'string' ? raw.ngResultId : undefined,
  };
};

async function identify(parts: any[], context: string, location?: string): Promise<AnalysisResult> {
  const total = parts.reduce((n, p) => n + (p.inlineData?.data?.length || 0) * 0.75, 0);
  if (total > MAX_INLINE_BYTES) throw new AiError('This file is too large to analyse. Try a shorter clip.', 'too_large');
  const ai = await client();
  return withRetry(async () => {
    const response = await ai.models.generateContent({
      model: MODEL_IDENTIFY,
      contents: { parts: [...parts, { text: `${context}${location && !/^-?\d/.test(location) ? `\nThe explorer is near: ${location} (use only to consider plausible species, never repeat it as fact).` : ''}` }] },
    });
    monthChanged();
    let raw: any;
    try { raw = JSON.parse(response.text || '{}'); } catch { throw new AiError('The AI returned an unreadable answer.', 'invalid'); }
    const result = normalize(raw, location);
    if (!result.taxonomy.length && result.flags.isNatureSubject) throw new AiError('No organism could be identified.', 'invalid');
    return result;
  });
}

export const GenAiService = {
  /** Identify organisms in a single photo, video or sound. Throws AiError on failure. */
  analyzeMedia: async (blob: Blob, type: 'audio' | 'image' | 'video', location?: string): Promise<AnalysisResult> => {
    // A clip too large to send whole is identified from still frames taken through it
    if (type === 'audio' && blob.type && !geminiCanRead(blob.type)) throw new AiError("Your guide can't listen to this sound format. Save it as M4A, MP3 or WAV, or name it yourself.", 'invalid');
    if (type === 'video' && (blob.size > VIDEO_WHOLE_MAX || (blob.type && !geminiCanRead(blob.type)))) {
      const frames = await videoKeyframes(blob, 4);
      if (!frames.length) throw new AiError("This clip couldn't be read here. You can still name it yourself.", 'invalid');
      const parts: any[] = [];
      for (const f of frames) parts.push({ inlineData: { data: await toBase64(f), mimeType: 'image/jpeg' } });
      return identify(parts, 'These are still frames taken through one field video, in order. Identify the organisms and describe the behaviour the frames show.', location);
    }
    const data = await toBase64(blob);
    const ctx = type === 'audio'
      ? 'Identify the sources of the sounds in this field recording (species by call or song where possible).'
      : type === 'video'
        ? 'Identify the organisms in this field video using both what is seen and heard, and describe the behaviour shown.'
        : 'Identify the organisms in this field photo and describe what they are doing.';
    return identify([{ inlineData: { data, mimeType: geminiMime(blob.type || (type === 'image' ? 'image/jpeg' : type === 'audio' ? 'audio/webm' : 'video/webm')) } }], ctx, location);
  },

  /** Identify from a recording plus key frames (photos taken during the recording). */
  analyzeMultimodal: async (mediaBlob: Blob | null, imageBlobs: Blob[], location?: string): Promise<AnalysisResult> => {
    // A long clip from the Lens or the camera roll: send frames from it instead of the whole file
    if (mediaBlob && /^video\//.test(mediaBlob.type || '') && (mediaBlob.size > VIDEO_WHOLE_MAX || !geminiCanRead(mediaBlob.type))) {
      const frames = await videoKeyframes(mediaBlob, 4);
      imageBlobs = [...frames, ...imageBlobs].slice(0, 6);
      mediaBlob = null;
    }
    const parts: any[] = [];
    if (mediaBlob) parts.push({ inlineData: { data: await toBase64(mediaBlob), mimeType: geminiMime(mediaBlob.type) } });
    for (const img of imageBlobs.slice(0, 6)) parts.push({ inlineData: { data: await toBase64(img), mimeType: geminiMime(img.type || 'image/jpeg') } });
    if (!parts.length) throw new AiError('Nothing to analyse.', 'invalid');
    return identify(parts, 'Identify the organisms using the recording first (sounds and movement), and the key-frame photos to confirm visual features. Describe the behaviour.', location);
  },

  /**
   * Structured facts about a species for the research dataset (written once per species, then kept by
   * the server). Returns null on failure. Never fabricates placeholder measurements.
   */
  generateEthologicalDescriptors: async (labels: string[]): Promise<EthologicalDescriptors | null> => {
    if (!labels[0]) return null;
    try {
      const ai = await client();
      return await withRetry(async () => {
        const response = await ai.models.generateContent({ model: 'ng-describe', contents: `Organisms: ${labels[0]}` });
        const parsed = JSON.parse(response.text || '{}');
        return { ...parsed, aiDescriptorVersion: 'describe-2026.12-1/ng-describe' } as EthologicalDescriptors;
      }, 2);
    } catch {
      return null;
    }
  },

  /** Title + summary for a multi-capture post. Throws on failure (caller falls back to no title). */
  synthesizeCollection: async (items: { taxonomy: string[], ecologic: string }[]): Promise<{ title: string, description: string }> => {
    const ai = await client();
    const summaryText = items.map((i, idx) => `Sighting ${idx + 1}: ${i.taxonomy.join(', ') || 'unidentified'}. ${i.ecologic}`).join('\n');
    return withRetry(async () => {
      const response = await ai.models.generateContent({
        model: MODEL_SYNTHESIZE,
        contents: `Write a short title (max 8 words) and a 2–3 sentence summary for this set of nature sightings from one outing. Use only the facts given and do not add species or claims.\n${summaryText}`,
      });
      const r = JSON.parse(response.text || '{}');
      if (!r.title) throw new AiError('No summary produced.', 'invalid');
      return { title: plainText(r.title).slice(0, 120), description: plainText(r.description).slice(0, 1000) };
    }, 2);
  },
};
