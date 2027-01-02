/*
 * FNBRW game data sync (runs in GitHub Actions: node .github/scripts/fnbrw-game-data.js)
 *
 * Copies the Fortnite item shop, every cosmetic, the news and the map from Fortnite-API (https://fortnite-api.com)
 * into small files in <data folder>/game/, which the FNBRW API worker and the site read:
 *
 *   game/meta.json                     when each part last changed, the V-Bucks icon, counts
 *   game/shop.json                     today's shop, grouped into sections, with "back after N days"
 *   game/shop-history/index.json       every day we have, newest first
 *   game/shop-history/YYYY-MM-DD.json  one day's shop (offers and item ids)
 *   game/cosmetics/index.json          every cosmetic in a compact list, for search and the browser
 *   game/cosmetics/new.json            what the latest update added
 *   game/cosmetics/d/NN.json           full details, split into 64 files by id (see shard() below)
 *   game/news.json                     Battle Royale news
 *   game/map.json                      current map images and named places
 *   game/map-history.json              one entry each time the map image changes
 *   game/modes.json                    game modes: from Epic's Discover page with the Epic worker, else Fortnite-API's playlists
 *
 * Files are only rewritten when their content really changes, so most runs commit nothing.
 * If Fortnite-API is down, nothing is touched and the last good files stay in place.
 *
 * Optional repository secret FORTNITE_API_KEY is sent as the Authorization header (only needed if Fortnite-API asks for one).
 * Optional EPIC_WORKER_URL (variable) and EPIC_WORKER_KEY (secret): your fnbrw-epic worker. Then the shop is checked against
 * Epic's own storefront: Epic's exact prices win, and if Fortnite-API hasn't caught up after the reset the shop is built from
 * Epic's list (names and pictures from the saved cosmetics, placeholders for anything brand new).
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
const DATA_DIR = process.env.DATA_DIR === undefined ? 'data' : process.env.DATA_DIR;
const OUT = path.join(ROOT, DATA_DIR, 'game');
const BASE = process.env.FORTNITE_API_BASE || 'https://fortnite-api.com';
const LANG = process.env.GAME_LANG || 'en';
const HISTORY_DAYS = 400;
const VERSION = 1;

const log = (...a) => console.log('[game]', ...a);
const nowIso = () => new Date().toISOString();

/* ---------- helpers ---------- */
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; } }
// Writes only if the content (ignoring generatedAt) changed. Returns true if it wrote.
function writeJson(rel, obj, opts) {
  const file = path.join(OUT, rel);
  const body = JSON.stringify(obj, null, opts && opts.pretty ? 2 : 0) + '\n';
  let old = null; try { old = fs.readFileSync(file, 'utf8'); } catch (e) {}
  if (old !== null) {
    const strip = (s) => s.replace(/"generatedAt":"[^"]*",?/g, '');
    if (strip(old) === strip(body)) return false;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return true;
}
async function get(p, tries = 3) {
  const url = BASE + p + (p.includes('?') ? '&' : '?') + 'language=' + encodeURIComponent(LANG);
  const headers = { 'User-Agent': 'FNBRW-Tracking-Hub (+https://tracking.fnbrw.com)' };
  if (process.env.FORTNITE_API_KEY) headers.Authorization = process.env.FORTNITE_API_KEY;
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(60000) });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const j = await res.json();
      return j && j.data !== undefined ? j.data : j;
    } catch (e) { last = e; await new Promise((r) => setTimeout(r, 1500 * (i + 1))); }
  }
  throw new Error(p + ': ' + (last && last.message));
}
async function epicGetJson(route, ms) {
  if (!process.env.EPIC_WORKER_URL || !process.env.EPIC_WORKER_KEY) return null;
  const res = await fetch(process.env.EPIC_WORKER_URL.replace(/\/+$/, '') + route, { headers: { 'X-FNBRW-Key': process.env.EPIC_WORKER_KEY }, signal: AbortSignal.timeout(ms || 30000) });
  const j = await res.json().catch(() => null);
  if (!res.ok) throw new Error('HTTP ' + res.status + (j && j.error ? ' ' + j.error : ''));
  return j;
}
async function epicShop() {
  if (!process.env.EPIC_WORKER_URL || !process.env.EPIC_WORKER_KEY) return null;
  try {
    const res = await fetch(process.env.EPIC_WORKER_URL.replace(/\/+$/, '') + '/shop', { headers: { 'X-FNBRW-Key': process.env.EPIC_WORKER_KEY }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) { log('epic shop: HTTP ' + res.status); return null; }
    const j = await res.json();
    return j && Array.isArray(j.offers) ? j : null;
  } catch (e) { log('epic shop: ' + e.message); return null; }
}
// Same tiny hash as the worker, so both pick the same detail file for an id.
function shard(id) {
  let h = 2166136261;
  const s = String(id).toLowerCase();
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return String(h % 64).padStart(2, '0');
}
const dayOf = (iso) => (iso ? String(iso).slice(0, 10) : null);
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);

/* ---------- cosmetics: one shape for every kind of item ---------- */
// What each item is, in words the site uses, and which placeholder picture fits.
const KIND = {
  athenacharacter: 'outfit', athenabackpack: 'backbling', athenapickaxe: 'pickaxe', athenaglider: 'glider', athenadance: 'emote', athenaitemwrap: 'wrap', athenaloadingscreen: 'loading', athenamusicpack: 'track', athenaskydivecontrail: 'other', sparkssong: 'track',
  outfit: 'outfit', backpack: 'backbling', pickaxe: 'pickaxe', glider: 'glider', emote: 'emote', wrap: 'wrap',
  music: 'track', loadingscreen: 'loading', spray: 'spray', contrail: 'other', emoji: 'emote', toy: 'other', pet: 'backbling',
  petcarrier: 'backbling', banner: 'other', shoe: 'other', aura: 'other', track: 'track', instrument: 'instrument',
  guitar: 'instrument', bass: 'instrument', drum: 'instrument', drums: 'instrument', mic: 'instrument', keyboard: 'instrument',
  car: 'other', body: 'other', wheel: 'other', booster: 'other', drifttrail: 'other', skin: 'other', legoprop: 'other', bundle: 'bundle'
};
function slim(c, group) {
  if (!c || !c.id) return null;
  const type = group === 'tracks' ? { value: 'track', displayValue: 'Jam Track' } : (c.type || {});
  const rarity = c.rarity || (group === 'tracks' ? { value: 'epic', displayValue: 'Epic' } : {});
  const im = c.images || {};
  const img = im.smallIcon || im.small || c.albumArt || im.icon || im.large || null;
  const big = im.featured || im.icon || im.large || c.albumArt || img;
  const hist = Array.isArray(c.shopHistory) ? c.shopHistory.map(dayOf).filter(Boolean).sort() : [];
  const out = {
    id: c.id,
    name: group === 'tracks' ? (c.title || c.devName || c.id) : (c.name || c.id),
    description: c.description || null,
    group,
    type: String(type.value || group || 'other').toLowerCase(),
    typeName: type.displayValue || null,
    kind: KIND[String(type.value || '').toLowerCase()] || (group === 'tracks' ? 'track' : group === 'instruments' ? 'instrument' : 'other'),
    rarity: String(rarity.value || 'common').toLowerCase(),
    rarityName: rarity.displayValue || null,
    series: c.series ? { name: c.series.value || null, colors: c.series.colors || [], image: c.series.image || null } : null,
    set: c.set ? { name: c.set.value || null, text: c.set.text || null, id: c.set.backendValue || null } : null,
    introduced: c.introduction ? { chapter: c.introduction.chapter || null, season: c.introduction.season || null, text: c.introduction.text || null } : null,
    added: c.added || null,
    image: img,
    imageLarge: big,
    shopHistory: hist,
    styles: Array.isArray(c.variants) ? c.variants.reduce((n, v) => n + ((v && v.options && v.options.length) || 0), 0) : 0,
    video: c.showcaseVideo || null
  };
  if (group === 'tracks') Object.assign(out, { artist: c.artist || null, album: c.album || null, year: c.releaseYear || null, bpm: c.bpm || null, duration: c.duration || null });
  return out;
}
const GROUPS = ['br', 'tracks', 'instruments', 'cars', 'legoKits'];

/* ---------- main ---------- */
(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const metaOld = readJson(path.join(OUT, 'meta.json')) || {};
  const meta = Object.assign({ version: VERSION, source: 'Fortnite-API (fortnite-api.com)', parts: {} }, metaOld, { version: VERSION });
  meta.parts = meta.parts || {};
  const changed = [];
  const today = new Date().toISOString().slice(0, 10);

  /* 1. Cosmetics. Only download the whole list when "new" says something changed (or we have none). */
  let all = null, byId = new Map();
  try {
    const nw = await get('/v2/cosmetics/new');
    const hash = nw && nw.hashes && nw.hashes.all;
    const have = fs.existsSync(path.join(OUT, 'cosmetics', 'index.json'));
    if (!have || !meta.parts.cosmetics || meta.parts.cosmetics.hash !== hash || process.env.GAME_FULL === '1') {
      log('downloading every cosmetic');
      all = await get('/v2/cosmetics');
    }
    if (nw) {
      const items = [];
      for (const g of GROUPS) for (const c of (nw.items && nw.items[g]) || []) { const s = slim(c, g); if (s) items.push(s); }
      if (writeJson('cosmetics/new.json', { generatedAt: nowIso(), build: nw.build || null, previousBuild: nw.previousBuild || null, date: nw.date || null, fields: ['id', 'name', 'type', 'rarity', 'setName', 'added', 'lastSeen', 'timesInShop', 'kind', 'image'], count: items.length, items: items.map(row) })) changed.push('cosmetics/new');
      meta.parts.newCosmetics = { build: nw.build || null, date: nw.date || null, count: items.length };
    }
    if (all) {
      const list = [];
      for (const g of GROUPS) for (const c of all[g] || []) { const s = slim(c, g); if (s) list.push(s); }
      list.sort((a, b) => String(b.added || '').localeCompare(String(a.added || '')) || a.name.localeCompare(b.name));
      list.forEach((s) => byId.set(s.id.toLowerCase(), s));
      // Compact list: short keys keep it small enough for the worker to read quickly.
      const sets = [], setIx = new Map();
      const setOf = (s) => { const n = s && (s.name || s.text); if (!n) return -1; if (!setIx.has(n)) { setIx.set(n, sets.length); sets.push(n); } return setIx.get(n); };
      // Most pictures follow one address pattern; store 1 instead of the address to keep the file small (the worker expands it).
      const std = (s) => s.image === 'https://fortnite-api.com/images/cosmetics/br/' + s.id.toLowerCase() + '/smallicon.png';
      const rows = list.map((s) => [s.id, s.name, s.type, s.rarity, setOf(s.set), dayOf(s.added), s.shopHistory.length ? s.shopHistory[s.shopHistory.length - 1] : null, s.shopHistory.length, s.kind, std(s) ? 1 : s.image]);
      const types = {}; list.forEach((s) => { types[s.type] = types[s.type] || { name: s.typeName || s.type, count: 0 }; types[s.type].count++; });
      if (writeJson('cosmetics/index.json', { generatedAt: nowIso(), fields: ['id', 'name', 'type', 'rarity', 'set', 'added', 'lastSeen', 'timesInShop', 'kind', 'image'], sets, types, count: rows.length, items: rows })) changed.push('cosmetics/index');
      const shards = {}; list.forEach((s) => { const k = shard(s.id); (shards[k] = shards[k] || {})[s.id.toLowerCase()] = s; });
      let n = 0;
      for (let i = 0; i < 64; i++) { const k = String(i).padStart(2, '0'); if (writeJson('cosmetics/d/' + k + '.json', shards[k] || {})) n++; }
      if (n) changed.push('cosmetics/details (' + n + ' files)');
      meta.parts.cosmetics = { hash: hash || null, count: rows.length, changedAt: changed.some((c) => c.startsWith('cosmetics/index')) ? nowIso() : (meta.parts.cosmetics && meta.parts.cosmetics.changedAt) || nowIso() };
    }
  } catch (e) { log('cosmetics skipped:', e.message); meta.parts.cosmetics = Object.assign({}, meta.parts.cosmetics, { lastError: e.message, lastErrorAt: nowIso() }); }

  // Details we didn't download this run come from the saved files, for "last seen" in the shop.
  const lookup = (id) => {
    const k = String(id).toLowerCase();
    if (byId.has(k)) return byId.get(k);
    const f = readJson(path.join(OUT, 'cosmetics', 'd', shard(id) + '.json'));
    if (f) for (const kk in f) byId.set(kk, f[kk]);
    return byId.get(k) || null;
  };

  /* 2. Today's shop. */
  try {
    const [fa, epic] = await Promise.all([get('/v2/shop').catch((e) => { log('fortnite-api shop: ' + e.message); return null; }), epicShop()]);
    let shop = fa && Array.isArray(fa.entries) ? fa : null;
    let source = 'fortnite-api';
    const epicIds = new Map(((epic && epic.offers) || []).map((o) => [o.offerId, o]));
    // Fortnite-API still shows yesterday (or is down) but Epic has today's: build the shop from Epic's list.
    if (epic && epic.offers.length && (!shop || dayOf(shop.date) < today)) { shop = fromEpic(epic, today, meta.vbuckIcon); source = 'epic'; }
    else if (shop && epic && epic.offers.length) source = 'both';
    if (!shop) throw new Error('no shop from Fortnite-API or Epic');
    {
      const date = source === 'epic' ? today : (dayOf(shop.date) || today);
      const hIndex = readJson(path.join(OUT, 'shop-history', 'index.json')) || { days: [] };
      const sections = new Map();
      const entries = shop.entries.map((en) => {
        const items = [];
        for (const g of GROUPS) for (const c of en[g === 'br' ? 'brItems' : g] || []) {
          const s = slim(c, g) || {};
          const known = lookup(c.id) || s;
          const before = (known.shopHistory || s.shopHistory || []).filter((d) => d < date);
          const prev = before.length ? before[before.length - 1] : null;
          // Items from Epic's list only have an id: use the saved details, or a placeholder for something brand new.
          const d = c._epic ? (known && known.id && known !== s ? known : { id: c.id, name: prettyId(c.id), type: KIND[String(c._epic.type || '').toLowerCase()] || 'other', kind: KIND[String(c._epic.type || '').toLowerCase()] || 'other', rarity: 'common', image: null, imageLarge: null, set: null }) : s;
          items.push({ id: (d && d.id) || c.id, name: d.name, type: d.type, typeName: d.typeName || null, kind: d.kind, rarity: d.rarity, rarityName: d.rarityName || null,
            set: d.set && (d.set.name || d.set.text) || null, image: d.image, imageLarge: d.imageLarge, unknown: !!(c._epic && !(known && known !== s && known.id)),
            lastSeen: prev, daysAway: prev ? daysBetween(prev, date) : null, firstTime: !prev, timesInShop: (known.shopHistory || []).length || null });
        }
        const lay = en.layout || {};
        const secKey = lay.id || en.layoutId || 'other';
        if (!sections.has(secKey)) sections.set(secKey, { id: secKey, name: lay.name || 'Item Shop', category: lay.category || null, rank: lay.rank != null ? lay.rank : 999, index: lay.index != null ? lay.index : 999, offers: [] });
        const nda = en.newDisplayAsset && Array.isArray(en.newDisplayAsset.renderImages) && en.newDisplayAsset.renderImages[0];
        const away = items.map((i) => i.daysAway).filter((d) => d != null);
        const offer = {
          offerId: en.offerId || null,
          name: en.bundle ? en.bundle.name : (items[0] && items[0].name) || en.devName || 'Offer',
          bundle: en.bundle ? { name: en.bundle.name || null, info: en.bundle.info || null, image: en.bundle.image || null } : null,
          price: epicIds.has(en.offerId) ? epicIds.get(en.offerId).price : { final: en.finalPrice != null ? en.finalPrice : null, regular: en.regularPrice != null ? en.regularPrice : null },
          banner: en.banner ? { text: en.banner.value || null, intensity: en.banner.intensity || null } : null,
          inDate: en.inDate || null, outDate: en.outDate || null, tile: en.tileSize || null,
          image: (nda && nda.image) || (en.bundle && en.bundle.image) || (items[0] && (items[0].imageLarge || items[0].image)) || null,
          colors: en.colors ? [en.colors.color1, en.colors.color2, en.colors.color3].filter(Boolean) : [],
          daysAway: away.length ? Math.max(...away) : null, firstTime: items.length > 0 && items.every((i) => i.firstTime),
          items
        };
        sections.get(secKey).offers.push(offer);
        return offer;
      });
      const secList = [...sections.values()].sort((a, b) => a.index - b.index || a.rank - b.rank);
      const offers = entries.length;
      const back90 = entries.filter((o) => o.daysAway != null && o.daysAway >= 90).length;
      const next = new Date(Date.parse(date + 'T00:00:00Z') + 86400000).toISOString();
      // How well the two sources agree, for the admin Health tab.
      let check = null;
      if (source === 'both') {
        const faIds = new Set(shop.entries.map((e) => e.offerId));
        const onlyEpic = epic.offers.filter((o) => !faIds.has(o.offerId)).length;
        const onlyFa = shop.entries.filter((e) => !epicIds.has(e.offerId)).length;
        const priceDiff = shop.entries.filter((e) => epicIds.has(e.offerId) && epicIds.get(e.offerId).price.final !== e.finalPrice).length;
        check = { epicOffers: epic.offers.length, fortniteApiOffers: shop.entries.length, onlyInEpic: onlyEpic, onlyInFortniteApi: onlyFa, priceDifferences: priceDiff, agree: !onlyEpic && !onlyFa && !priceDiff };
      }
      const out = { generatedAt: nowIso(), date, source, hash: shop.hash || null, resetsAt: (epic && source !== 'fortnite-api' && epic.expiration && Date.parse(epic.expiration) > Date.now()) ? epic.expiration : next, vbuckIcon: shop.vbuckIcon || null, counts: { offers, items: entries.reduce((n, o) => n + o.items.length, 0), backAfter90Days: back90, firstTime: entries.filter((o) => o.firstTime).length }, sections: secList };
      if (writeJson('shop.json', out)) changed.push('shop');
      // History: one small file per day, and an index of days.
      const day = { date, hash: shop.hash || null, offers: entries.map((o) => ({ offerId: o.offerId, name: o.name, price: o.price.final, bundle: !!o.bundle, items: o.items.map((i) => i.id) })) };
      if (writeJson('shop-history/' + date + '.json', day)) changed.push('shop-history/' + date);
      const days = (hIndex.days || []).filter((d) => d.date !== date);
      days.unshift({ date, offers, items: out.counts.items });
      days.sort((a, b) => b.date.localeCompare(a.date));
      const keep = days.slice(0, HISTORY_DAYS);
      for (const d of days.slice(HISTORY_DAYS)) { try { fs.unlinkSync(path.join(OUT, 'shop-history', d.date + '.json')); } catch (e) {} }
      if (writeJson('shop-history/index.json', { days: keep })) changed.push('shop-history/index');
      meta.vbuckIcon = shop.vbuckIcon || meta.vbuckIcon || null;
      meta.parts.shop = { date, source, check, hash: shop.hash || null, offers, changedAt: changed.includes('shop') ? nowIso() : (meta.parts.shop && meta.parts.shop.changedAt) || nowIso() };
    }
  } catch (e) { log('shop skipped:', e.message); meta.parts.shop = Object.assign({}, meta.parts.shop, { lastError: e.message, lastErrorAt: nowIso() }); }

  /* 3. News. */
  try {
    const news = await get('/v2/news/br');
    if (news) {
      const motds = (news.motds || []).filter((m) => m && !m.hidden).sort((a, b) => (b.sortingPriority || 0) - (a.sortingPriority || 0))
        .map((m) => ({ id: m.id, title: m.title, tabTitle: m.tabTitle || null, body: m.body || '', image: m.image || null, tileImage: m.tileImage || null }));
      if (writeJson('news.json', { generatedAt: nowIso(), date: news.date || null, hash: news.hash || null, image: news.image || null, items: motds })) changed.push('news');
      meta.parts.news = { hash: news.hash || null, count: motds.length };
    }
  } catch (e) { log('news skipped:', e.message); meta.parts.news = Object.assign({}, meta.parts.news, { lastError: e.message, lastErrorAt: nowIso() }); }

  /* 4. Map, plus a history entry whenever the picture changes. */
  try {
    const map = await get('/v1/map');
    if (map && map.images) {
      const pois = (map.pois || []).filter((p) => p && p.name).map((p) => ({ id: p.id, name: p.name, x: p.location ? p.location.x : null, y: p.location ? p.location.y : null }));
      const out = { generatedAt: nowIso(), images: { blank: map.images.blank || null, pois: map.images.pois || null }, pois };
      if (writeJson('map.json', out)) changed.push('map');
      const hist = readJson(path.join(OUT, 'map-history.json')) || { maps: [] };
      if (!hist.maps.length || hist.maps[0].blank !== out.images.blank) {
        hist.maps.unshift({ since: today, blank: out.images.blank, pois: out.images.pois, names: pois.map((p) => p.name) });
        hist.maps = hist.maps.slice(0, 60);
        if (writeJson('map-history.json', hist)) changed.push('map-history');
      }
      meta.parts.map = { pois: pois.length, image: out.images.blank };
    }
  } catch (e) { log('map skipped:', e.message); meta.parts.map = Object.assign({}, meta.parts.map, { lastError: e.message, lastErrorAt: nowIso() }); }

  /* 5. Modes. With the fnbrw-epic worker: the Epic-made modes in the game right now, from Epic's own Discover page.
   * Without it (or if Epic doesn't answer): a recent Epic list is kept; only if there has never been one, Fortnite-API's
   * playlist list is used (that lists every playlist in the game files, old ones too). */
  const modeKind = (t, limited) => {
    t = String(t).toLowerCase();
    if (/juno|lego/.test(t)) return 'lego';
    if (/pilgrim|festival|fmjam|sparks/.test(t)) return 'festival';
    if (/delmar|rocket racing/.test(t)) return 'racing';
    if (/ranked|habanero/.test(t)) return 'ranked';
    if (limited) return 'ltm';
    return 'core';
  };
  const about = (n) => { if (typeof n !== 'number' || n < 0) return null; if (n < 100) return n; const p = Math.pow(10, Math.floor(Math.log10(n)) - 1); return Math.round(n / p) * p; };   // 2 figures, so the file doesn't change every run
  let modesDone = false;
  try {
    const em = await epicGetJson('/modes', 60000);
    if (em && Array.isArray(em.modes) && em.modes.length) {
      const epicKind = (m) => {
        const t = m.code + ' ' + (m.productTag || '') + ' ' + m.title;
        const k = modeKind(t, false);
        if (k !== 'core') return k;
        return /Product\.BR|set_br_|set_nobuildbr|nobuild|playlist_(default|trios)|blastberry|reload|blitz/i.test(t) ? 'core' : 'other';
      };
      const shown = em.modes.filter((m) => !/tournament settings|\btesting\b/i.test(m.title || ''));   // copies of normal modes set up for tournaments
      const modes = shown.map((m, i) => ({ id: m.code, name: m.title, subName: null, description: m.tagline || null, type: epicKind(m),
        image: m.image || null, imageLarge: m.imageLarge || null, playing: about(m.ccu), section: m.panel || null, order: i,
        parts: (m.subModes || []).map((x) => ({ id: x.code, name: x.title })), updated: m.updated || null }));
      if (writeJson('modes.json', { generatedAt: nowIso(), source: 'epic', checkedAt: em.checkedAt || nowIso(), count: modes.length, modes })) changed.push('modes');
      meta.parts.modes = { count: modes.length, source: 'epic' };
      modesDone = true;
    }
  } catch (e) { log('epic modes: ' + e.message); }
  if (!modesDone) {
    const had = readJson(path.join(OUT, 'modes.json'));
    if (had && had.source === 'epic' && Date.now() - Date.parse(had.checkedAt || 0) < 7 * 86400000) {
      log('modes: Epic did not answer, keeping the list from ' + had.checkedAt);
      meta.parts.modes = { count: had.count, source: 'epic', lastError: 'Epic did not answer this time', lastErrorAt: nowIso() };
      modesDone = true;
    }
  }
  if (!modesDone) try {
    const list = await get('/v1/playlists');
    if (Array.isArray(list)) {
      const kindOf = (p) => modeKind(p.id + ' ' + p.name + ' ' + (p.subName || ''), p.isLimitedTimeMode);
      const seen = new Map();
      for (const p of list) {
        if (!p || !p.id || !p.name || p.isTournament || !p.images || !p.images.showcase) continue;
        if (/playground|creative_|_dev_|test/i.test(p.id)) continue;
        const m = { id: p.id, name: p.name, subName: p.subName || null, description: p.description || null, type: kindOf(p), image: p.images.showcase, icon: p.images.missionIcon || null,
          added: p.added || null, teamSize: p.maxTeamSize || null, maxPlayers: p.maxPlayers || null };
        const k = (m.name + '|' + (m.subName || '')).toLowerCase();
        const had = seen.get(k);
        if (!had || String(m.added || '') > String(had.added || '')) seen.set(k, m);
      }
      const modes = Array.from(seen.values()).sort((a, b) => String(b.added || '').localeCompare(String(a.added || ''))).slice(0, 400);
      if (writeJson('modes.json', { generatedAt: nowIso(), source: 'fortnite-api', count: modes.length, modes })) changed.push('modes');
      meta.parts.modes = { count: modes.length, source: 'fortnite-api', note: 'Every playlist in the game files. Connect the fnbrw-epic worker for the modes in the game right now.' };
    }
  } catch (e) { log('modes skipped:', e.message); meta.parts.modes = Object.assign({}, meta.parts.modes, { lastError: e.message, lastErrorAt: nowIso() }); }

  /* 6. meta.json: rewritten when something changed, or every 6 hours so the worker can tell the sync is still running. */
  const lastCheck = Date.parse(metaOld.checkedAt || 0) || 0;
  if (changed.length || Date.now() - lastCheck > 6 * 3600e3) {
    meta.checkedAt = nowIso();
    if (changed.length) meta.changedAt = nowIso();
    writeJson('meta.json', meta, { pretty: true });
  }
  log(changed.length ? 'changed: ' + changed.join(', ') : 'nothing changed');
  // Message for the commit step.
  if (process.env.RUNNER_TEMP) fs.writeFileSync(path.join(process.env.RUNNER_TEMP, 'fnbrw-game-message.txt'), 'Game data: ' + (changed.length ? changed.slice(0, 6).join(', ') : 'check'));
})().catch((e) => { console.error(e); process.exit(1); });

// One compact row, same fields as cosmetics/index.json.
function row(s) { return [s.id, s.name, s.type, s.rarity, s.set ? (s.set.name || s.set.text) : null, dayOf(s.added), s.shopHistory.length ? s.shopHistory[s.shopHistory.length - 1] : null, s.shopHistory.length, s.kind, s.image]; }

// A Fortnite-API-shaped shop made from Epic's storefront, so the code above can treat both the same way.
function fromEpic(epic, today, vbuckIcon) {
  const GROUP_OF = { SparksSong: 'tracks', SparksGuitar: 'instruments', SparksBass: 'instruments', SparksDrum: 'instruments', SparksMicrophone: 'instruments', SparksKeyboard: 'instruments' };
  const entries = epic.offers.map((o) => {
    const e = { offerId: o.offerId, finalPrice: o.price.final, regularPrice: o.price.regular, inDate: o.inDate, outDate: o.outDate, tileSize: o.tile, devName: o.devName,
      layoutId: o.section || 'Other', layout: { id: o.section || 'Other', name: prettySection(o.section), index: 999, rank: 0 },
      bundle: o.items.length > 1 ? { name: o.title || cleanDev(o.devName), info: 'Bundle', image: null } : null, brItems: [], tracks: [], instruments: [] };
    for (const it of o.items) {
      const g = GROUP_OF[it.type] || 'br';
      (g === 'br' ? e.brItems : e[g]).push({ id: it.id, name: null, _epic: it });
    }
    return e;
  });
  return { date: today + 'T00:00:00Z', hash: 'epic-' + today + '-' + epic.offers.length, vbuckIcon: vbuckIcon || null, entries };
}
function prettyId(id) { return String(id || 'New item').replace(/^(cid|bid|pickaxe_id|glider_id|eid|sid|wrap|lsid|spid)_(\d+_)?/i, '').replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase()); }
function prettySection(id) { return id ? String(id).replace(/\d+$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').trim() || 'Item Shop' : 'Item Shop'; }
function cleanDev(d) { return String(d || 'Bundle').replace(/^\[VIRTUAL\]/, '').replace(/ for \d+ MtxCurrency$/, '').replace(/^\d+ x /, '').trim(); }
