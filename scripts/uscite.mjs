// Data di uscita di ogni espansione (l'elenco di TCGdex non è in ordine per le lingue asiatiche).
// Uso: node uscite.mjs <cartella>  → scrive <cartella>/uscite.json  { lingua: { codice: "AAAA-MM-GG" } }
import fs from 'node:fs';
import path from 'node:path';

const API = 'https://api.tcgdex.net/v2';
const LANGS = ['ja', 'ko', 'zh-tw', 'zh-cn', 'it', 'en']; // en: per le espansioni che TCGdex non elenca in italiano
const dir = process.argv[2] || '.';
const getJSON = async (u) => {
  for (let i = 0; i < 4; i++) {
    try { const r = await fetch(u); if (r.ok) return r.json(); if (r.status === 404) return null; } catch { /* riprovo */ }
    await new Promise((res) => setTimeout(res, 1000 * (i + 1)));
  }
  return null;
};
const pool = async (xs, n, fn) => { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < xs.length) { const x = xs[i++]; await fn(x); } })); };

const file = path.join(dir, 'uscite.json');
let old = {};
try { old = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* prima volta */ }
const out = {};
for (const lang of LANGS) {
  const sets = (await getJSON(`${API}/${lang}/sets`)) || [];
  out[lang] = {};
  await pool(sets, 8, async (s) => {
    const known = old[lang]?.[s.id];
    if (known) { out[lang][s.id] = known; return; } // la data di uscita non cambia: la riscarico solo per i set nuovi
    const d = await getJSON(`${API}/${lang}/sets/${encodeURIComponent(s.id)}`);
    if (d?.releaseDate) out[lang][s.id] = d.releaseDate;
  });
  console.log(lang, sets.length, 'espansioni,', Object.keys(out[lang]).length, 'con data');
}
fs.writeFileSync(file, JSON.stringify(out));
