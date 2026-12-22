/**
 * One talk with the guide, between the explorer's phone and Gemini Live.
 *  - the clock starts when the guide is really there, not when the phone dials;
 *  - if Google refuses the setup, it is tried again more plainly, then on the backup model;
 *  - at 15 seconds left the guide is asked to finish its thought;
 *  - the running cost is kept from Google's own token counts. Near the talk's share fewer pictures go
 *    through, and at the limit the talk closes.
 */
import WebSocket from 'ws';
import { governLiveSetup, allowedLiveMessage } from './aiGovernance.js';
import { talkMeter } from './aiCost.js';

const WRAP_UP_MS = 15_000;
const WRAP_UP = '[SYSTEM: This talk ends in a few seconds. Finish your thought in one short, warm sentence. Do not start a new topic or ask a question.]';
const BYTES_PER_SECOND = 16_000 * 2 * 4 / 3; // 16 kHz, 16-bit, base64

/** Only so much can be sent: text is short, and sound can't arrive faster than it is spoken. */
export function sizeProblem(msg) {
  if (msg.clientContent || msg.client_content) return JSON.stringify(msg).length > 4000;
  if (msg.toolResponse || msg.tool_response) return JSON.stringify(msg).length > 8000;
  const r = msg.realtimeInput || msg.realtime_input;
  return typeof r?.text === 'string' && r.text.length > 2000;
}

/**
 * dial(): opens a WebSocket to Gemini. onEnd({ ms, spoke, inr, tokens, model, offTask }) runs once.
 */
export function runTalk({ clientWs, dial, settings, leftMs, talkMs, stopInr, talkRupees, idleMs, overWords, onEnd, log = () => {} }) {
  const closeClient = (code, reason) => { try { clientWs.close(code, String(reason || '').slice(0, 120)); } catch { /* gone */ } };
  let target = null; let step = 0; let open = false; let heard = false; let setup = null; let model = null; let meter = null;
  let startedAt = 0; let spoke = false; let speaking = false; let turnOver = false; let finished = false; let offTask = false;
  let wrapDue = false; let wrapped = false; let lastFrame = 0; let audioBytes = 0;
  const queue = []; const timers = new Set();
  const after = (ms, fn) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); return t; };
  let idle = after(idleMs, () => closeClient(4408, 'Session closed after inactivity.'));

  const finish = () => {
    if (finished) return;
    finished = true;
    timers.forEach(clearTimeout); timers.clear(); clearTimeout(idle);
    const ms = startedAt ? Date.now() - startedAt : 0;
    onEnd({ ms, spoke, inr: startedAt && meter ? meter.final(ms, talkMs, talkRupees) : 0, tokens: meter?.tokens() || 0, model, offTask });
  };

  const wrapUp = () => {
    if (wrapped || !heard || finished) return;
    if (speaking) { wrapDue = true; return; } // never cut the guide off mid-sentence
    wrapped = true;
    try { target.send(JSON.stringify({ clientContent: { turns: [{ role: 'user', parts: [{ text: WRAP_UP }] }], turnComplete: true } })); } catch { /* closing */ }
  };

  const begin = () => {
    heard = true; startedAt = Date.now();
    after(Math.max(0, leftMs - WRAP_UP_MS), wrapUp);
    after(leftMs, () => closeClient(4408, overWords()));
  };

  const connect = () => {
    const governed = governLiveSetup(setup, settings, step);
    model = governed.setup.model; meter = talkMeter(settings, model); open = false;
    const ws = dial(); target = ws;
    ws.on('open', () => {
      open = true;
      ws.send(JSON.stringify(governed));
      while (queue.length) ws.send(queue.shift());
    });
    ws.on('message', (data, isBinary) => {
      if (ws !== target || finished) return;
      if (!heard) begin();
      let m = null;
      try { m = JSON.parse(data.toString()); } catch { /* passed on as it is */ }
      const sc = m?.serverContent;
      const talking = !!(sc?.modelTurn?.parts?.length || sc?.outputTranscription?.text);
      if (talking) {
        // Google may report the tokens just after a reply ends, so a reply is closed when the next begins
        if (turnOver) { meter.turnDone(); turnOver = false; }
        spoke = true; speaking = true;
      }
      if (m?.usageMetadata) meter.usage(m.usageMetadata);
      if (sc?.turnComplete || sc?.interrupted) {
        speaking = false;
        if (sc.turnComplete) turnOver = true;
        if (wrapDue && Date.now() - startedAt < leftMs - 5000) { wrapDue = false; wrapUp(); }
      }
      if (clientWs.readyState === WebSocket.OPEN) clientWs.send(data, { binary: isBinary });
      if (meter.rupees() >= stopInr) closeClient(4408, overWords());
    });
    ws.on('close', (code, reason) => {
      if (ws !== target || finished) return;
      const why = reason?.toString() || '';
      if (!heard && step < 2 && clientWs.readyState === WebSocket.OPEN && !/credit|billing|quota/i.test(why)) {
        step++;
        log('warn', 'live setup refused, trying again', { step, model, code, reason: why.slice(0, 160) });
        connect();
        return;
      }
      finish();
      closeClient(code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1011, why);
    });
    ws.on('error', (err) => log('error', 'live upstream error', { error: err.message, model })); // 'close' always follows
  };

  clientWs.isAlive = true;
  clientWs.on('pong', () => { clientWs.isAlive = true; });
  clientWs.on('message', (data) => {
    if (finished) return;
    clientWs.isAlive = true;
    clearTimeout(idle);
    idle = setTimeout(() => closeClient(4408, 'Session closed after inactivity.'), idleMs);
    let msg = null;
    try { msg = JSON.parse(data.toString()); } catch { /* refused below */ }
    if (!setup) {
      // First frame: the admin's model, prompt, policy and tool list replace whatever the app sent
      if (!msg?.setup || typeof msg.setup !== 'object') return closeClient(1008, 'Invalid session setup');
      setup = msg;
      try { connect(); } catch { closeClient(1008, 'Invalid session setup'); }
      return;
    }
    if (!allowedLiveMessage(msg) || sizeProblem(msg)) {
      offTask = true;
      log('warn', 'live message refused', { keys: msg ? Object.keys(msg).slice(0, 5) : null });
      return closeClient(1008, 'Unsupported message');
    }
    const r = msg.realtimeInput || msg.realtime_input;
    if (r) {
      const now = Date.now();
      const elapsed = startedAt ? (now - startedAt) / 1000 : 0;
      const chunks = [r.audio, r.video, ...(Array.isArray(r.mediaChunks || r.media_chunks) ? (r.mediaChunks || r.media_chunks) : [])].filter(Boolean);
      for (const c of chunks) {
        if (/^audio\//.test(String(c.mimeType || c.mime_type || ''))) {
          audioBytes += String(c.data || '').length;
          if (audioBytes / BYTES_PER_SECOND > elapsed + 20) return;
        } else {
          // At most one picture a second; one every eight once most of the talk's share is used
          if (now - lastFrame < ((meter?.rupees() || 0) >= talkRupees * 0.75 ? 8000 : 900)) return;
          lastFrame = now;
        }
      }
    }
    const text = JSON.stringify(msg);
    if (open) target.send(text);
    else if (queue.length < 64) queue.push(text);
    else closeClient(1013, 'Connection busy, retry');
  });
  clientWs.on('close', () => {
    finish();
    try { if (target?.readyState === WebSocket.OPEN) target.close(1000); else target?.terminate(); } catch { /* gone */ }
  });
  clientWs.on('error', () => { finish(); try { target?.terminate(); } catch { /* gone */ } });
}
