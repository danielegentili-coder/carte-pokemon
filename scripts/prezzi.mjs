// Raccolta giornaliera dei prezzi Cardmarket di tutte le carte Pokémon singole.
// Uso: node scripts/prezzi.mjs <cartella-dati> [file-price-guide.json]
// Struttura dei dati (ramo "prezzi"):
//   meta.json                 { first, last, updated, shard, products }
//   h/<anno>/<gruppo>.json    { s: primo giorno dell'anno presente (0 = 1 gennaio), t: {idProduct: [centesimi…]}, h: {…} }
//     t = prezzo di tendenza, h = tendenza "holo" (usata per le reverse); 0 = prezzo mancante quel giorno.
//     gruppo = floor(idProduct / SHARD): le carte di una stessa espansione hanno numeri vicini.
//   latest.json               { date, p: {idProduct: [tendenza, tendenza holo] in centesimi} } = i prezzi di oggi in un solo file
import fs from 'node:fs';
import path from 'node:path';

const URL = 'https://downloads.s3.cardmarket.com/productCatalog/priceGuide/price_guide_6.json';
const SHARD = 200;
const SINGLES = 51; // categoria Cardmarket delle carte singole

const dir = process.argv[2] || 'data';
const local = process.argv[3];

const guide = local ? JSON.parse(fs.readFileSync(local, 'utf8')) : await (async () => {
  for (let i = 1; i <= 4; i++) {
    try {
      const r = await fetch(URL);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) {
      console.error(`Tentativo ${i} fallito: ${e.message}`);
      await new Promise((ok) => setTimeout(ok, 15000 * i));
    }
  }
  throw new Error('Impossibile scaricare il listino di Cardmarket');
})();

// Il giorno è quello in cui Cardmarket ha creato il file (ora italiana)
const date = String(guide.createdAt || new Date().toISOString()).slice(0, 10);
const year = +date.slice(0, 4);
const dayIdx = Math.round((Date.UTC(year, +date.slice(5, 7) - 1, +date.slice(8, 10)) - Date.UTC(year, 0, 1)) / 86400000);
const cents = (v) => (typeof v === 'number' && v > 0 ? Math.round(v * 100) : 0);

const shards = new Map();
const load = (g) => {
  if (shards.has(g)) return shards.get(g);
  const f = path.join(dir, 'h', String(year), `${g}.json`);
  const data = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : { s: dayIdx, t: {}, h: {} };
  shards.set(g, data);
  return data;
};
const put = (arrs, id, pos, v) => {
  const a = arrs[id] || (arrs[id] = []);
  while (a.length < pos) a.push(0);
  a[pos] = v;
};

let n = 0;
const latest = {};
for (const p of guide.priceGuides || []) {
  if (p.idCategory !== SINGLES || !p.idProduct) continue;
  const t = cents(p.trend), h = cents(p['trend-holo']);
  if (!t && !h) continue;
  latest[p.idProduct] = h ? [t, h] : [t];
  const sh = load(Math.floor(p.idProduct / SHARD));
  if (dayIdx < sh.s) continue; // giorno più vecchio dell'inizio del file: lo ignoro
  const pos = dayIdx - sh.s;
  put(sh.t, p.idProduct, pos, t);
  if (h || sh.h[p.idProduct]) put(sh.h, p.idProduct, pos, h);
  n++;
}
if (n < 1000) throw new Error(`Listino sospetto: solo ${n} carte con prezzo`);

for (const [g, data] of shards) {
  const f = path.join(dir, 'h', String(year), `${g}.json`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(data));
}
fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify({ date, p: latest }));
const metaFile = path.join(dir, 'meta.json');
const meta = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : {};
meta.first = meta.first && meta.first < date ? meta.first : date;
meta.last = !meta.last || meta.last < date ? date : meta.last;
meta.updated = guide.createdAt;
meta.shard = SHARD;
meta.products = n;
fs.writeFileSync(metaFile, JSON.stringify(meta, null, 1));
console.log(`Prezzi del ${date}: ${n} carte in ${shards.size} file`);
