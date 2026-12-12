// Unisce le correzioni delle full art inviate dall'app (una segnalazione su GitHub) nel file condiviso.
// Uso: node fullart.mjs <fullart.json> <evento GitHub>
import fs from 'node:fs';

const [file, eventPath] = process.argv.slice(2);
const event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
const body = String(event.issue?.body || '');
const m = /```json\s*([\s\S]*?)```/.exec(body);
if (!m) throw new Error('Nessun blocco di correzioni nel testo');
const incoming = JSON.parse(m[1]);
if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) throw new Error('Formato non valido');

let data = { ov: {} };
try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* primo salvataggio */ }
if (!data.ov || typeof data.ov !== 'object') data.ov = {};

const KEY = /^[\p{L}\p{N} _.+\-|/:'’()&!?,é]{1,200}$/u;
const ID = /^[\w.\-]{1,80}$/;
let n = 0;
for (const [k, o] of Object.entries(incoming).slice(0, 300)) {
  if (!KEY.test(k) || !o || typeof o !== 'object') continue;
  const v = o.v === 1 || o.v === 0 ? o.v : o.v === null ? null : undefined;
  if (v === undefined || !['en', 'ja'].includes(o.bl) || !ID.test(String(o.id || ''))) continue;
  const at = Number(o.at);
  if (!Number.isFinite(at) || at <= 0 || at > Date.now() + 864e5) continue;
  const cur = data.ov[k];
  if (cur && cur.at >= at) continue; // tengo la più recente
  data.ov[k] = { v, bl: o.bl, id: String(o.id), at };
  n++;
}
data.updated = new Date().toISOString();
data.ov = Object.fromEntries(Object.entries(data.ov).sort(([a], [b]) => a.localeCompare(b)));
fs.writeFileSync(file, JSON.stringify(data, null, 1) + '\n');
fs.appendFileSync(process.env.GITHUB_OUTPUT || '/dev/null', `n=${n}\n`);
console.log(`Correzioni salvate: ${n}`);
