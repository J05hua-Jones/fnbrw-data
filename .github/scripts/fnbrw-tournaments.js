/*
 * FNBRW tournaments (runs in GitHub Actions after fnbrw-game-data.js: node .github/scripts/fnbrw-tournaments.js)
 *
 * 1. Writes <data>/game/tournaments.json: every upcoming Fortnite tournament and its sessions, for the API and the site.
 * 2. If "Automatic tournament countdowns" is switched on in the admin page (config.json > autoTournaments), it also adds
 *    a countdown to fnevents.json for each session in the next few days, and keeps those countdowns up to date.
 *
 * Where the list comes from:
 *   - your fnbrw-epic worker (/events), when EPIC_WORKER_URL and EPIC_WORKER_KEY are set. This is Epic's own list.
 *   - otherwise the public calendar on fortnite.com (no sign-in needed, but it can be slower to update).
 * Names and pictures come from Epic's public tournament information page.
 *
 * Rules for countdowns it makes (they are marked "auto": "epic"):
 *   - Countdowns you made yourself are never touched. If one already exists for the same session, none is added.
 *   - If you edit an automatic countdown in the admin page, it becomes yours: it is never changed again.
 *   - If you delete or archive one, it is not added back.
 *   - If Epic moves a session, the countdown moves too (with the usual "time changed" tag).
 *   - If Epic drops a session that hasn't started, the countdown is removed after 3 checks in a row without it.
 * What it remembers is in game/tournaments-state.json (ids and fingerprints only).
 *
 * 3. With the fnbrw-epic worker, it also reads Epic's game calendar into game/timeline.json, and if switched on in admin
 *    (config.json > epicSync): keeps the season's start and end in step with Epic ("season": true), and adds countdowns for
 *    in-game events such as Winterfest ("events": true, marked "auto": "epic-event", same rules as tournament countdowns).
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
const DATA_DIR = process.env.DATA_DIR === undefined ? 'data' : process.env.DATA_DIR;
const DATA = path.join(ROOT, DATA_DIR);
const OUT = path.join(DATA, 'game');
const CONTENT = process.env.EPIC_CONTENT_URL || 'https://fortnitecontent-website-prod07.ol.epicgames.com/content/api/pages/fortnite-game/tournamentinformation';
const WEB_CALENDAR = process.env.FORTNITE_CALENDAR_URL || 'https://www.fortnite.com/competitive/en-US/api/calendar';
const REGIONS = ['EU', 'NAE', 'NAW', 'NAC', 'BR', 'ASIA', 'ME', 'OCE'];
const MAX_AUTO = 200;          // never more automatic countdowns than this at once
const NOW = process.env.FNBRW_NOW ? Date.parse(process.env.FNBRW_NOW) : Date.now();

const log = (...a) => console.log('[tournaments]', ...a);
const UA = { 'User-Agent': 'FNBRW-Tracking-Hub (+https://tracking.fnbrw.com)' };

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; } }
function writeIfChanged(file, text) {
  let old = null; try { old = fs.readFileSync(file, 'utf8'); } catch (e) {}
  const strip = (s) => String(s).replace(/"generatedAt":\s*"[^"]*",?/g, '');
  if (old !== null && strip(old) === strip(text)) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return true;
}
async function fetchJson(url, opts) {
  const res = await fetch(url, Object.assign({ signal: AbortSignal.timeout(45000) }, opts || {}, { headers: Object.assign({}, UA, (opts && opts.headers) || {}) }));
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

/* ---------- settings ---------- */
function settings() {
  const c = (readJson(path.join(DATA, 'config.json')) || {}).autoTournaments || {};
  const list = (v) => (Array.isArray(v) ? v : String(v || '').split(/[\n,]/)).map((s) => String(s).trim()).filter(Boolean);
  const regions = list(c.regions).map((r) => r.toUpperCase()).filter((r) => REGIONS.includes(r));
  return {
    enabled: c.enabled === true,
    regions: regions.length ? Array.from(new Set(regions)) : ['EU'],
    days: Math.min(60, Math.max(1, Number(c.days) || 7)),
    category: String(c.category || 'Competitive').slice(0, 60),
    skip: list(c.skip).map((s) => s.toLowerCase()),
    only: list(c.only).map((s) => s.toLowerCase())
  };
}
function syncSettings() {
  const c = (readJson(path.join(DATA, 'config.json')) || {}).epicSync || {};
  const list = (v) => (Array.isArray(v) ? v : String(v || '').split(/[\n,]/)).map((s) => String(s).trim().toLowerCase()).filter(Boolean);
  return { season: c.season === true, events: c.events === true, category: String(c.category || 'Seasonal Event').slice(0, 60), skip: list(c.skip) };
}
async function epicTimeline() {
  if (!process.env.EPIC_WORKER_URL || !process.env.EPIC_WORKER_KEY) return null;
  try { return await fetchJson(process.env.EPIC_WORKER_URL.replace(/\/+$/, '') + '/timeline', { headers: { 'X-FNBRW-Key': process.env.EPIC_WORKER_KEY } }); }
  catch (e) { log('epic timeline: ' + e.message); return null; }
}
// "EventFlag.Event_S39_Winterfest" -> "Winterfest"
function eventName(e) {
  let s = String(e.id || e.name || '').replace(/^EventFlag\./i, '').replace(/^(Event|LTE|LTM)_/i, '').replace(/^(S\d+|Season\d+|C\d+S\d+)_?/i, '');
  s = s.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/(\D)(\d{4})$/, '$1 $2');
  return titleCase(s.trim()) || null;
}
function isRealEvent(e) { return /(^|[._])(Event|LTE|LTM)[._]/i.test(String(e.id || '') + ' ' + String(e.type || '')); }
function writeJsonKeepIndent(file, obj) {
  const text = fs.readFileSync(file, 'utf8');
  const m = /^[\[{]\s*\n(\s+)/.exec(text);
  fs.writeFileSync(file, JSON.stringify(obj, null, m ? m[1].length : 2) + '\n');
}

/* ---------- names and pictures ---------- */
async function tournamentInfo() {
  const map = {};
  try {
    const page = await fetchJson(CONTENT);
    (function walk(o, depth) {
      if (!o || typeof o !== 'object' || depth > 8) return;
      if (Array.isArray(o)) { o.forEach((x) => walk(x, depth + 1)); return; }
      if (o.tournament_display_id) {
        const id = String(o.tournament_display_id).toLowerCase();
        const two = [o.title_line_1, o.title_line_2].filter(Boolean).join(' ');
        map[id] = { title: o.long_format_title || two || o.short_format_title || null, image: o.poster_front_image || o.loading_screen_image || o.square_poster_image || null, description: o.details_description || o.flavor_description || null };
      }
      Object.keys(o).forEach((k) => walk(o[k], depth + 1));
    })(page, 0);
  } catch (e) { log('tournament names: ' + e.message); }
  return map;
}

const KEEP_CAPS = new Set(['FNCS', 'PR', 'ZB', 'BR', 'LAN', 'OG', 'EU', 'NA', 'NAC', 'NAE', 'NAW', 'OCE', 'ASIA', 'ME', 'LTM', 'DPC', 'VR', 'II', 'III', 'IV', 'TV', 'UEFN', 'FN', 'ECS', 'XP']);
function titleCase(s) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  if (!s) return s;
  const caps = s === s.toUpperCase();
  return s.split(' ').map((w) => {
    if (KEEP_CAPS.has(w.toUpperCase()) && (caps || w === w.toUpperCase())) return w.toUpperCase();
    if (!caps && /[A-Z]/.test(w.slice(1))) return w;            // already mixed case, like "McDonald"
    return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  }).join(' ');
}
// "epicgames_S25_DuosFillQuickCup_EU" -> "Duos Fill Quick Cup"
function humanize(id) {
  let s = String(id || '').replace(/^epicgames_/i, '').replace(/_(EU|NAE|NAW|NAC|BR|ASIA|ME|OCE)$/i, '');
  s = s.replace(/^(S\d+|Season\d+|C\d+S\d+|Chapter\d+Season\d+|Chapter\d+)_?/i, '');
  s = s.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/(\D)(\d)/g, '$1 $2');
  return titleCase(s.trim()) || 'Tournament';
}
// A session's name from its id: "S25_DuosFillQuickCup_Round2_Event1_EU" -> "Round 2 · Event 1"
function windowLabel(id, roundType) {
  const s = String(id || '');
  const parts = [];
  const add = (re, word) => { const m = s.match(re); if (m) parts.push(word + ' ' + Number(m[1])); };
  add(/Week_?(\d+)/i, 'Week'); add(/Day_?(\d+)/i, 'Day'); add(/Round_?(\d+)/i, 'Round'); add(/Event_?(\d+)/i, 'Event'); add(/Heat_?(\d+)/i, 'Heat'); add(/Session_?(\d+)/i, 'Session');
  if (/Grand_?Finals?/i.test(s)) parts.push('Grand Finals');
  else if (/Semi_?Finals?/i.test(s)) parts.push('Semi-Finals');
  else if (/Finals?(?![a-z])/i.test(s)) parts.push('Finals');
  if (!parts.length && roundType && !/^qualifiers?$/i.test(roundType)) parts.push(titleCase(String(roundType).replace(/([a-z])([A-Z])/g, '$1 $2')));
  return parts.join(' · ');
}

/* ---------- the list ---------- */
async function fromEpicWorker(regions) {
  if (!process.env.EPIC_WORKER_URL || !process.env.EPIC_WORKER_KEY) return null;
  try {
    const j = await fetchJson(process.env.EPIC_WORKER_URL.replace(/\/+$/, '') + '/events?regions=' + regions.join(','), { headers: { 'X-FNBRW-Key': process.env.EPIC_WORKER_KEY } });
    return Array.isArray(j.events) ? j.events : null;
  } catch (e) { log('epic worker: ' + e.message); return null; }
}
async function fromWebCalendar(regions) {
  try {
    const j = await fetchJson(WEB_CALENDAR, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: '{}' });
    const list = (j && (j.eventsData || j.events)) || [];
    return list.filter((e) => e && (e.regions || []).some((r) => regions.includes(r))).map((e) => ({
      eventId: e.eventId, region: (e.regions || []).find((r) => regions.includes(r)), regions: e.regions || [], displayDataId: e.displayDataId || null, eventGroup: e.eventGroup || null,
      cms: e.cmsData || null, beginTime: e.beginTime || null, endTime: e.endTime || null,
      windows: (e.eventWindows || []).filter((w) => w && w.beginTime && w.endTime && !w.isTBD).map((w) => ({ id: w.eventWindowId, beginTime: w.beginTime, endTime: w.endTime, round: w.round || 0, roundType: (w.metadata && w.metadata.RoundType) || null }))
    }));
  } catch (e) { log('fortnite.com calendar: ' + e.message); return null; }
}

/* ---------- countdowns ---------- */
const hhmm = (iso) => new Date(iso).toISOString().slice(11, 16);
const ymd = (iso) => new Date(iso).toISOString().slice(0, 10).replace(/-/g, '');
const slug = (s) => String(s || '').replace(/[^A-Za-z0-9]+/g, ' ').trim().split(' ').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('');
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const iso = (v) => new Date(v).toISOString().replace(/\.000Z$/, 'Z');
const sig = (e) => [e.name, e.status, e.startTime, e.endTime, e.location, e.category].join('|');

function countdownsFor(list, s) {
  const out = [];
  const used = new Set();
  const until = NOW + s.days * 86400000;
  for (const t of list) {
    const lower = t.name.toLowerCase();
    if (s.skip.some((w) => lower.includes(w))) continue;
    if (s.only.length && !s.only.some((w) => lower.includes(w))) continue;
    if (!s.regions.includes(t.region)) continue;
    for (const w of t.windows) {
      const b = Date.parse(w.beginTime), en = Date.parse(w.endTime);
      if (!(en > NOW) || !(b < until)) continue;
      let id = 'Competitive_' + t.region + '_' + slug(t.name) + '_' + ymd(w.beginTime) + (w.label ? '_' + slug(w.label) : '');
      for (let n = 2; used.has(id); n++) id = id.replace(/_\d+$/, '') + '_' + n;
      used.add(id);
      out.push({ id, name: t.name, status: (w.label ? w.label + ' · ' : '') + hhmm(w.beginTime) + '–' + hhmm(w.endTime) + ' UTC (' + t.region + ')', startTime: iso(b), endTime: iso(en),
        category: s.category, accuracy: 'confirmed', location: t.region, auto: 'epic', _event: t.eventId, _window: w.id });
    }
  }
  out.sort((a, b) => a.startTime.localeCompare(b.startTime));
  return out.slice(0, MAX_AUTO);
}

function merge(events, wanted, state, checked, tag) {
  tag = tag || 'epic';
  const byId = new Map(events.map((e) => [e && e.id, e]));
  const archive = readJson(path.join(DATA, 'archive.json'));
  const archived = new Set((Array.isArray(archive) ? archive : (archive && (archive.events || archive.archived)) || []).map((e) => e && e.id).filter(Boolean));
  const manualKeys = new Set(events.filter((e) => e && !e.auto).map((e) => [norm(e.location), e.startTime && iso(Date.parse(e.startTime)), norm(e.name)].join('|')));
  const stamp = new Date(NOW).toISOString();
  const res = { added: [], moved: [], removed: [], mine: 0 };
  const wantedIds = new Set();
  for (const g of wanted) {
    wantedIds.add(g.id);
    const st = state.made[g.id];
    const cur = byId.get(g.id);
    const clean = Object.assign({}, g); delete clean._event; delete clean._window;
    if (st && st.locked) continue;
    if (!cur) {
      if (st) continue;                                                // you deleted or archived it: don't bring it back
      if (archived.has(g.id)) continue;
      if (manualKeys.has([norm(g.location), g.startTime, norm(g.name)].join('|'))) continue;   // you already have one
      events.push(clean);
      state.made[g.id] = { sig: sig(clean), window: g._window, at: stamp };
      res.added.push(g.id);
      continue;
    }
    if (cur.auto !== tag || !st) continue;                              // same id, but it's yours
    if (sig(cur) !== st.sig) { st.locked = true; res.mine++; continue; }   // edited by hand: yours from now on
    st.miss = 0; st.window = g._window;
    if (sig(clean) === st.sig) continue;
    if (cur.endTime !== clean.endTime) { cur.previousEndTime = cur.endTime; cur.changedAt = stamp; res.moved.push(g.id); }
    ['name', 'status', 'startTime', 'endTime', 'location', 'category', 'accuracy'].forEach((k) => { cur[k] = clean[k]; });
    st.sig = sig(cur);
  }
  // Sessions Epic no longer lists (only in regions we just checked, and only before they start).
  for (const [id, st] of Object.entries(state.made)) {
    if (st.locked || wantedIds.has(id) || !st.window) continue;
    const cur = byId.get(id);
    if (!cur || cur.auto !== tag || sig(cur) !== st.sig) continue;
    if (Date.parse(cur.startTime || cur.endTime) <= NOW + 3600000) continue;
    if ((checked.regions && !checked.regions.has(cur.location)) || checked.windows.has(st.window)) { st.miss = 0; continue; }
    st.miss = (st.miss || 0) + 1;
    if (st.miss >= 3) {
      const i = events.indexOf(cur);
      if (i !== -1) events.splice(i, 1);
      delete state.made[id];
      res.removed.push(id);
    }
  }
  // Forget old entries once the countdown is long gone.
  for (const [id, st] of Object.entries(state.made)) {
    if (!byId.has(id) && NOW - Date.parse(st.at || 0) > 60 * 86400000) delete state.made[id];
  }
  return res;
}

(async () => {
  const s = settings();
  const fetchRegions = Array.from(new Set(s.regions.concat(['EU'])));
  let source = 'epic';
  let raw = await fromEpicWorker(fetchRegions);
  if (!raw) { source = 'fortnite.com'; raw = await fromWebCalendar(fetchRegions); }
  if (!raw) log('no tournament list this time; tournaments left as they are');
  const info = raw ? await tournamentInfo() : {};

  const list = [];
  for (const e of raw || []) {
    if (!e || !e.eventId || !Array.isArray(e.windows) || !e.windows.length) continue;
    const i = info[String(e.displayDataId || '').toLowerCase()] || {};
    const cms = e.cms || {};
    const title = i.title || [cms.title_line_1, cms.title_line_2].filter(Boolean).join(' ') || null;
    const name = title ? titleCase(title) : humanize(e.eventGroup || e.eventId);
    const windows = e.windows.map((w) => ({ id: w.id, label: windowLabel(w.id, w.roundType), beginTime: w.beginTime, endTime: w.endTime }))
      .sort((a, b) => a.beginTime.localeCompare(b.beginTime));
    list.push({ eventId: e.eventId, name, region: e.region || (e.regions || [])[0] || 'EU', regions: e.regions || [], image: i.image || cms.poster_front_image || null, description: i.description || cms.details_description || null, windows });
  }

  // 1. tournaments.json: what's coming up (sessions that haven't ended), soonest first.
  const upcoming = list.filter((t) => fetchRegions.includes(t.region)).map((t) => Object.assign({}, t, { windows: t.windows.filter((w) => Date.parse(w.endTime) > NOW) })).filter((t) => t.windows.length)
    .sort((a, b) => a.windows[0].beginTime.localeCompare(b.windows[0].beginTime));
  const file = { generatedAt: new Date(NOW).toISOString(), source, regions: fetchRegions, count: upcoming.length, tournaments: upcoming };
  const wrote = raw ? writeIfChanged(path.join(OUT, 'tournaments.json'), JSON.stringify(file) + '\n') : false;
  if (raw) log(upcoming.length + ' upcoming tournaments from ' + source + (wrote ? ' (updated)' : ''));

  // 2. Automatic countdowns.
  const statePath = path.join(OUT, 'tournaments-state.json');
  const state = readJson(statePath) || { made: {} };
  state.made = state.made || {};
  let msg = '';
  if (s.enabled && raw) {
    const evPath = path.join(DATA, 'fnevents.json');
    const text = fs.readFileSync(evPath, 'utf8');
    const events = JSON.parse(text);
    if (!Array.isArray(events)) throw new Error('fnevents.json is not a list');
    const wanted = countdownsFor(list, s);
    const checked = { regions: new Set(fetchRegions), windows: new Set() };
    list.forEach((t) => t.windows.forEach((w) => checked.windows.add(w.id)));
    const r = merge(events, wanted, state, checked);
    if (r.added.length || r.moved.length || r.removed.length) {
      const indent = /^\[\s*\n(\s+)/.exec(text);
      fs.writeFileSync(evPath, JSON.stringify(events, null, indent ? indent[1].length : 2) + '\n');
      msg = 'Tournaments: ' + [r.added.length && r.added.length + ' added', r.moved.length && r.moved.length + ' moved', r.removed.length && r.removed.length + ' removed'].filter(Boolean).join(', ');
      log(msg);
      if (process.env.RUNNER_TEMP) fs.writeFileSync(path.join(process.env.RUNNER_TEMP, 'fnbrw-events-changed'), msg);
    } else log('countdowns already up to date');
    if (r.mine) log(r.mine + ' automatic countdown(s) were edited by hand and are now left alone');
  } else if (raw) log('automatic countdowns are off (Admin > Settings > Tournament countdowns)');
  // 3. Season times and in-game events from Epic's calendar (only with the fnbrw-epic worker).
  const sync = syncSettings();
  const tl = await epicTimeline();
  if (tl) {
    writeIfChanged(path.join(OUT, 'timeline.json'), JSON.stringify(Object.assign({ generatedAt: new Date(NOW).toISOString() }, tl)) + '\n');
    const cfgPath = path.join(DATA, 'config.json');
    const cfg = readJson(cfgPath);
    const se = tl.season || {};
    // Epic sometimes reports a placeholder season (for example exactly a year long, with no displayed end).
    // Only real-looking times are used: ending in the future, and 2 to 26 weeks long.
    const b0 = Date.parse(se.begins), e0 = Date.parse(se.ends), len = (e0 - b0) / 86400000;
    const realSeason = !Number.isNaN(e0) && e0 > NOW && (Number.isNaN(b0) || (len >= 14 && len <= 182));
    if (sync.season && se.ends && !realSeason) log('season times from Epic not used: they look like a placeholder (' + (se.begins || '?') + ' to ' + se.ends + ')');
    if (sync.season && cfg && se.ends && realSeason) {
      cfg.season = cfg.season || {};
      const endIso = iso(Date.parse(se.ends)), beginIso = se.begins && !Number.isNaN(Date.parse(se.begins)) ? iso(Date.parse(se.begins)) : null;
      const far = (a, b) => !a || Math.abs(Date.parse(a) - Date.parse(b)) > 60000;
      if (far(cfg.season.endsAt, endIso) || (beginIso && far(cfg.season.startsAt, beginIso))) {
        cfg.season.endsAt = endIso; if (beginIso) cfg.season.startsAt = beginIso;
        writeJsonKeepIndent(cfgPath, cfg);
        msg = (msg ? msg + ' · ' : '') + 'Season times from Epic';
        log('season times updated from Epic: ' + (beginIso || '?') + ' to ' + endIso);
      }
    }
    if (sync.events) {
      const evPath = path.join(DATA, 'fnevents.json');
      const events = JSON.parse(fs.readFileSync(evPath, 'utf8'));
      state.events = state.events || { made: {} };
      const wantedE = [], used = new Set(), ids = new Set();
      for (const e of tl.events || []) {
        if (!isRealEvent(e) || !e.end || Number.isNaN(Date.parse(e.end))) continue;
        const end = Date.parse(e.end);
        if (end <= NOW || end > NOW + 200 * 86400000) continue;
        const name = eventName(e); if (!name) continue;
        if (sync.skip.some((w) => name.toLowerCase().includes(w))) continue;
        ids.add(e.id);
        let id = 'Game_' + slug(name) + '_' + ymd(e.end);
        if (used.has(id)) continue; used.add(id);
        const start = e.start && Date.parse(e.start) > NOW ? iso(Date.parse(e.start)) : null;
        const ce = { id, name: name + ' ends', status: 'In-game event', endTime: iso(end), category: sync.category, accuracy: 'confirmed', auto: 'epic-event', _window: e.id };
        if (start) ce.startTime = start;
        wantedE.push(ce);
      }
      const rE = merge(events, wantedE, state.events, { windows: ids }, 'epic-event');
      if (rE.added.length || rE.moved.length || rE.removed.length) {
        writeJsonKeepIndent(evPath, events);
        const m2 = 'In-game events: ' + [rE.added.length && rE.added.length + ' added', rE.moved.length && rE.moved.length + ' moved', rE.removed.length && rE.removed.length + ' removed'].filter(Boolean).join(', ');
        msg = (msg ? msg + ' · ' : '') + m2; log(m2);
      }
    }
    if (msg && process.env.RUNNER_TEMP) fs.writeFileSync(path.join(process.env.RUNNER_TEMP, 'fnbrw-events-changed'), msg);
  } else if (sync.season || sync.events) log('times from the game need the fnbrw-epic worker (EPIC_WORKER_URL and EPIC_WORKER_KEY)');
  writeIfChanged(statePath, JSON.stringify(state) + '\n');
})().catch((e) => { console.error('[tournaments] ' + (e && e.stack || e)); process.exit(0); });   // never fail the whole sync for this
