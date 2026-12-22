/**
 * One way to ask Gemini for an answer, used by naming, safety checks and text jobs alike.
 *  - sends the thinking level the admin chose for the task (thinking is billed as output);
 *  - if Google refuses an optional field, asks again without it;
 *  - if the model is gone or failing, asks the backup model once;
 *  - if the answer was cut off, asks once more with more room;
 *  - adds up the tokens and rupees of every attempt.
 */
import https from 'https';
import { rupeesFor } from './aiCost.js';

export const BACKUP_MODEL = 'gemini-4-hydrogen';
export const BACKUP_LIVE_MODEL = 'models/gemini-live-1';
const SAFETY_FINISH = /^(SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|IMAGE_SAFETY)$/;
export const THINKING_LEVELS = ['minimal', 'low', 'medium', 'high'];
/** Hydrogen's lowest level is low. */
const levelFor = (model, level) => (level === 'minimal' && /hydrogen/.test(model) ? 'low' : level);

export function post({ apiKey, targetHost, publicHost, timeoutMs = 60_000 }, model, method, body) {
  const payload = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: targetHost, port: 443, method: 'POST', timeout: timeoutMs,
      path: `/v1beta/models/${encodeURIComponent(model)}:${method}`,
      headers: { 'content-type': 'application/json', 'content-length': String(payload.length), 'x-goog-api-key': apiKey, origin: `https://${publicHost}`, referer: `https://${publicHost}/` },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not JSON */ }
        resolve({ status: res.statusCode || 502, json });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(payload);
  });
}

/**
 * Returns { status, json, part, out, finish, blocked, model, inr, usage, attempts, error }.
 * `out` is the parsed JSON answer, or null when there is none to read.
 */
export async function ask(deps, settings, { task, body, level = 'low', detail = null, log = () => {} }) {
  const primary = settings.models[task];
  const send = deps.post || post;
  const usage = { prompt: 0, output: 0, thoughts: 0, cached: 0, total: 0 };
  let inr = 0; let attempts = 0; let last = { status: 502, json: null };
  let model = primary; let plain = false; let room = 1; let backedUp = false;
  const room0 = Number(body.generationConfig?.maxOutputTokens) || 1200;

  while (attempts < 5) {
    const generationConfig = { ...body.generationConfig, maxOutputTokens: Math.round(room0 * room) };
    if (!plain) {
      generationConfig.thinkingConfig = { thinkingLevel: levelFor(model, level).toUpperCase() };
      if (detail) generationConfig.mediaResolution = `MEDIA_RESOLUTION_${detail.toUpperCase()}`;
    } else {
      // Without a level these models think hard, and thinking uses up the answer's room
      generationConfig.maxOutputTokens = Math.max(4096, generationConfig.maxOutputTokens);
    }
    attempts++;
    let error = null;
    try { last = await send(deps, model, 'generateContent', { ...body, generationConfig }); }
    catch (e) { error = String(e?.message || e); last = { status: 502, json: null }; }
    const u = last.json?.usageMetadata;
    if (u) {
      inr += rupeesFor(settings, model, u);
      usage.prompt += u.promptTokenCount || 0; usage.output += u.candidatesTokenCount || 0;
      usage.thoughts += u.thoughtsTokenCount || 0; usage.cached += u.cachedContentTokenCount || 0; usage.total += u.totalTokenCount || 0;
    }
    const said = String(last.json?.error?.message || error || '');
    if (last.status === 400 && !plain && /thinking|media_?resolution|unknown name|invalid json payload/i.test(said)) {
      log('warn', 'gemini refused an optional setting, asking without it', { task, model, reason: said.slice(0, 160) });
      plain = true; continue;
    }
    // No credit (402) or too many requests (429) is about the account, not the model: the backup can't help
    if ((last.status === 404 || last.status >= 500) && !backedUp && model !== BACKUP_MODEL) {
      log('warn', 'gemini model unavailable, asking the backup', { task, model, status: last.status, reason: said.slice(0, 160) });
      backedUp = true; plain = false; model = BACKUP_MODEL; continue;
    }
    const cand = last.json?.candidates?.[0];
    const finish = cand?.finishReason || null;
    const blocked = last.json?.promptFeedback?.blockReason || (SAFETY_FINISH.test(String(finish || '')) ? finish : null);
    const part = cand?.content?.parts?.find(p => typeof p.text === 'string' && p.thought !== true) || null;
    let out = null;
    try { out = part ? JSON.parse(part.text) : null; } catch { /* cut off or unreadable */ }
    if (last.status < 400 && !out && !blocked && room === 1) { room = 2; continue; }
    return { status: last.status, json: last.json, part, out, finish, blocked, model, inr, usage, attempts, error };
  }
  return { status: last.status, json: last.json, part: null, out: null, finish: null, blocked: null, model, inr, usage, attempts, error: 'gave up' };
}
