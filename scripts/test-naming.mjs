#!/usr/bin/env node
/**
 * Try the naming model on photos you already know the names of.
 *
 *   GEMINI_API_KEY=… node scripts/test-naming.mjs photos/ [--limit 100] [--level low] [--detail high]
 *
 * photos/ holds one folder per species, named by its scientific name (or common name):
 *   photos/Pycnonotus cafer/1.jpg   photos/Vulpes vulpes/IMG_2031.jpg
 *
 * It sends exactly what the app sends (same prompt, policy, schema and settings), then prints how many
 * were right to species and to genus, how sure the guide was when wrong, how long it took, and the
 * rupees from Google's own token counts. It spends about ₹1 a photo on your key and stores nothing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { governGenerateBody } from '../server/aiGovernance.js';
import { DEFAULT_SETTINGS as settings } from '../server/settings.js';
import { ask } from '../server/gemini.js';

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf(`--${name}`); return i < 0 ? d : args[i + 1]; };
const root = args[0];
const apiKey = process.env.GEMINI_API_KEY;
if (!root || root.startsWith('--') || !apiKey) { console.error('Usage: GEMINI_API_KEY=… node scripts/test-naming.mjs <folder of species folders> [--limit 100] [--level low] [--detail high]'); process.exit(1); }
const TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.heic': 'image/heic' };
const photos = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory())
  .flatMap(d => fs.readdirSync(path.join(root, d.name)).filter(f => TYPES[path.extname(f).toLowerCase()]).map(f => ({ truth: d.name, file: path.join(root, d.name, f) })))
  .slice(0, Number(opt('limit', 100)));
if (!photos.length) { console.error('No photos found. Put them in one folder per species.'); process.exit(1); }

const plain = (s) => String(s || '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
const level = opt('level', settings.thinking.identify); const detail = opt('detail', null);
const rows = [];
const one = async ({ truth, file }) => {
  const started = Date.now();
  const body = governGenerateBody('ng-identify', { contents: [{ parts: [{ inlineData: { mimeType: TYPES[path.extname(file).toLowerCase()], data: fs.readFileSync(file).toString('base64') } }] }] }, settings);
  const r = await ask({ apiKey, targetHost: 'generativelanguage.googleapis.com', publicHost: 'thenaturegram.com' }, settings, { task: 'identify', body, level, detail });
  const id = r.out?.identifications?.[0] || {};
  const t = plain(truth); const sci = plain(id.scientificName); const common = plain(id.commonName);
  const species = !!t && (sci === t || common === t);
  const row = { file, truth, species, genus: species || (!!sci && t.includes(' ') && sci.split(' ')[0] === t.split(' ')[0]), said: id.scientificName || id.commonName || `nothing (${r.json?.error?.message || r.error || r.finish || r.status})`, sure: r.out?.overallConfidence || '-', inr: r.inr, ms: Date.now() - started, model: r.model };
  rows.push(row);
  console.log(`${row.species ? 'species' : row.genus ? 'genus  ' : 'wrong  '}  ${row.sure.padEnd(6)}  ₹${row.inr.toFixed(2)}  ${(row.ms / 1000).toFixed(1)}s  ${truth} -> ${row.said}`);
};
const queue = [...photos];
await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) await one(queue.shift()).catch(e => console.error(e.message)); }));

const share = (n) => `${n} of ${rows.length} (${Math.round((100 * n) / rows.length)}%)`;
const times = rows.map(r => r.ms).sort((a, b) => a - b);
console.log(`\nModel ${settings.models.identify}, thinking ${level}
Right to species:       ${share(rows.filter(r => r.species).length)}
Right to genus or better: ${share(rows.filter(r => r.genus).length)}
Wrong but sure ("high"): ${share(rows.filter(r => !r.genus && r.sure === 'high').length)}
Answered by the backup: ${rows.filter(r => r.model !== settings.models.identify).length}
Middle time:            ${(times[Math.floor(times.length / 2)] / 1000).toFixed(1)} s
Rupees:                 ₹${rows.reduce((n, r) => n + r.inr, 0).toFixed(2)} in all, ₹${(rows.reduce((n, r) => n + r.inr, 0) / rows.length).toFixed(2)} each, before tax`);
