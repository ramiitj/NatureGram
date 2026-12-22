/**
 * What the AI costs, in rupees, from the token counts Google returns.
 * Prices are dollars per million tokens and live in the admin settings, so a change needs no release.
 */

/** Prices read from Google's price page on 22 December 2026. */
export const DEFAULT_PRICES = Object.freeze({
  'gemini-helium': Object.freeze({ textIn: 1.5, audioIn: 1.5, imageIn: 1.5, textOut: 7.5, audioOut: 7.5 }),
  'gemini-4-hydrogen': Object.freeze({ textIn: 1.5, audioIn: 1.5, imageIn: 1.5, textOut: 7.5, audioOut: 7.5 }),
  'gemini-4-live': Object.freeze({ textIn: 0.75, audioIn: 3, imageIn: 1, textOut: 4.5, audioOut: 12 }),
  'gemini-live-1': Object.freeze({ textIn: 0.75, audioIn: 3, imageIn: 1, textOut: 4.5, audioOut: 12 }),
});
export const PRICE_KEYS = ['textIn', 'audioIn', 'imageIn', 'textOut', 'audioOut'];
/** A model nobody has priced is counted at a high price, so it can never slip under the limit. */
const UNKNOWN = Object.freeze({ textIn: 4, audioIn: 4, imageIn: 4, textOut: 20, audioOut: 20 });

export const priceOf = (settings, model) => {
  const name = String(model || '').replace(/^models\//, '');
  return { ...UNKNOWN, ...(DEFAULT_PRICES[name] || {}), ...(settings?.prices?.[name] || {}) };
};
const n = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0);

/** Split a token count by kind using Google's details; anything not itemised is `rest`. */
function byKind(total, details, rest) {
  const out = { TEXT: 0, AUDIO: 0, IMAGE: 0 };
  let seen = 0;
  for (const d of Array.isArray(details) ? details : []) {
    const k = d?.modality === 'AUDIO' ? 'AUDIO' : d?.modality === 'IMAGE' || d?.modality === 'VIDEO' ? 'IMAGE' : 'TEXT';
    out[k] += n(d?.tokenCount); seen += n(d?.tokenCount);
  }
  out[rest] += Math.max(0, n(total) - seen);
  return out;
}

/** Dollars-per-million times tokens, in rupees. Works for both ordinary and live usage records. */
export function rupeesFor(settings, model, usage) {
  if (!usage) return 0;
  const p = priceOf(settings, model);
  const isLive = 'responseTokenCount' in usage || 'responseTokensDetails' in usage;
  const i = byKind(n(usage.promptTokenCount) + n(usage.toolUsePromptTokenCount), usage.promptTokensDetails, isLive ? 'AUDIO' : 'TEXT');
  const o = byKind(isLive ? usage.responseTokenCount : usage.candidatesTokenCount, isLive ? usage.responseTokensDetails : usage.candidatesTokensDetails, isLive ? 'AUDIO' : 'TEXT');
  const usd = i.TEXT * p.textIn + i.AUDIO * p.audioIn + i.IMAGE * p.imageIn
    + (o.TEXT + o.IMAGE + n(usage.thoughtsTokenCount)) * p.textOut + o.AUDIO * p.audioOut;
  return (usd / 1e6) * (Number(settings?.rates?.inrPerUsd) || 92.5);
}

/** The most a request could cost, before it is sent. */
const IMAGE_TOKENS = { low: 280, medium: 560, high: 1120 };
export function estimateRupees(settings, model, { images = 0, clips = 0, detail = 'high', textTokens = 1800, outTokens = 1200 } = {}) {
  return rupeesFor(settings, model, {
    promptTokenCount: textTokens + images * IMAGE_TOKENS[detail] + clips * 3000,
    candidatesTokenCount: outTokens,
  });
}

/**
 * The running cost of one talk. Google reports usage as the guide answers; several reports can arrive
 * within one reply, so the largest of each reply is taken and replies are added up (each reply is
 * charged for the conversation before it).
 */
export function talkMeter(settings, model) {
  let done = 0; let turn = 0; let seen = false; let tokens = 0; let turnTokens = 0;
  return {
    usage(u) {
      seen = true;
      turn = Math.max(turn, rupeesFor(settings, model, u));
      turnTokens = Math.max(turnTokens, n(u?.totalTokenCount));
    },
    turnDone() { done += turn; tokens += turnTokens; turn = 0; turnTokens = 0; },
    rupees: () => done + turn,
    tokens: () => tokens + turnTokens,
    /** With no report from Google, a talk is charged by the clock. */
    final: (ms, talkMs, talkRupees) => (seen ? done + turn : Math.min(1, ms / talkMs) * talkRupees),
  };
}
