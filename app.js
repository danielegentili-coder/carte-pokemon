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
    if (document.documentElement.scrollHeight - innerHeight >= y || n++ > 20) { window.scrollTo(0, y); return; }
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
  const top = state.stack[state.stack.length - 1];
  if (top) return top();
  ({ collezione: renderCollection, wishlist: renderWishlist, catalogo: renderCatalog, aggiungi: renderManual, backup: renderBackup })[state.tab]();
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

function tileHTML(c, rec, wished) {
  const q = rec ? rec.qty : 0;
  const src = rec && rec.photo ? rec.photo : img(c.image);
  const alt = c.name || c.localId || '';
  return `
    <div class="tile${q ? ' owned' : ''}" data-id="${esc(c.id)}">
      <div class="img${src ? ' has' : ''}" data-alt="${esc(alt)}">${src ? `<img loading="lazy" src="${esc(src)}" alt="">` : esc(alt)}</div>
      ${q ? `<div class="qty">${q}</div>` : ''}
      ${wished && !q ? `<div class="wish">${icon('star-fill')}</div>` : ''}
      ${c.imageLang && c.imageLang !== c.lang && FB_LABEL[c.imageLang] && !(rec && rec.photo) ? `<div class="fb">${FB_LABEL[c.imageLang]}</div>` : ''}
      <div class="cap">${c.localId ? `<b>${esc(c.localId)}</b> ` : ''}${esc(c.name || '')}</div>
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
      out.innerHTML = emptyHTML('Inizia la collezione', 'Sfoglia le espansioni nel catalogo e tocca le carte che hai. Se una carta non c\'è, aggiungila a mano.',
        `<button class="btn" data-go="catalogo">${icon('search')}Apri il catalogo</button><button class="btn secondary" data-go="aggiungi">Aggiungi a mano</button>`);
      out.querySelectorAll('[data-go]').forEach((b) => { b.onclick = () => goTab(b.dataset.go); });
      return;
    }
    if (!items.length) { out.innerHTML = emptyHTML('Nessun risultato', 'Prova con un altro nome, numero o espansione.'); return; }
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
      return `<div class="section-h"><span>${l.flag}</span><span class="grow">${esc(rs[0].setName || rs[0].setId || 'Senza set')}</span><span class="badge grey">${rs.length}</span></div>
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
    <div class="stats" style="--n:2">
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
      out.innerHTML = emptyHTML('La wishlist è vuota', 'Apri una carta dal catalogo e tocca “Aggiungi alla wishlist”. Quando la trovi e la segni, esce da sola dalla lista.',
        `<button class="btn" data-go="catalogo">${icon('search')}Apri il catalogo</button>`);
      out.querySelector('[data-go]').onclick = () => goTab('catalogo');
      return;
    }
    const items = list.filter((r) => !q || [r.name, r.localId, r.setName, r.setId, r.note].some((v) => String(v || '').toLowerCase().includes(q)))
      .sort((a, b) => (a.lang + (a.setName || '')).localeCompare(b.lang + (b.setName || '')) || numSort(a.localId, b.localId));
    if (!items.length) { out.innerHTML = emptyHTML('Nessun risultato', 'Prova con un altro nome, numero o espansione.'); return; }
    out.innerHTML = `<ul class="list cards">${items.map((r) => {
      const l = langInfo(r.lang);
      const src = img(r.image);
      return `<li class="tap" data-id="${esc(r.key)}">
        ${src ? `<img class="thumb" loading="lazy" src="${esc(src)}" alt="" onerror="this.style.visibility='hidden'">` : '<span class="thumb"></span>'}
        <div class="grow"><div class="t">${esc(r.name || r.localId || 'Carta')}</div>
        <div class="sub">${l.flag} ${esc(r.setName || r.setId || '')}${r.localId ? ' · n° ' + esc(r.localId) : ''}</div>
        ${r.note ? `<div class="sub" style="color:var(--ink-2)">${esc(r.note)}</div>` : ''}</div>
        ${icon('chev', 'i chev')}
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
    <div class="row">
      <input type="search" id="q" placeholder="Cerca espansione" value="${esc(state.catQ || '')}">
      <button class="btn secondary small" id="findCard" style="flex:none;height:46px;border-radius:14px">${icon('cards')}Per nome</button>
    </div>
    <div id="out">${loading('Carico le espansioni…')}</div>`;
  view.insertBefore(langChips(state.lang, (c) => { state.lang = c; localStorage.setItem('lang', c); render(); }), view.firstChild);
  $('#findCard').onclick = () => push(renderCardSearch);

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
  sets = sets.slice().reverse(); // i più recenti in alto

  const ownedBySet = new Map();
  for (const r of owned.values()) if (r.lang === lang) ownedBySet.set(r.setId, (ownedBySet.get(r.setId) || 0) + 1);

  const out = $('#out');
  const draw = () => {
    const q = (state.catQ || '').trim().toLowerCase();
    const list = sets.filter((s) => !q || s.name?.toLowerCase().includes(q) || s.id.toLowerCase().includes(q));
    if (!list.length) { out.innerHTML = emptyHTML('Nessuna espansione', 'Prova con un altro nome o codice.'); return; }
    out.innerHTML = `<ul class="list">${list.map((s) => {
      const have = ownedBySet.get(s.id) || 0;
      const tot = s.cardCount?.total || s.cardCount?.official || 0;
      return `<li class="tap" data-id="${esc(s.id)}">
        <div class="logo mono"><span>${esc(s.id)}</span>${s.logo ? `<img loading="lazy" src="${esc(s.logo)}.webp" alt="" onload="this.parentNode.classList.add('ok')" onerror="this.remove()">` : ''}</div>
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
    <div class="langs">
      ${(() => {
        const n = { tutte: cards.length, possedute: have, mancanti: cards.length - have, wishlist: cards.filter((c) => wish.has(ownKey(lang, c.id))).length };
        return ['tutte', 'possedute', 'mancanti', 'wishlist'].map((f) => `<button class="chip${f === filt ? ' active' : ''}" data-f="${f}">${f[0].toUpperCase() + f.slice(1)} <span class="n">${n[f]}</span></button>`).join('');
      })()}
    </div>
    ${FALLBACK[lang] && cards.some((c) => c.imageLang === FALLBACK[lang]) ? `<p class="note">${icon('info')}<span>Le immagini con “${FB_LABEL[FALLBACK[lang]]}” sono della versione ${FB_NAME[FALLBACK[lang]]}, perché manca quella in questa lingua.</span></p>` : ''}
    ${!cards.length ? emptyHTML('Carte non ancora in catalogo', 'Il catalogo non ha l\'elenco di questa espansione. Puoi aggiungere le carte dalla scheda “A mano”.') : ''}
    <div class="grid" id="grid"></div>
    <p class="center" style="margin-top:24px"><button class="btn ghost small" id="refreshSet">${icon('refresh')}Aggiorna questa espansione</button></p>`;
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
    <input type="search" id="cq" placeholder="Nome del Pokémon (almeno 2 lettere)" value="${esc(state.cardQ || '')}">
    <p class="note">${icon('info')}<span>Ricerca tra le carte in ${langInfo(lang).flag} ${langInfo(lang).label.toLowerCase()}. Cambia lingua dal catalogo.</span></p>
    <div id="out">${loading('Carico l\'elenco delle carte…')}</div>`;
  let cards = null;
  $('#cq').oninput = (e) => { state.cardQ = e.target.value; if (cards) draw(); };
  try {
    cards = await getJSON(`/${lang}/cards`, 14);
  } catch (e) {
    $('#out').innerHTML = emptyHTML('Elenco non raggiungibile', `Riprova quando sei connessa. <span class="muted">(${esc(e.message)})</span>`);
    return;
  }
  if (!$('#cq')) return;
  const out = $('#out');
  const draw = () => {
    const q = (state.cardQ || '').trim().toLowerCase();
    if (q.length < 2) { out.innerHTML = ''; return; }
    const res = cards.filter((c) => (c.name || '').toLowerCase().includes(q)).slice(0, 120);
    if (!res.length) { out.innerHTML = emptyHTML('Nessuna carta trovata', 'Controlla il nome: va scritto nella lingua scelta.'); return; }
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
      <div class="grab"></div>
      <button class="x" id="cancel" aria-label="Chiudi">${icon('x')}</button>
      ${src ? `<div class="art"><img class="big" src="${esc(src)}" alt=""></div>` : ''}
      <div class="name">${esc(rec.name || rec.localId || 'Carta')}</div>
      <div class="meta">${l.flag} ${esc(rec.setName || rec.setId || '')} · n° ${esc(rec.localId || '?')}${rec.custom ? ' · aggiunta a mano' : ''}</div>
      ${rec.imageLang && rec.imageLang !== rec.lang && FB_NAME[rec.imageLang] && !rec.photo ? `<div class="meta fbn">Immagine della versione ${FB_NAME[rec.imageLang]}</div>` : ''}
      <div class="stepper"><span class="lbl">Copie</span><button id="minus" aria-label="Una in meno">${icon('minus')}</button><b id="qn">${qty}</b><button id="plus" aria-label="Una in più">${icon('plus')}</button></div>
      <button class="btn secondary wishbtn" id="wishBtn"></button>
      <div id="wishNoteBox"${wished ? '' : ' hidden'}><label>Nota per la wishlist</label>
      <input type="text" id="wishNote" placeholder="Prezzo, dove cercarla…" value="${esc(wish.get(rec.key)?.note || '')}" autocomplete="off"></div>
      <details class="more"${rec.note || rec.photo ? ' open' : ''}>
        <summary>Note e foto</summary>
        <label>Note</label>
        <textarea id="note" rows="2" placeholder="Condizione, variante, reverse…">${esc(rec.note || '')}</textarea>
        <label>${rec.photo ? 'Cambia la tua foto' : 'La tua foto (se l\'immagine manca o è diversa)'}</label>
        <input type="file" id="photo" accept="image/*">
        ${rec.photo ? '<label class="check"><input type="checkbox" id="rmPhoto"> Togli la mia foto</label>' : ''}
      </details>
      <div class="actions"><button class="btn" id="save">Salva</button></div>
    </div>`;
  const wishBtn = $('#wishBtn', dlg);
  const drawWish = () => {
    wishBtn.innerHTML = wished ? `${icon('star-fill')}Nella wishlist` : `${icon('star')}Aggiungi alla wishlist`;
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
    else if (wished && !wasWished) msg = msg ? msg + ' · aggiunta alla wishlist' : 'Aggiunta alla wishlist';
    else if (!wished && wasWished) msg = msg ? msg + ' · tolta dalla wishlist' : 'Tolta dalla wishlist';
    toast(msg || 'Nessuna copia: non salvata');
    updateWishDot();
    after && after();
  };
  if (rec.qty === 0 && !rec.custom && !wished) { qty = 1; $('#qn', dlg).textContent = qty; } // tocco = "ce l'ho"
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
      <h2><span class="ic">${icon('up')}</span>Esporta</h2>
      <p class="muted">Salva la collezione (${owned.size} carte) e la wishlist (${wish.size}) in un file. Conservalo in File, iCloud Drive o mandalo via messaggio.</p>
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
      <h2><span class="ic">${icon('db')}</span>Spazio e catalogo</h2>
      <p class="muted" id="storage">…</p>
      <p class="muted">Svuotando la cache la collezione non viene toccata: si cancellano solo i dati scaricati, che verranno riscaricati quando servono.</p>
      <button class="btn secondary small" id="clearCache" style="margin-top:6px">Svuota cache del catalogo</button>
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
  await loadOwned();
  updateWishDot();
  render();
})();
