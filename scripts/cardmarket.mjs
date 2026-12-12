// Prodotto Cardmarket delle carte per cui TCGdex non lo indica (es. Torchic ☆, Diamante & Perla, Generazioni):
// le cerca nell'elenco ufficiale dei prodotti Cardmarket per espansione, nome e attacchi.
// Uso: node cardmarket.mjs <cartella>  → scrive <cartella>/cm-map.json
//   { v: 1, m: { codiceTCGdex: idProduct }, sets: { espansione: { e: [idExpansion…], n: carte, at: data, todo: senza abbinamento } } }
// I prezzi di quei prodotti sono già nel listino giornaliero (latest.json e storico): l'app li usa da lì.
// Tengo solo gli abbinamenti sicuri: un solo prodotto con quel nome e quegli attacchi nell'espansione giusta.
import fs from 'node:fs';
import path from 'node:path';

const API = 'https://api.tcgdex.net/v2';
const PRODUCTS = 'https://downloads.s3.cardmarket.com/productCatalog/productList/products_singles_6.json';
const dir = process.argv[2] || '.';
const file = path.join(dir, 'cm-map.json');
const today = new Date().toISOString().slice(0, 10);
const RETRY_DAYS = 7;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJSON = async (u) => {
  for (let i = 0; i < 4; i++) {
    try { const r = await fetch(u); if (r.ok) return r.json(); if (r.status === 404) return null; } catch { /* riprovo */ }
    await sleep(800 * (i + 1));
  }
  return null;
};
const pool = async (xs, n, fn) => { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < xs.length) { const x = xs[i++]; await fn(x); } })); };

// nomi confrontabili: "Torchic ☆" = "Torchic Gold Star", "Pikachu δ" = "Pikachu δ Delta Species", "Mew-EX" = "Mew EX"
const IGNORE = new Set(['delta', 'species']);
const norm = (s) => String(s || '').toLowerCase()
  .replace(/[☆★]/g, ' gold star ').replace(/δ/g, ' delta ').replace(/◇/g, ' prism star ')
  .normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w && !IGNORE.has(w)).join(' ');
const movesKey = (list) => [...new Set(list.map(norm).filter(Boolean))].sort().join('|');
// "Torchic Gold Star [Fireworks | Spring Back]" → nome e mosse
function parseProduct(name) {
  const m = /^(.*)\[([^[\]]*)\]\s*$/.exec(name);
  return m ? { base: norm(m[1]), moves: movesKey(m[2].split('|')) } : { base: norm(name), moves: '' };
}

let old = { m: {}, sets: {} };
try { old = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* prima volta */ }
const out = { v: 1, m: { ...old.m }, sets: { ...old.sets } };

// 1. prodotti Cardmarket, per espansione e per nome
const products = (await getJSON(PRODUCTS))?.products;
if (!products?.length) throw new Error('Elenco dei prodotti Cardmarket non disponibile');
const prodById = new Map();
const byExp = new Map(); // idExpansion -> [{ id, base, moves }]
const byKey = new Map(); // base|moves -> Set(idExpansion)
for (const p of products) {
  const x = { id: p.idProduct, exp: p.idExpansion, ...parseProduct(p.name) };
  prodById.set(p.idProduct, x);
  if (!byExp.has(x.exp)) byExp.set(x.exp, []);
  byExp.get(x.exp).push(x);
  const k = x.base + '#' + x.moves;
  if (!byKey.has(k)) byKey.set(k, new Set());
  byKey.get(k).add(x.exp);
}
console.log('prodotti Cardmarket:', products.length, '· espansioni:', byExp.size);

// 2. espansioni inglesi da (ri)controllare: nuove, cambiate o con carte ancora senza abbinamento da una settimana
const sets = ((await getJSON(`${API}/en/sets`)) || []).filter((s) => !/^(A\d|B\d|P-A|P-B)/.test(s.id));
const work = [];
await pool(sets, 8, async (s) => {
  const d = await getJSON(`${API}/en/sets/${encodeURIComponent(s.id)}`);
  if (!d?.cards?.length) return;
  const prev = out.sets[s.id];
  const stale = !prev || prev.n !== d.cards.length || (prev.todo > 0 && (Date.parse(today) - Date.parse(prev.at)) / 864e5 >= RETRY_DAYS);
  if (stale) work.push({ id: s.id, cards: d.cards });
});
console.log('espansioni da controllare:', work.length, 'su', sets.length);

// 3. dettagli delle carte: prodotto indicato da TCGdex (serve a riconoscere l'espansione Cardmarket) o nome e mosse
const productOf = (d) => (d.variants_detailed || []).map((v) => v.thirdParty?.cardmarket || v.pricing?.cardmarket?.idProduct).find(Boolean) || d.pricing?.cardmarket?.idProduct || null;
for (const w of work) {
  w.details = [];
  await pool(w.cards, 16, async (c) => {
    const d = await getJSON(`${API}/en/cards/${encodeURIComponent(c.id)}`);
    if (d) w.details.push({ id: d.id, base: norm(d.name), moves: movesKey([...(d.abilities || []), ...(d.attacks || [])].map((a) => a.name)), cat: d.category, prod: productOf(d) });
  });
}

// 4. espansione Cardmarket di ogni espansione TCGdex: prima quelle con prodotti indicati, poi le altre per voto
const claimed = new Set();
for (const s of Object.values(out.sets)) for (const e of s.e || []) claimed.add(e);
const pick = (votes) => {
  const sorted = [...votes].sort((a, b) => b[1] - a[1]);
  if (!sorted.length) return [];
  const top = sorted[0][1];
  return sorted.filter(([, v]) => v >= Math.max(2, top * 0.3)).map(([e]) => e);
};
const withLinks = work.filter((w) => w.details.some((d) => d.prod));
const without = work.filter((w) => !w.details.some((d) => d.prod));
for (const w of withLinks) {
  const votes = new Map();
  for (const d of w.details) { const e = d.prod && prodById.get(d.prod)?.exp; if (e) votes.set(e, (votes.get(e) || 0) + 1); }
  w.exps = pick(votes);
  for (const e of w.exps) claimed.add(e);
}
for (const w of without) {
  const votes = new Map();
  for (const d of w.details) {
    const exps = [...(byKey.get(d.base + '#' + d.moves) || [])].filter((e) => !claimed.has(e));
    for (const e of exps) votes.set(e, (votes.get(e) || 0) + 1 / exps.length);
  }
  w.exps = pick(votes).filter((e) => votes.get(e) >= w.details.length * 0.2); // almeno un quinto delle carte deve corrispondere
  for (const e of w.exps) claimed.add(e);
}
// sottoinsiemi venduti insieme all'espansione madre (es. Shiny Vault dentro Destino Sfuggente): anche espansioni già
// prese, ma solo se contiene la maggior parte dei Pokémon. Niente kit allenatore: ristampe di altre espansioni
for (const w of without) {
  if (w.exps.length || /^tk-/.test(w.id)) continue;
  const poke = w.details.filter((d) => d.cat === 'Pokemon' && d.moves);
  const votes = new Map();
  for (const d of poke) for (const e of byKey.get(d.base + '#' + d.moves) || []) votes.set(e, (votes.get(e) || 0) + 1);
  const best = [...votes].sort((a, b) => b[1] - a[1])[0];
  if (best && poke.length >= 5 && best[1] >= poke.length * 0.6) w.exps = [best[0]];
}

// prodotti che TCGdex dà già ad altre carte: non li riuso. Servono anche quelli delle espansioni non ricontrollate
// oggi che condividono l'espansione Cardmarket (es. Destino Sfuggente per Shiny Vault)
const linked = new Set();
for (const w of work) for (const d of w.details) if (d.prod) linked.add(d.prod);
const usedExps = new Set(work.flatMap((w) => w.exps));
const inWork = new Set(work.map((w) => w.id));
const others = Object.entries(out.sets).filter(([id, s]) => !inWork.has(id) && (s.e || []).some((e) => usedExps.has(e))).map(([id]) => id);
await pool(others, 4, async (id) => {
  const d = await getJSON(`${API}/en/sets/${encodeURIComponent(id)}`);
  await pool(d?.cards || [], 16, async (c) => {
    const x = await getJSON(`${API}/en/cards/${encodeURIComponent(c.id)}`);
    const p = x && productOf(x);
    if (p) linked.add(p);
  });
});

// 5. abbinamento delle carte senza prodotto: un solo prodotto con lo stesso nome (e le stesse mosse) nelle espansioni scelte
let found = 0, missing = 0;
for (const w of work) {
  const cands = w.exps.flatMap((e) => byExp.get(e) || []).filter((p) => !linked.has(p.id));
  let todo = 0;
  for (const d of w.details) {
    if (d.prod) { delete out.m[d.id]; continue; } // TCGdex ora lo indica: non serve più
    let list = cands.filter((p) => p.base === d.base && (!d.moves || p.moves === d.moves));
    if (!d.moves && d.cat === 'Pokemon') list = []; // Pokémon senza mosse nei dati: troppo poco per essere sicuri
    if (list.length === 1) { out.m[d.id] = list[0].id; found++; } else { delete out.m[d.id]; todo++; missing++; }
  }
  out.sets[w.id] = { e: w.exps, n: w.cards.length, at: today, todo };
}
fs.writeFileSync(file, JSON.stringify(out));
console.log('abbinate:', found, '· senza abbinamento:', missing, '· totale nella mappa:', Object.keys(out.m).length);
