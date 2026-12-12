// Foto di ripiego per le carte giapponesi che su TCGdex non hanno l'immagine:
// per ognuna cerca la stessa carta in italiano/inglese e controlla che il file esista davvero.
// Uso: node foto.mjs <cartella>  → scrive <cartella>/foto-ja.json  { v, m: { codice: "it/serie/set/numero" }, no: { codice: data } }
// Pokémon: stesso Pokémon, PS e illustratore (a parità, stessi danni degli attacchi e stessa rarità).
// Allenatori: il nome giapponese si impara confrontando tutte le stampe dello stesso illustratore.
import fs from 'node:fs';
import path from 'node:path';

const API = 'https://api.tcgdex.net/v2';
const ASSETS = 'https://assets.tcgdex.net/';
const dir = process.argv[2] || '.';
const file = path.join(dir, 'foto-ja.json');
const today = new Date().toISOString().slice(0, 10);
const RETRY_DAYS = 7; // le carte senza corrispondenza le ricontrollo dopo una settimana

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const memo = new Map();
const getJSON = (u) => {
  if (memo.has(u)) return memo.get(u);
  const p = (async () => {
    for (let i = 0; i < 4; i++) {
      try { const r = await fetch(u); if (r.ok) return r.json(); if (r.status === 404) return null; } catch { /* riprovo */ }
      await sleep(800 * (i + 1));
    }
    return null;
  })();
  memo.set(u, p);
  return p;
};
const exists = (() => {
  const seen = new Map();
  return (base) => {
    if (!seen.has(base)) seen.set(base, (async () => {
      for (let i = 0; i < 3; i++) {
        try { const r = await fetch(ASSETS + base + '/low.webp', { method: 'HEAD' }); return r.ok; } catch { await sleep(500); }
      }
      return false;
    })());
    return seen.get(base);
  };
})();
const pool = async (xs, n, fn) => { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < xs.length) { const x = xs[i++]; await fn(x); } })); };
const nums = (id) => { const n = String(id); return /^\d+$/.test(n) ? [...new Set([n, String(Number(n)), n.padStart(3, '0')])] : [n]; };
const folders = (set) => [...new Set([set, set.replace(/\./g, ''), set.replace(/(sv|gg|tg|cc)$/i, '')])];

let old = { m: {}, no: {} };
try { old = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* prima volta */ }
const out = { v: 1, m: { ...old.m }, no: {} };

// serie di ogni espansione inglese (per gli indirizzi delle immagini)
const enSerie = {};
for (const se of (await getJSON(`${API}/en/series`)) || []) {
  const d = await getJSON(`${API}/en/series/${encodeURIComponent(se.id)}`);
  for (const st of d?.sets || []) enSerie[st.id] = se.id;
}
// immagine verificata di una carta inglese: prima la versione italiana, poi l'inglese
async function enImage(card) {
  const set = card.set?.id || card.id.slice(0, card.id.lastIndexOf('-'));
  const se = enSerie[set] || card.image?.split('/')[4];
  if (!se) return null;
  for (const lang of ['it', 'en']) for (const f of folders(set)) for (const n of nums(card.localId)) {
    const b = `${lang}/${se}/${f}/${n}`;
    if (await exists(b)) return b;
  }
  return null;
}

// 1. carte giapponesi senza immagine (e senza file all'indirizzo standard)
const sets = (await getJSON(`${API}/ja/sets`)) || [];
const todo = [];
await pool(sets, 8, async (s) => {
  const d = await getJSON(`${API}/ja/sets/${encodeURIComponent(s.id)}`);
  if (!d) return;
  const se = d.serie?.id;
  await pool(d.cards || [], 4, async (c) => {
    if (c.image || out.m[c.id]) return;
    const noDate = old.no?.[c.id];
    if (noDate && (Date.parse(today) - Date.parse(noDate)) / 864e5 < RETRY_DAYS) { out.no[c.id] = noDate; return; }
    if (se) for (const n of nums(c.localId)) if (await exists(`ja/${se}/${s.id}/${n}`)) return; // il file c'è: lo trova già l'app
    todo.push(c.id);
  });
});
console.log('da cercare:', todo.length, '· già noti:', Object.keys(out.m).length);

// 2. dettagli delle giapponesi
const ja = new Map();
await pool(todo, 16, async (id) => { const d = await getJSON(`${API}/ja/cards/${encodeURIComponent(id)}`); if (d) ja.set(id, d); });
const dmg = (d) => (d.attacks || []).map((a) => String(a.damage ?? '')).join(',');

// 3. Pokémon
let found = 0;
const pokes = [...ja.values()].filter((d) => d.dexId?.length && d.illustrator);
await pool(pokes, 12, async (d) => {
  const list = (await getJSON(`${API}/en/cards?dexId=eq:${d.dexId[0]}&illustrator=eq:${encodeURIComponent(d.illustrator)}`)) || [];
  const cands = [];
  for (const b of list) {
    const e = await getJSON(`${API}/en/cards/${encodeURIComponent(b.id)}`);
    if (!e || (e.hp || null) !== (d.hp || null)) continue;
    const score = (dmg(e) === dmg(d) ? 4 : 0) + (String(e.rarity).toLowerCase() === String(d.rarity).toLowerCase() ? 2 : 0) + (e.image ? 1 : 0);
    cands.push({ e, score });
  }
  cands.sort((a, b) => b.score - a.score);
  for (const { e } of cands) {
    const img = await enImage(e);
    if (img) { out.m[d.id] = img; found++; return; }
  }
});
console.log('Pokémon:', pokes.length, 'cercati,', found, 'trovati');

// 3b. Pokémon senza illustratore (molte espansioni vecchie, spesso con dati incompleti):
//     stesse caratteristiche dove indicate (PS, fase, costo e danni degli attacchi, ritirata),
//     uscita nello stesso periodo (la giapponese esce prima: da 2 mesi prima a 14 mesi dopo)
//     e un solo disegno tra le carte compatibili
const digits = (v) => String(v ?? '').replace(/\D/g, '');
const compatible = (d, e) => {
  if ((e.hp || null) !== (d.hp || null) || (d.stage && e.stage && d.stage !== e.stage)) return false;
  if (d.retreat != null && e.retreat != null && d.retreat !== e.retreat) return false;
  const A = d.attacks || [], B = e.attacks || [];
  if (A.length !== B.length) return false;
  return A.every((a, k) => {
    const b = B[k];
    if (a.cost?.length && b.cost?.length && a.cost.length !== b.cost.length) return false;
    const x = digits(a.damage), y = digits(b.damage);
    return !x || !y || x === y;
  });
};
const setDate = async (lang, id) => (await getJSON(`${API}/${lang}/sets/${encodeURIComponent(id)}`))?.releaseDate || null;
const noIl = [...ja.values()].filter((d) => d.dexId?.length && !d.illustrator && !out.m[d.id] && (d.attacks || []).length);
let found2 = 0;
await pool(noIl, 12, async (d) => {
  const jd = await setDate('ja', d.set?.id || d.id.slice(0, d.id.lastIndexOf('-')));
  if (!jd) return;
  const list = (await getJSON(`${API}/en/cards?dexId=eq:${d.dexId[0]}`)) || [];
  const ok = [];
  for (const b of list) {
    const e = await getJSON(`${API}/en/cards/${encodeURIComponent(b.id)}`);
    if (!e || !e.illustrator || !compatible(d, e)) continue;
    const ed = await setDate('en', e.set?.id);
    const gap = ed ? (Date.parse(ed) - Date.parse(jd)) / 864e5 : NaN;
    if (gap >= -60 && gap <= 420) ok.push(e);
  }
  if (!ok.length || new Set(ok.map((e) => e.illustrator.toLowerCase())).size !== 1) return;
  for (const e of ok.sort((a, b) => !!b.image - !!a.image)) {
    const img = await enImage(e);
    if (img) { out.m[d.id] = img; found2++; return; }
  }
});
console.log('Pokémon senza illustratore:', noIl.length, 'cercati,', found2, 'trovati');

// 4. Allenatori ed Energie speciali. Proposte da due strade, poi tengo solo quelle coerenti:
//    un nome giapponese ↔ un solo nome inglese (così Tera Orb non diventa Ultra Ball, già "presa" da ハイパーボール)
const setOf = (id) => id.slice(0, id.lastIndexOf('-'));
// espansione inglese corrispondente a ogni giapponese, imparata dai Pokémon abbinati sopra
const votes = new Map();
for (const [k, v] of Object.entries(out.m)) {
  const js = setOf(k), es = v.split('/')[2];
  if (!votes.has(js)) votes.set(js, new Map());
  votes.get(js).set(es, (votes.get(js).get(es) || 0) + 1);
}
const twinSets = (js) => {
  const m = votes.get(js);
  if (!m) return new Set();
  const tot = [...m.values()].reduce((a, b) => a + b, 0);
  return new Set([...m].filter(([, n]) => n >= 3 && n / tot >= 0.15).map(([es]) => es));
};
const others = [...ja.values()].filter((d) => (d.category === 'Trainer' || d.category === 'Energy') && d.illustrator && d.name && !out.m[d.id]);
const byIl = async (cat, il, lang = 'en') => ((await getJSON(`${API}/${lang}/cards?category=eq:${cat}&illustrator=eq:${encodeURIComponent(il)}`)) || []);
// a) nome imparato da tutte le stampe giapponesi di quella carta: i nomi inglesi comuni a tutti i loro illustratori
const names = new Map();
await pool([...new Set(others.map((d) => d.name))], 8, async (name) => {
  const cat = others.find((d) => d.name === name).category;
  const prints = (await getJSON(`${API}/ja/cards?name=eq:${encodeURIComponent(name)}`)) || [];
  const ils = new Set();
  for (const pr of prints.slice(0, 30)) { const pd = await getJSON(`${API}/ja/cards/${encodeURIComponent(pr.id)}`); if (pd?.illustrator && pd.name === name) ils.add(pd.illustrator); }
  let cand = null;
  for (const il of ils) {
    const ns = new Set((await byIl(cat, il)).map((c) => c.name));
    cand = cand ? new Set([...cand].filter((n) => ns.has(n))) : ns;
  }
  if (cand) names.set(name, cand);
});
const proposals = [];
await pool(others, 8, async (d) => {
  const all = await byIl(d.category, d.illustrator);
  const ns = names.get(d.name);
  let en = ns && ns.size === 1 ? [...ns][0] : null;
  if (!en) {
    // b) nell'espansione inglese corrispondente, l'unica carta dello stesso illustratore
    //    e nell'espansione giapponese quell'illustratore ha disegnato solo questa carta (uno a uno)
    const ts = twinSets(setOf(d.id));
    const here = all.filter((c) => ts.has(setOf(c.id)) || folders(setOf(c.id)).some((f) => ts.has(f)));
    const hn = new Set(here.map((c) => c.name));
    const jn = new Set((await byIl(d.category, d.illustrator, 'ja')).filter((c) => setOf(c.id) === setOf(d.id)).map((c) => c.name));
    if (hn.size === 1 && jn.size === 1) en = [...hn][0];
  }
  if (en) proposals.push({ d, en, cards: all.filter((c) => c.name === en) });
});
const jaToEn = new Map(), enToJa = new Map();
for (const { d, en } of proposals) {
  (jaToEn.get(d.name) || jaToEn.set(d.name, new Set()).get(d.name)).add(en);
  (enToJa.get(en) || enToJa.set(en, new Set()).get(en)).add(d.name);
}
let tFound = 0;
await pool(proposals, 8, async ({ d, en, cards }) => {
  if (jaToEn.get(d.name).size !== 1 || enToJa.get(en).size !== 1) return;
  for (const c of cards.sort((a, b) => !!b.image - !!a.image)) {
    const img = await enImage(c);
    if (img) { out.m[d.id] = img; tFound++; return; }
  }
});
console.log('Allenatori ed Energie:', others.length, 'cercati,', tFound, 'trovati');

for (const id of todo) if (!out.m[id]) out.no[id] = today;
fs.writeFileSync(file, JSON.stringify(out));
console.log('totale foto di ripiego:', Object.keys(out.m).length, '· senza corrispondenza:', Object.keys(out.no).length);
