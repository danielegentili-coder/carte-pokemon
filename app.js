'use strict';

/* ============ Configurazione ============ */
const API = 'https://api.tcgdex.net/v2';
const LANGS = [
  { code: 'it', flag: '🇮🇹', label: 'Italiano' },
  { code: 'ja', flag: '🇯🇵', label: 'Giapponese' },
  { code: 'zh-tw', flag: '🇹🇼', label: 'Cinese trad.' },
  { code: 'zh-cn', flag: '🇨🇳', label: 'Cinese sempl.' },
  { code: 'ko', flag: '🇰🇷', label: 'Coreano' },
];
// Se manca l'immagine in una lingua uso quella di una lingua "sorella" con gli stessi codici set/numeri
const FALLBACK = { it: 'en', ko: 'ja', 'zh-tw': 'ja' };
const FB_LABEL = { en: 'EN', ja: 'JP' };
const FB_NAME = { en: 'inglese', ja: 'giapponese' };
const DAY = 86400000;
const BACKUP_FORMAT = 'le-mie-carte';

const langInfo = (c) => LANGS.find((l) => l.code === c) || { code: c, flag: '🏳️', label: c };

/* ============ IndexedDB ============ */
let dbp;
function db() {
  if (!dbp) {
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open('carte', 2);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('owned')) d.createObjectStore('owned', { keyPath: 'key' });
        if (!d.objectStoreNames.contains('cache')) d.createObjectStore('cache', { keyPath: 'url' });
        if (!d.objectStoreNames.contains('wish')) d.createObjectStore('wish', { keyPath: 'key' });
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
}
// Campi della carta che servono anche alla wishlist
const cardFields = (r) => ({
  key: r.key, lang: r.lang, cardId: r.cardId, setId: r.setId, setName: r.setName,
  localId: r.localId, name: r.name, image: r.image || null, imageLang: r.imageLang || null, custom: r.custom || undefined,
});
async function setWish(rec, on, note = '') {
  if (on) {
    const w = { ...cardFields(rec), note, addedAt: wish.get(rec.key)?.addedAt || new Date().toISOString(), updatedAt: new Date().toISOString() };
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

async function getSets(lang, force) {
  const sets = await getJSON(`/${lang}/sets`, 7, force);
  return Array.isArray(sets) ? sets : [];
}

async function getSet(lang, setId, force = false) {
  const set = await getJSON(`/${lang}/sets/${encodeURIComponent(setId)}`, 7, force);
  const cards = (set.cards || []).map((c) => ({ ...c, imageLang: c.image ? lang : null }));
  // TCGdex spesso non indica l'immagine delle carte giapponesi anche quando il file esiste:
  // provo l'indirizzo standard (se non esiste, la casella mostra il nome della carta)
  if (lang === 'ja' && set.serie?.id) {
    for (const c of cards) {
      if (!c.image && c.localId) { c.image = guessImage('ja', set.serie.id, set.id, c.localId); c.imageLang = 'ja'; c.guessed = true; }
    }
  }
  const fb = FALLBACK[lang];
  if (fb && cards.some((c) => !c.image || !c.name)) {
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
  return { ...set, cards };
}

const img = (base, q = 'low') => (base ? `${base}/${q}.webp` : '');
const guessImage = (lang, serieId, setId, localId) => `https://assets.tcgdex.net/${lang}/${encodeURIComponent(serieId)}/${encodeURIComponent(setId)}/${encodeURIComponent(localId)}`;

// Immagine che non si carica: al suo posto metto il nome della carta
document.addEventListener('error', (e) => {
  const im = e.target;
  if (!(im instanceof HTMLImageElement)) return;
  const box = im.closest('.tile .img');
  if (box) { box.classList.remove('has'); box.textContent = box.dataset.alt || ''; return; }
  if (im.classList.contains('big')) im.remove();
}, true);

/* ============ Utilità UI ============ */
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const view = $('#view');
function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, ms);
}
const numSort = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });

/* ============ Stato e navigazione ============ */
const state = {
  tab: 'collezione',
  lang: localStorage.getItem('lang') || 'it',
  colLang: 'all',
  stack: [], // per il "Indietro" dentro il catalogo
};

function setTitle(t, canBack) {
  $('#title').textContent = t;
  $('#back').hidden = !canBack;
}
$('#back').onclick = () => { state.stack.pop(); render(); };

document.querySelectorAll('.tabs button').forEach((b) => {
  b.onclick = () => {
    state.tab = b.dataset.tab;
    state.stack = [];
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
    render();
    window.scrollTo(0, 0);
  };
});

function render() {
  const top = state.stack[state.stack.length - 1];
  if (top) return top();
  ({ collezione: renderCollection, wishlist: renderWishlist, catalogo: renderCatalog, aggiungi: renderManual, backup: renderBackup })[state.tab]();
}
function push(fn) { state.stack.push(fn); fn(); window.scrollTo(0, 0); }

function langChips(current, onPick, withAll) {
  const all = withAll ? [{ code: 'all', flag: '🌏', label: 'Tutte' }, ...LANGS] : LANGS;
  const wrap = document.createElement('div');
  wrap.className = 'langs';
  for (const l of all) {
    const b = document.createElement('button');
    b.className = 'chip' + (l.code === current ? ' active' : '');
    b.textContent = `${l.flag} ${l.label}`;
    b.onclick = () => onPick(l.code);
    wrap.appendChild(b);
  }
  return wrap;
}

function tileHTML(c, rec, wished) {
  const q = rec ? rec.qty : 0;
  const src = rec && rec.photo ? rec.photo : img(c.image);
  const alt = c.name || c.localId || '';
  return `
    <div class="tile${q ? ' owned' : ''}" data-id="${esc(c.id)}">
      <div class="img${src ? ' has' : ''}" data-alt="${esc(alt)}">${src ? `<img loading="lazy" src="${esc(src)}" alt="">` : esc(alt)}</div>
      ${q ? `<div class="qty">${q}</div>` : ''}
      ${wished && !q ? '<div class="wish">⭐</div>' : ''}
      ${c.imageLang && c.imageLang !== c.lang && FB_LABEL[c.imageLang] && !(rec && rec.photo) ? `<div class="fb">${FB_LABEL[c.imageLang]}</div>` : ''}
      <div class="cap">${esc(c.localId ? c.localId + ' · ' : '')}${esc(c.name || '')}</div>
    </div>`;
}

/* ============ Collezione ============ */
function renderCollection() {
  setTitle('La mia collezione', false);
  const all = [...owned.values()];
  const list = all.filter((r) => state.colLang === 'all' || r.lang === state.colLang);
  const copies = list.reduce((s, r) => s + r.qty, 0);
  const sets = new Set(list.map((r) => r.lang + '|' + (r.setId || r.setName)));

  view.innerHTML = `
    <div class="stats">
      <div class="stat"><b>${list.length}</b><span>carte diverse</span></div>
      <div class="stat"><b>${copies}</b><span>copie totali</span></div>
      <div class="stat"><b>${sets.size}</b><span>espansioni</span></div>
    </div>
    <input type="search" id="q" placeholder="Cerca per nome, numero o set" value="${esc(state.colQ || '')}">
    <div id="out"></div>`;
  view.insertBefore(langChips(state.colLang, (c) => { state.colLang = c; render(); }, true), view.firstChild);

  const out = $('#out');
  const draw = () => {
    const q = (state.colQ || '').trim().toLowerCase();
    const items = list.filter((r) => !q || [r.name, r.localId, r.setName, r.setId, r.note].some((v) => String(v || '').toLowerCase().includes(q)));
    if (!all.length) {
      out.innerHTML = `<div class="empty">Ancora nessuna carta.<br>Vai su <b>Catalogo</b> per sceglierle, oppure aggiungile <b>A mano</b>.</div>`;
      return;
    }
    if (!items.length) { out.innerHTML = '<div class="empty">Nessuna carta trovata.</div>'; return; }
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
      return `<h3 style="margin:16px 4px 0;font-size:15px">${l.flag} ${esc(rs[0].setName || rs[0].setId || 'Senza set')} <span class="muted">(${rs.length})</span></h3>
        <div class="grid">${rs.map((r) => tileHTML({ id: r.key, lang: r.lang, localId: r.localId, name: r.name, image: r.image, imageLang: r.imageLang }, r)).join('')}</div>`;
    }).join('');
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
  view.innerHTML = `
    <div class="stats">
      <div class="stat"><b>${list.length}</b><span>carte desiderate</span></div>
      <div class="stat"><b>${new Set(list.map((r) => r.lang + '|' + (r.setId || r.setName))).size}</b><span>espansioni</span></div>
    </div>
    <input type="search" id="q" placeholder="Cerca per nome, numero o set" value="${esc(state.wishQ || '')}">
    <div id="out"></div>`;
  view.insertBefore(langChips(state.colLang, (c) => { state.colLang = c; render(); }, true), view.firstChild);
  const out = $('#out');
  const draw = () => {
    const q = (state.wishQ || '').trim().toLowerCase();
    if (!all.length) {
      out.innerHTML = `<div class="empty">La wishlist è vuota.<br>Apri una carta dal <b>Catalogo</b> e tocca <b>⭐ Aggiungi alla wishlist</b>.</div>`;
      return;
    }
    const items = list.filter((r) => !q || [r.name, r.localId, r.setName, r.setId, r.note].some((v) => String(v || '').toLowerCase().includes(q)))
      .sort((a, b) => (a.lang + (a.setName || '')).localeCompare(b.lang + (b.setName || '')) || numSort(a.localId, b.localId));
    if (!items.length) { out.innerHTML = '<div class="empty">Nessuna carta trovata.</div>'; return; }
    out.innerHTML = `<ul class="list">${items.map((r) => {
      const l = langInfo(r.lang);
      const src = img(r.image);
      return `<li class="tap" data-id="${esc(r.key)}">
        ${src ? `<img class="thumb" loading="lazy" src="${esc(src)}" alt="" onerror="this.style.visibility='hidden'">` : '<span class="thumb"></span>'}
        <div class="grow"><div>${esc(r.name || r.localId || 'Carta')}</div>
        <div class="sub">${l.flag} ${esc(r.setName || r.setId || '')}${r.localId ? ' · n° ' + esc(r.localId) : ''}</div>
        ${r.note ? `<div class="sub">📝 ${esc(r.note)}</div>` : ''}</div>
      </li>`;
    }).join('')}</ul>`;
    out.querySelectorAll('li').forEach((li) => {
      li.onclick = () => { const r = owned.get(li.dataset.id) || wishRec(li.dataset.id); openCard(r, r, () => render()); };
    });
  };
  $('#q').oninput = (e) => { state.wishQ = e.target.value; draw(); };
  draw();
}

/* ============ Catalogo ============ */
async function renderCatalog(force = false) {
  setTitle('Catalogo', false);
  view.innerHTML = `
    <input type="search" id="q" placeholder="Cerca espansione…" value="${esc(state.catQ || '')}">
    <button class="btn secondary small" id="findCard" style="margin-top:8px">🔎 Cerca una carta per nome</button>
    <div id="out" class="muted" style="margin-top:10px">Carico le espansioni…</div>`;
  view.insertBefore(langChips(state.lang, (c) => { state.lang = c; localStorage.setItem('lang', c); render(); }), view.firstChild);
  $('#findCard').onclick = () => push(renderCardSearch);

  let sets;
  const lang = state.lang;
  try {
    sets = await getSets(lang, force);
  } catch (e) {
    $('#out').innerHTML = `<div class="box">Non riesco a scaricare il catalogo (${esc(e.message)}). Serve la connessione la prima volta; dopo funziona anche offline.<br><button class="btn small" id="retry" style="margin-top:8px">Riprova</button></div>`;
    $('#retry').onclick = () => renderCatalog(true);
    return;
  }
  if (state.tab !== 'catalogo' || state.stack.length || state.lang !== lang) return;
  sets = sets.slice().reverse(); // i più recenti in alto

  const ownedBySet = new Map();
  for (const r of owned.values()) if (r.lang === lang) ownedBySet.set(r.setId, (ownedBySet.get(r.setId) || 0) + 1);

  const out = $('#out');
  const draw = () => {
    const q = (state.catQ || '').trim().toLowerCase();
    const list = sets.filter((s) => !q || s.name?.toLowerCase().includes(q) || s.id.toLowerCase().includes(q));
    if (!list.length) { out.innerHTML = '<div class="empty">Nessuna espansione trovata.</div>'; return; }
    out.className = '';
    out.innerHTML = `<ul class="list">${list.map((s) => {
      const have = ownedBySet.get(s.id) || 0;
      const tot = s.cardCount?.total || s.cardCount?.official || 0;
      return `<li class="tap" data-id="${esc(s.id)}">
        ${s.logo ? `<img class="logo" loading="lazy" src="${esc(s.logo)}.webp" alt="" onerror="this.style.visibility='hidden'">` : '<span class="logo" style="width:56px"></span>'}
        <div class="grow"><div>${esc(s.name || s.id)}</div><div class="sub">${esc(s.id)}${tot ? ` · ${tot} carte` : ''}</div></div>
        ${have ? `<span class="badge">${have}${tot ? '/' + tot : ''}</span>` : ''}
      </li>`;
    }).join('')}</ul>
    <p class="muted" style="text-align:center"><button class="btn secondary small" id="refresh">Aggiorna elenco espansioni</button></p>`;
    out.querySelectorAll('li').forEach((li) => { li.onclick = () => push(() => renderSet(lang, li.dataset.id)); });
    $('#refresh').onclick = () => renderCatalog(true);
  };
  $('#q').oninput = (e) => { state.catQ = e.target.value; draw(); };
  draw();
}

async function renderSet(lang, setId, force = false) {
  setTitle(setId, true);
  view.innerHTML = '<div class="muted">Carico le carte…</div>';
  let set;
  try {
    set = await getSet(lang, setId, force);
  } catch (e) {
    view.innerHTML = `<div class="box">Non riesco a scaricare questa espansione (${esc(e.message)}). Riprova quando sei connessa.</div>`;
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
    <div class="box">
      <div class="row"><div>${langInfo(lang).flag} <b>${esc(set.name || setId)}</b><div class="muted">${esc(set.serie?.name || '')} ${set.releaseDate ? '· ' + esc(set.releaseDate) : ''}</div></div>
      <div style="flex:0;text-align:right"><b>${have}/${cards.length}</b><div class="muted">${pct}%</div></div></div>
      <div class="progress"><div style="width:${pct}%"></div></div>
    </div>
    <div class="langs">
      ${['tutte', 'possedute', 'mancanti', 'wishlist'].map((f) => `<button class="chip${f === filt ? ' active' : ''}" data-f="${f}">${f[0].toUpperCase() + f.slice(1)}</button>`).join('')}
    </div>
    ${FALLBACK[lang] && cards.some((c) => c.imageLang === FALLBACK[lang]) ? `<p class="muted">Le immagini con “${FB_LABEL[FALLBACK[lang]]}” sono della versione ${FB_NAME[FALLBACK[lang]]}, perché manca quella in questa lingua.</p>` : ''}
    ${!cards.length ? '<div class="empty">Il catalogo non ha ancora le carte di questa espansione. Puoi aggiungerle dalla scheda <b>A mano</b>.</div>' : ''}
    <div class="grid" id="grid"></div>
    <p style="text-align:center;margin-top:16px"><button class="btn secondary small" id="refreshSet">Aggiorna questa espansione</button></p>`;
  $('#refreshSet').onclick = () => renderSet(lang, setId, true);
  view.querySelectorAll('[data-f]').forEach((b) => { b.onclick = () => { state.setFilter = b.dataset.f; renderSet(lang, setId); }; });

  const shown = cards.filter((c) => {
    const k = ownKey(lang, c.id);
    const o = owned.has(k);
    if (filt === 'wishlist') return wish.has(k);
    return filt === 'tutte' || (filt === 'possedute' ? o : !o);
  });
  const grid = $('#grid');
  grid.innerHTML = shown.map((c) => tileHTML(c, owned.get(ownKey(lang, c.id)), wish.has(ownKey(lang, c.id)))).join('');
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

async function renderCardSearch() {
  const lang = state.lang;
  setTitle('Cerca carta', true);
  view.innerHTML = `
    <div class="muted">${langInfo(lang).flag} Ricerca tra le carte in ${langInfo(lang).label.toLowerCase()}</div>
    <input type="search" id="cq" placeholder="Nome del Pokémon (almeno 2 lettere)" value="${esc(state.cardQ || '')}" style="margin-top:8px">
    <div id="out" class="muted" style="margin-top:10px">Carico l'elenco delle carte (la prima volta può volerci un po')…</div>`;
  let cards = null;
  $('#cq').oninput = (e) => { state.cardQ = e.target.value; if (cards) draw(); };
  try {
    cards = await getJSON(`/${lang}/cards`, 14);
  } catch (e) {
    $('#out').textContent = `Non riesco a scaricare l'elenco (${e.message}).`;
    return;
  }
  if (!$('#cq')) return;
  const out = $('#out');
  out.className = '';
  const draw = () => {
    const q = (state.cardQ || '').trim().toLowerCase();
    if (q.length < 2) { out.innerHTML = ''; return; }
    const res = cards.filter((c) => (c.name || '').toLowerCase().includes(q)).slice(0, 120);
    if (!res.length) { out.innerHTML = '<div class="empty">Nessuna carta trovata.</div>'; return; }
    out.innerHTML = `<div class="grid">${res.map((c) => tileHTML({ ...c, lang, imageLang: c.image ? lang : null }, owned.get(ownKey(lang, c.id)), wish.has(ownKey(lang, c.id)))).join('')}</div>`;
    out.querySelectorAll('.tile').forEach((t) => {
      t.onclick = async () => {
        const c = res.find((x) => x.id === t.dataset.id);
        let rec = owned.get(ownKey(lang, c.id)) || wishRec(ownKey(lang, c.id));
        if (!rec) {
          const setIdGuess = c.id.includes('-') ? c.id.slice(0, c.id.lastIndexOf('-')) : '';
          rec = { key: ownKey(lang, c.id), lang, cardId: c.id, setId: setIdGuess, setName: setIdGuess, localId: c.localId, name: c.name, image: c.image || null, imageLang: c.image ? lang : null, qty: 0, note: '' };
          try {
            const full = await getJSON(`/${lang}/cards/${encodeURIComponent(c.id)}`, 30);
            if (full.set) { rec.setId = full.set.id; rec.setName = full.set.name || full.set.id; }
            if (!rec.image && lang === 'ja' && full.set?.serie?.id && full.localId) { rec.image = guessImage('ja', full.set.serie.id, full.set.id, full.localId); rec.imageLang = 'ja'; }
          } catch { /* offline: tengo il codice dedotto */ }
        }
        openCard(rec, c, draw);
      };
    });
  };
  draw();
}

/* ============ Scheda carta (quantità e note) ============ */
function openCard(rec, card, after) {
  const dlg = $('#cardDialog');
  let qty = rec.qty || 0;
  let wished = wish.has(rec.key);
  const src = rec.photo || img(rec.image || card?.image, 'high');
  const l = langInfo(rec.lang);
  dlg.innerHTML = `
    <div class="dlg">
      ${src ? `<img class="big" src="${esc(src)}" alt="">` : ''}
      <b>${esc(rec.name || rec.localId || 'Carta')}</b>
      <div class="muted">${l.flag} ${l.label} · ${esc(rec.setName || rec.setId || '')} · n° ${esc(rec.localId || '?')}${rec.custom ? ' · aggiunta a mano' : ''}</div>
      ${rec.imageLang && rec.imageLang !== rec.lang && FB_NAME[rec.imageLang] && !rec.photo ? `<div class="muted">Immagine della versione ${FB_NAME[rec.imageLang]}</div>` : ''}
      <div class="stepper"><button id="minus">−</button><b id="qn">${qty}</b><button id="plus">+</button></div>
      <button class="btn secondary small full wishbtn" id="wishBtn"></button>
      <div id="wishNoteBox"${wished ? '' : ' hidden'}><label>Nota per la wishlist (prezzo, dove cercarla…)</label>
      <input type="text" id="wishNote" value="${esc(wish.get(rec.key)?.note || '')}" autocomplete="off"></div>
      <label>Note (condizione, variante, reverse…)</label>
      <textarea id="note" rows="2">${esc(rec.note || '')}</textarea>
      <label>${rec.photo ? 'Cambia la tua foto' : 'Aggiungi una tua foto (se l\'immagine manca o è diversa)'}</label>
      <input type="file" id="photo" accept="image/*">
      ${rec.photo ? '<label style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="rmPhoto"> Togli la mia foto</label>' : ''}
      <div class="row" style="margin-top:12px">
        <button class="btn secondary" id="cancel">Chiudi</button>
        <button class="btn" id="save">Salva</button>
      </div>
    </div>`;
  const wishBtn = $('#wishBtn', dlg);
  const drawWish = () => {
    wishBtn.textContent = wished ? '⭐ Nella wishlist · tocca per togliere' : '☆ Aggiungi alla wishlist';
    wishBtn.classList.toggle('on', wished);
    $('#wishNoteBox', dlg).hidden = !wished;
  };
  wishBtn.onclick = () => {
    wished = !wished;
    if (wished && !rec.qty) { qty = 0; $('#qn', dlg).textContent = qty; } // la voglio = non ce l'ho ancora
    drawWish();
  };
  drawWish();
  $('#minus', dlg).onclick = () => { qty = Math.max(0, qty - 1); $('#qn', dlg).textContent = qty; };
  $('#plus', dlg).onclick = () => { qty += 1; $('#qn', dlg).textContent = qty; };
  $('#cancel', dlg).onclick = () => dlg.close();
  $('#save', dlg).onclick = async () => {
    const wasOwned = owned.has(rec.key);
    const f = $('#photo', dlg).files[0];
    let photo = rec.photo || null;
    if ($('#rmPhoto', dlg)?.checked) photo = null;
    if (f) photo = await shrinkPhoto(f);
    const wasWished = wish.has(rec.key);
    // appena arriva la prima copia di una carta desiderata la tolgo dalla wishlist
    const gotIt = wasWished && wished && !wasOwned && qty > 0;
    if (gotIt) wished = false;
    await saveOwned({ ...rec, qty, note: $('#note', dlg).value.trim(), photo });
    await setWish(rec, wished, $('#wishNote', dlg).value.trim());
    dlg.close();
    let msg = qty ? `Salvata (${qty})` : wasOwned ? 'Tolta dalla collezione' : '';
    if (gotIt) msg += ' · tolta dalla wishlist 🎉';
    else if (wished && !wasWished) msg = msg ? msg + ' · aggiunta alla wishlist' : 'Aggiunta alla wishlist ⭐';
    else if (!wished && wasWished) msg = msg ? msg + ' · tolta dalla wishlist' : 'Tolta dalla wishlist';
    toast(msg || 'Nessuna copia: non salvata');
    after && after();
  };
  if (rec.qty === 0 && !rec.custom && !wished) { qty = 1; $('#qn', dlg).textContent = qty; } // tocco = "ce l'ho"
  dlg.showModal();
}

/* ============ Inserimento a mano ============ */
function renderManual() {
  setTitle('Aggiungi a mano', false);
  view.innerHTML = `
    <div class="box">
      <p class="muted" style="margin-top:0">Per le carte che non trovi nel catalogo (per esempio molte cinesi semplificate o coreane).</p>
      <label>Lingua</label>
      <select id="m_lang">${LANGS.map((l) => `<option value="${l.code}"${l.code === state.lang ? ' selected' : ''}>${l.flag} ${l.label}</option>`).join('')}</select>
      <label>Espansione (nome o codice, es. CSV1C)</label>
      <input type="text" id="m_set" list="m_sets" autocomplete="off">
      <datalist id="m_sets">${[...new Set([...owned.values()].map((r) => r.setName).filter(Boolean))].map((s) => `<option value="${esc(s)}">`).join('')}</datalist>
      <div class="row">
        <div><label>Numero</label><input type="text" id="m_num" placeholder="001/127" autocomplete="off"></div>
        <div><label>Copie</label><input type="number" id="m_qty" value="1" min="1" inputmode="numeric"></div>
      </div>
      <label>Nome della carta</label>
      <input type="text" id="m_name" autocomplete="off">
      <label>Note</label>
      <input type="text" id="m_note" autocomplete="off">
      <label>Foto (facoltativa)</label>
      <input type="file" id="m_photo" accept="image/*">
      <button class="btn full" id="m_save">Aggiungi alla collezione</button>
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
    });
    toast('Carta aggiunta');
    state.lang = lang;
    renderManual();
    $('#m_set').value = setName; // comodo per inserirne tante dello stesso set
    $('#m_num').focus();
  };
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
      <h2>Esporta</h2>
      <p class="muted">Salva tutta la collezione (${owned.size} carte) e la wishlist (${wish.size}) in un file. Conservalo in File, iCloud Drive o mandalo via messaggio.</p>
      <p class="muted">${last ? `Ultimo backup: ${new Date(last).toLocaleDateString('it-IT')}${days >= 30 ? ' <b style="color:var(--red)">· è passato più di un mese!</b>' : ''}` : '<b style="color:var(--red)">Non hai ancora fatto nessun backup.</b>'}</p>
      <button class="btn full" id="exp">Esporta backup</button>
    </div>
    <div class="box">
      <h2>Importa</h2>
      <p class="muted">Carica un file di backup. <b>Unisci</b> aggiunge e aggiorna le carte; <b>Sostituisci</b> cancella la collezione attuale e mette quella del file.</p>
      <input type="file" id="impFile" accept=".json,application/json">
      <div class="row" style="margin-top:10px">
        <button class="btn secondary" id="impMerge">Unisci</button>
        <button class="btn secondary" id="impReplace">Sostituisci</button>
      </div>
    </div>
    <div class="box">
      <h2>Spazio e catalogo</h2>
      <p class="muted" id="storage">…</p>
      <button class="btn secondary small" id="clearCache">Svuota cache del catalogo</button>
      <p class="muted">La collezione non viene toccata: si cancellano solo i dati scaricati, che verranno riscaricati quando servono.</p>
    </div>`;
  $('#exp').onclick = exportBackup;
  $('#impMerge').onclick = () => importBackup(false);
  $('#impReplace').onclick = () => importBackup(true);
  $('#clearCache').onclick = async () => { await idbClear('cache'); toast('Cache svuotata'); renderBackup(); };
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
    version: 1,
    exportedAt: new Date().toISOString(),
    cards: [...owned.values()],
    wishlist: [...wish.values()],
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
  toast(`Importate ${n} carte${w ? ` e ${w} della wishlist` : ''}`);
  renderBackup();
}

/* ============ Avvio ============ */
(async function start() {
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  await loadOwned();
  render();
})();
