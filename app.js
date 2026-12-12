'use strict';

/* ============ Configurazione ============ */
const API = 'https://api.tcgdex.net/v2';
const APP_VERSION = 43; // da aumentare a ogni pubblicazione, insieme a version.json, sw.js e index.html
const LANGS = [
  { code: 'it', flag: '🇮🇹', label: 'Italiano' },
  { code: 'ja', flag: '🇯🇵', label: 'Giapponese' },
  { code: 'zh-tw', flag: '🇹🇼', label: 'Cinese trad.' },
  { code: 'zh-cn', flag: '🇨🇳', label: 'Cinese sempl.' },
  { code: 'ko', flag: '🇰🇷', label: 'Coreano' },
];
// Se manca l'immagine in una lingua uso quella di una lingua "sorella" con gli stessi codici set/numeri
const FALLBACK = { it: 'en', ko: 'ja', 'zh-tw': 'ja' };
const FB_LABEL = { en: 'EN', ja: 'JP', it: 'IT', de: 'DE', fr: 'FR', 'zh-tw': 'TW' };
const FB_NAME = { en: 'inglese', ja: 'giapponese', it: 'italiana', de: 'tedesca', fr: 'francese', 'zh-tw': 'cinese' };
const DAY = 86400000;
const BACKUP_FORMAT = 'le-mie-carte';

const langInfo = (c) => LANGS.find((l) => l.code === c) || { code: c, flag: '🏳️', label: c };

/* ============ IndexedDB ============ */
let dbp;
function db() {
  if (!dbp) {
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open('carte', 3);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('owned')) d.createObjectStore('owned', { keyPath: 'key' });
        if (!d.objectStoreNames.contains('cache')) d.createObjectStore('cache', { keyPath: 'url' });
        if (!d.objectStoreNames.contains('wish')) d.createObjectStore('wish', { keyPath: 'key' });
        if (!d.objectStoreNames.contains('hist')) d.createObjectStore('hist', { keyPath: 'date' });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  return dbp;
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    Promise.resolve(fn(s)).then((v) => { out = v; });
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
}
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const idbGet = (store, key) => tx(store, 'readonly', (s) => req(s.get(key)));
const idbAll = (store) => tx(store, 'readonly', (s) => req(s.getAll()));
const idbPut = (store, val) => tx(store, 'readwrite', (s) => { s.put(val); });
const idbDel = (store, key) => tx(store, 'readwrite', (s) => { s.delete(key); });
const idbClear = (store) => tx(store, 'readwrite', (s) => { s.clear(); });

/* ============ Collezione in memoria ============ */
let owned = new Map(); // key -> record
let wish = new Map(); // key -> record della wishlist
async function loadOwned() {
  owned = new Map((await idbAll('owned')).map((r) => [r.key, r]));
  wish = new Map((await idbAll('wish')).map((r) => [r.key, r]));
  await loadHistory();
}
// Carte salvate senza immagine (o prima delle correzioni): la cerco di nuovo dalla loro espansione
async function repairImages() {
  if (localStorage.getItem('imgRepair') === '23') return;
  const groups = new Map();
  for (const [store, map] of [['owned', owned], ['wish', wish]]) {
    for (const r of map.values()) {
      if (r.custom || r.photo || !r.setId || !r.cardId || (r.image && r.imageLang)) continue;
      const k = r.lang + '|' + r.setId;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push([store, r]);
    }
  }
  let changed = false;
  await pool([...groups.entries()], 3, async ([k, list]) => {
    const [lang, setId] = k.split('|');
    const set = await getSet(lang, setId).catch(() => null);
    if (!set) return;
    const byId = new Map(set.cards.map((c) => [c.id, c]));
    for (const [store, r] of list) {
      const c = byId.get(r.cardId);
      if (!c?.image || c.image === r.image) continue;
      const nr = { ...r, image: c.image, imageLang: c.imageLang };
      (store === 'owned' ? owned : wish).set(nr.key, nr);
      await idbPut(store, nr);
      changed = true;
    }
  });
  localStorage.setItem('imgRepair', '23');
  if (changed && ['collezione', 'wishlist'].includes(state.tab) && !state.stack.length) rerender();
}
// Campi della carta che servono anche alla wishlist
const cardFields = (r) => ({
  key: r.key, lang: r.lang, cardId: r.cardId, setId: r.setId, setName: r.setName,
  localId: r.localId, name: r.name, image: r.image || null, imageLang: r.imageLang || null, custom: r.custom || undefined,
});
async function setWish(rec, on, note = '', wv = null, wvLabel = null, langs = null, alts = null) {
  if (on) {
    const w = { ...cardFields(rec), note, wv: wv || undefined, wvLabel: wvLabel || undefined, langs: langs || [rec.lang], alts: alts || {}, addedAt: wish.get(rec.key)?.addedAt || new Date().toISOString(), updatedAt: new Date().toISOString() };
    wish.set(w.key, w);
    await idbPut('wish', w);
  } else if (wish.has(rec.key)) {
    wish.delete(rec.key);
    await idbDel('wish', rec.key);
  }
}
const ownKey = (lang, cardId) => `${lang}:${cardId}`;
async function saveOwned(rec) {
  rec.updatedAt = new Date().toISOString();
  if (rec.qty > 0) {
    owned.set(rec.key, rec);
    await idbPut('owned', rec);
  } else {
    owned.delete(rec.key);
    await idbDel('owned', rec.key);
  }
}

/* ============ Rete con cache offline ============ */
async function getJSON(path, maxAgeDays = 7, force = false) {
  const url = API + path;
  const cached = await idbGet('cache', url).catch(() => null);
  if (cached && !force && Date.now() - cached.at < maxAgeDays * DAY) return cached.data;
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const data = await r.json();
    await idbPut('cache', { url, at: Date.now(), data });
    return data;
  } catch (e) {
    if (cached) return cached.data; // offline: uso la copia salvata
    throw e;
  }
}

// Espansioni inglesi che non aggiungo all'italiano: campioni e promo varie (le carte giganti sì)
const NO_IT = new Set(['sp', 'miscp']);
async function getSets(lang, force) {
  let sets = await getJSON(`/${lang}/sets`, 1, force); // nuove espansioni: le vedo entro un giorno
  sets = Array.isArray(sets) ? sets : [];
  // TCGdex non elenca in italiano alcune espansioni uscite anche in Italia (EX Team Rocket Returns, Legendary Collection…):
  // le aggiungo dall'elenco inglese, con lo stesso codice
  if (lang === 'it') {
    const en = await getJSON('/en/sets', 1, force).catch(() => null);
    const have = new Set(sets.map((x) => x.id));
    if (Array.isArray(en)) sets = sets.concat(en.filter((x) => !have.has(x.id) && !NO_IT.has(x.id) && !IS_POCKET(x.id)).map((x) => ({ ...x, fromFb: 'en' })));
  }
  return sets;
}

async function getSet(lang, setId, force = false) {
  const fb = FALLBACK[lang];
  let set;
  try {
    set = await getJSON(`/${lang}/sets/${encodeURIComponent(setId)}`, 2, force);
  } catch (e) {
    // espansione che esiste solo nella lingua di riserva (aggiunta da getSets): stesso codice, carte di quella lingua
    if (!fb || !/HTTP 404/.test(e.message)) throw e;
    const other = await getJSON(`/${fb}/sets/${encodeURIComponent(setId)}`, 2, force);
    set = { ...other, cards: [] };
  }
  const cards = (set.cards || []).map((c) => ({ ...c, imageLang: c.image ? lang : null }));
  // espansione senza elenco delle carte in questa lingua (molte italiane vecchie su TCGdex): prendo quello della lingua di riserva
  let fromFb = null;
  if (fb && !cards.length) {
    const other = await (fb === 'ja' ? getSet('ja', setId, force) : getJSON(`/${fb}/sets/${encodeURIComponent(setId)}`, 2, force)).catch(() => null);
    if (other?.cards?.length) {
      fromFb = fb;
      // per l'italiano provo prima la foto italiana (indirizzo standard, più sotto): se non c'è si passa da sola all'inglese
      for (const c of other.cards) cards.push({ id: c.id, localId: c.localId, name: c.name, image: lang === 'it' ? null : c.image || null, imageLang: lang === 'it' || !c.image ? null : fb });
    }
  }
  if (fb && !fromFb && cards.some((c) => !c.image || !c.name)) {
    try {
      const other = fb === 'ja' ? await getSet('ja', setId, force) : await getJSON(`/${fb}/sets/${encodeURIComponent(setId)}`, 7, force);
      const byNum = new Map((other.cards || []).map((c) => [c.localId, c]));
      for (const c of cards) {
        const j = byNum.get(c.localId);
        if (!j) continue;
        if (!c.image && j.image) { c.image = j.image; c.imageLang = fb; }
        if (!c.name && j.name) c.name = j.name;
      }
    } catch { /* nessun set giapponese corrispondente */ }
  }
  // nessuna immagine indicata (succede spesso per le giapponesi anche se il file esiste):
  // provo l'indirizzo standard e le sue alternative; se non va, la casella mostra il nome della carta
  if (set.serie?.id) {
    for (const c of cards) if (!c.image && c.localId) { c.image = guessImage(lang, set.serie.id, set.id, c.localId); c.imageLang = lang; c.guessed = true; }
  }
  return { ...set, cards, fromFb };
}

// Immagini: TCGdex a volte le tiene in una cartella diversa (sm7.5 → sm75, swsh9tg → swsh9…)
// o solo in un'altra lingua. Se un indirizzo non va, provo le alternative e mi ricordo quella giusta.
const IMG_RE = /^https:\/\/assets\.tcgdex\.net\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)$/;
const IMG_ALGO = '5'; // cambia quando miglioro la ricerca delle immagini: le vecchie "non trovata" non valgono più
let imgFix = {};
try { imgFix = JSON.parse(localStorage.getItem('imgFix') || '{}'); } catch { imgFix = {}; }
let imgFixT = 0;
function saveImgFix(orig, found) {
  imgFix[orig] = found;
  clearTimeout(imgFixT);
  imgFixT = setTimeout(() => {
    const keys = Object.keys(imgFix);
    if (keys.length > 6000) keys.slice(0, keys.length - 6000).forEach((k) => delete imgFix[k]);
    try { localStorage.setItem('imgFix', JSON.stringify(imgFix)); } catch { /* spazio pieno */ }
  }, 800);
}
function imgAlternatives(base) {
  const m = IMG_RE.exec(base || '');
  if (!m) return [];
  const [, L, S, X, N] = m;
  const strip = X.replace(/(sv|gg|tg|cc)$/i, '');
  const ids = [...new Set([X, X.replace(/\./g, ''), strip, strip.replace(/\./g, '')])];
  const asian = ['ja', 'ko', 'zh-tw', 'zh-cn'].includes(L);
  const langs = [...new Set([L, ...(asian ? ['ja', 'zh-tw'] : ['en', 'it', 'de', 'fr'])])];
  // numero con o senza zeri davanti (1 / 001)
  const nums = /^\d+$/.test(N) ? [...new Set([N, N.padStart(3, '0'), String(Number(N))])] : [N];
  const out = [];
  for (const l of langs) for (const id of ids) for (const n of nums) out.push(`https://assets.tcgdex.net/${l}/${S}/${id}/${n}`);
  return [...new Set(out)].filter((u) => u !== base);
}
// Foto di ripiego delle carte giapponesi, coreane e cinesi già trovate su GitHub (foto.json): si usano subito
let fotoMaps = {};
function fotoFor(base) {
  const m = IMG_RE.exec(base || '');
  const fm = m && fotoMaps[m[1]];
  if (!fm) return null;
  const p = fm[`${m[3]}-${m[4]}`] || (/^\d{1,2}$/.test(m[4]) && fm[`${m[3]}-${m[4].padStart(3, '0')}`]);
  return p ? 'https://assets.tcgdex.net/' + p : null;
}
const img = (base, q = 'low') => {
  if (!base) return '';
  let f = imgFix[base];
  if (!f || f[0] === '-') f = fotoFor(base) || f;
  if (f && f[0] === '-') {
    // "non trovata": vale una settimana, e solo se decisa con il modo di cercare attuale
    const [ver, ts] = f.slice(1).split(':');
    if (ver === IMG_ALGO && Date.now() - Number(ts) < 7 * 864e5) return '';
    f = null;
  }
  return `${f || base}/${q}.webp`;
};
const guessImage = (lang, serieId, setId, localId) => `https://assets.tcgdex.net/${lang}/${encodeURIComponent(serieId)}/${encodeURIComponent(setId)}/${encodeURIComponent(localId)}`;

// Immagine che non si carica: al suo posto metto il nome della carta
document.addEventListener('error', (e) => {
  const im = e.target;
  if (!(im instanceof HTMLImageElement)) return;
  // prova la prossima cartella/lingua possibile
  const mm = /^(https:\/\/assets\.tcgdex\.net\/.+)\/(low|high)\.webp$/.exec(im.src);
  if (mm && !im.src.includes('/logo')) {
    const orig = im.dataset.orig || mm[1];
    if (!im.dataset.orig) {
      im.dataset.orig = orig;
      im.dataset.alts = JSON.stringify(imgAlternatives(orig));
      const ff = fotoFor(orig);
      if (ff && !im.src.startsWith(ff + '/')) { im.dataset.alts = JSON.stringify(imgAlternatives(ff)); im.onload = () => { im.onload = null; markImgLang(im, ff); }; im.src = `${ff}/${mm[2]}.webp`; return; }
    }
    const alts = JSON.parse(im.dataset.alts || '[]');
    const next = alts.shift();
    im.dataset.alts = JSON.stringify(alts);
    if (next) {
      im.onload = () => { saveImgFix(orig, next); im.onload = null; markImgLang(im, next); };
      im.src = `${next}/${mm[2]}.webp`;
      return;
    }
    // un'altra immagine di riserva indicata dalla pagina (es. la prima carta dell'espansione)
    if (im.dataset.next) {
      const nx = im.dataset.next;
      delete im.dataset.next; delete im.dataset.orig; delete im.dataset.itTried; delete im.dataset.rpTried;
      if (navigator.onLine) saveImgFix(orig, '-' + IMG_ALGO + ':' + Date.now());
      im.src = img(nx, mm[2]) || `${nx}/${mm[2]}.webp`;
      return;
    }
    // carta asiatica senza foto: cerco la stessa carta in italiano
    const om = IMG_RE.exec(orig);
    if (om && ['ja', 'ko', 'zh-tw', 'zh-cn'].includes(om[1]) && !im.dataset.itTried) {
      im.dataset.itTried = '1';
      const pad = /^\d+$/.test(om[4]) && om[4].length < 3 ? om[4].padStart(3, '0') : null;
      // prima le foto già trovate ogni giorno su GitHub (foto.json), poi la ricerca sul telefono
      fotoAsia().then(() => fotoFor(orig))
        .then((p) => p || italianTwin(`${om[3]}-${om[4]}`).then((b1) => b1 || (pad ? italianTwin(`${om[3]}-${pad}`) : null))).then((base) => {
        if (!base) { if (navigator.onLine) saveImgFix(orig, '-' + IMG_ALGO + ':' + Date.now()); return showNoImage(im); }
        im.dataset.alts = JSON.stringify(imgAlternatives(base));
        im.onload = () => { saveImgFix(orig, base); im.onload = null; markImgLang(im, base); };
        im.src = `${base}/${mm[2]}.webp`;
      });
      return;
    }
    // ristampa (Collezione Classica, Celebrations…) senza foto: uso la foto della carta originale
    if (om && !['ja', 'ko', 'zh-tw', 'zh-cn'].includes(om[1]) && !im.dataset.rpTried) {
      im.dataset.rpTried = '1';
      reprintTwin(`${om[3]}-${om[4]}`).then((b1) => b1 || (/^\d+$/.test(om[4]) && om[4].length < 3 ? reprintTwin(`${om[3]}-${om[4].padStart(3, '0')}`) : null)).then((base) => {
        if (!base) { if (navigator.onLine) saveImgFix(orig, '-' + IMG_ALGO + ':' + Date.now()); return showNoImage(im); }
        const it = base.replace('assets.tcgdex.net/en/', `assets.tcgdex.net/${om[1]}/`);
        im.dataset.alts = JSON.stringify(imgAlternatives(it));
        im.onload = () => { saveImgFix(orig, it); im.onload = null; };
        im.src = `${it}/${mm[2]}.webp`;
      });
      return;
    }
    if (navigator.onLine) saveImgFix(orig, '-' + IMG_ALGO + ':' + Date.now()); // non trovata: riprovo fra una settimana
  }
  showNoImage(im);
}, true);
// logo o carta dell'espansione caricati (anche dopo aver provato altri indirizzi): nascondo il codice
document.addEventListener('load', (e) => {
  const im = e.target;
  if (im instanceof HTMLImageElement && im.parentNode?.classList?.contains('logo')) im.parentNode.classList.add('ok');
}, true);
function showNoImage(im) {
  if (im.closest('.logo')) { im.remove(); return; }
  if (im.classList.contains('thumb')) { im.style.visibility = 'hidden'; return; }
  const box = im.closest('.tile .img');
  if (box) { box.classList.remove('has'); box.textContent = box.dataset.alt || ''; return; }
  if (im.classList.contains('big')) im.remove();
}
// Lingua dell'immagine mostrata, se diversa da quella della carta (es. "IT" su una carta giapponese)
const urlLang = (u) => /^https:\/\/assets\.tcgdex\.net\/([^/]+)\//.exec(u || '')?.[1] || null;
function markImgLang(im, url) {
  const tile = im.closest('.tile');
  const L = urlLang(url);
  if (!tile || !L || L === tile.dataset.lang || tile.querySelector('.fb')) return;
  tile.insertAdjacentHTML('beforeend', `<div class="fb">${FB_LABEL[L] || L.toUpperCase()}</div>`);
}
// La stessa carta in italiano (stesso Pokémon, PS, illustratore e rarità), per le carte giapponesi senza foto
const twinQueue = [];
let twinRunning = 0;
// Foto di ripiego calcolate ogni giorno da scripts/foto.mjs (ramo "prezzi"); foto-ja.json è la prima versione, solo giapponese
let fotoP = null;
const fotoAsia = () => fotoP || (fotoP = (async () => {
  const d = await getRaw('foto.json', 1).catch(() => null);
  if (d?.v === 2) { for (const l of ['ja', 'ko', 'zh-tw', 'zh-cn']) fotoMaps[l] = d[l]?.m || {}; return; }
  const o = await getRaw('foto-ja.json', 1).catch(() => null);
  if (o?.m) fotoMaps = { ja: o.m };
})().catch(() => { fotoP = null; }));
function italianTwin(jaId) {
  const key = 'twin2:' + jaId;
  const known = localStorage.getItem(key);
  if (known !== null) return Promise.resolve(known || null);
  return new Promise((res) => {
    twinQueue.push(async () => {
      let base = null;
      try {
        // solo Pokémon: Allenatori ed Energie si riconoscono solo da tipo e illustratore, troppo poco (Iper Ball ≠ Pozione)
        const jm = await cardMeta('ja', jaId).catch(() => null);
        const { exact, maybe } = jm?.dex?.length ? await findAlternatives('ja', jaId) : { exact: [], maybe: [] };
        // spesso la giapponese non ha la rarità ("None") e l'italiana sì ("Promo"…): vanno bene anche stesso Pokémon, PS e illustratore
        const noRar = (m) => (identity(m) || '').split('|').slice(1).join('|');
        const k = noRar(jm);
        const loose = k ? maybe.filter((x) => noRar(x.meta) === k) : [];
        const c = exact.find((x) => x.image) || loose.find((x) => x.image) || exact[0] || loose[0];
        if (c?.image) base = c.image.replace('assets.tcgdex.net/en/', 'assets.tcgdex.net/it/');
        else if (c) {
          // il catalogo non indica l'immagine dell'italiana, ma il file spesso c'è: ricostruisco l'indirizzo
          const se = await serieOf('en', c.meta.set);
          if (se && c.localId) base = guessImage('it', se, c.meta.set, c.localId);
        }
        localStorage.setItem(key, base || '');
      } catch { /* rete assente: riprovo un'altra volta */ }
      res(base);
    });
    pumpTwins();
  });
}
// Ristampa: stessa carta (Pokémon o nome, illustratore, PS e attacchi) in un'espansione che ha la foto
function reprintTwin(enId) {
  const key = 'reprint:' + enId;
  const known = localStorage.getItem(key);
  if (known !== null) return Promise.resolve(known || null);
  return new Promise((res) => {
    twinQueue.push(async () => {
      let base = null;
      try {
        const d = await getJSON(`/en/cards/${encodeURIComponent(enId)}`, 30);
        if (d && d.illustrator) {
          // i dati delle ristampe a volte omettono un'abilità o scrivono {gx}: basta che PS uguali e mosse contenute
          const moves = (x) => [...(x.abilities || []), ...(x.attacks || [])].map((a) => String(a.name || '').toLowerCase().replace(/[^a-z0-9]/g, '')).filter(Boolean);
          const same = (x) => (x.hp || null) === (d.hp || null) && moves(d).every((m) => moves(x).includes(m));
          const q = (d.dexId && d.dexId.length ? `dexId=eq:${d.dexId[0]}` : `name=eq:${encodeURIComponent(d.name)}`) + `&illustrator=eq:${encodeURIComponent(d.illustrator)}`;
          const list = ((await getJSON(`/en/cards?${q}`, 30)) || []).filter((c) => c.image && c.id !== enId && !IS_POCKET(c.id));
          for (const c of list) {
            const cd = await getJSON(`/en/cards/${encodeURIComponent(c.id)}`, 30).catch(() => null);
            if (cd && same(cd)) { base = c.image; break; }
          }
        }
        localStorage.setItem(key, base || '');
      } catch { /* rete assente: riprovo un'altra volta */ }
      res(base);
    });
    pumpTwins();
  });
}
function pumpTwins() {
  while (twinRunning < 3 && twinQueue.length) {
    const job = twinQueue.shift();
    twinRunning++;
    job().finally(() => { twinRunning--; pumpTwins(); });
  }
}


/* ============ Varianti e prezzi ============ */
// Prezzi: "tendenza" di Cardmarket in euro, letti dalla scheda di ogni carta su TCGdex.
// Le varianti (normale, reverse, Poké Ball, Master Ball, holo, 1ª edizione…) stanno solo nella scheda della carta.
const PRICE_MAX_AGE = 0.5; // giorni: TCGdex aggiorna i prezzi una volta al giorno
let prices = new Map(); // key -> { vid: prezzo, _def: prezzo della variante principale }
let pricesDate = null;  // data dell'ultimo aggiornamento dei prezzi

const V_TYPE = { normal: 'Normale', normale: 'Normale', reverse: 'Reverse', holo: 'Holo' };
const V_FOIL = { pokeball: 'Poké Ball', 'poké ball': 'Poké Ball', masterball: 'Master Ball', 'master ball': 'Master Ball', cosmo: 'Cosmo', cosmos: 'Cosmo' };
const V_STAMP = { '1st-edition': '1ª edizione', 'logo set': 'timbro del set', 'set logo': 'timbro del set' };
function variantLabel(v) {
  const t = String(v.type || '').toLowerCase();
  const parts = [V_TYPE[t] || (v.type ? v.type[0].toUpperCase() + v.type.slice(1) : 'Normale')];
  if (v.foil) parts.push(V_FOIL[String(v.foil).toLowerCase()] || v.foil);
  if (v.subtype && !/^unlimited$/i.test(v.subtype)) parts.push(v.subtype === 'shadowless' ? 'Shadowless' : v.subtype.replace(/-/g, ' '));
  for (const st of v.stamp || []) parts.push(V_STAMP[String(st).toLowerCase()] || st);
  if (v.size && !/^standard$/i.test(v.size)) parts.push(v.size);
  return parts.join(' · ');
}
// Prezzo di una variante: per le reverse conta il prezzo "holo" del prodotto Cardmarket
function cmPrice(cm, reverse) {
  if (!cm) return null;
  const t = cm.trend > 0 ? cm.trend : null;
  const h = cm['trend-holo'] > 0 ? cm['trend-holo'] : null;
  return reverse ? (h ?? t) : (t ?? h);
}
const hasPricing = (d) => d && ((d.variants_detailed || []).some((v) => v.pricing?.cardmarket) || d.pricing?.cardmarket);

function buildVariants(d) {
  const out = [];
  for (const v of d.variants_detailed || []) {
    const cm = v.pricing?.cardmarket;
    const reverse = /reverse/i.test(v.type || '');
    out.push({
      id: v.variantId || variantLabel(v), label: variantLabel(v), reverse,
      product: v.thirdParty?.cardmarket || cm?.idProduct || null,
      price: cmPrice(cm, reverse),
      avg1: cm?.avg1 ?? null, avg7: cm?.avg7 ?? null, avg30: cm?.avg30 ?? null,
    });
  }
  if (!out.length && d.variants) { // schede vecchie: solo i flag
    const cm = d.pricing?.cardmarket;
    const add = (id, label, reverse) => out.push({ id, label, reverse, product: cm?.idProduct || null, price: cmPrice(cm, reverse), avg1: null, avg7: null, avg30: null });
    if (d.variants.normal) add('normal', 'Normale', false);
    if (d.variants.reverse) add('reverse', 'Reverse', true);
    if (d.variants.holo) add('holo', 'Holo', false);
    if (d.variants.firstEdition) { out.push({ id: 'firstEdition', label: '1ª edizione', price: null }); }
  }
  // stessa etichetta due volte (succede con prodotti doppi): tengo la prima
  const seen = new Set();
  return out.filter((v) => !seen.has(v.label) && seen.add(v.label));
}
const defVariant = (vs) => vs.find((v) => /^normal/i.test(v.label)) || vs[0];

// Prodotto Cardmarket delle carte per cui TCGdex non lo indica, trovato su GitHub nel listino Cardmarket (cm-map.json)
let cmMap = {};
let cmMapP;
function loadCmMap() {
  cmMapP ||= getRaw('cm-map.json', 1).then((d) => { if (d?.m) cmMap = d.m; }).catch(() => {});
  return cmMapP;
}
const cmProd = (id) => (id && cmMap[id]) || null;
// Varianti senza prodotto: uso quello del listino e il suo prezzo di oggi
async function addCmPrices(variants, id) {
  await loadCmMap();
  const prod = cmProd(id);
  if (!prod || variants.some((v) => v.product)) return false;
  const lp = await latestPrices();
  if (!lp?.[prod]) return false;
  if (!variants.some((v) => v.id !== 'firstEdition')) variants.unshift({ id: 'normal', label: 'Normale', reverse: false, avg1: null, avg7: null, avg30: null });
  for (const v of variants) {
    if (v.id === 'firstEdition') continue;
    v.product = prod;
    v.price = priceFromLatest(lp, { prod, rev: v.reverse ? 1 : 0 });
  }
  return true;
}

// Informazioni su varianti e prezzi di una carta del catalogo
const infoCache = new Map();
function cardInfo(lang, cardId, force = false) {
  const k = ownKey(lang, cardId);
  if (!force && infoCache.has(k)) return infoCache.get(k);
  const p = (async () => {
    const path = (l) => `/${l}/cards/${encodeURIComponent(cardId)}`;
    let d = await getJSON(path(lang), PRICE_MAX_AGE, force).catch(() => null);
    let src = lang;
    if (!hasPricing(d) && FALLBACK[lang]) {
      const f = await getJSON(path(FALLBACK[lang]), PRICE_MAX_AGE, force).catch(() => null);
      if (hasPricing(f) || (!d && f)) { d = f; src = FALLBACK[lang]; }
    }
    if (!d) return null;
    const variants = buildVariants(d);
    const cm = (lang === 'it' || lang === 'en') && await addCmPrices(variants, d.id);
    const updated = (d.variants_detailed || []).map((v) => v.pricing?.cardmarket?.updated).find(Boolean) || d.pricing?.cardmarket?.updated || null;
    return {
      variants, updated,
      // per cinese e coreano il prodotto Cardmarket è quello giapponese/inglese: è solo una stima
      estimate: lang === 'zh-tw' || lang === 'zh-cn' || lang === 'ko' || (src !== lang && lang !== 'it'),
      allLangs: lang === 'it' || src === 'en',
      src, cm,
    };
  })();
  infoCache.set(k, p);
  p.then((v) => { if (!v) infoCache.delete(k); else rememberPrices(k, v); }, () => infoCache.delete(k));
  return p;
}
function rememberPrices(key, info) {
  const m = {};
  for (const v of info.variants) if (v.price != null) m[v.id] = v.price;
  const dv = defVariant(info.variants);
  if (dv && dv.price != null) m._def = dv.price;
  if (dv) m._dvid = dv.id;
  // prodotto Cardmarket di ogni variante, per lo storico dal ramo "prezzi"
  m._prod = {};
  for (const v of info.variants) if (v.product) m._prod[v.id] = [v.product, v.reverse ? 1 : 0];
  prices.set(key, m);
}

// Copie per variante. Le carte salvate prima delle varianti hanno tutte le copie in "std" (= variante principale)
const variantQty = (rec) => rec.vq && Object.keys(rec.vq).length ? rec.vq : (rec.qty ? { std: rec.qty } : {});
function priceOf(key, vid) {
  const m = prices.get(key);
  if (!m) return null;
  if (vid === 'std') return m._def ?? null;
  return m[vid] ?? null;
}
/* ---- Carte gradate: ogni copia gradata ha casa, voto, certificato e (se lo sai) il suo valore ---- */
const GRADERS = [
  { k: 'PSA', label: 'PSA' },
  { k: 'BGS', label: 'BGS' },
  { k: 'CGC', label: 'CGC' },
  { k: 'SGC', label: 'SGC' },
  { k: 'TAG', label: 'TAG' },
  { k: 'ACE', label: 'ACE' },
  { k: 'GMA', label: 'GMA' },
  { k: 'altra', label: 'Altra' },
];
const halves = (from, to) => { const o = []; for (let x = from; x >= to; x -= 0.5) o.push(String(x)); return o; };
function gradeOptions(co) {
  const num = (list) => list.map((g) => [g, g]);
  switch (co) {
    case 'PSA': return [['10', '10 Gem Mint'], ['9', '9 Mint'], ['8.5', '8.5'], ['8', '8 NM-MT'], ...num(halves(7.5, 1)), ['A', 'Authentic (senza voto)']];
    case 'BGS': return [['10 BL', '10 Black Label'], ['10 P', '10 Pristine'], ['9.5', '9.5 Gem Mint'], ['9', '9 Mint'], ...num(halves(8.5, 1)), ['A', 'Authentic (senza voto)']];
    case 'CGC': case 'SGC': case 'TAG': return [['10 P', '10 Pristine'], ['10', '10 Gem Mint'], ['9.5', '9.5 Mint+'], ['9', '9 Mint'], ...num(halves(8.5, 1)), ['A', 'Authentic (senza voto)']];
    case 'ACE': case 'GMA': return [...num(['10', '9', '8', '7', '6', '5', '4', '3', '2', '1']), ['A', 'Authentic (senza voto)']];
    default: return [['10 P', '10 Pristine'], ...num(halves(10, 1)), ['A', 'Authentic (senza voto)']];
  }
}
const graderName = (gr) => (gr.co === 'altra' ? (gr.other || 'Altra') : gr.co);
const gradeShort = (gr) => `${graderName(gr)} ${gr.g === 'A' ? 'AUTH' : gr.g}`;
const gradesOf = (rec) => (Array.isArray(rec?.grades) ? rec.grades.filter((g) => g && g.co && g.g) : []);

// Valore delle copie possedute di una carta (null se non si conosce il prezzo)
function cardValue(rec) {
  const gr = gradesOf(rec);
  const valued = gr.filter((g) => g.val != null);
  const extra = valued.reduce((s, g) => s + g.val, 0);
  let tot = 0, known = false;
  if (rec.custom) { if (rec.manualValue != null) { tot = rec.manualValue * (rec.qty || 0); known = true; } }
  else {
    for (const [vid, q] of Object.entries(variantQty(rec))) {
      const pr = priceOf(rec.key, vid);
      if (pr != null) { tot += pr * q; known = true; }
    }
  }
  // le copie gradate con un valore indicato da te contano per quel valore, non per il prezzo da non gradata
  if (valued.length) {
    const q = rec.qty || 0;
    const raw = known && q ? (tot / q) * Math.min(valued.length, q) : 0;
    return Math.max(0, tot - raw) + extra;
  }
  return known ? tot : null;
}
// "Famiglia" di lingue: stessi codici delle carte (it/en/de/fr… → en; ja/ko/zh → ja)
const familyOf = (l) => BASE_LANG[l] || l;
// Carta della wishlist in una lingua accettata (stesso codice nella stessa famiglia di lingue)
function wishIdFor(w, L) {
  if (L === w.lang) return w.cardId;
  return w.alts?.[L] || (familyOf(L) === familyOf(w.lang) ? w.cardId : null);
}
// Prezzo più basso tra le lingue accettate (Cardmarket vende solo italiano e giapponese: le altre sono stime)
function wishBest(w) {
  const langs = w.langs && w.langs.length ? w.langs : [w.lang];
  let best = null;
  for (const L of langs) {
    const id = wishIdFor(w, L);
    if (!id) continue;
    const p = priceOf(ownKey(L, id), L === w.lang ? (w.wv || 'std') : 'std');
    if (p == null) continue;
    const estimate = L !== 'it' && L !== 'ja';
    const cand = { price: p, lang: L, estimate };
    if (!best || (best.estimate && !estimate) || (best.estimate === estimate && p < best.price)) best = cand;
  }
  return best;
}
function wishPrice(w) { return wishBest(w)?.price ?? null; }

const eur = new Intl.NumberFormat('it-IT', { style: 'currency', currency: 'EUR' });
const eur0 = new Intl.NumberFormat('it-IT', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
const fmtEur = (v, round) => (v == null ? '—' : (round && Math.abs(v) >= 1000 ? eur0 : eur).format(v));
const fmtSigned = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + eur.format(Math.abs(v));
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Esegue fn su tutti gli elementi, al massimo n alla volta
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const it = items[i++]; try { await fn(it); } catch { /* una carta non trovata non blocca le altre */ } }
  }));
}

/* ---- Storico: un "fotogramma" al giorno dei prezzi di collezione e wishlist ---- */
let hist = []; // ordinato per data
async function loadHistory() {
  hist = (await idbAll('hist')).sort((a, b) => a.date.localeCompare(b.date));
  const last = hist[hist.length - 1];
  if (last) { // all'avvio uso gli ultimi prezzi salvati, così i valori si vedono subito (anche offline)
    for (const [k, m] of Object.entries(last.cards || {})) if (!prices.has(k)) prices.set(k, m);
    pricesDate = last.at || last.date;
  }
}

/* ---- Storico raccolto ogni giorno da GitHub (ramo "prezzi" del repository) ---- */
const RAW = 'https://raw.githubusercontent.com/danielegentili-coder/carte-pokemon/prezzi/';
async function getRaw(file, maxAgeDays = 0.25) {
  const url = RAW + file;
  const cached = await idbGet('cache', url).catch(() => null);
  if (cached && Date.now() - cached.at < maxAgeDays * DAY) return cached.data;
  try {
    const r = await fetch(url);
    if (r.status === 404) { await idbPut('cache', { url, at: Date.now(), data: null }); return null; }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const data = await r.json();
    await idbPut('cache', { url, at: Date.now(), data });
    return data;
  } catch (e) {
    if (cached) return cached.data;
    throw e;
  }
}
let serverMeta;
async function getServerMeta() {
  if (serverMeta === undefined) serverMeta = getRaw('meta.json').catch(() => null);
  return serverMeta;
}
const shardCache = new Map();
function getShard(year, g) {
  const k = year + '/' + g;
  if (!shardCache.has(k)) shardCache.set(k, getRaw(`h/${year}/${g}.json`, 0.25).catch(() => null));
  return shardCache.get(k);
}
const dayDate = (year, idx) => localDate(new Date(year, 0, 1 + idx));
// Prezzo giorno per giorno di un prodotto Cardmarket: [{ d, v }]
async function serverSeries(product, reverse) {
  const meta = await getServerMeta();
  if (!meta || !product) return [];
  const y0 = +meta.first.slice(0, 4), y1 = +meta.last.slice(0, 4);
  const g = Math.floor(product / (meta.shard || 200));
  const out = [];
  for (let y = y0; y <= y1; y++) {
    const sh = await getShard(y, g);
    if (!sh) continue;
    const t = sh.t?.[product] || [], h = sh.h?.[product] || [];
    const len = Math.max(t.length, h.length);
    for (let i = 0; i < len; i++) {
      const a = t[i] || 0, b = h[i] || 0;
      const c = reverse ? (b || a) : (a || b);
      if (c) out.push({ d: dayDate(y, sh.s + i), v: c / 100 });
    }
  }
  return out;
}
// Unisce lo storico del server con quello salvato sul telefono (vince il server)
function mergeSeries(server, local) {
  const m = new Map(local.map((p) => [p.d, p.v]));
  for (const p of server) m.set(p.d, p.v);
  return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([d, v]) => ({ d, v }));
}
// Storico del valore delle carte che hai OGGI, ai prezzi di ogni giorno (così i grafici seguono solo i prezzi)
async function collectionSeries() {
  const items = [];
  let fixed = 0;
  for (const r of owned.values()) {
    if (r.custom) { fixed += (r.manualValue || 0) * (r.qty || 0); continue; }
    const m = prices.get(r.key) || {};
    for (const [vid0, q] of Object.entries(variantQty(r))) {
      const vid = vid0 === 'std' ? m._dvid : vid0;
      const pr = vid && m._prod?.[vid];
      if (pr) items.push({ prod: pr[0], rev: !!pr[1], q });
      else fixed += (priceOf(r.key, vid0) || 0) * q; // senza storico: conto il prezzo di oggi
    }
  }
  if (!items.length) return [];
  const series = await Promise.all(items.map((it) => serverSeries(it.prod, it.rev).catch(() => [])));
  const days = [...new Set(series.flat().map((p) => p.d))].sort();
  if (!days.length) return [];
  const maps = series.map((sr) => new Map(sr.map((p) => [p.d, p.v])));
  const last = series.map((sr) => (sr.length ? sr[0].v : 0)); // prima del primo prezzo uso il primo noto
  return days.map((d) => {
    let tot = fixed;
    items.forEach((it, i) => { const v = maps[i].get(d); if (v != null) last[i] = v; tot += last[i] * it.q; });
    return { d, v: Math.round(tot * 100) / 100 };
  });
}

const priceJob = { running: false, done: 0, total: 0, listeners: new Set() };
function notifyPrices() { for (const f of priceJob.listeners) f(); }
async function refreshPrices(force = false) {
  if (priceJob.running) return;
  const recs = [...owned.values(), ...wish.values()].filter((r) => !r.custom && r.cardId);
  for (const w of wish.values()) for (const L of w.langs || []) { const id = wishIdFor(w, L); if (id && L !== w.lang) recs.push({ key: ownKey(L, id), lang: L, cardId: id }); }
  const uniq = [...new Map(recs.map((r) => [r.key, r])).values()];
  priceJob.running = true; priceJob.done = 0; priceJob.total = uniq.length; notifyPrices();
  try {
    await pool(uniq, 6, async (r) => {
      await cardInfo(r.lang, r.cardId, force).finally(() => { priceJob.done++; if (priceJob.done % 5 === 0) notifyPrices(); });
    });
    await saveSnapshot();
    localStorage.setItem('lastPriceRun', localDate());
  } finally {
    priceJob.running = false; notifyPrices();
  }
}
function collectionTotals() {
  let value = 0, priced = 0, unpriced = 0, paid = 0, paidValue = 0;
  for (const r of owned.values()) {
    const v = cardValue(r);
    if (v == null) { unpriced++; continue; }
    value += v; priced++;
    if (r.paid != null) { paid += r.paid; paidValue += v; }
  }
  let wishTotal = 0;
  for (const w of wish.values()) wishTotal += wishPrice(w) || 0;
  return { value, priced, unpriced, paid, paidValue, wishTotal };
}
async function saveSnapshot() {
  const t = collectionTotals();
  const cards = {};
  for (const k of new Set([...owned.keys(), ...wish.keys()])) if (prices.has(k)) cards[k] = prices.get(k);
  const snap = { date: localDate(), at: new Date().toISOString(), value: Math.round(t.value * 100) / 100, wish: Math.round(t.wishTotal * 100) / 100, n: owned.size, cards };
  await idbPut('hist', snap);
  hist = hist.filter((h) => h.date !== snap.date).concat(snap).sort((a, b) => a.date.localeCompare(b.date));
  pricesDate = snap.at;
}


/* ============ Stessa carta in lingue diverse e rarità ============ */
// Il catalogo non collega le traduzioni di una carta: le riconosco da Pokémon (n° Pokédex), illustratore e PS,
// oppure, per Allenatori ed Energie, da tipo e illustratore. Italiano e inglese hanno gli stessi codici;
// giapponese, cinese e coreano condividono i codici giapponesi.
const BASE_LANG = { it: 'en', ja: 'ja', 'zh-tw': 'ja', 'zh-cn': 'ja', ko: 'ja' };
const IS_POCKET = (id) => /^(A\d|B\d|P-A|P-B)/.test(id); // Pokémon TCG Pocket: gioco digitale, escluso
const RARITY_GROUPS = [
  { k: 'holo', label: 'Olografica rara', r: ['Holo Rare', 'Rare Holo'] },
  { k: 'holov', label: 'Olografica rara V', r: ['Holo Rare V'] },
  { k: 'vmax', label: 'Olografica rara VMAX', r: ['Holo Rare VMAX'] },
  { k: 'vstar', label: 'Olografica rara VSTAR', r: ['Holo Rare VSTAR'] },
  { k: 'double', label: 'Rara doppia', r: ['Double rare'] },
  { k: 'triple', label: 'Tripla rara (solo giapponese)', r: ['Triple Rare'] },
  { k: 'illus', label: 'Rara illustrazione', r: ['Illustration rare'] },
  { k: 'sir', label: 'Rara illustrazione speciale', r: ['Special illustration rare'] },
  { k: 'ultra', label: 'Ultrarara', r: ['Ultra Rare'] },
  { k: 'hyper', label: 'Rara iper (oro)', r: ['Hyper rare'] },
  { k: 'megahyper', label: 'Mega iper rara', r: ['Mega Hyper Rare'] },
  { k: 'megaattack', label: 'Mega attacco rara', r: ['Mega Attack Rare'] },
  { k: 'secret', label: 'Segreta rara', r: ['Secret Rare'] },
  { k: 'shiny', label: 'Rara cromatica', r: ['Shiny rare', 'Shiny rare V', 'Shiny rare VMAX', 'Rare Shining'] },
  { k: 'shinyultra', label: 'Ultrarara cromatica', r: ['Shiny Ultra Rare'] },
  { k: 'ace', label: 'Asso tattico', r: ['ACE SPEC Rare'] },
  { k: 'radiant', label: 'Rara lucente', r: ['Radiant Rare'] },
  { k: 'amazing', label: 'Rara sorprendente', r: ['Amazing Rare'] },
  { k: 'chr', label: 'Character Rare (solo giapponese)', r: ['Character Rare'] },
  { k: 'csr', label: 'Character Super Rare (solo giapponese)', r: ['Character Super Rare'] },
  { k: 'lvx', label: 'Olografica rara LV.X', r: ['Rare Holo LV.X'] },
  { k: 'prime', label: 'Rara PRIME', r: ['Rare PRIME'] },
  { k: 'legend', label: 'LEGEND', r: ['LEGEND'] },
  { k: 'classic', label: 'Classic Collection', r: ['Classic Collection'] },
  { k: 'fat', label: 'Allenatore full art', r: ['Full Art Trainer'] },
  { k: 'pikachu', label: 'Pikachu Rare', r: ['Pikachu Rare'] },
  { k: 'bw', label: 'Rara Bianco e Nero', r: ['Black White Rare'] },
  { k: 'rgb', label: 'RGB Rare', r: ['RGB Rare'] },
  { k: 'futur', label: 'Futuristic Rare', r: ['Futuristic Rare'] },
  // troppe carte per contarle su tutte le espansioni: solo per espansione
  { k: 'rare', label: 'Rara', r: ['Rare'], heavy: true },
  { k: 'uncommon', label: 'Non comune', r: ['Uncommon'], heavy: true },
  { k: 'common', label: 'Comune', r: ['Common'], heavy: true },
  { k: 'promo', label: 'Promo', r: ['Promo'] },
];
const R2G = new Map(RARITY_GROUPS.flatMap((g) => g.r.map((r) => [r.toLowerCase(), g])));
const groupOf = (rarity) => R2G.get(String(rarity || '').toLowerCase()) || null;

// Dati essenziali di una carta (rarità, identità, prodotto Cardmarket), salvati per 30 giorni
const metaMem = new Map();
function cardMeta(lang, id) {
  const bl = familyOf(lang);
  const k = bl + ':' + id;
  if (metaMem.has(k)) return metaMem.get(k);
  const pr = (async () => {
    const ck = 'meta:' + k;
    const cached = await idbGet('cache', ck).catch(() => null);
    if (cached && Date.now() - cached.at < 30 * DAY) return cached.data;
    let d;
    try {
      const r = await fetch(`${API}/${bl}/cards/${encodeURIComponent(id)}`);
      if (r.status === 404) d = null;
      else if (!r.ok) throw new Error('HTTP ' + r.status);
      else d = await r.json();
    } catch (e) { if (cached) return cached.data; throw e; }
    const vs = d ? buildVariants(d) : [];
    const dv = defVariant(vs);
    const m = d && {
      r: d.rarity || null, c: d.category || null, tt: d.trainerType || d.energyType || null,
      dex: d.dexId || null, il: d.illustrator || null, hp: d.hp || null,
      name: d.name || null, set: d.set?.id || null, setName: d.set?.name || null, localId: d.localId,
      img: d.image || null, prod: dv?.product || (bl === 'en' && cmProd(d.id)) || null, rev: dv?.reverse ? 1 : 0,
    };
    await idbPut('cache', { url: ck, at: Date.now(), data: m });
    return m;
  })();
  metaMem.set(k, pr);
  pr.catch(() => metaMem.delete(k));
  return pr;
}
const normIl = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
function identity(m) {
  if (!m || !m.il) return null; // senza illustratore non posso riconoscerla
  const g = groupOf(m.r);
  const who = m.dex && m.dex.length ? 'P' + [...m.dex].sort((a, b) => a - b).join('+') + '/' + (m.hp || '') : String(m.c || '').slice(0, 1) + '/' + (m.tt || '');
  return [g ? g.k : String(m.r || '').toLowerCase(), who, normIl(m.il)].join('|');
}

/* ---- Full art: riconosciute dalla rarità, correggibili a mano carta per carta ---- */
const FA_GROUPS = ['illus', 'sir', 'ultra', 'hyper', 'megahyper', 'shinyultra', 'secret', 'chr', 'csr', 'fat'];
const FA_RAW = ['shiny rare v', 'shiny rare vmax']; // le V cromatiche di Destino Splendente sono full art
const FULLART = { k: 'fullart', label: 'Full art', r: [] };
let faChanged = false; // una correzione fatta nella scheda della carta: le liste delle full art vanno ricalcolate
let faOv = {};
try { faOv = JSON.parse(localStorage.getItem('faOv') || '{}'); } catch { faOv = {}; }
// la correzione vale per la stessa carta in tutte le lingue (stessa "identità")
const faKeyOf = (m, bl, id) => identity(m) || `c:${bl}:${id}`;
const faAuto = (m) => { const g = groupOf(m?.r); return !!(g && FA_GROUPS.includes(g.k)) || FA_RAW.includes(String(m?.r || '').toLowerCase()); };
// Correzioni salvate "nell'app": file condiviso sul ramo "correzioni", valido per tutti i telefoni
const FA_SHARED_URL = 'https://raw.githubusercontent.com/danielegentili-coder/carte-pokemon/correzioni/fullart.json';
const FA_ISSUE_URL = 'https://github.com/danielegentili-coder/carte-pokemon/issues/new';
let faShared = {};
try { faShared = JSON.parse(localStorage.getItem('faShared') || '{}'); } catch { faShared = {}; }
// la correzione più recente tra telefono e app; v: null = "automatico"
function faEntry(k) {
  const a = faOv[k], b = faShared[k];
  const o = !a ? b : !b ? a : (a.at >= b.at ? a : b);
  return o && o.v != null ? o : null;
}
function faOverride(m, bl, id) { const o = faEntry(faKeyOf(m, bl, id)) || faEntry(`c:${bl}:${id}`); return o ? !!o.v : null; }
function isFullArt(m, bl, id) { const o = faOverride(m, bl, id); return o != null ? o : faAuto(m); }
function saveFaOv() { localStorage.setItem('faOv', JSON.stringify(faOv)); rarMem.delete('fullart'); localStorage.removeItem('rar:fullart'); }
function setFullArt(m, bl, id, v, save = true) {
  const k = faKeyOf(m, bl, id);
  delete faOv[`c:${bl}:${id}`];
  const auto = v == null || v === faAuto(m);
  if (auto && !(faShared[k] && faShared[k].v != null)) delete faOv[k];
  else faOv[k] = { v: auto ? null : (v ? 1 : 0), bl, id, at: Date.now() };
  if (save) saveFaOv();
}
// correzioni fatte su questo telefono e non ancora salvate nell'app
const faPendingKeys = () => Object.keys(faOv).filter((k) => {
  const o = faOv[k];
  if (o.bl === 'custom' || !o.id) return false;
  return (faShared[k]?.v ?? null) !== (o.v ?? null);
});
const faIsPending = (m, bl, id) => faPendingKeys().includes(faKeyOf(m, bl, id));
async function loadFaShared() {
  try {
    const r = await fetch(FA_SHARED_URL + '?t=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) return; // 404 = nessuna correzione ancora salvata
    const d = await r.json();
    faShared = d && d.ov && typeof d.ov === 'object' ? d.ov : {};
    localStorage.setItem('faShared', JSON.stringify(faShared));
    // quelle ormai salvate nell'app non servono più sul telefono
    let changed = false;
    for (const [k, o] of Object.entries(faOv)) {
      const sh = faShared[k];
      if (sh && (sh.v ?? null) === (o.v ?? null) && sh.at >= o.at) { delete faOv[k]; changed = true; }
    }
    if (changed) localStorage.setItem('faOv', JSON.stringify(faOv));
    rarMem.delete('fullart');
  } catch { /* offline: uso la copia salvata */ }
}
const faUnsent = () => faPendingKeys().filter((k) => !faOv[k].sent).length;
// Cambia "full art sì/no" a tante carte insieme: items = [{ lang, id }]
async function bulkFullArt(items, v) {
  await pool(items, 6, async ({ lang, id }) => {
    const m = await cardMeta(lang, id).catch(() => null);
    setFullArt(m, familyOf(lang), id, v, false);
  });
  saveFaOv();
  faChanged = true;
}
// Selezione multipla sulle caselle di una griglia; la barra in basso prende il posto delle schede
function startSelect({ root, attr, actions, after }) {
  const sel = new Set();
  const tiles = () => [...root.querySelectorAll(`.tile[${attr}]`)];
  root.classList.add('selecting');
  document.body.classList.add('selmode');
  const bar = document.createElement('div');
  bar.className = 'selbar';
  view.appendChild(bar);
  const stop = () => {
    root.removeEventListener('click', onClick, true);
    root.classList.remove('selecting');
    document.body.classList.remove('selmode');
    tiles().forEach((t) => t.classList.remove('sel'));
    bar.remove();
  };
  const done = (n) => {
    // finito: propongo di salvare nell'app (il tocco sul pulsante apre GitHub)
    root.removeEventListener('click', onClick, true);
    root.classList.remove('selecting');
    const paintDone = () => {
      const left = faUnsent();
      bar.innerHTML = `<div class="sb-top"><b>${n} carte aggiornate su questo telefono</b></div>
        <div class="sb-acts">${left ? `<button class="btn" data-a="send">${icon('up')}Salva nell'app${left > 50 ? ` (${left})` : ''}</button>` : ''}<button class="btn secondary" data-a="close">${left ? 'Più tardi' : 'Chiudi'}</button></div>`;
      bar.querySelector('[data-a="close"]').onclick = () => { stop(); after?.(); };
      const sb = bar.querySelector('[data-a="send"]');
      if (sb) sb.onclick = () => { sendFullArt(); paintDone(); if (!faUnsent()) { toast('Premi “Submit new issue” su GitHub'); } };
    };
    paintDone();
  };
  // con migliaia di carte non ridisegno la griglia: cambio solo la casella toccata e la barra
  let total = tiles().length;
  const paint = () => {
    bar.innerHTML = `<div class="sb-top"><b>${sel.size ? `${sel.size} selezionat${sel.size === 1 ? 'a' : 'e'}` : 'Tocca le carte'}</b>
        <button class="linkbtn" data-a="all">${sel.size && sel.size === total ? 'Nessuna' : 'Tutte'}</button><button class="linkbtn" data-a="x">Annulla</button></div>
      <div class="sb-acts">${actions.map((a, i) => `<button class="btn${a.secondary ? ' secondary' : ''}" data-i="${i}"${sel.size ? '' : ' disabled'}>${a.label}</button>`).join('')}</div>`;
    bar.querySelector('[data-a="x"]').onclick = stop;
    bar.querySelector('[data-a="all"]').onclick = () => {
      const ts = tiles(); total = ts.length;
      const none = sel.size === total;
      sel.clear();
      ts.forEach((t) => { if (!none) sel.add(t.getAttribute(attr)); t.classList.toggle('sel', !none); });
      paint();
    };
    bar.querySelectorAll('[data-i]').forEach((b) => {
      b.onclick = async () => {
        const n = sel.size;
        bar.querySelectorAll('button').forEach((x) => { x.disabled = true; });
        b.innerHTML = '<span class="spin sm"></span>';
        await actions[Number(b.dataset.i)].run([...sel]);
        done(n);
      };
    });
  };
  const onClick = (e) => {
    const t = e.target.closest(`.tile[${attr}]`);
    if (!t || !root.contains(t)) return;
    e.stopPropagation(); e.preventDefault();
    const id = t.getAttribute(attr);
    if (sel.has(id)) sel.delete(id); else sel.add(id);
    t.classList.toggle('sel', sel.has(id));
    paint();
  };
  root.addEventListener('click', onClick, true);
  paint();
  return stop;
}

// Apre GitHub con la segnalazione già pronta: basta premere "Submit new issue"
function sendFullArt() {
  const keys = faPendingKeys().sort((a, b) => (faOv[a].sent ? 1 : 0) - (faOv[b].sent ? 1 : 0));
  if (!keys.length) { toast('Nessuna correzione da salvare'); return 0; }
  const pick = {};
  let url = '';
  for (const k of keys) {
    const o = faOv[k];
    const next = { ...pick, [k]: { v: o.v ?? null, bl: o.bl, id: o.id, at: o.at } };
    const body = `Correzioni delle full art inviate dall'app «Le mie carte». Premi "Submit new issue" senza cambiare il testo: si salvano da sole.\n\n\`\`\`json\n${JSON.stringify(next)}\n\`\`\``;
    const u = `${FA_ISSUE_URL}?title=${encodeURIComponent(`[full art] ${Object.keys(next).length === 1 ? "1 correzione" : Object.keys(next).length + " correzioni"}`)}&body=${encodeURIComponent(body)}`;
    if (u.length > 7500 && Object.keys(pick).length) break;
    pick[k] = next[k]; url = u;
  }
  for (const k of Object.keys(pick)) faOv[k].sent = Date.now();
  localStorage.setItem('faOv', JSON.stringify(faOv));
  window.open(url, '_blank');
  return Object.keys(pick).length;
}
// Tutte le full art di tutte le espansioni (unione delle rarità full art + correzioni)
async function fullArtConcepts(onProgress) {
  const parts = [...FA_GROUPS.map((k) => RARITY_GROUPS.find((g) => g.k === k)), { k: 'fa:shinyv', label: 'Cromatiche V', r: ['Shiny rare V', 'Shiny rare VMAX'] }];
  const byK = new Map();
  let i = 0;
  for (const g of parts) {
    i++;
    let list = rarMem.get(g.k);
    if (!list) {
      list = await rarityConcepts(g, (d, t) => onProgress?.(d, t, `${g.label} · ${i}/${parts.length}`));
      rarMem.set(g.k, list);
      if (!g.k.startsWith('fa:')) localStorage.setItem('rar:' + g.k, JSON.stringify({ ...summary(list), at: Date.now() }));
    }
    for (const c of list) byK.set(c.idk, c);
  }
  const lp = await latestPrices();
  for (const k of new Set([...Object.keys(faOv), ...Object.keys(faShared)])) {
    const o = faEntry(k);
    if (!o) continue;
    if (!o.v && byK.has(k)) byK.delete(k);
    if (o.v && !byK.has(k) && o.bl && o.id && o.bl !== 'custom') {
      const m = await cardMeta(o.bl, o.id).catch(() => null);
      if (!m) continue;
      const lang = o.bl === 'en' ? 'it' : o.bl;
      byK.set(k, { idk: k, members: [{ lang, id: o.id, key: ownKey(lang, o.id), name: m.name, image: m.img, set: m.set, setName: m.setName || '', localId: m.localId, price: priceFromLatest(lp, m) }] });
    }
  }
  // carte senza identità tolte a mano
  for (const [k, c] of byK) { if (k.startsWith('solo:')) { const m0 = c.members[0]; const o = faEntry(`c:${familyOf(m0.lang)}:${m0.id}`); if (o && !o.v) byK.delete(k); } }
  return finishConcepts([...byK.values()], await ownedIdentities());
}
// Quali tra queste carte (collezione o wishlist) sono full art
async function fullArtKeys(recs) {
  const out = new Set();
  await pool(recs, 8, async (r) => {
    if (r.custom || !r.cardId) { if (faEntry(`c:custom:${r.key}`)?.v) out.add(r.key); return; }
    const m = await cardMeta(r.lang, r.cardId).catch(() => null);
    if (isFullArt(m, familyOf(r.lang), r.cardId)) out.add(r.key);
  });
  return out;
}

// Prezzi di oggi di tutte le carte (dal ramo "prezzi"): { idProduct: [tendenza, holo] in centesimi }
let latestP;
function latestPrices() {
  if (latestP === undefined) latestP = getRaw('latest.json', 0.5).then((d) => d?.p || null).catch(() => null);
  return latestP;
}
const priceFromLatest = (lp, m) => {
  const prod = m?.prod || (m?.set && cmProd(`${m.set}-${m.localId}`));
  if (!lp || !prod || !lp[prod]) return null;
  const [t, h] = lp[prod];
  const c = m.rev ? (h || t) : (t || h);
  return c ? c / 100 : null;
};

// Le tue carte, per identità: identità -> [chiavi delle carte possedute]
async function ownedIdentities(onProgress) {
  const out = new Map();
  const recs = [...owned.values()].filter((r) => !r.custom && r.cardId);
  let done = 0;
  await pool(recs, 8, async (r) => {
    const m = await cardMeta(r.lang, r.cardId).catch(() => null);
    done++; onProgress?.(done, recs.length);
    const idk = identity(m);
    if (idk) { if (!out.has(idk)) out.set(idk, []); out.get(idk).push(r.key); }
  });
  return out;
}

// Tutte le carte di una rarità, in italiano e giapponese, raggruppate per identità
async function rarityConcepts(group, onProgress) {
  const lists = [];
  for (const bl of ['en', 'ja']) {
    for (const r of group.r) {
      const l = await getJSON(`/${bl}/cards?rarity=eq:${encodeURIComponent(r)}`, 7).catch(() => []);
      for (const c of l || []) if (!IS_POCKET(c.id)) lists.push({ bl, id: c.id, name: c.name, image: c.image });
    }
  }
  // nomi italiani (e quali carte esistono davvero in italiano)
  const itList = await getJSON('/it/cards', 3).catch(() => null);
  const itNames = itList ? new Map(itList.map((c) => [c.id, c])) : null;
  const items = lists.filter((x) => x.bl === 'ja' || !itNames || itNames.has(x.id));
  const [lp, mine] = await Promise.all([latestPrices(), ownedIdentities()]);
  const concepts = new Map();
  let done = 0;
  await pool(items, 8, async (x) => {
    const m = await cardMeta(x.bl, x.id).catch(() => null);
    done++; if (onProgress && done % 10 === 0) onProgress(done, items.length);
    const lang = x.bl === 'en' ? 'it' : 'ja';
    const it = itNames?.get(x.id);
    const member = {
      lang, id: x.id, key: ownKey(lang, x.id), name: (lang === 'it' && it?.name) || x.name, image: (lang === 'it' && it?.image) || x.image || m?.img || null,
      set: m?.set || x.id.slice(0, x.id.lastIndexOf('-')), setName: m?.setName || '', localId: m?.localId || x.id.split('-').pop(),
      price: priceFromLatest(lp, m),
    };
    const idk = identity(m) || 'solo:' + member.key;
    if (!concepts.has(idk)) concepts.set(idk, { idk, members: [] });
    concepts.get(idk).members.push(member);
  });
  onProgress?.(items.length, items.length);
  return finishConcepts([...concepts.values()], mine);
}
function finishConcepts(list, mine) {
  for (const c of list) {
    c.ownedKeys = [...(mine.get(c.idk) || []), ...c.members.filter((m) => owned.has(m.key)).map((m) => m.key)];
    c.ownedKeys = [...new Set(c.ownedKeys)];
    const priced = c.members.filter((m) => m.price != null).sort((a, b) => a.price - b.price);
    c.best = priced[0] || null;
    c.show = c.members.find((m) => m.lang === 'it' && m.image) || c.members.find((m) => m.image) || c.members[0];
  }
  return list.sort((a, b) => (a.show.set || '').localeCompare(b.show.set || '') || numSort(a.show.localId, b.show.localId));
}
const summary = (cs) => {
  const have = cs.filter((c) => c.ownedKeys.length).length;
  const miss = cs.filter((c) => !c.ownedKeys.length);
  return { total: cs.length, have, missValue: miss.reduce((s, c) => s + (c.best?.price || 0), 0), unpriced: miss.filter((c) => !c.best).length };
};

/* ============ Utilità UI ============ */
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const view = $('#view');
function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, ms);
}
const icon = (id, cls = 'i') => `<svg class="${cls}"><use href="#i-${id}"/></svg>`;
const loading = (t) => `<div class="loading"><span class="spin"></span>${esc(t)}</div>`;
// Disegno per gli stati vuoti: tre carte a ventaglio
const EMPTY_ART = `<svg class="art" viewBox="0 0 132 112" fill="none">
  <rect x="18" y="20" width="52" height="72" rx="7" transform="rotate(-12 44 56)" fill="var(--bg-2)" stroke="var(--line-2)"/>
  <rect x="62" y="20" width="52" height="72" rx="7" transform="rotate(12 88 56)" fill="var(--bg-2)" stroke="var(--line-2)"/>
  <rect x="40" y="12" width="52" height="74" rx="7" fill="var(--surface)" stroke="var(--line-2)"/>
  <circle cx="66" cy="49" r="13" fill="none" stroke="var(--accent)" stroke-width="3"/>
  <path d="M53 49h26" stroke="var(--accent)" stroke-width="3"/><circle cx="66" cy="49" r="4" fill="var(--surface)" stroke="var(--accent)" stroke-width="3"/>
</svg>`;
function emptyHTML(title, text, btns = '') {
  return `<div class="empty">${EMPTY_ART}<h3>${title}</h3><p>${text}</p>${btns ? `<div class="btns">${btns}</div>` : ''}</div>`;
}
function goTab(tab) { document.querySelector(`.tabs button[data-tab="${tab}"]`).click(); }
function updateWishDot() {
  const b = document.querySelector('.tabs button[data-tab="wishlist"]');
  let d = b.querySelector('.dot');
  if (!wish.size) { d?.remove(); return; }
  if (!d) { d = document.createElement('span'); d.className = 'dot'; b.appendChild(d); }
  d.textContent = wish.size;
}
const numSort = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });


/* ============ Grafico a linea (valore nel tempo) ============ */
// points: [{ d: 'YYYY-MM-DD', v: numero }] in ordine di data. Una sola serie: niente legenda.
function lineChart(points, { height = 150, fmt = fmtEur } = {}) {
  const wrap = document.createElement('div');
  wrap.className = 'chart';
  if (points.length < 2) {
    wrap.innerHTML = `<div class="chart-empty">${icon('info')}<span>${points.length ? 'Primo valore salvato oggi.' : 'Ancora nessun valore salvato.'} Il grafico si riempie da solo giorno dopo giorno.</span></div>`;
    return wrap;
  }
  const W = 600, H = height, padT = 14, padB = 22, padX = 6;
  const ts = points.map((p) => Date.parse(p.d + 'T12:00:00'));
  const vs = points.map((p) => p.v);
  let lo = Math.min(...vs), hi = Math.max(...vs);
  if (hi - lo < 0.01) { lo -= 1; hi += 1; }
  const pad = (hi - lo) * 0.12; lo = Math.max(0, lo - pad); hi += pad;
  const t0 = ts[0], t1 = ts[ts.length - 1];
  const x = (t) => padX + ((t - t0) / (t1 - t0 || 1)) * (W - padX * 2);
  const y = (v) => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB);
  const pts = points.map((p, i) => [x(ts[i]), y(p.v)]);
  const line = pts.map((q, i) => (i ? 'L' : 'M') + q[0].toFixed(1) + ' ' + q[1].toFixed(1)).join(' ');
  const area = line + ` L${pts[pts.length - 1][0].toFixed(1)} ${H - padB} L${pts[0][0].toFixed(1)} ${H - padB} Z`;
  const dfmt = (t, long) => new Date(t).toLocaleDateString('it-IT', long ? { day: 'numeric', month: 'long', year: 'numeric' } : { day: 'numeric', month: 'short' });
  const last = pts[pts.length - 1];
  const gid = 'g' + Math.random().toString(36).slice(2, 8);
  wrap.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Andamento del valore da ${dfmt(t0, true)} a ${dfmt(t1, true)}">
      <defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--series)" stop-opacity=".18"/><stop offset="1" stop-color="var(--series)" stop-opacity="0"/></linearGradient></defs>
      <line class="base" x1="0" x2="${W}" y1="${H - padB}" y2="${H - padB}"/>
      <path d="${area}" fill="url(#${gid})"/>
      <path class="ln" d="${line}" vector-effect="non-scaling-stroke"/>
      <line class="cross" y1="${padT - 6}" y2="${H - padB}" vector-effect="non-scaling-stroke" hidden/>
    </svg>
    <span class="dot last" style="left:${(last[0] / W) * 100}%;top:${(last[1] / H) * 100}%"></span>
    <span class="dot hov" hidden></span>
    <div class="axis"><span>${dfmt(t0)}</span><span>${dfmt(t1)}</span></div>
    <div class="tip" hidden></div>`;
  const svg = wrap.querySelector('svg'), cross = wrap.querySelector('.cross'), tip = wrap.querySelector('.tip'), hov = wrap.querySelector('.dot.hov');
  const show = (clientX) => {
    const r = svg.getBoundingClientRect();
    const fx = ((clientX - r.left) / r.width) * W;
    let best = 0;
    for (let i = 1; i < pts.length; i++) if (Math.abs(pts[i][0] - fx) < Math.abs(pts[best][0] - fx)) best = i;
    const [px, py] = pts[best];
    cross.setAttribute('x1', px); cross.setAttribute('x2', px); cross.hidden = false;
    hov.hidden = false; hov.style.left = (px / W) * 100 + '%'; hov.style.top = (py / H) * 100 + '%';
    tip.hidden = false;
    tip.innerHTML = '<b></b><span></span>';
    tip.firstChild.textContent = fmt(points[best].v);
    tip.lastChild.textContent = dfmt(ts[best], true);
    const left = Math.min(Math.max((px / W) * r.width, tip.offsetWidth / 2), r.width - tip.offsetWidth / 2);
    tip.style.left = left + 'px';
  };
  const hide = () => { cross.hidden = true; tip.hidden = true; hov.hidden = true; };
  wrap.addEventListener('pointerdown', (e) => show(e.clientX));
  wrap.addEventListener('pointermove', (e) => show(e.clientX));
  wrap.addEventListener('pointerleave', hide);
  wrap.addEventListener('pointerup', (e) => { if (e.pointerType !== 'mouse') setTimeout(hide, 1600); });
  return wrap;
}

/* ============ Stato e navigazione ============ */
const state = {
  tab: 'collezione',
  lang: localStorage.getItem('lang') || 'it',
  colLang: 'all',
  stack: [], // per il "Indietro" dentro il catalogo
};

function setTitle(t, canBack) {
  $('#title').textContent = t;
  // larghezza "visiva": i caratteri giapponesi/cinesi/coreani valgono doppio
  const w = [...String(t)].reduce((n, ch) => n + (/[\u2E80-\uFFEF]/.test(ch) ? 2 : 1), 0);
  $('#title').classList.toggle('long', w > 18);
  $('#title').classList.toggle('xlong', w > 28);
  document.title = t + ' · Le mie carte';
  $('#back').hidden = !canBack;
}
/* Navigazione: ogni pagina aperta dentro una scheda è una voce della cronologia,
   così funzionano il pulsante Indietro, lo swipe dal bordo e il gesto nativo. */
let pendingTab = null;
let lastPopAt = 0;
const scrolls = []; // posizione di scorrimento di ogni livello, da ripristinare tornando indietro

function switchTab(tab) {
  state.tab = tab;
  state.stack = [];
  document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('active', x.dataset.tab === tab));
  render();
  window.scrollTo(0, 0);
}
function goBack() { if (state.stack.length) history.back(); }
$('#back').onclick = goBack;

window.addEventListener('popstate', (e) => {
  lastPopAt = Date.now();
  const dlg = $('#cardDialog');
  if (dlg.open) dlg.close();
  const depth = Math.min(e.state?.depth || 0, state.stack.length);
  state.stack.length = depth;
  if (pendingTab) { const t = pendingTab; pendingTab = null; switchTab(t); return; }
  render();
  restoreScroll(scrolls[depth] || 0);
});
function restoreScroll(y) {
  // le pagine si disegnano in modo asincrono: riprovo finché la pagina è abbastanza lunga
  let n = 0;
  const tryIt = () => {
    if (document.documentElement.scrollHeight - innerHeight >= y || n++ > 80) { window.scrollTo(0, y); return; }
    setTimeout(tryIt, 25);
  };
  tryIt();
}

document.querySelectorAll('.tabs button').forEach((b) => {
  b.onclick = () => {
    if (state.stack.length) { pendingTab = b.dataset.tab; history.go(-state.stack.length); }
    else switchTab(b.dataset.tab);
  };
});

function render() {
  view.dataset.token = ''; // ferma i caricamenti di prezzi della pagina precedente
  const top = state.stack[state.stack.length - 1];
  if (top) return top();
  document.body.classList.remove('selmode');
  ({ collezione: renderCollection, wishlist: renderWishlist, catalogo: renderCatalog, aggiungi: renderManual, backup: renderBackup })[state.tab]();
}
// Ridisegna la pagina restando allo stesso punto (dopo aver salvato una carta, all'arrivo dei prezzi…)
function rerender(fn = render) {
  const y = window.scrollY;
  fn();
  restoreScroll(y);
}
function push(fn) {
  scrolls[state.stack.length] = window.scrollY;
  state.stack.push(fn);
  history.pushState({ depth: state.stack.length }, '');
  fn();
  window.scrollTo(0, 0);
}
history.replaceState({ depth: 0 }, '');

/* Swipe dal bordo sinistro verso destra = Indietro (la pagina segue il dito) */
(function edgeSwipe() {
  const EDGE = 30;
  let g = null;
  const layers = () => [$('.top'), view];
  const move = (x, anim) => {
    for (const el of layers()) {
      el.style.transition = anim ? 'transform .25s cubic-bezier(.2,.8,.2,1)' : 'none';
      el.style.transform = x ? `translateX(${x}px)` : '';
    }
  };
  document.addEventListener('touchstart', (e) => {
    if (!state.stack.length || $('#cardDialog').open || e.touches.length > 1) return;
    const t = e.touches[0];
    if (t.clientX > EDGE) return;
    g = { x: t.clientX, y: t.clientY, t0: Date.now(), dx: 0, on: false };
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (!g) return;
    const t = e.touches[0];
    const dx = t.clientX - g.x, dy = t.clientY - g.y;
    if (!g.on) {
      if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) { g = null; return; } // sta scorrendo in verticale
      if (dx > 8) { g.on = true; document.body.classList.add('swiping'); }
    }
    if (g.on) { g.dx = Math.max(0, dx); move(g.dx); e.preventDefault(); }
  }, { passive: false });
  const end = (cancel) => {
    if (!g) return;
    const cur = g; g = null;
    document.body.classList.remove('swiping');
    if (!cur.on) return;
    const fast = cur.dx / Math.max(1, Date.now() - cur.t0) > 0.5;
    if (!cancel && (cur.dx > innerWidth * 0.3 || (fast && cur.dx > 40))) {
      move(innerWidth, true);
      setTimeout(() => {
        if (lastPopAt < cur.t0) goBack(); // se il telefono è già tornato indietro da solo non lo rifaccio
        setTimeout(() => move(0, false), 30);
      }, 200);
    } else move(0, true);
  };
  document.addEventListener('touchend', () => end(false));
  document.addEventListener('touchcancel', () => end(true));
})();

function langChips(current, onPick, withAll) {
  const all = withAll ? [{ code: 'all', flag: '🌏', label: 'Tutte' }, ...LANGS] : LANGS;
  const wrap = document.createElement('div');
  wrap.className = 'langs';
  for (const l of all) {
    const b = document.createElement('button');
    b.className = 'chip' + (l.code === current ? ' active' : '');
    b.innerHTML = `<span class="flag">${l.flag}</span>${esc(l.label)}`;
    b.onclick = () => onPick(l.code);
    wrap.appendChild(b);
  }
  return wrap;
}

// price: undefined = non mostrare; altrimenti la chiave con cui cercare il prezzo (vedi paintPrices)
function tileHTML(c, rec, wished, priceKey, priceMode = 'unit') {
  const q = rec ? rec.qty : 0;
  const src = rec && rec.photo ? rec.photo : img(c.image);
  const alt = c.name || c.localId || '';
  const shownLang = rec && rec.photo ? null : (urlLang(src) || c.imageLang);
  return `
    <div class="tile${q ? ' owned' : ''}" data-id="${esc(c.id)}" data-lang="${esc(c.lang || '')}">
      <div class="img${src ? ' has' : ''}" data-alt="${esc(alt)}">${src ? `<img loading="lazy" src="${esc(src)}" alt="">` : esc(alt)}</div>
      ${q ? `<div class="qty">${q}</div>` : ''}
      ${gradesOf(rec).length ? `<div class="grade">${esc(gradeShort(gradesOf(rec)[0]))}${gradesOf(rec).length > 1 ? ` +${gradesOf(rec).length - 1}` : ''}</div>` : ''}
      ${wished && !q ? `<div class="wish">${icon('star-fill')}</div>` : ''}
      ${shownLang && shownLang !== c.lang && FB_LABEL[shownLang] ? `<div class="fb">${FB_LABEL[shownLang]}</div>` : ''}
      <div class="cap">${c.localId ? `<b>${esc(c.localId)}</b> ` : ''}${esc(c.name || '')}</div>
      ${priceKey ? `<div class="pr" data-pk="${esc(priceKey)}" data-pm="${priceMode}"></div>` : ''}
    </div>`;
}
// Scrive i prezzi nei riquadri: "unit" = variante principale, "owned" = valore delle copie possedute
function paintPrices(root = view) {
  root.querySelectorAll('.pr[data-pk]').forEach((el) => {
    const k = el.dataset.pk;
    let v = null;
    if (el.dataset.pm === 'owned') { const r = owned.get(k); v = r ? cardValue(r) : null; }
    else if (el.dataset.pm === 'wish') {
      const w = wish.get(k); const b = w ? wishBest(w) : null; v = b?.price ?? null;
      if (b && (w.langs || []).length > 1) { el.innerHTML = `${b.estimate ? '≈ ' : ''}${fmtEur(b.price)} <span class="fl">${langInfo(b.lang).flag}</span>`; el.classList.remove('none'); return; }
    }
    else v = priceOf(k, 'std');
    el.textContent = v == null ? (prices.has(k) ? 'senza prezzo' : '') : fmtEur(v);
    el.classList.toggle('none', v == null);
  });
}

/* ============ Valore della collezione ============ */
const RANGES = [['1M', 31], ['3M', 92], ['1A', 366], ['Tutto', 1e6]];
const rangeFrom = (r) => localDate(new Date(Date.now() - RANGES.find((x) => x[0] === r)[1] * DAY));
let colSeries = null; // storico della collezione calcolato dai prezzi del server (null = non ancora)
let colSeriesKey = '';
function valuePoints() {
  const t = collectionTotals();
  const today = localDate();
  let pts;
  if (colSeries && colSeries.length) {
    // prima dell'inizio della raccolta sul server uso i valori salvati sul telefono
    const first = colSeries[0].d;
    pts = hist.filter((h) => h.date < first).map((h) => ({ d: h.date, v: h.value })).concat(colSeries);
  } else pts = hist.map((h) => ({ d: h.date, v: h.value }));
  pts = pts.filter((p) => p.d !== today);
  if (t.priced) pts.push({ d: today, v: t.value });
  return pts.filter((p) => p.d >= rangeFrom(state.range || '3M'));
}
function valueCardHTML(pts) {
  const t = collectionTotals();
  const range = state.range || '3M';
  const first = pts[0];
  const delta = pts.length >= 2 ? t.value - first.v : null;
  const pct = delta != null && first.v > 0 ? (delta / first.v) * 100 : null;
  const job = priceJob.running ? `<span class="spin sm"></span>Aggiorno i prezzi ${priceJob.done}/${priceJob.total}…` : pricesDate ? `Cardmarket, prezzo di tendenza · ${new Date(pricesDate).toLocaleString('it-IT', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : 'Prezzi non ancora scaricati';
  let filt = '';
  if (state.colLang !== 'all') {
    const l = langInfo(state.colLang);
    const fv = [...owned.values()].filter((r) => r.lang === state.colLang).reduce((s, r) => s + (cardValue(r) || 0), 0);
    filt = `<div class="vc-row"><span>${l.flag} Solo ${l.label.toLowerCase()}</span><b>${fmtEur(fv)}</b></div>`;
  }
  return `
    <div class="vc-head">
      <div><div class="vc-label">Valore della collezione</div>
      <div class="vc-big">${t.priced || !priceJob.running ? fmtEur(t.value, true) : '…'}</div>
      ${delta != null ? `<div class="delta ${delta > 0.004 ? 'up' : delta < -0.004 ? 'down' : ''}">${delta > 0.004 ? '▲' : delta < -0.004 ? '▼' : '■'} ${fmtSigned(delta)}${pct != null ? ` (${pct >= 0 ? '+' : '−'}${Math.abs(pct).toFixed(1).replace('.', ',')}%)` : ''} <span>da ${new Date(first.d + 'T12:00').toLocaleDateString('it-IT', { day: 'numeric', month: 'short' })}</span></div>` : ''}
      </div>
      <div class="seg" role="tablist">${RANGES.map(([r]) => `<button data-range="${r}" class="${r === range ? 'on' : ''}">${r}</button>`).join('')}</div>
    </div>
    <div id="vcChart"></div>
    ${colSeries && colSeries.length ? '<div class="vc-cap">Le carte che hai oggi, ai prezzi di ogni giorno: il grafico segue solo i prezzi, non le carte aggiunte.</div>' : ''}
    ${filt}
    ${t.paid ? `<div class="vc-row"><span>Pagato (carte con prezzo pagato)</span><b>${fmtEur(t.paid)}</b></div><div class="vc-row"><span>Guadagno o perdita</span><b class="${t.paidValue - t.paid >= 0 ? 'pos' : 'neg'}">${fmtSigned(t.paidValue - t.paid)}</b></div>` : ''}
    ${t.unpriced ? `<div class="vc-row muted"><span>Carte senza prezzo (non contate)</span><b>${t.unpriced}</b></div>` : ''}
    <div class="vc-foot"><span>${job}</span>${priceJob.running ? '' : `<button class="btn ghost small" id="vcRefresh">${icon('refresh')}Aggiorna</button>`}</div>`;
}
function drawValueCard() {
  const box = $('#valueCard');
  if (!box) return;
  const pts = valuePoints();
  box.innerHTML = valueCardHTML(pts);
  $('#vcChart').appendChild(lineChart(pts));
  box.querySelectorAll('[data-range]').forEach((b) => { b.onclick = () => { state.range = b.dataset.range; drawValueCard(); }; });
  const rb = $('#vcRefresh');
  if (rb) rb.onclick = () => { serverMeta = undefined; shardCache.clear(); colSeries = null; colSeriesKey = ''; refreshPrices(true); };
  // avviso se la raccolta giornaliera su GitHub si è fermata
  getServerMeta().then((meta) => {
    if (!meta?.last || !$('#valueCard') || $('#valueCard .vc-warn')) return;
    const days = Math.round((Date.parse(localDate() + 'T12:00') - Date.parse(meta.last + 'T12:00')) / DAY);
    if (days < 3) return;
    const w = document.createElement('div');
    w.className = 'vc-warn';
    w.innerHTML = `${icon('info')}<span>Lo storico dei prezzi non si aggiorna da ${days} giorni (ultimo: ${new Date(meta.last + 'T12:00').toLocaleDateString('it-IT', { day: 'numeric', month: 'long' })}). Probabilmente GitHub ha messo in pausa la raccolta: apri la pagina e tocca <b>Enable workflow</b>, poi <b>Run workflow</b>.<br><a href="https://github.com/danielegentili-coder/carte-pokemon/actions/workflows/prezzi.yml" target="_blank" rel="noopener">Apri la raccolta prezzi su GitHub</a></span>`;
    $('#valueCard .vc-foot').before(w);
  }).catch(() => {});
  // storico dal server: lo calcolo una volta per composizione della collezione
  const key = [...owned.values()].map((r) => r.key + JSON.stringify(variantQty(r))).join('|') + '#' + prices.size;
  if (key !== colSeriesKey && !priceJob.running) {
    colSeriesKey = key;
    collectionSeries().then((sr) => { colSeries = sr; if ($('#valueCard') && colSeriesKey === key) drawValueCard(); }).catch(() => {});
  }
}

/* ============ Collezione ============ */
function renderCollection() {
  setTitle('La mia collezione', false);
  const all = [...owned.values()];
  const list = all.filter((r) => state.colLang === 'all' || r.lang === state.colLang);
  const copies = list.reduce((s, r) => s + r.qty, 0);
  const sets = new Set(list.map((r) => r.lang + '|' + (r.setId || r.setName)));
  const sort = state.colSort || 'set';
  const mode = state.colMode || 'mine';

  view.innerHTML = `
    ${all.length ? '<div class="value-card" id="valueCard"></div>' : ''}
    ${all.length ? `<div class="seg wide" id="colMode"><button data-mode="mine" class="${mode === 'mine' ? 'on' : ''}">Le mie carte</button><button data-mode="miss" class="${mode === 'miss' ? 'on' : ''}">Mancanti per rarità</button></div>` : ''}
    <div id="mineBox"${mode === 'miss' ? ' hidden' : ''}>
    <div class="stats">
      <div class="stat"><b>${list.length}</b><span>carte diverse</span></div>
      <div class="stat"><b>${copies}</b><span>copie totali</span></div>
      <div class="stat"><b>${sets.size}</b><span>espansioni</span></div>
    </div>
    <div class="row" style="gap:8px">
      <input type="search" id="q" placeholder="Cerca per nome, numero o set" value="${esc(state.colQ || '')}">
      <div class="seg" style="flex:none"><button data-sort="set" class="${sort === 'set' ? 'on' : ''}">Set</button><button data-sort="rarity" class="${sort === 'rarity' ? 'on' : ''}">Rarità</button><button data-sort="value" class="${sort === 'value' ? 'on' : ''}">€</button></div>
    </div>
    <div class="fa-row"><button class="chip${state.colFA ? ' active' : ''}" id="faOnly">${icon(state.colFA ? 'star-fill' : 'star')}Solo full art</button><span class="fa-sum grow" id="faSum"></span></div>
    </div>
    <div id="out"></div>`;
  if (mode === 'mine') view.insertBefore(langChips(state.colLang, (c) => { state.colLang = c; render(); }, true), view.firstChild);
  drawValueCard();
  view.querySelectorAll('[data-mode]').forEach((b) => { b.onclick = () => { state.colMode = b.dataset.mode; render(); }; });
  if (mode === 'miss') { renderMissing($('#out')); return; }
  view.querySelectorAll('[data-sort]').forEach((b) => { b.onclick = () => { state.colSort = b.dataset.sort; render(); }; });
  $('#faOnly').onclick = () => { state.colFA = !state.colFA; render(); };

  const out = $('#out');
  let faSet = null;
  const draw = () => {
    const q = (state.colQ || '').trim().toLowerCase();
    let items = list.filter((r) => !q || [r.name, r.localId, r.setName, r.setId, r.note].some((v) => String(v || '').toLowerCase().includes(q)));
    if (state.colFA && all.length) {
      if (!faSet) {
        out.innerHTML = loading('Cerco le full art…');
        fullArtKeys(list).then((fs) => { faSet = fs; if (document.contains(out)) draw(); });
        return;
      }
      items = items.filter((r) => faSet.has(r.key));
      const fl = list.filter((r) => faSet.has(r.key));
      $('#faSum').textContent = `${fl.length} carte · ${fmtEur(fl.reduce((t, r) => t + (cardValue(r) || 0), 0), true)}`;
      if (!items.length) { out.innerHTML = emptyHTML('Nessuna full art', 'Se una carta è full art ma non è riconosciuta, aprila e segnala come full art.'); return; }
    }
    if (!all.length) {
      out.innerHTML = emptyHTML('Inizia la collezione', 'Sfoglia le espansioni nel catalogo e tocca le carte che hai. Se una carta non c\'è, aggiungila a mano.',
        `<button class="btn" data-go="catalogo">${icon('search')}Apri il catalogo</button><button class="btn secondary" data-go="aggiungi">Aggiungi a mano</button>`);
      out.querySelectorAll('[data-go]').forEach((b) => { b.onclick = () => goTab(b.dataset.go); });
      return;
    }
    if (!items.length) { out.innerHTML = emptyHTML('Nessun risultato', 'Prova con un altro nome, numero o espansione.'); return; }
    const tile = (r) => tileHTML({ id: r.key, lang: r.lang, localId: r.localId, name: r.name, image: r.image, imageLang: r.imageLang }, r, false, r.key, 'owned');
    if (sort === 'value') {
      const rs = items.slice().sort((a, b) => (cardValue(b) ?? -1) - (cardValue(a) ?? -1));
      out.innerHTML = `<div class="section-h"><span class="grow">Dalla più preziosa</span></div><div class="grid">${rs.map(tile).join('')}</div>`;
    } else if (sort === 'rarity') {
      out.innerHTML = loading('Divido le carte per rarità…');
      const tok = Math.random().toString(36); out.dataset.tok = tok;
      rarityGroupsOf(items).then((groups) => {
        if (out.dataset.tok !== tok) return;
        const head = (e) => {
          const sm = rarSummary(e.g.k);
          const val = e.recs.reduce((s, r) => s + (cardValue(r) || 0), 0);
          const of = !e.g.heavy && sm ? ` su ${sm.total}` : '';
          return `<div class="section-h rh" data-rk="${esc(e.g.k)}"><span class="grow">${esc(e.g.label)}</span>${val ? `<span class="sv">${fmtEur(val, true)}</span>` : ''}<span class="badge grey">${e.ids.size}${of}</span></div>
            ${!e.g.heavy ? `<button class="misslink" data-miss="${esc(e.g.k)}">${sm ? `Mancano ${sm.total - sm.have} · ${fmtEur(sm.missValue, true)}` : (rarCounting || !rarMem.has(e.g.k) ? '<span class="spin sm"></span> Conto quante ne esistono…' : '')}${icon('chev')}</button>` : ''}`;
        };
        const paint = () => {
          out.innerHTML = groups.map((e) => `${head(e)}<div class="grid">${e.recs.sort((a, b) => numSort(a.setId + a.localId, b.setId + b.localId)).map(tile).join('')}</div>`).join('');
          paintPrices(out);
          out.querySelectorAll('.tile').forEach((t) => { t.onclick = () => { const r = owned.get(t.dataset.id); openCard(r, r, () => render()); }; });
          out.querySelectorAll('[data-miss]').forEach((b) => { b.onclick = () => push(() => renderRarityGroup(RARITY_GROUPS.find((x) => x.k === b.dataset.miss), { all: true })); });
        };
        paint();
        countRarities(groups.map((e) => e.g.k), () => { if (out.dataset.tok === tok && document.contains(out)) paint(); });
      });
      return;
    } else {
      const groups = new Map();
      for (const r of items) {
        const g = `${r.lang}|${r.setId || r.setName || '—'}`;
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push(r);
      }
      const keys = [...groups.keys()].sort();
      out.innerHTML = keys.map((g) => {
        const rs = groups.get(g).sort((a, b) => numSort(a.localId, b.localId));
        const l = langInfo(rs[0].lang);
        const val = rs.reduce((s, r) => s + (cardValue(r) || 0), 0);
        return `<div class="section-h"><span>${l.flag}</span><span class="grow">${esc(rs[0].setName || rs[0].setId || 'Senza set')}</span>${val ? `<span class="sv">${fmtEur(val, true)}</span>` : ''}<span class="badge grey">${rs.length}</span></div>
          <div class="grid">${rs.map(tile).join('')}</div>`;
      }).join('');
    }
    paintPrices(out);
    out.querySelectorAll('.tile').forEach((t) => {
      t.onclick = () => { const r = owned.get(t.dataset.id); openCard(r, r, () => render()); };
    });
  };
  $('#q').oninput = (e) => { state.colQ = e.target.value; draw(); };
  draw();
}

/* ============ Wishlist ============ */
// Record della wishlist pronto per la scheda della carta (0 copie)
const wishRec = (key) => { const w = wish.get(key); return w ? { ...cardFields(w), qty: 0, note: '' } : null; };

function renderWishlist() {
  setTitle('Wishlist', false);
  const all = [...wish.values()];
  const list = all.filter((r) => state.colLang === 'all' || r.lang === state.colLang);
  const sort = state.wishSort || 'set';
  const cost = list.reduce((s, w) => s + (wishPrice(w) || 0), 0);
  const unpriced = list.filter((w) => wishPrice(w) == null).length;
  view.innerHTML = `
    <div class="stats" style="--n:2">
      <div class="stat"><b>${list.length}</b><span>carte desiderate</span></div>
      <div class="stat"><b>${fmtEur(cost, true)}</b><span>per prenderle tutte${unpriced ? ` · ${unpriced} senza prezzo` : ''}</span></div>
    </div>
    <div class="row" style="gap:8px">
      <input type="search" id="q" placeholder="Cerca per nome, numero o set" value="${esc(state.wishQ || '')}">
      <div class="seg" style="flex:none"><button data-sort="set" class="${sort === 'set' ? 'on' : ''}">Set</button><button data-sort="rarity" class="${sort === 'rarity' ? 'on' : ''}">Rarità</button><button data-sort="price" class="${sort === 'price' ? 'on' : ''}">€</button></div>
    </div>
    <div class="fa-row"><button class="chip${state.wishFA ? ' active' : ''}" id="faOnly">${icon(state.wishFA ? 'star-fill' : 'star')}Solo full art</button><span class="fa-sum" id="faSum"></span></div>
    <div id="out"></div>`;
  view.insertBefore(langChips(state.colLang, (c) => { state.colLang = c; render(); }, true), view.firstChild);
  view.querySelectorAll('[data-sort]').forEach((b) => { b.onclick = () => { state.wishSort = b.dataset.sort; render(); }; });
  $('#faOnly').onclick = () => { state.wishFA = !state.wishFA; render(); };
  const out = $('#out');
  let faSet = null;
  const draw = () => {
    const q = (state.wishQ || '').trim().toLowerCase();
    if (state.wishFA && all.length && !faSet) {
      out.innerHTML = loading('Cerco le full art…');
      fullArtKeys(list).then((fs) => { faSet = fs; if (document.contains(out)) draw(); });
      return;
    }
    if (faSet) {
      const fl = list.filter((r) => faSet.has(r.key));
      $('#faSum').textContent = `${fl.length} carte · ${fmtEur(fl.reduce((t, w) => t + (wishPrice(w) || 0), 0), true)}`;
    }
    if (!all.length) {
      out.innerHTML = emptyHTML('La wishlist è vuota', 'Apri una carta dal catalogo e tocca “Aggiungi alla wishlist”. Quando la trovi e la segni, esce da sola dalla lista.',
        `<button class="btn" data-go="catalogo">${icon('search')}Apri il catalogo</button>`);
      out.querySelector('[data-go]').onclick = () => goTab('catalogo');
      return;
    }
    const items = list.filter((r) => (!faSet || faSet.has(r.key)) && (!q || [r.name, r.localId, r.setName, r.setId, r.note].some((v) => String(v || '').toLowerCase().includes(q))))
      .sort(sort === 'price'
        ? (a, b) => (wishPrice(b) ?? -1) - (wishPrice(a) ?? -1)
        : (a, b) => (a.lang + (a.setName || '')).localeCompare(b.lang + (b.setName || '')) || numSort(a.localId, b.localId));
    if (!items.length) { out.innerHTML = emptyHTML('Nessun risultato', 'Prova con un altro nome, numero o espansione.'); return; }
    const rowHTML = (r) => {
      const l = langInfo(r.lang);
      const src = img(r.image);
      return `<li class="tap" data-id="${esc(r.key)}">
        ${src ? `<img class="thumb" loading="lazy" src="${esc(src)}" alt="">` : '<span class="thumb"></span>'}
        <div class="grow"><div class="t">${esc(r.name || r.localId || 'Carta')}</div>
        <div class="sub">${l.flag} ${esc(r.setName || r.setId || '')}${r.localId ? ' · n° ' + esc(r.localId) : ''}${r.wvLabel ? ' · ' + esc(r.wvLabel) : ''}</div>
        ${(r.langs || []).length > 1 ? `<div class="sub">Va bene in: ${r.langs.map((x) => langInfo(x).flag).join(' ')}</div>` : ''}
        ${r.note ? `<div class="sub" style="color:var(--ink-2)">${esc(r.note)}</div>` : ''}</div>
        <span class="pr-r pr" data-pk="${esc(r.key)}" data-pm="wish"></span>
        ${icon('chev', 'i chev')}
      </li>`;
    };
    const bind = () => {
      paintPrices(out);
      out.querySelectorAll('li').forEach((li) => {
        li.onclick = () => { const r = owned.get(li.dataset.id) || wishRec(li.dataset.id); openCard(r, r, () => render()); };
      });
    };
    if (sort === 'rarity') {
      out.innerHTML = loading('Divido le carte per rarità…');
      rarityGroupsOf(items).then((groups) => {
        if (!document.contains(out)) return;
        out.innerHTML = groups.map((e) => {
          const cost = e.recs.reduce((s, w) => s + (wishPrice(w) || 0), 0);
          return `<div class="section-h"><span class="grow">${esc(e.g.label)}</span>${cost ? `<span class="sv">${fmtEur(cost, true)}</span>` : ''}<span class="badge grey">${e.recs.length}</span></div>
            <ul class="list cards">${e.recs.map(rowHTML).join('')}</ul>`;
        }).join('');
        bind();
      });
      return;
    }
    out.innerHTML = `<ul class="list cards">${items.map(rowHTML).join('')}</ul>`;
    bind();
  };
  $('#q').oninput = (e) => { state.wishQ = e.target.value; draw(); };
  draw();
}

/* ============ Catalogo ============ */
// Codice della serie di ogni espansione (serve per gli indirizzi delle immagini)
async function serieMap(lang, force = false) {
  const k = 'serieMap:' + lang;
  const cached = JSON.parse(localStorage.getItem(k) || 'null');
  if (cached && !force && Date.now() - cached.at < 14 * DAY) return cached.m;
  const series = (await getJSON(`/${lang}/series`, 30).catch(() => null)) || [];
  const m = {};
  await pool(series, 4, async (se) => {
    const d = await getJSON(`/${lang}/series/${encodeURIComponent(se.id)}`, 30).catch(() => null);
    for (const st of d?.sets || []) m[st.id] = se.id;
  });
  if (Object.keys(m).length) localStorage.setItem(k, JSON.stringify({ at: Date.now(), m }));
  return m;
}
// Serie di un'espansione (riscarico l'elenco se l'espansione è nuova, al massimo una volta al giorno)
async function serieOf(lang, setId) {
  let sm = await serieMap(lang).catch(() => ({}));
  const saved = JSON.parse(localStorage.getItem('serieMap:' + lang) || 'null');
  if (!sm[setId] && saved && Date.now() - saved.at > DAY) sm = await serieMap(lang, true).catch(() => sm);
  return sm[setId] || null;
}
// Logo dell'espansione: quello della lingua, poi quello inglese (stesso codice), poi una carta dell'espansione
async function setLogos(lang, sets) {
  const out = new Map();
  const missing = sets.filter((s) => !s.logo);
  let en = null;
  if (missing.length && lang === 'it') en = new Map(((await getSets('en').catch(() => [])) || []).map((s) => [s.id, s]));
  const parent = (id) => id.replace(/(sv|gg|tg|cc)$/i, '');
  const need = [];
  for (const s of sets) {
    const l = s.logo || en?.get(s.id)?.logo || en?.get(parent(s.id))?.logo;
    if (l) out.set(s.id, { src: l + '.webp' });
    else need.push(s);
  }
  if (need.length) {
    for (const s of need) {
      const se = await serieOf(lang, s.id);
      const tot = s.cardCount?.total || s.cardCount?.official;
      if (!se || !tot) continue;
      // l'ultima carta dell'espansione: di solito la più bella (oro, illustrazione speciale…)
      const n = ['ja', 'ko', 'zh-tw', 'zh-cn'].includes(lang) ? String(tot).padStart(3, '0') : String(tot);
      const first = ['ja', 'ko', 'zh-tw', 'zh-cn'].includes(lang) ? '001' : '1';
      out.set(s.id, { src: img(`https://assets.tcgdex.net/${lang}/${se}/${s.id}/${n}`) || img(`https://assets.tcgdex.net/${lang}/${se}/${s.id}/${first}`), next: `https://assets.tcgdex.net/${lang}/${se}/${s.id}/${first}`, card: true });
    }
  }
  return out;
}

async function renderCatalog(force = false) {
  setTitle('Catalogo', false);
  view.innerHTML = `
    <div class="row">
      <input type="search" id="q" placeholder="Cerca espansione" value="${esc(state.catQ || '')}">
      <button class="btn secondary small" id="findCard" style="flex:none;height:46px;border-radius:14px">${icon('cards')}Per nome</button>
    </div>
    <button class="btn secondary full" id="byRarity" style="margin-top:10px">${icon('star')}Per rarità, in tutte le lingue</button>
    <div id="out">${loading('Carico le espansioni…')}</div>`;
  view.insertBefore(langChips(state.lang, (c) => { state.lang = c; localStorage.setItem('lang', c); render(); }), view.firstChild);
  $('#findCard').onclick = () => push(renderCardSearch);
  $('#byRarity').onclick = () => push(() => renderRarities({ all: true }));

  let sets;
  const lang = state.lang;
  try {
    sets = await getSets(lang, force);
  } catch (e) {
    $('#out').innerHTML = emptyHTML('Catalogo non raggiungibile', `Serve la connessione la prima volta; dopo funziona anche offline. <span class="muted">(${esc(e.message)})</span>`, `<button class="btn" id="retry">${icon('refresh')}Riprova</button>`);
    $('#retry').onclick = () => renderCatalog(true);
    return;
  }
  if (state.tab !== 'catalogo' || state.stack.length || state.lang !== lang) return;
  sets = sets.filter((s) => !IS_POCKET(s.id)).reverse(); // i più recenti in alto; niente Pokémon TCG Pocket (gioco digitale)
  // in ordine di uscita (TCGdex non le elenca in ordine per le lingue asiatiche): date dal ramo "prezzi"
  const u = await getRaw('uscite.json', 1).catch(() => null);
  const dates = u?.[lang] && { ...(lang === 'it' ? u.en : null), ...u[lang] }; // le espansioni aggiunte dall'inglese hanno la data inglese
  if (dates) {
    const pos = new Map(sets.map((s, i) => [s.id, i]));
    sets.sort((a, b) => (dates[b.id] || '').localeCompare(dates[a.id] || '') || pos.get(a.id) - pos.get(b.id));
  }

  const ownedBySet = new Map();
  for (const r of owned.values()) if (r.lang === lang) ownedBySet.set(r.setId, (ownedBySet.get(r.setId) || 0) + 1);

  const out = $('#out');
  let logos = new Map(sets.filter((s) => s.logo).map((s) => [s.id, { src: s.logo + '.webp' }]));
  const draw = () => {
    const q = (state.catQ || '').trim().toLowerCase();
    const list = sets.filter((s) => !q || s.name?.toLowerCase().includes(q) || s.id.toLowerCase().includes(q));
    if (!list.length) { out.innerHTML = emptyHTML('Nessuna espansione', 'Prova con un altro nome o codice.'); return; }
    out.innerHTML = `<ul class="list">${list.map((s) => {
      const have = ownedBySet.get(s.id) || 0;
      const tot = s.cardCount?.total || s.cardCount?.official || 0;
      return `<li class="tap" data-id="${esc(s.id)}">
        <div class="logo mono"><span>${esc(s.id)}</span>${(() => { const lg = logos.get(s.id); return lg?.src ? `<img loading="lazy" class="${lg.card ? 'cardthumb' : ''}" src="${esc(lg.src)}"${lg.next ? ` data-next="${esc(lg.next)}"` : ''} alt="">` : ''; })()}</div>
        <div class="grow"><div class="t">${esc(s.name || s.id)}</div><div class="sub">${esc(s.id)}${tot ? ` · ${tot} carte` : ''}</div></div>
        ${have ? `<span class="badge">${have}${tot ? '/' + tot : ''}</span>` : ''}
        ${icon('chev', 'i chev')}
      </li>`;
    }).join('')}</ul>
    <p class="center"><button class="btn ghost small" id="refresh">${icon('refresh')}Aggiorna elenco espansioni</button></p>`;
    out.querySelectorAll('li').forEach((li) => { li.onclick = () => push(() => renderSet(lang, li.dataset.id)); });
    $('#refresh').onclick = () => renderCatalog(true);
  };
  $('#q').oninput = (e) => { state.catQ = e.target.value; draw(); };
  draw();
  if (sets.some((s) => !s.logo)) {
    logos = await setLogos(lang, sets).catch(() => logos);
    if (document.contains(out) && state.lang === lang) draw();
  }
}

async function renderSet(lang, setId, force = false) {
  setTitle(setId, true);
  view.innerHTML = loading('Carico le carte…');
  let set;
  try {
    set = await getSet(lang, setId, force);
  } catch (e) {
    view.innerHTML = emptyHTML('Espansione non raggiungibile', `Riprova quando sei connessa. <span class="muted">(${esc(e.message)})</span>`);
    return;
  }
  setTitle(set.name || setId, true);
  const filt = state.setFilter || 'tutte';
  const cards = set.cards.map((c) => ({ ...c, lang })).sort((a, b) => numSort(a.localId, b.localId));
  const have = cards.filter((c) => owned.has(ownKey(lang, c.id))).length;
  // carte già salvate senza immagine: se ora ne abbiamo una (anche di ripiego) la aggiungo
  for (const c of cards) {
    const r = owned.get(ownKey(lang, c.id));
    if (r && !r.image && c.image) saveOwned({ ...r, image: c.image, imageLang: c.imageLang });
  }
  const pct = cards.length ? Math.round((have / cards.length) * 100) : 0;

  view.innerHTML = `
    <div class="hero">
      <div class="ring"><svg viewBox="0 0 64 64"><circle class="bgc" cx="32" cy="32" r="27"/><circle class="fgc" cx="32" cy="32" r="27" stroke-dasharray="169.6" stroke-dashoffset="${(169.6 * (1 - pct / 100)).toFixed(1)}"/></svg><span>${pct}%</span></div>
      <div class="grow">
        <div class="big">${have}<small> / ${cards.length}</small></div>
        <div class="meta">${langInfo(lang).flag} ${esc(set.serie?.name || '')}${set.releaseDate ? ' · ' + esc(new Date(set.releaseDate).toLocaleDateString('it-IT', { month: 'short', year: 'numeric' })) : ''}</div>
      </div>
    </div>
    ${cards.length ? '<div class="set-prices" id="setPrices"></div>' : ''}
    ${cards.length ? `<button class="btn secondary full" id="setRarity" style="margin:-4px 0 14px">${icon('star')}Per rarità, in tutte le lingue</button>` : ''}
    <div class="langs">
      ${(() => {
        const n = { tutte: cards.length, possedute: have, mancanti: cards.length - have, wishlist: cards.filter((c) => wish.has(ownKey(lang, c.id))).length };
        return ['tutte', 'possedute', 'mancanti', 'wishlist'].map((f) => `<button class="chip${f === filt ? ' active' : ''}" data-f="${f}">${f[0].toUpperCase() + f.slice(1)} <span class="n">${n[f]}</span></button>`).join('');
      })()}
    </div>
    ${cards.length ? `<div class="fa-row"><button class="chip${filt === 'fullart' ? ' active' : ''}" data-f="fullart">${icon(filt === 'fullart' ? 'star-fill' : 'star')}Solo full art</button><span class="grow"></span><button class="chip" id="selFa">${filt === 'fullart' ? icon('x') + 'Togli le non full art' : icon('star') + 'Seleziona full art'}</button></div>` : ''}
    ${FALLBACK[lang] && cards.some((c) => c.imageLang === FALLBACK[lang]) ? `<p class="note">${icon('info')}<span>Le immagini con “${FB_LABEL[FALLBACK[lang]]}” sono della versione ${FB_NAME[FALLBACK[lang]]}, perché manca quella in questa lingua.</span></p>` : ''}
    ${set.fromFb ? `<p class="note">${icon('info')}<span>Il catalogo non ha l'elenco in ${langInfo(lang).label.toLowerCase()} di questa espansione: carte e nomi vengono dalla versione ${FB_NAME[set.fromFb]}. Dove c'è, la foto è quella ${FB_NAME[lang] || ''}.</span></p>` : ''}
    ${!cards.length ? emptyHTML('Carte non ancora in catalogo', 'Il catalogo non ha l\'elenco di questa espansione. Puoi aggiungere le carte dalla scheda “A mano”.') : ''}
    <div class="grid" id="grid"></div>
    <p class="center" style="margin-top:24px"><button class="btn ghost small" id="refreshSet">${icon('refresh')}Aggiorna questa espansione</button></p>`;
  $('#refreshSet').onclick = () => renderSet(lang, setId, true);
  if ($('#setRarity')) $('#setRarity').onclick = () => push(() => renderRarities({ lang, setId: set.id, setName: set.name }));
  view.querySelectorAll('[data-f]').forEach((b) => { b.onclick = () => { state.setFilter = b.dataset.f; renderSet(lang, setId); }; });
  if ($('#selFa')) $('#selFa').onclick = () => startSelect({
    root: $('#grid'), attr: 'data-id',
    actions: [
      { label: 'Sono full art', run: (ids) => bulkFullArt(ids.map((id) => ({ lang, id })), true) },
      { label: 'Non full art', secondary: true, run: (ids) => bulkFullArt(ids.map((id) => ({ lang, id })), false) },
    ],
    after: () => renderSet(lang, setId),
  });

  let faIds = null;
  if (filt === 'fullart') {
    $('#grid').innerHTML = loading('Cerco le full art di questa espansione…');
    const metas = new Map();
    await pool(cards, 8, async (c) => { metas.set(c.id, await cardMeta(lang, c.id).catch(() => null)); });
    if (!document.contains(view) || state.setFilter !== 'fullart') return;
    faIds = new Set(cards.filter((c) => isFullArt(metas.get(c.id), familyOf(lang), c.id)).map((c) => c.id));
  }
  const shown = cards.filter((c) => {
    const k = ownKey(lang, c.id);
    const o = owned.has(k);
    if (faIds) return faIds.has(c.id);
    if (filt === 'wishlist') return wish.has(k);
    return filt === 'tutte' || (filt === 'possedute' ? o : !o);
  });
  const grid = $('#grid');
  grid.innerHTML = shown.map((c) => tileHTML({ ...c, lang }, owned.get(ownKey(lang, c.id)), wish.has(ownKey(lang, c.id)), ownKey(lang, c.id))).join('');
  if (faIds && !shown.length) grid.innerHTML = emptyHTML('Nessuna full art riconosciuta', 'Apri una carta e segnala come full art se lo è.');
  paintPrices(grid);

  // Prezzi di tutte le carte dell'espansione: arrivano un po' alla volta
  const token = Math.random().toString(36);
  view.dataset.token = token;
  let done = 0;
  const paintSummary = () => {
    const box = $('#setPrices');
    if (!box || view.dataset.token !== token) return;
    let mine = 0, missing = 0, missingUnpriced = 0;
    for (const c of cards) {
      const k = ownKey(lang, c.id);
      const r = owned.get(k);
      if (r) mine += cardValue(r) || 0;
      else { const p = priceOf(k, 'std'); if (p == null) missingUnpriced++; else missing += p; }
    }
    const loadingNow = done < cards.length;
    box.innerHTML = `
      <div><span>Valore delle tue</span><b>${fmtEur(mine, true)}</b></div>
      <div><span>Per completarla</span><b>${fmtEur(missing, true)}${loadingNow ? '…' : ''}</b></div>
      ${loadingNow ? `<div class="sp-load"><span class="spin sm"></span>Carico i prezzi ${done}/${cards.length}</div>` : missingUnpriced ? `<div class="sp-load">${missingUnpriced} mancanti senza prezzo · versione normale di ogni carta</div>` : '<div class="sp-load">Prezzo della versione normale di ogni carta mancante</div>'}`;
  };
  paintSummary();
  let tick = 0;
  pool(cards, 8, async (c) => {
    if (view.dataset.token !== token) return;
    await cardInfo(lang, c.id, force).finally(() => { done++; });
    if (view.dataset.token !== token) return;
    const el = grid.querySelector(`.pr[data-pk="${CSS.escape(ownKey(lang, c.id))}"]`);
    if (el) paintPrices(el.parentNode);
    if (++tick % 6 === 0) paintSummary();
  }).then(paintSummary);
  grid.querySelectorAll('.tile').forEach((t) => {
    t.onclick = () => {
      const c = cards.find((x) => x.id === t.dataset.id);
      const rec = owned.get(ownKey(lang, c.id)) || wishRec(ownKey(lang, c.id)) || {
        key: ownKey(lang, c.id), lang, cardId: c.id, setId: set.id, setName: set.name,
        localId: c.localId, name: c.name, image: c.image || null, imageLang: c.imageLang, qty: 0, note: '',
      };
      openCard(rec, c, () => renderSet(lang, setId));
    };
  });
}


/* ============ Rarità: quante ne hai, in qualsiasi lingua ============ */
// Cerca la stessa carta nell'altra "famiglia" di lingue (italiano <-> giapponese)
async function findAlternatives(lang, id) {
  const m = await cardMeta(lang, id).catch(() => null);
  if (!m || !m.il) return { exact: [], maybe: [] };
  const tb = familyOf(lang) === 'en' ? 'ja' : 'en';
  const q = (m.dex && m.dex.length ? `dexId=eq:${m.dex[0]}` : `category=eq:${encodeURIComponent(m.c || '')}`) + `&illustrator=eq:${encodeURIComponent(m.il)}`;
  const list = (await getJSON(`/${tb}/cards?${q}`, 30).catch(() => [])) || [];
  const idk = identity(m);
  const exact = [], maybe = [];
  await pool(list.filter((c) => !IS_POCKET(c.id)), 6, async (c) => {
    const cm = await cardMeta(tb, c.id).catch(() => null);
    if (!cm) return;
    const cand = { lang: tb === 'en' ? 'it' : 'ja', id: c.id, name: c.name, image: c.image || cm.img, setName: cm.setName, localId: cm.localId, meta: cm };
    if (identity(cm) === idk) exact.push(cand);
    else if ((cm.hp || null) === (m.hp || null) && cm.tt === m.tt) maybe.push(cand);
  });
  const ord = (a, b) => (a.meta.set || '').localeCompare(b.meta.set || '') || numSort(a.localId, b.localId);
  return { exact: exact.sort(ord), maybe: maybe.sort(ord) };
}

const rarCacheKey = (k) => 'rar:' + k;
const rarSummary = (k) => JSON.parse(localStorage.getItem(rarCacheKey(k)) || 'null');
// Raggruppa delle carte (collezione o wishlist) per rarità; conta le carte diverse in qualsiasi lingua
async function rarityGroupsOf(recs) {
  const map = new Map();
  await pool(recs, 8, async (r) => {
    const m = r.custom || !r.cardId ? null : await cardMeta(r.lang, r.cardId).catch(() => null);
    const g = groupOf(m?.r) || { k: 'altro', label: 'Rarità non indicata', heavy: true };
    if (!map.has(g.k)) map.set(g.k, { g, recs: [], ids: new Set() });
    const e = map.get(g.k);
    e.recs.push(r); e.ids.add(identity(m) || r.key);
  });
  const ord = (g) => { const i = RARITY_GROUPS.indexOf(g); return i < 0 ? 999 : i; };
  return [...map.values()].sort((a, b) => ord(a.g) - ord(b.g));
}
// Conta in sottofondo le rarità indicate (per "X su Y" e il valore delle mancanti)
let rarCounting = false;
async function countRarities(keys, onEach) {
  if (rarCounting) return;
  rarCounting = true;
  try {
    for (const k of keys) {
      const g = k === 'fullart' ? FULLART : RARITY_GROUPS.find((x) => x.k === k);
      if (!g || g.heavy || rarMem.has(k)) continue;
      const list = await (k === 'fullart' ? fullArtConcepts() : rarityConcepts(g)).catch(() => null);
      if (!list) continue;
      rarMem.set(k, list);
      localStorage.setItem(rarCacheKey(k), JSON.stringify({ ...summary(list), at: Date.now() }));
      onEach?.(k);
    }
  } finally { rarCounting = false; }
}
const rarMem = new Map(); // rarità già contate in questa sessione
function conceptTile(c) {
  const sh = c.show;
  const ownedHere = c.ownedKeys.map((k) => owned.get(k)).filter(Boolean);
  const flags = [...new Set(ownedHere.map((r) => langInfo(r.lang).flag))].join('');
  const src = sh.image ? img(sh.image) : '';
  return `
    <div class="tile${ownedHere.length ? ' owned' : ''}" data-c="${esc(c.idk)}">
      <div class="img${src ? ' has' : ''}" data-alt="${esc(sh.name || '')}">${src ? `<img loading="lazy" src="${esc(src)}" alt="">` : esc(sh.name || '')}</div>
      ${ownedHere.length ? `<div class="qty fl">${flags}</div>` : ''}
      <div class="cap"><b>${esc(sh.localId || '')}</b> ${esc(sh.name || '')}</div>
      <div class="cap sub">${esc(sh.setName || sh.set || '')}</div>
      <div class="pr${c.best ? '' : ' none'}">${c.best ? `${fmtEur(c.best.price)} <span class="fl">${langInfo(c.best.lang).flag}</span>` : (ownedHere.length ? '' : 'senza prezzo')}</div>
    </div>`;
}

// scope: { all: true } oppure { lang, setId, setName }
async function renderRarities(scope) {
  const all = !!scope.all;
  setTitle(all ? 'Rarità' : `Rarità · ${scope.setName || scope.setId}`, true);
  if (all) {
    const row = (g) => {
      const c = JSON.parse(localStorage.getItem(rarCacheKey(g.k)) || 'null');
      return `<li class="tap${g.heavy ? ' off' : ''}" data-g="${g.k}">
        <div class="grow"><div class="t">${esc(g.label)}</div>
        <div class="sub">${g.heavy ? 'Troppe carte per contarle tutte: aprila da un\'espansione' : c ? `${c.have} su ${c.total} · mancano ${fmtEur(c.missValue, true)}` : 'Tocca per contarle'}</div></div>
        ${c && !g.heavy ? `<span class="badge${c.have ? '' : ' grey'}">${c.total ? Math.round((c.have / c.total) * 100) : 0}%</span>` : ''}
        ${g.heavy ? '' : icon('chev', 'i chev')}
      </li>`;
    };
    view.innerHTML = `
      <p class="note">${icon('info')}<span>Ogni carta conta una volta sola, in qualsiasi lingua: se ce l'hai in italiano, non ti serve in giapponese. Le stesse carte nelle due lingue sono riconosciute da Pokémon, illustratore e PS. La prima volta il conteggio di una rarità può richiedere un minuto.</span></p>
      <ul class="list">${row(FULLART)}</ul>
      <div class="section-h"><span class="grow">Per rarità</span></div>
      <ul class="list">${RARITY_GROUPS.filter((g) => !g.heavy).map(row).join('')}</ul>
      <div class="section-h"><span class="grow">Solo per espansione</span></div>
      <ul class="list">${RARITY_GROUPS.filter((g) => g.heavy).map(row).join('')}</ul>`;
    view.querySelectorAll('li[data-g]').forEach((li) => {
      const g = li.dataset.g === 'fullart' ? FULLART : RARITY_GROUPS.find((x) => x.k === li.dataset.g);
      if (!g.heavy) li.onclick = () => push(() => renderRarityGroup(g, scope));
    });
    return;
  }
  // una sola espansione: le carte del set raggruppate per rarità
  view.innerHTML = loading('Leggo le rarità delle carte…');
  const token = Math.random().toString(36); view.dataset.token = token;
  const set = await getSet(scope.lang, scope.setId).catch(() => null);
  if (!set) { view.innerHTML = emptyHTML('Espansione non raggiungibile', 'Riprova quando sei connessa.'); return; }
  const lang = scope.lang;
  let done = 0;
  const cards = set.cards.filter((c) => !IS_POCKET(c.id));
  const metas = new Map();
  const prog = () => { if (view.dataset.token === token) view.innerHTML = loading(`Leggo le rarità delle carte… ${done}/${cards.length}`); };
  await pool(cards, 8, async (c) => { metas.set(c.id, await cardMeta(lang, c.id).catch(() => null)); if (++done % 10 === 0) prog(); });
  if (view.dataset.token !== token) return;
  const [lp, mine] = await Promise.all([latestPrices(), ownedIdentities()]);
  if (view.dataset.token !== token) return;
  const byGroup = new Map();
  for (const c of cards) {
    const m = metas.get(c.id);
    const g = groupOf(m?.r) || { k: 'altro:' + (m?.r || '?'), label: m?.r || 'Rarità non indicata' };
    if (!byGroup.has(g.k)) byGroup.set(g.k, { g, list: [] });
    const key = ownKey(lang, c.id);
    byGroup.get(g.k).list.push({
      idk: identity(m) || 'solo:' + key,
      members: [{ lang, id: c.id, key, name: c.name, image: c.image, set: set.id, setName: set.name, localId: c.localId, price: priceFromLatest(lp, m) ?? priceOf(key, 'std') }],
    });
  }
  const groups = [...byGroup.values()].map((x) => ({ ...x, list: finishConcepts(x.list, mine) }));
  const faList = groups.flatMap((x) => x.list).filter((c) => { const m0 = c.members[0]; return isFullArt(metas.get(m0.id), familyOf(lang), m0.id); });
  if (faList.length) groups.unshift({ g: FULLART, list: faList });
  scope.groups = groups;
  view.innerHTML = `
    <p class="note">${icon('info')}<span>Una carta conta come tua se ce l'hai in qualsiasi lingua. Qui il valore delle mancanti usa il prezzo in ${langInfo(lang).label.toLowerCase()}; aprendo una rarità lo confronto con le altre lingue.</span></p>
    <ul class="list">${groups.map(({ g, list }) => {
      const sm = summary(list);
      return `<li class="tap" data-g="${esc(g.k)}"><div class="grow"><div class="t">${esc(g.label)}</div>
        <div class="sub">${sm.have} su ${sm.total} · mancano ${fmtEur(sm.missValue, true)}${sm.unpriced ? ` (+${sm.unpriced} senza prezzo)` : ''}</div></div>
        <span class="badge${sm.have ? '' : ' grey'}">${sm.total ? Math.round((sm.have / sm.total) * 100) : 0}%</span>${icon('chev', 'i chev')}</li>`;
    }).join('')}</ul>`;
  view.querySelectorAll('li[data-g]').forEach((li) => {
    const x = groups.find((y) => y.g.k === li.dataset.g);
    li.onclick = () => push(() => renderRarityGroup(x.g, scope, x.list));
  });
}

// Collezione → "Mancanti per rarità": per ogni rarità quante ne mancano, in qualsiasi lingua
async function renderMissing(out) {
  out.innerHTML = loading('Leggo le rarità delle tue carte…');
  const mineGroups = await rarityGroupsOf([...owned.values()]);
  const mineKeys = new Set(mineGroups.map((e) => e.g.k));
  const row = (g) => {
    const c = rarSummary(g.k);
    return `<li class="tap" data-g="${g.k}">
      <div class="grow"><div class="t">${esc(g.label)}</div>
      <div class="sub">${c ? `${c.have} su ${c.total} · mancano ${c.total - c.have} · ${fmtEur(c.missValue, true)}` : rarCounting && mineKeys.has(g.k) ? 'Conto…' : 'Tocca per contarle'}</div></div>
      ${c ? `<span class="badge${c.have ? '' : ' grey'}">${c.total ? Math.round((c.have / c.total) * 100) : 0}%</span>` : ''}
      ${icon('chev', 'i chev')}
    </li>`;
  };
  const paint = () => {
    if (!document.contains(out)) return;
    const mineL = RARITY_GROUPS.filter((g) => !g.heavy && mineKeys.has(g.k));
    const others = RARITY_GROUPS.filter((g) => !g.heavy && !mineKeys.has(g.k));
    out.innerHTML = `
      <p class="note">${icon('info')}<span>Ogni carta conta una volta sola, in qualsiasi lingua: se ce l'hai in italiano, non ti manca in giapponese. Il valore delle mancanti usa il prezzo più basso tra italiano e giapponese. Comuni, non comuni e rare sono troppe per contarle tutte.</span></p>
      <ul class="list">${row(FULLART)}</ul>
      ${mineL.length ? `<div class="section-h"><span class="grow">Le rarità che collezioni</span></div><ul class="list">${mineL.map(row).join('')}</ul>` : ''}
      <div class="section-h"><span class="grow">Altre rarità</span></div><ul class="list">${others.map(row).join('')}</ul>`;
    out.querySelectorAll('li[data-g]').forEach((li) => {
      const g = li.dataset.g === 'fullart' ? FULLART : RARITY_GROUPS.find((x) => x.k === li.dataset.g);
      li.onclick = () => push(() => renderRarityGroup(g, { all: true }));
    });
  };
  paint();
  countRarities([...mineKeys], paint);
}

async function renderRarityGroup(g, scope, preset) {
  setTitle(g.label, true);
  const token = Math.random().toString(36); view.dataset.token = token;
  let list = preset || (scope.all && rarMem.get(g.k));
  if (!list) {
    view.innerHTML = loading('Conto le carte…');
    const onP = (d, t) => { if (view.dataset.token === token) view.innerHTML = loading(`Conto le carte in italiano e giapponese… ${d}/${t}`); };
    list = await (g.k === 'fullart'
      ? fullArtConcepts((d, t, what) => { if (view.dataset.token === token) view.innerHTML = loading(`Conto le full art: ${what}… ${d}/${t}`); })
      : rarityConcepts(g, onP)).catch(() => null);
    if (view.dataset.token !== token) return;
    if (!list) { view.innerHTML = emptyHTML('Catalogo non raggiungibile', 'Riprova quando sei connessa.'); return; }
    if (scope.all) rarMem.set(g.k, list);
  }
  state.rarFilters = state.rarFilters || {};
  const fk = (scope.all ? 'all' : scope.setId) + ':' + g.k;
  const filt = state.rarFilters[fk] || 'mancanti';
  const draw = () => {
    const sm = summary(list);
    if (scope.all) localStorage.setItem(rarCacheKey(g.k), JSON.stringify({ ...sm, at: Date.now() }));
    const shown = list.filter((c) => filt === 'tutte' || (filt === 'possedute' ? c.ownedKeys.length : !c.ownedKeys.length));
    const pct = sm.total ? Math.round((sm.have / sm.total) * 100) : 0;
    view.innerHTML = `
      <div class="hero">
        <div class="ring"><svg viewBox="0 0 64 64"><circle class="bgc" cx="32" cy="32" r="27"/><circle class="fgc" cx="32" cy="32" r="27" stroke-dasharray="169.6" stroke-dashoffset="${(169.6 * (1 - pct / 100)).toFixed(1)}"/></svg><span>${pct}%</span></div>
        <div class="grow"><div class="big">${sm.have}<small> / ${sm.total}</small></div>
        <div class="meta">${scope.all ? 'Tutte le espansioni' : esc(scope.setName || scope.setId)} · in qualsiasi lingua</div></div>
      </div>
      <div class="set-prices"><div><span>Mancano</span><b>${sm.total - sm.have}</b></div><div><span>Per completare</span><b>${fmtEur(sm.missValue, true)}</b></div>
        <div class="sp-load" id="altLoad">Prezzo più basso tra le lingue, con la bandiera della lingua${sm.unpriced ? ` · ${sm.unpriced} senza prezzo` : ''}</div></div>
      <div class="langs">${['mancanti', 'possedute', 'tutte'].map((f) => `<button class="chip${f === filt ? ' active' : ''}" data-f="${f}">${f[0].toUpperCase() + f.slice(1)}</button>`).join('')}</div>
      ${g.k === 'fullart' && shown.length ? `<div class="fa-row"><span class="grow"></span><button class="chip" id="selFa">${icon('x')}Togli le non full art</button></div>` : ''}
      <div class="grid" id="grid">${shown.slice(0, limit).map(conceptTile).join('')}</div>
      ${shown.length > limit ? `<p class="center" style="margin-top:18px"><button class="btn secondary" id="more">Mostra altre ${Math.min(PAGE, shown.length - limit)} (ne restano ${shown.length - limit})</button></p>` : ''}
      ${!shown.length ? emptyHTML(filt === 'mancanti' ? 'Le hai tutte!' : 'Nessuna carta', '') : ''}`;
    if ($('#more')) $('#more').onclick = () => {
      // aggiungo le successive senza ridisegnare quelle già mostrate
      const next = shown.slice(limit, limit + PAGE);
      limit += PAGE;
      $('#grid').insertAdjacentHTML('beforeend', next.map(conceptTile).join(''));
      bindTiles($('#grid'));
      const rest = shown.length - limit;
      if (rest > 0) $('#more').textContent = `Mostra altre ${Math.min(PAGE, rest)} (ne restano ${rest})`; else $('#more').parentNode.remove();
    };
    view.querySelectorAll('[data-f]').forEach((b) => { b.onclick = () => { state.rarFilters[fk] = b.dataset.f; renderRarityGroup(g, scope, list); }; });
    // full art segnate per sbaglio: le tolgo tutte insieme (per le carte uguali in più lingue vale per tutte)
    if ($('#selFa')) $('#selFa').onclick = () => startSelect({
      root: $('#grid'), attr: 'data-c',
      actions: [{ label: 'Non sono full art', run: async (ids) => {
        const gone = new Set(ids);
        const items = list.filter((c) => gone.has(c.idk)).flatMap((c) => (c.idk.startsWith('solo:') ? c.members : [c.members[0]]));
        await bulkFullArt(items.map((m) => ({ lang: m.lang, id: m.id })), false);
        for (let i = list.length - 1; i >= 0; i--) if (gone.has(list[i].idk)) list.splice(i, 1);
        if (scope.all) rarMem.set('fullart', list);
        $('#grid').querySelectorAll('.tile[data-c]').forEach((t) => { if (gone.has(t.dataset.c)) t.remove(); });
      } }],
      after: () => { faChanged = false; renderRarityGroup(g, scope, list); },
    });
    bindTiles(view);
  };
  // molte carte (le full art sono quasi 3000): le mostro a pagine
  const PAGE = 120;
  let limit = PAGE;
  const bindTiles = (root) => {
    root.querySelectorAll('.tile[data-c]').forEach((t) => {
      if (t.onclick) return;
      t.onclick = () => {
        const c = list.find((x) => x.idk === t.dataset.c);
        const ok = c.ownedKeys.map((k) => owned.get(k)).find(Boolean);
        const m = c.best || c.show;
        const rec = ok || wishRec(m.key) || { key: m.key, lang: m.lang, cardId: m.id, setId: m.set, setName: m.setName, localId: m.localId, name: m.name, image: m.image || null, imageLang: m.lang, qty: 0, note: '' };
        openCard(rec, rec, async () => {
          if (faChanged && g.k === 'fullart') { faChanged = false; if (scope.all) return renderRarityGroup(g, scope); }
          finishConcepts(list, await ownedIdentities()); renderRarityGroup(g, scope, list);
        });
      };
    });
  };
  draw();
  // in una singola espansione cerco le stesse carte nell'altra lingua, per il prezzo più basso
  if (!scope.all && !list.altDone) {
    const miss = list.filter((c) => !c.ownedKeys.length);
    const lp = await latestPrices();
    let done = 0;
    await pool(miss, 4, async (c) => {
      if (view.dataset.token !== token) return;
      const m0 = c.members[0];
      const alt = await findAlternatives(m0.lang, m0.id).catch(() => ({ exact: [] }));
      for (const a of alt.exact) {
        const key = ownKey(a.lang, a.id);
        if (!c.members.some((x) => x.key === key)) c.members.push({ lang: a.lang, id: a.id, key, name: a.name, image: a.image, set: a.meta.set, setName: a.setName, localId: a.localId, price: priceFromLatest(lp, a.meta) });
        if (owned.has(key)) c.ownedKeys.push(key);
      }
      const priced = c.members.filter((x) => x.price != null).sort((a, b) => a.price - b.price);
      c.best = priced[0] || null;
      done++;
      const el = $('#altLoad');
      if (el && view.dataset.token === token) el.innerHTML = `<span class="spin sm"></span>Confronto i prezzi con l'altra lingua ${done}/${miss.length}`;
    });
    if (view.dataset.token !== token) return;
    list.altDone = true;
    draw();
  }
}

// Nomi dei Pokémon in ogni lingua: [italiano, giapponese, coreano, cinese trad., cinese sempl.]
// La copia nell'app vale offline; quella del ramo "prezzi" si aggiorna ogni giorno (nuovi Pokémon): uso la più completa
let nomiP = null;
const loadNomi = () => nomiP || (nomiP = Promise.all([
  fetch('nomi.json').then((r) => r.json()).catch(() => []),
  getRaw('nomi.json', 1).catch(() => null),
]).then(([a, b]) => (Array.isArray(b) && b.length > a.length ? b : a)).then((n) => { if (!n.length) nomiP = null; return n; }));
const NOMI_COL = { ja: 1, ko: 2, 'zh-tw': 3, 'zh-cn': 4 };
const MEGA = { ja: 'メガ', ko: '메가', 'zh-tw': '超級', 'zh-cn': '超级' };
const REGIONS = {
  alola: { ja: 'アローラ', ko: '알로라', 'zh-tw': '阿羅拉', 'zh-cn': '阿罗拉' },
  galar: { ja: 'ガラル', ko: '가라르', 'zh-tw': '伽勒爾', 'zh-cn': '伽勒尔' },
  hisui: { ja: 'ヒスイ', ko: '히스이', 'zh-tw': '洗翠', 'zh-cn': '洗翠' },
  paldea: { ja: 'パルデア', ko: '팔데아', 'zh-tw': '帕底亞', 'zh-cn': '帕底亚' },
};
const normName = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
// Sigle in fondo al nome ("Xex" → x, ex; "VMAX" → vmax); le altre parole non contano
const SUFFIXES = ['vmax', 'vstar', 'vunion', 'break', 'prism', 'gx', 'ex', 'x', 'y', 'v'];
function suffixTokens(str) {
  const out = [];
  for (let w of String(str).toLowerCase().split(/[^a-z]+/)) {
    while (w) { const t = SUFFIXES.find((x) => w.startsWith(x)); if (!t) break; out.push(t); w = w.slice(t.length); }
  }
  return out;
}
// Carte di una lingua asiatica che corrispondono a un nome scritto in italiano (es. "pikachu ex", "mega charizard x")
function searchByItalian(cards, q, lang, nomi) {
  const col = NOMI_COL[lang];
  let qn = normName(q);
  if (!col || qn.length < 2) return [];
  let mega = false;
  if (qn.startsWith('mega ')) { mega = true; qn = qn.slice(5); }
  const hits = [];
  for (const row of nomi) {
    const it = normName(row[0]), nat = row[col];
    if (!nat) continue;
    if (it.includes(qn)) hits.push({ nat, rest: [], exact: it === qn });
    else if (qn.startsWith(it + ' ')) hits.push({ nat, rest: qn.slice(it.length).trim().split(' '), exact: true });
  }
  hits.sort((a, b) => b.exact - a.exact);
  const seen = new Set(), out = [];
  for (const h of hits.slice(0, 40)) {
    const want = suffixTokens(h.rest.join(' ')); // ex, V, VMAX, GX, X, Y…: devono esserci anche nella carta
    const regions = h.rest.filter((w) => REGIONS[w]).map((w) => REGIONS[w][lang]);
    // un Pokémon il cui nome contiene questo (Leafeon 葉伊布 contiene Eevee 伊布): quelle carte non sono di questo
    const longer = nomi.map((r) => r[col]).filter((x) => x && x !== h.nat && x.includes(h.nat));
    for (const c of cards) {
      const n = c.name || '';
      if (seen.has(c.id) || !n.includes(h.nat)) continue;
      if (longer.some((x) => n.includes(x) && !n.replace(x, '').includes(h.nat))) continue;
      if (!regions.every((r) => n.includes(r))) continue;
      const rest = n.replace(h.nat, ' ');
      const isMega = rest.includes(MEGA[lang]);
      if (mega ? !isMega : (isMega && want.length)) continue;
      const got = suffixTokens(rest);
      if (!want.every((t) => got.includes(t))) continue;
      seen.add(c.id); out.push(c);
    }
  }
  return out;
}

async function renderCardSearch() {
  const lang = state.lang;
  setTitle('Cerca carta', true);
  view.innerHTML = `
    <input type="search" id="cq" placeholder="Nome del Pokémon in italiano (almeno 2 lettere)" value="${esc(state.cardQ || '')}">
    <p class="note">${icon('info')}<span>Ricerca tra le carte in ${langInfo(lang).flag} ${langInfo(lang).label.toLowerCase()}${NOMI_COL[lang] ? ': scrivi il nome italiano del Pokémon (anche con ex, V, GX, Mega…). Allenatori ed Energie vanno cercati con il nome nella lingua della carta' : ''}. Cambia lingua dal catalogo.</span></p>
    <div id="out">${loading('Carico l\'elenco delle carte…')}</div>`;
  let cards = null, nomi = [];
  $('#cq').oninput = (e) => { state.cardQ = e.target.value; if (cards) draw(); };
  try {
    [cards, nomi] = await Promise.all([getJSON(`/${lang}/cards`, 3), NOMI_COL[lang] ? loadNomi() : []]);
    // espansioni senza carte in italiano (Team Rocket Returns, Neo, EX…): aggiungo le carte inglesi, come nel catalogo
    const fb = lang === 'it' ? 'en' : null;
    if (fb) {
      const setOf = (id) => id.slice(0, id.lastIndexOf('-'));
      const have = new Set(cards.map((c) => setOf(c.id)));
      const other = await getJSON(`/${fb}/cards`, 3).catch(() => []);
      cards = cards.concat((other || []).filter((c) => !have.has(setOf(c.id)) && !IS_POCKET(c.id)).map((c) => ({ ...c, fbLang: fb })));
    }
  } catch (e) {
    $('#out').innerHTML = emptyHTML('Elenco non raggiungibile', `Riprova quando sei connessa. <span class="muted">(${esc(e.message)})</span>`);
    return;
  }
  if (!$('#cq')) return;
  const out = $('#out');
  const draw = () => {
    const q = (state.cardQ || '').trim().toLowerCase();
    if (q.length < 2) { out.innerHTML = ''; return; }
    const direct = cards.filter((c) => (c.name || '').toLowerCase().includes(q));
    const byIt = searchByItalian(cards, q, lang, nomi);
    const ids = new Set(byIt.map((c) => c.id));
    const res = byIt.concat(direct.filter((c) => !ids.has(c.id))).slice(0, 120);
    if (!res.length) { out.innerHTML = emptyHTML('Nessuna carta trovata', NOMI_COL[lang] ? 'Controlla il nome italiano del Pokémon.' : 'Controlla il nome.'); return; }
    out.innerHTML = `<div class="grid">${res.map((c) => tileHTML({ ...c, lang, imageLang: c.image ? c.fbLang || lang : null }, owned.get(ownKey(lang, c.id)), wish.has(ownKey(lang, c.id)))).join('')}</div>`;
    out.querySelectorAll('.tile').forEach((t) => {
      t.onclick = async () => {
        const c = res.find((x) => x.id === t.dataset.id);
        let rec = owned.get(ownKey(lang, c.id)) || wishRec(ownKey(lang, c.id));
        if (!rec) {
          const setIdGuess = c.id.includes('-') ? c.id.slice(0, c.id.lastIndexOf('-')) : '';
          rec = { key: ownKey(lang, c.id), lang, cardId: c.id, setId: setIdGuess, setName: setIdGuess, localId: c.localId, name: c.name, image: c.image || null, imageLang: c.image ? c.fbLang || lang : null, qty: 0, note: '' };
          try {
            const full = await getJSON(`/${c.fbLang || lang}/cards/${encodeURIComponent(c.id)}`, 30);
            if (full.set) { rec.setId = full.set.id; rec.setName = full.set.name || full.set.id; }
            if (!rec.image && full.set?.serie?.id && full.localId) { rec.image = guessImage(lang, full.set.serie.id, full.set.id, full.localId); rec.imageLang = lang; }
          } catch { /* offline: tengo il codice dedotto */ }
        }
        openCard(rec, c, draw);
      };
    });
  };
  draw();
}

/* ============ Scheda carta (varianti, prezzi, note) ============ */
function openCard(rec, card, after) {
  const dlg = $('#cardDialog');
  let wished = wish.has(rec.key);
  const w0 = wish.get(rec.key);
  let wv = w0?.wv || null;
  const vq = { ...variantQty(rec) };          // copie per variante
  const vl = { ...(rec.vl || {}) };           // etichette delle varianti salvate
  let variants = null;                        // dal catalogo, quando arrivano
  let info = null;
  let chartVid = null;
  const src = rec.photo || img(rec.image || card?.image, 'high');
  const l = langInfo(rec.lang);
  const total = () => Object.values(vq).reduce((a, b) => a + b, 0);

  dlg.innerHTML = `
    <div class="dlg">
      <div class="grab"></div>
      <button class="x" id="cancel" aria-label="Chiudi">${icon('x')}</button>
      ${src ? `<div class="art"><img class="big" src="${esc(src)}" alt=""></div>` : ''}
      <div class="name">${esc(rec.name || rec.localId || 'Carta')}</div>
      <div class="meta">${l.flag} ${esc(rec.setName || rec.setId || '')} · n° ${esc(rec.localId || '?')}${rec.custom ? ' · aggiunta a mano' : ''}</div>
      ${(() => { const L = urlLang(src) || rec.imageLang; return L && L !== rec.lang && FB_NAME[L] && !rec.photo ? `<div class="meta fbn">Immagine della versione ${FB_NAME[L]}</div>` : ''; })()}
      <div id="cPrice" class="cprice"></div>
      <div id="cVars" class="vars"></div>
      <div id="cGrades" class="grades"></div>
      <button class="btn secondary wishbtn" id="wishBtn"></button>
      <div id="wishBox"${wished ? '' : ' hidden'}>
        <div id="wishVarBox"></div>
        <label>Lingue che vanno bene</label>
        <div class="langs wl" id="wishLangs"></div>
        <div id="wishAlts" class="walts"></div>
        <label>Nota per la wishlist</label>
        <input type="text" id="wishNote" placeholder="Dove cercarla, condizione…" value="${esc(w0?.note || '')}" autocomplete="off">
      </div>
      <div id="faBox" class="fa-box"></div>
      <details class="more"${rec.note || rec.photo || rec.paid != null ? ' open' : ''}>
        <summary>Note, prezzo pagato e foto</summary>
        <div class="row">
          <div><label>Prezzo pagato (totale, €)</label><input type="number" id="paid" inputmode="decimal" step="0.01" min="0" placeholder="facoltativo" value="${rec.paid ?? ''}"></div>
          ${rec.custom ? `<div><label>Valore a copia (€)</label><input type="number" id="mval" inputmode="decimal" step="0.01" min="0" placeholder="stima tua" value="${rec.manualValue ?? ''}"></div>` : ''}
        </div>
        <label>Note</label>
        <textarea id="note" rows="2" placeholder="Condizione, gradazione…">${esc(rec.note || '')}</textarea>
        <label>${rec.photo ? 'Cambia la tua foto' : 'La tua foto (se l\'immagine manca o è diversa)'}</label>
        <input type="file" id="photo" accept="image/*">
        ${rec.photo ? '<label class="check"><input type="checkbox" id="rmPhoto"> Togli la mia foto</label>' : ''}
      </details>
      <div class="actions"><button class="btn" id="save">Salva</button></div>
    </div>`;

  /* ---- Full art: automatico dalla rarità, oppure deciso a mano ---- */
  (async () => {
    const box = $('#faBox', dlg);
    const custom = rec.custom || !rec.cardId;
    const m = custom ? null : await cardMeta(rec.lang, rec.cardId).catch(() => null);
    const bl = custom ? 'custom' : familyOf(rec.lang);
    const id = custom ? rec.key : rec.cardId;
    const paint = () => {
      if (!document.contains(box)) return;
      const ov = faOverride(m, bl, id);
      const on = ov != null ? ov : faAuto(m);
      const pend = !custom && faIsPending(m, bl, id);
      const sent = pend && faOv[faKeyOf(m, bl, id)]?.sent;
      const why = (ov != null ? 'Deciso da te · <button class="linkbtn" id="faReset">torna automatico</button>'
        : m?.r && m.r !== 'None' ? `Automatico, dalla rarità: ${esc(groupOf(m.r)?.label || m.r)}` : 'Automatico (rarità non indicata)')
        + (pend ? `<br>${sent ? 'Inviata: tra qualche minuto è salvata nell\'app · ' : 'Per ora solo su questo telefono · '}<button class="linkbtn" id="faSend">${sent ? 'invia di nuovo' : 'salva nell\'app'}</button>`
          : !custom && (faShared[faKeyOf(m, bl, id)]) ? '<br>Salvata nell\'app, vale su tutti i telefoni' : '');
      box.innerHTML = `<div class="grow"><b>Full art</b><div class="sub">${why}</div></div>
        <div class="seg"><button data-fa="1" class="${on ? 'on' : ''}">Sì</button><button data-fa="0" class="${on ? '' : 'on'}">No</button></div>`;
      box.querySelectorAll('[data-fa]').forEach((b) => { b.onclick = () => { setFullArt(m, bl, id, b.dataset.fa === '1'); faChanged = true; paint(); }; });
      const rs = $('#faReset', box);
      if (rs) rs.onclick = () => { setFullArt(m, bl, id, null); faChanged = true; paint(); };
      const sd = $('#faSend', box);
      if (sd) sd.onclick = () => { sendFullArt(); paint(); };
    };
    paint();
  })();

  /* ---- righe delle varianti, ognuna con le sue copie ---- */
  const rows = () => {
    if (variants && variants.length) return variants.map((v) => ({ id: v.id, label: v.label, price: v.price }));
    const ks = Object.keys(vq).filter((k) => k !== 'std');
    const base = [{ id: 'std', label: rec.custom ? 'Copie' : 'Copie (variante non indicata)', price: rec.custom ? rec.manualValue ?? null : priceOf(rec.key, 'std') }];
    return ks.length ? ks.map((k) => ({ id: k, label: vl[k] || 'Variante', price: priceOf(rec.key, k) })).concat(vq.std ? base : []) : base;
  };
  const drawVars = () => {
    const box = $('#cVars', dlg);
    const rs = rows();
    const loadingNow = !rec.custom && variants === null;
    box.innerHTML = `
      <div class="vars-h"><span>${rs.length > 1 ? 'Varianti' : 'Copie'}</span>${loadingNow ? '<span class="spin sm"></span>' : `<b>${total()} ${total() === 1 ? 'copia' : 'copie'}</b>`}</div>
      ${rs.map((r) => `
        <div class="vrow${(vq[r.id] || 0) > 0 ? ' on' : ''}${chartVid === r.id && rs.length > 1 ? ' sel' : ''}" data-v="${esc(r.id)}">
          <button class="vlab" data-pick="${esc(r.id)}"><span>${esc(r.label)}</span><small>${r.price != null ? fmtEur(r.price) : (loadingNow ? '' : 'senza prezzo')}</small></button>
          <div class="mini"><button data-m="${esc(r.id)}" aria-label="Una in meno">${icon('minus')}</button><b>${vq[r.id] || 0}</b><button data-p="${esc(r.id)}" aria-label="Una in più">${icon('plus')}</button></div>
        </div>`).join('')}`;
    box.querySelectorAll('[data-m]').forEach((b) => { b.onclick = () => { const k = b.dataset.m; vq[k] = Math.max(0, (vq[k] || 0) - 1); if (!vq[k]) delete vq[k]; drawVars(); }; });
    box.querySelectorAll('[data-p]').forEach((b) => { b.onclick = () => { const k = b.dataset.p; vq[k] = (vq[k] || 0) + 1; drawVars(); }; });
    box.querySelectorAll('[data-pick]').forEach((b) => { b.onclick = () => { chartVid = b.dataset.pick; drawVars(); drawPrice(); }; });
    const gh = $('#cGrades .vars-h b', dlg);
    if (gh) gh.textContent = `${grades.length} su ${total()}`;
  };

  /* ---- copie gradate ---- */
  const grades = gradesOf(rec).map((g) => ({ ...g }));
  const drawGrades = () => {
    const box = $('#cGrades', dlg);
    if (!grades.length) {
      box.innerHTML = `<button class="btn secondary full" id="addGrade">${icon('plus')}È gradata? Aggiungi la gradazione</button>`;
    } else {
      box.innerHTML = `<div class="vars-h"><span>Copie gradate</span><b>${grades.length} su ${total()}</b></div>
        ${grades.map((g, i) => `
          <div class="grow-row" data-gi="${i}">
            <div class="gr-line">
              <select data-f="co" aria-label="Casa di gradazione">${GRADERS.map((x) => `<option value="${x.k}"${x.k === g.co ? ' selected' : ''}>${x.label}</option>`).join('')}</select>
              <select data-f="g" aria-label="Voto">${gradeOptions(g.co).map(([v, l]) => `<option value="${esc(v)}"${v === g.g ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>
              <button class="gr-x" data-rm="${i}" aria-label="Togli questa gradazione">${icon('x')}</button>
            </div>
            ${g.co === 'altra' ? `<input type="text" data-f="other" placeholder="Nome della casa di gradazione" value="${esc(g.other || '')}" autocomplete="off">` : ''}
            <div class="gr-line gr-lab">
              <label>N° certificato<input type="text" data-f="cert" inputmode="numeric" placeholder="facoltativo" value="${esc(g.cert || '')}" autocomplete="off"></label>
              <label>Valore (€)<input type="number" data-f="val" inputmode="decimal" step="0.01" min="0" placeholder="facoltativo" value="${g.val ?? ''}"></label>
            </div>
          </div>`).join('')}
        <div class="gr-foot"><button class="linkbtn" id="addGrade">+ Un'altra copia gradata</button></div>
        <p class="gr-note">Il prezzo di Cardmarket è per carte non gradate: se indichi il valore della gradata, conta quello nel valore della collezione.</p>`;
    }
    $('#addGrade', box).onclick = () => {
      // una copia gradata è una delle copie: se non ce ne sono abbastanza ne aggiungo una
      if (grades.length >= total()) { const k = (variants && variants.length ? defVariant(variants).id : null) || Object.keys(vq)[0] || 'std'; vq[k] = (vq[k] || 0) + 1; drawVars(); }
      grades.push({ co: 'PSA', g: '10', cert: '', val: null });
      drawGrades();
    };
    box.querySelectorAll('[data-rm]').forEach((b) => { b.onclick = () => { grades.splice(Number(b.dataset.rm), 1); drawGrades(); }; });
    box.querySelectorAll('[data-gi]').forEach((row) => {
      const g = grades[Number(row.dataset.gi)];
      row.querySelectorAll('[data-f]').forEach((el) => {
        el.onchange = el.oninput = () => {
          const f = el.dataset.f;
          if (f === 'val') { const n = parseFloat(String(el.value).replace(',', '.')); g.val = Number.isFinite(n) && n >= 0 ? n : null; return; }
          g[f] = el.value;
          if (f === 'co') { if (!gradeOptions(g.co).some(([v]) => v === g.g)) g.g = gradeOptions(g.co)[0][0]; drawGrades(); }
        };
      });
    });
  };

  /* ---- prezzo e andamento ---- */
  const drawPrice = () => {
    const box = $('#cPrice', dlg);
    if (rec.custom) { box.innerHTML = rec.manualValue != null ? `<div class="cp-main"><b>${fmtEur(rec.manualValue)}</b><span>valore a copia indicato da te</span></div>` : ''; return; }
    if (variants === null) { box.innerHTML = `<div class="cp-main"><span class="spin sm"></span><span>Carico varianti e prezzi…</span></div>`; return; }
    if (!info || !variants.length) { box.innerHTML = `<div class="cp-main"><span>Prezzo non disponibile${navigator.onLine ? '' : ' (sei offline)'}</span></div>`; return; }
    const v = variants.find((x) => x.id === chartVid) || defVariant(variants);
    const isDef = v === defVariant(variants);
    const localPts = hist.filter((h) => h.cards?.[rec.key]?.[v.id] != null || (isDef && h.cards?.[rec.key]?._def != null))
      .map((h) => ({ d: h.date, v: h.cards[rec.key][v.id] ?? h.cards[rec.key]._def }));
    const avg = [['ieri', v.avg1], ['7 gg', v.avg7], ['30 gg', v.avg30]].filter((x) => x[1] != null);
    const tr = v.price != null && v.avg30 ? v.price - v.avg30 : null;
    const range = state.cardRange || 'Tutto';
    box.innerHTML = `
      <div class="cp-main"><b>${fmtEur(v.price)}</b><span>${variants.length > 1 ? esc(v.label) + ' · ' : ''}prezzo di tendenza</span>
        ${tr != null && Math.abs(tr) >= 0.01 ? `<em class="delta ${tr > 0 ? 'up' : 'down'}">${tr > 0 ? '▲' : '▼'} ${fmtSigned(tr)} rispetto alla media del mese</em>` : ''}</div>
      ${avg.length ? `<div class="cp-avg">${avg.map(([k, x]) => `<span>Media ${k} <b>${fmtEur(x)}</b></span>`).join('')}</div>` : ''}
      <div class="cp-range"><span id="cRangeInfo"></span><div class="seg">${RANGES.map(([r]) => `<button data-crange="${r}" class="${r === range ? 'on' : ''}">${r}</button>`).join('')}</div></div>
      <div id="cChart"></div>
      <div class="cp-note">${info.estimate ? 'Stima: Cardmarket non vende questa lingua, è il prezzo della versione ' + (FB_NAME[info.src] || info.src) + '. ' : info.allLangs ? 'Su Cardmarket la versione italiana è insieme alle altre lingue: prezzo indicativo. ' : ''}Fonte: ${info.cm ? 'listino Cardmarket (carta abbinata per nome e attacchi)' : 'Cardmarket via TCGdex'}${variants.length > 1 ? ' · tocca una variante per vederne il prezzo' : ''}.</div>`;
    box.querySelectorAll('[data-crange]').forEach((b) => { b.onclick = () => { state.cardRange = b.dataset.crange; drawPrice(); }; });
    const paint = (all) => {
      const pts = all.filter((p) => p.d !== localDate());
      if (v.price != null) pts.push({ d: localDate(), v: v.price });
      const shown = pts.filter((p) => p.d >= rangeFrom(range));
      const ch = $('#cChart', dlg);
      if (!ch) return;
      ch.innerHTML = '';
      ch.appendChild(lineChart(shown, { height: 110 }));
      const info2 = $('#cRangeInfo', dlg);
      if (info2 && shown.length >= 2 && shown[0].v > 0) {
        const d = shown[shown.length - 1].v - shown[0].v, pc = (d / shown[0].v) * 100;
        info2.innerHTML = `<span class="delta ${d > 0.004 ? 'up' : d < -0.004 ? 'down' : ''}">${d > 0.004 ? '▲' : d < -0.004 ? '▼' : '■'} ${fmtSigned(d)} (${pc >= 0 ? '+' : '−'}${Math.abs(pc).toFixed(1).replace('.', ',')}%)</span>`;
      }
    };
    paint(localPts);
    const vid = v.id;
    serverSeries(v.product, v.reverse).then((sr) => { if (dlg.open && chartVid === vid || (dlg.open && !chartVid)) paint(mergeSeries(sr, localPts)); }).catch(() => {});
  };

  /* ---- wishlist: lingue accettate e la stessa carta in ognuna ---- */
  let wLangs = [...(w0?.langs || [rec.lang])];
  const wAlts = { ...(w0?.alts || {}) };
  let altCands = null; // null = da cercare; { it: [...], ja: [...] }
  let altLoading = false;
  const candsFor = (L) => {
    if (!altCands) return [];
    const fam = familyOf(L) === 'en' ? 'it' : 'ja';
    return altCands[fam] || [];
  };
  const resolvedId = (L) => {
    if (familyOf(L) === familyOf(rec.lang)) return rec.cardId;
    if (wAlts[L]) return wAlts[L];
    const fam = familyOf(L) === 'en' ? 'it' : 'ja';
    if (fam === 'ja' && wAlts.ja) return wAlts.ja; // cinese e coreano usano i codici giapponesi
    return candsFor(L)[0]?.id || null;
  };
  const drawWishLangs = () => {
    const box = $('#wishLangs', dlg);
    if (!box) return;
    box.innerHTML = LANGS.map((x) => `<button class="chip${wLangs.includes(x.code) ? ' active' : ''}" data-wl="${x.code}"><span class="flag">${x.flag}</span>${esc(x.label)}</button>`).join('');
    box.querySelectorAll('[data-wl]').forEach((b) => {
      b.onclick = () => {
        const c = b.dataset.wl;
        wLangs = wLangs.includes(c) ? wLangs.filter((x) => x !== c) : [...wLangs, c];
        if (!wLangs.length) wLangs = [rec.lang];
        drawWishLangs(); drawAlts();
      };
    });
  };
  const drawAlts = () => {
    const box = $('#wishAlts', dlg);
    if (!box || rec.custom) { if (box) box.innerHTML = ''; return; }
    const needOther = wLangs.some((L) => familyOf(L) !== familyOf(rec.lang));
    if (needOther && !altCands && !altLoading) {
      altLoading = true;
      findAlternatives(rec.lang, rec.cardId).then((a) => {
        const all = [...a.exact, ...a.maybe.map((x) => ({ ...x, maybe: true }))];
        altCands = { it: all.filter((x) => x.lang === 'it'), ja: all.filter((x) => x.lang === 'ja') };
      }).catch(() => { altCands = { it: [], ja: [] }; }).finally(() => { altLoading = false; if (dlg.open) drawAlts(); });
    }
    box.innerHTML = wLangs.map((L) => {
      const li = langInfo(L);
      const same = familyOf(L) === familyOf(rec.lang);
      if (!same && !altCands) return `<div class="walt"><span class="flag">${li.flag}</span><div class="grow"><b>${esc(li.label)}</b><small><span class="spin sm"></span> cerco la stessa carta…</small></div></div>`;
      const id = resolvedId(L);
      const cands = same ? [] : candsFor(L);
      if (!id) return `<div class="walt"><span class="flag">${li.flag}</span><div class="grow"><b>${esc(li.label)}</b><small>Non trovata nel catalogo</small></div></div>`;
      const c = cands.find((x) => x.id === id);
      const where = same ? `${esc(rec.setName || rec.setId || '')} · n° ${esc(rec.localId || '')}` : c ? `${esc(c.setName || '')} · n° ${esc(c.localId || '')}${c.maybe ? ' · da verificare' : ''}` : esc(id);
      return `<div class="walt" data-alt="${L}"><span class="flag">${li.flag}</span>
        <div class="grow"><b>${esc(li.label)}</b><small>${where}</small>
        ${cands.length > 1 ? `<select data-pick="${L}">${cands.map((x) => `<option value="${esc(x.id)}"${x.id === id ? ' selected' : ''}>${esc(x.setName || x.id)} · n° ${esc(x.localId || '')}${x.maybe ? ' (da verificare)' : ''}</option>`).join('')}</select>` : ''}</div>
        <span class="wp" data-wp="${L}"><span class="spin sm"></span></span></div>`;
    }).join('');
    box.querySelectorAll('[data-pick]').forEach((sel) => {
      sel.onchange = () => { const L = sel.dataset.pick; wAlts[L] = sel.value; if (familyOf(L) === 'ja') for (const x of ['ja', 'zh-tw', 'zh-cn', 'ko']) if (x !== rec.lang && familyOf(rec.lang) !== 'ja') wAlts[x] = sel.value; drawAlts(); };
    });
    // prezzo di ogni lingua (per le altre lingue la variante con lo stesso nome, se c'è)
    const label = variants && wv ? variants.find((v) => v.id === wv)?.label : null;
    for (const L of wLangs) {
      const id = resolvedId(L);
      if (!id) continue;
      cardInfo(L, id).then((inf) => {
        const el = box.querySelector(`[data-wp="${L}"]`);
        if (!el) return;
        if (!inf || !inf.variants.length) { el.textContent = '—'; return; }
        const v = (label && inf.variants.find((x) => x.label === label)) || defVariant(inf.variants);
        el.innerHTML = v.price != null ? `${inf.estimate ? '≈ ' : ''}${fmtEur(v.price)}${inf.estimate ? '<small>stima</small>' : ''}` : '—';
      }).catch(() => {});
    }
  };

  const wishBtn = $('#wishBtn', dlg);
  const drawWish = () => {
    wishBtn.innerHTML = wished ? `${icon('star-fill')}Nella wishlist` : `${icon('star')}Aggiungi alla wishlist`;
    wishBtn.classList.toggle('on', wished);
    $('#wishBox', dlg).hidden = !wished;
    if (wished) { drawWishLangs(); drawAlts(); }
    const vb = $('#wishVarBox', dlg);
    if (variants && variants.length > 1) {
      vb.innerHTML = `<label>Variante che cerchi</label><select id="wishVar">${variants.map((v) => `<option value="${esc(v.id)}"${(wv || defVariant(variants).id) === v.id ? ' selected' : ''}>${esc(v.label)}${v.price != null ? ' · ' + fmtEur(v.price) : ''}</option>`).join('')}</select>`;
      $('#wishVar', dlg).onchange = (e) => { wv = e.target.value; drawAlts(); };
    } else vb.innerHTML = '';
  };
  wishBtn.onclick = () => {
    wished = !wished;
    if (wished && !rec.qty) { for (const k of Object.keys(vq)) delete vq[k]; drawVars(); } // la voglio = non ce l'ho ancora
    drawWish();
  };

  drawVars(); drawPrice(); drawWish(); drawGrades();

  if (!rec.custom && rec.cardId) {
    cardInfo(rec.lang, rec.cardId).then((inf) => {
      info = inf;
      variants = inf ? inf.variants : [];
      if (variants.length) {
        const dv = defVariant(variants);
        if (vq.std) { vq[dv.id] = (vq[dv.id] || 0) + vq.std; delete vq.std; } // copie senza variante -> principale
        // variante salvata che il catalogo non elenca più: la tengo
        for (const k of Object.keys(vq)) if (!variants.some((v) => v.id === k)) variants.push({ id: k, label: vl[k] || 'Variante', price: null });
        chartVid = Object.keys(vq).find((k) => vq[k] > 0) || dv.id;
      }
      if (dlg.open) { drawVars(); drawPrice(); drawWish(); }
    }).catch(() => { variants = []; if (dlg.open) { drawVars(); drawPrice(); } });
  }

  $('#cancel', dlg).onclick = () => dlg.close();
  $('#save', dlg).onclick = async () => {
    const wasOwned = owned.has(rec.key);
    const qty = total();
    const f = $('#photo', dlg).files[0];
    let photo = rec.photo || null;
    if ($('#rmPhoto', dlg)?.checked) photo = null;
    if (f) photo = await shrinkPhoto(f);
    if (variants) for (const v of variants) if (vq[v.id]) vl[v.id] = v.label;
    const wasWished = wish.has(rec.key);
    // appena arriva la prima copia di una carta desiderata la tolgo dalla wishlist
    const gotIt = wasWished && wished && !wasOwned && qty > 0;
    if (gotIt) wished = false;
    const out = { ...rec, qty, vq: { ...vq }, vl, note: $('#note', dlg).value.trim(), photo, paid: numVal('#paid', dlg) };
    // copie gradate (non più delle copie che hai)
    out.grades = grades.filter((g) => g.co && g.g).slice(0, qty).map((g) => ({ co: g.co, g: g.g, other: g.co === 'altra' ? (g.other || '').trim() : undefined, cert: (g.cert || '').trim() || undefined, val: g.val ?? undefined }));
    if (!out.grades.length) delete out.grades;
    if (rec.custom) out.manualValue = numVal('#mval', dlg);
    if (variants && variants.length && info) rememberPrices(rec.key, info);
    await saveOwned(out);
    const wvSel = variants && variants.length > 1 ? (wv || defVariant(variants).id) : null;
    const altsOut = {};
    for (const L of wLangs) { const id = resolvedId(L); if (id && L !== rec.lang) altsOut[L] = id; }
    await setWish(rec, wished, $('#wishNote', dlg).value.trim(), wvSel, wvSel ? variants.find((v) => v.id === wvSel)?.label : null, wLangs, altsOut);
    // presa in una delle lingue accettate di un'altra carta della wishlist: la tolgo
    let gotOther = 0;
    if (qty > 0 && !wasOwned) {
      for (const w of [...wish.values()]) {
        if (w.key === rec.key) continue;
        if ((w.langs || []).some((L) => wishIdFor(w, L) && ownKey(L, wishIdFor(w, L)) === rec.key)) { await setWish(w, false); gotOther++; }
      }
    }
    dlg.close();
    let msg = qty ? `Salvata (${qty})` : wasOwned ? 'Tolta dalla collezione' : '';
    if (gotIt || gotOther) msg += ' · tolta dalla wishlist 🎉';
    else if (wished && !wasWished) msg = msg ? msg + ' · aggiunta alla wishlist' : 'Aggiunta alla wishlist';
    else if (!wished && wasWished) msg = msg ? msg + ' · tolta dalla wishlist' : 'Tolta dalla wishlist';
    toast(msg || 'Nessuna copia: non salvata');
    updateWishDot();
    if (owned.size || wish.size) saveSnapshot().catch(() => {}); // il valore di oggi segue subito la modifica
    if (after) rerender(after);
  };
  dlg.onclick = (e) => { if (e.target === dlg) dlg.close(); }; // tocco fuori dalla scheda = chiudi
  dlg.showModal();
}

/* ============ Inserimento a mano ============ */
function renderManual() {
  setTitle('Aggiungi a mano', false);
  view.innerHTML = `
    <p class="note" style="margin-top:0">${icon('info')}<span>Per le carte che non trovi nel catalogo, per esempio molte cinesi semplificate o coreane.</span></p>
    <div class="box">
      <label style="margin-top:0">Lingua</label>
      <select id="m_lang">${LANGS.map((l) => `<option value="${l.code}"${l.code === state.lang ? ' selected' : ''}>${l.flag} ${l.label}</option>`).join('')}</select>
      <label>Espansione</label>
      <input type="text" id="m_set" list="m_sets" placeholder="Nome o codice, es. CSV1C" autocomplete="off">
      <datalist id="m_sets">${[...new Set([...owned.values()].map((r) => r.setName).filter(Boolean))].map((s) => `<option value="${esc(s)}">`).join('')}</datalist>
      <div class="row">
        <div><label>Numero</label><input type="text" id="m_num" placeholder="001/127" autocomplete="off"></div>
        <div><label>Copie</label><input type="number" id="m_qty" value="1" min="1" inputmode="numeric"></div>
      </div>
      <div class="row">
        <div><label>Valore a copia (€)</label><input type="number" id="m_val" inputmode="decimal" step="0.01" min="0" placeholder="facoltativo"></div>
        <div><label>Prezzo pagato (€)</label><input type="number" id="m_paid" inputmode="decimal" step="0.01" min="0" placeholder="facoltativo"></div>
      </div>
      <label>Nome della carta</label>
      <input type="text" id="m_name" placeholder="Pikachu" autocomplete="off">
      <label>Note</label>
      <input type="text" id="m_note" placeholder="Condizione, variante… (facoltativo)" autocomplete="off">
      <label>Foto (facoltativa)</label>
      <input type="file" id="m_photo" accept="image/*">
      <button class="btn full" id="m_save" style="margin-top:20px">${icon('plus')}Aggiungi alla collezione</button>
    </div>`;
  $('#m_save').onclick = async () => {
    const lang = $('#m_lang').value;
    const setName = $('#m_set').value.trim();
    const localId = $('#m_num').value.trim();
    const name = $('#m_name').value.trim();
    if (!name && !localId) { toast('Scrivi almeno il nome o il numero'); return; }
    const qty = Math.max(1, parseInt($('#m_qty').value, 10) || 1);
    const f = $('#m_photo').files[0];
    const photo = f ? await shrinkPhoto(f) : null;
    const id = 'manuale-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    await saveOwned({
      key: ownKey(lang, id), lang, cardId: id, setId: setName, setName, localId, name,
      image: null, imageLang: null, photo, qty, note: $('#m_note').value.trim(), custom: true,
      manualValue: numVal('#m_val'), paid: numVal('#m_paid'),
    });
    toast('Carta aggiunta');
    state.lang = lang;
    renderManual();
    $('#m_set').value = setName; // comodo per inserirne tante dello stesso set
    $('#m_num').focus();
  };
}

// Numero da un campo (accetta la virgola); null se vuoto o non valido
function numVal(sel, root) {
  const el = $(sel, root);
  if (!el || el.value.trim() === '') return null;
  const n = parseFloat(el.value.replace(',', '.'));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function shrinkPhoto(file, max = 500) {
  return new Promise((res) => {
    const url = URL.createObjectURL(file);
    const im = new Image();
    im.onload = () => {
      const k = Math.min(1, max / Math.max(im.width, im.height));
      const c = document.createElement('canvas');
      c.width = Math.round(im.width * k); c.height = Math.round(im.height * k);
      c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      res(c.toDataURL('image/jpeg', 0.8));
    };
    im.onerror = () => { URL.revokeObjectURL(url); res(null); };
    im.src = url;
  });
}

/* ============ Backup ============ */
function renderBackup() {
  setTitle('Backup', false);
  const last = localStorage.getItem('lastBackup');
  const days = last ? Math.floor((Date.now() - Date.parse(last)) / DAY) : null;
  view.innerHTML = `
    <div class="box">
      <h2><span class="ic">${icon('up')}</span>Esporta</h2>
      <p class="muted">Salva la collezione (${owned.size} carte), la wishlist (${wish.size}) e lo storico dei prezzi (${hist.length} giorni) in un file. Conservalo in File, iCloud Drive o mandalo via messaggio.</p>
      <p class="muted">${last ? `Ultimo backup: <b style="color:var(--ink)">${new Date(last).toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric' })}</b>${days >= 30 ? ' <span class="warn">· è passato più di un mese</span>' : ''}` : '<span class="warn">Non hai ancora fatto nessun backup.</span>'}</p>
      <button class="btn full" id="exp">${icon('up')}Esporta backup</button>
    </div>
    <div class="box">
      <h2><span class="ic">${icon('down')}</span>Importa</h2>
      <p class="muted">Carica un file di backup. <b>Unisci</b> aggiunge e aggiorna le carte; <b>Sostituisci</b> cancella la collezione attuale e mette quella del file.</p>
      <input type="file" id="impFile" accept=".json,application/json">
      <div class="row" style="margin-top:14px">
        <button class="btn secondary" id="impMerge">Unisci</button>
        <button class="btn secondary" id="impReplace">Sostituisci</button>
      </div>
    </div>
    <div class="box">
      <h2><span class="ic">${icon('star')}</span>Correzioni full art</h2>
      ${(() => {
        const p = faPendingKeys().length, n = Object.values(faShared).filter((o) => o.v != null).length;
        return `<p class="muted">Salvate nell'app, valide su tutti i telefoni: <b style="color:var(--ink)">${n}</b>.${p ? ` Solo su questo telefono: <b style="color:var(--ink)">${p}</b>.` : ''}</p>
          ${p ? `<p class="muted">“Salva nell'app” apre GitHub con tutto già scritto: premi <b>Submit new issue</b> e in un paio di minuti sono salvate.</p><button class="btn full" id="faSendAll">${icon('up')}Salva nell'app (${p})</button>` : ''}`;
      })()}
    </div>
    <div class="box">
      <h2><span class="ic">${icon('db')}</span>Spazio e catalogo</h2>
      <p class="muted" id="storage">…</p>
      <p class="muted">Svuotando la cache la collezione non viene toccata: si cancellano solo i dati scaricati, che verranno riscaricati quando servono.</p>
      <button class="btn secondary small" id="clearCache" style="margin-top:6px">Svuota cache del catalogo</button>
    </div>
    <div class="box">
      <h2><span class="ic">${icon('refresh')}</span>Versione dell'app</h2>
      <p class="muted">Stai usando la versione <b style="color:var(--ink)">${APP_VERSION}</b>. <span id="verState"></span></p>
      <button class="btn secondary small" id="checkUpd">Controlla aggiornamenti</button>
    </div>`;
  $('#exp').onclick = exportBackup;
  if ($('#faSendAll')) $('#faSendAll').onclick = () => { sendFullArt(); setTimeout(renderBackup, 500); };
  $('#impMerge').onclick = () => importBackup(false);
  $('#impReplace').onclick = () => importBackup(true);
  $('#clearCache').onclick = async () => { await idbClear('cache'); toast('Cache svuotata'); renderBackup(); };
  $('#checkUpd').onclick = async () => {
    $('#verState').textContent = 'Controllo…';
    try {
      const r = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' });
      const { v } = await r.json();
      if (v > APP_VERSION) { $('#verState').textContent = `C'è la versione ${v}: la carico…`; setTimeout(() => location.reload(), 600); }
      else $('#verState').textContent = 'È la più recente.';
    } catch { $('#verState').textContent = 'Non riesco a controllare (sei offline?).'; }
  };
  storageInfo();
}

async function storageInfo() {
  const el = $('#storage');
  if (!el) return;
  let txt = '';
  if (navigator.storage?.estimate) {
    const e = await navigator.storage.estimate();
    txt = `Spazio usato: ${(e.usage / 1048576).toFixed(1)} MB.`;
  }
  if (navigator.storage?.persisted) {
    const p = await navigator.storage.persisted();
    txt += p ? ' Archiviazione protetta dalla pulizia automatica.' : '';
  }
  el.textContent = txt || 'Informazioni non disponibili.';
}

async function exportBackup() {
  const data = {
    format: BACKUP_FORMAT,
    version: 2,
    exportedAt: new Date().toISOString(),
    cards: [...owned.values()],
    wishlist: [...wish.values()],
    history: hist,
    fullArt: faOv,
  };
  const name = `carte-backup-${new Date().toISOString().slice(0, 10)}.json`;
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
  const file = new File([blob], name, { type: 'application/json' });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: 'Backup carte Pokémon' });
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }
    localStorage.setItem('lastBackup', new Date().toISOString());
    toast('Backup creato');
    renderBackup();
  } catch (e) {
    if (e.name !== 'AbortError') toast('Errore: ' + e.message);
  }
}

async function importBackup(replace) {
  const f = $('#impFile').files[0];
  if (!f) { toast('Scegli prima il file di backup'); return; }
  let data;
  try { data = JSON.parse(await f.text()); } catch { toast('Il file non è un backup valido'); return; }
  if (data.format !== BACKUP_FORMAT || !Array.isArray(data.cards)) { toast('Il file non è un backup di questa app'); return; }
  const cards = data.cards.filter((r) => r && r.key && r.lang && typeof r.qty === 'number');
  if (replace && !confirm(`Sostituire la collezione attuale (${owned.size} carte, ${wish.size} in wishlist) con quella del file (${cards.length} carte, ${(data.wishlist || []).length} in wishlist)?`)) return;
  const wl = Array.isArray(data.wishlist) ? data.wishlist.filter((r) => r && r.key && r.lang) : [];
  if (replace) { await idbClear('owned'); owned.clear(); await idbClear('wish'); wish.clear(); }
  let n = 0;
  for (const r of cards) {
    const cur = owned.get(r.key);
    if (!replace && cur && cur.updatedAt && r.updatedAt && cur.updatedAt > r.updatedAt) continue; // tengo la più recente
    owned.set(r.key, r);
    await idbPut('owned', r);
    n++;
  }
  let w = 0;
  for (const r of wl) {
    const cur = wish.get(r.key);
    if (!replace && cur && cur.updatedAt && r.updatedAt && cur.updatedAt > r.updatedAt) continue;
    wish.set(r.key, r);
    await idbPut('wish', r);
    w++;
  }
  // storico dei prezzi: per ogni giorno tengo il fotogramma più recente
  const hs = Array.isArray(data.history) ? data.history.filter((h) => h && h.date && typeof h.value === 'number') : [];
  if (replace && hs.length) { await idbClear('hist'); }
  for (const h of hs) {
    const cur = hist.find((x) => x.date === h.date);
    if (!replace && cur && (cur.at || '') >= (h.at || '')) continue;
    await idbPut('hist', h);
  }
  if (hs.length) { prices = new Map(); await loadHistory(); }
  // correzioni delle full art
  if (data.fullArt && typeof data.fullArt === 'object') {
    if (replace) faOv = {};
    for (const [k, o] of Object.entries(data.fullArt)) if (o && (replace || !faOv[k] || (faOv[k].at || 0) < (o.at || 0))) faOv[k] = o;
    saveFaOv();
  }
  toast(`Importate ${n} carte${w ? ` e ${w} della wishlist` : ''}${hs.length ? ` e ${hs.length} giorni di prezzi` : ''}`);
  renderBackup();
}

/* ============ Aggiornamenti dell'app ============ */
let versionCheckAt = 0;
async function checkVersion() {
  if (Date.now() - versionCheckAt < 20000) return;
  versionCheckAt = Date.now();
  try {
    const r = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) return;
    const { v } = await r.json();
    if (!(v > APP_VERSION)) return;
    // se non stai facendo nulla ricarico subito (una volta sola per versione), altrimenti mostro il pulsante
    const busy = $('#cardDialog').open || document.activeElement?.matches?.('input, textarea, select');
    if (!busy && localStorage.getItem('reloadedFor') !== String(v)) { localStorage.setItem('reloadedFor', String(v)); location.reload(); return; }
    showUpdateBar(v);
  } catch { /* offline */ }
}
function showUpdateBar(v) {
  if ($('#updBar')) return;
  const b = document.createElement('div');
  b.id = 'updBar'; b.className = 'updbar';
  b.innerHTML = `<span>È disponibile una nuova versione dell'app</span><button class="btn small">Aggiorna</button>`;
  b.querySelector('button').onclick = () => location.reload();
  document.body.appendChild(b);
}

/* ============ Avvio ============ */
(async function start() {
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    // Quando esce una nuova versione dell'app la carico subito, senza dover chiudere e riaprire
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController && !reloaded) { reloaded = true; location.reload(); }
    });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
      reg.update().catch(() => {});
      document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
    }).catch(() => {});
  }
  // Controllo della versione indipendente dal service worker: su iPhone l'app installata non si ricarica mai da sola
  checkVersion();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkVersion(); });
  window.addEventListener('pageshow', () => checkVersion());
  window.addEventListener('focus', () => checkVersion());
  setInterval(checkVersion, 30 * 60 * 1000);
  // le foto di ripiego delle giapponesi servono già al primo disegno (ma non aspetto più di un secondo e mezzo)
  await Promise.all([loadOwned(), Promise.race([Promise.all([fotoAsia(), loadCmMap()]), new Promise((r) => setTimeout(r, 1500))])]);
  updateWishDot();
  render();
  repairImages().catch(() => {});
  loadFaShared();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadFaShared(); });
  // prezzi: una volta al giorno li riscarico e salvo il "fotogramma" di oggi
  priceJob.listeners.add(() => {
    if (state.stack.length || $('#cardDialog').open) return;
    if (state.tab === 'collezione') { drawValueCard(); paintPrices(view); }
    if (state.tab === 'wishlist') paintPrices(view);
    if (!priceJob.running && (state.tab === 'collezione' || state.tab === 'wishlist')) rerender();
  });
  if (localStorage.getItem('lastPriceRun') !== localDate() && (owned.size || wish.size)) refreshPrices();
})();
