
(function (root) {
  'use strict';

  var VERSION = 1;
  var ACCURACY = ['confirmed', 'estimated', 'unconfirmed', 'leaked'];
  var OUTCOMES = {
    correct: 'Spot on',
    moved: 'Date moved',
    early: 'Ended early',
    wrong: 'Wrong',
    cancelled: "Didn't happen"
  };

  function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
  function hasDate(v) { return typeof v === 'string' && v.trim() !== '' && !isNaN(Date.parse(v)); }
  function ms(v) { return hasDate(v) ? Date.parse(v) : NaN; }
  function slug(s) {
    return String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'event';
  }
  function keyOf(e) { return String(e && e.id != null && e.id !== '' ? e.id : (e && e.name) || ''); }

  /* Seasons: the past seasons list plus the current one from the season bar. Newest first. */
  function seasonsOf(config) {
    var c = isObj(config) ? config : {};
    var list = [];
    var seen = {};
    var add = function (s, current) {
      if (!isObj(s) || !s.name || !hasDate(s.startsAt)) return;
      var k = String(s.name).trim().toLowerCase();
      if (seen[k]) return;
      seen[k] = 1;
      list.push({ name: String(s.name).trim(), slug: slug(s.name), startsAt: s.startsAt, endsAt: hasDate(s.endsAt) ? s.endsAt : null, current: !!current });
    };
    add(c.season, true);
    (Array.isArray(c.seasons) ? c.seasons : []).forEach(function (s) { add(s, false); });
    list.sort(function (a, b) { return ms(b.startsAt) - ms(a.startsAt); });
    // A season with no end runs until the next one starts.
    for (var i = 1; i < list.length; i++) if (!list[i].endsAt) list[i].endsAt = list[i - 1].startsAt;
    return list;
  }
  function seasonFor(e, seasons) {
    var t = ms(e.endTime);
    if (isNaN(t)) t = ms(e.startTime);
    if (isNaN(t)) return null;
    for (var i = 0; i < seasons.length; i++) {
      var s = seasons[i], a = ms(s.startsAt), b = s.endsAt ? ms(s.endsAt) : Infinity;
      if (t >= a && t < b) return s;
    }
    return null;
  }

  /* How an event turned out. An outcome set in the admin panel always wins. */
  function outcomeOf(e) {
    var set = String((e && e.outcome) || '').toLowerCase();
    if (OUTCOMES[set]) return { key: set, label: OUTCOMES[set], note: e.outcomeNote ? String(e.outcomeNote) : '', manual: true };
    if (!e || !hasDate(e.endTime)) return null;
    if (e.endedEarly === true) return { key: 'early', label: OUTCOMES.early, note: hasDate(e.originalEndTime) ? 'Was due to end ' + e.originalEndTime : '', was: e.originalEndTime || null };
    if (hasDate(e.previousEndTime) && ms(e.previousEndTime) !== ms(e.endTime)) {
      return { key: 'moved', label: OUTCOMES.moved, note: '', was: e.previousEndTime, shiftMs: ms(e.endTime) - ms(e.previousEndTime) };
    }
    return { key: 'correct', label: OUTCOMES.correct, note: '' };
  }

  function statusOf(e, now) {
    if (e.delayed === true && e.endedEarly !== true) return 'delayed';
    var end = ms(e.endTime), start = ms(e.startTime);
    if (isNaN(end)) return 'undated';
    if (end <= now) return 'ended';
    if (!isNaN(start) && start > now) return 'upcoming';
    return 'counting';
  }

  function absUrl(v, base) {
    if (!v || typeof v !== 'string') return null;
    if (/^https:\/\//i.test(v)) return v;
    if (/^images\/[A-Za-z0-9._-]+$/.test(v) && base) return base.replace(/\/?$/, '/') + v;
    return null;
  }

  /* The public event format. Keep field names stable: other people build on them. */
  function normalize(e, opts) {
    var o = opts || {};
    var season = seasonFor(e, o.seasons || []);
    var acc = String(e.accuracy || '').toLowerCase().trim();
    var out = {
      id: keyOf(e),
      name: String(e.name || ''),
      category: e.category ? String(e.category) : null,
      startTime: hasDate(e.startTime) ? e.startTime : null,
      endTime: hasDate(e.endTime) ? e.endTime : null,
      accuracy: acc || null,
      status: statusOf(e, o.now || Date.now()),
      delayed: e.delayed === true && e.endedEarly !== true,
      endedEarly: e.endedEarly === true,
      liveEvent: e.liveEvent === true,
      priority: e.priority === true,
      series: e.series ? String(e.series) : null,
      image: absUrl(e.image, o.dataBase),
      season: season ? season.name : null,
      link: o.siteUrl ? o.siteUrl.replace(/\/?$/, '/') + '?event=' + encodeURIComponent(keyOf(e)) : null
    };
    if (e.about || e.description) out.about = String(e.about || e.description);
    if (o.withOutcome && out.endTime) {
      var oc = outcomeOf(e);
      if (oc) out.outcome = { key: oc.key, label: oc.label, note: oc.note || null, previousEndTime: oc.was || null };
    }
    if (o.archivedAt && e.archivedAt) out.archivedAt = e.archivedAt;
    return out;
  }

  /* Everything that has finished: archived events plus ended ones still on the site, newest first. */
  function historyList(events, archive, config, opts) {
    var o = opts || {};
    var now = o.now || Date.now();
    var seasons = seasonsOf(config);
    var seen = {};
    var out = [];
    var push = function (e, archived) {
      if (!isObj(e) || e.draft === true || !hasDate(e.endTime) || ms(e.endTime) > now) return;
      var k = keyOf(e) + '|' + e.endTime;
      if (seen[k]) return;
      seen[k] = 1;
      var n = normalize(e, { seasons: seasons, now: now, dataBase: o.dataBase, siteUrl: o.siteUrl, withOutcome: true, archivedAt: archived });
      n.archived = !!archived;
      out.push(n);
    };
    (Array.isArray(events) ? events : []).forEach(function (e) { push(e, false); });
    (Array.isArray(archive) ? archive : []).forEach(function (e) { push(e, true); });
    out.sort(function (a, b) { return ms(b.endTime) - ms(a.endTime); });
    return out;
  }

  function seasonStats(items) {
    var s = { events: items.length, correct: 0, moved: 0, early: 0, wrong: 0, cancelled: 0, liveEvents: 0, categories: {} };
    items.forEach(function (e) {
      if (e.outcome && s[e.outcome.key] !== undefined) s[e.outcome.key]++;
      if (e.liveEvent) s.liveEvents++;
      if (e.category) s.categories[e.category] = (s.categories[e.category] || 0) + 1;
    });
    var judged = s.correct + s.moved + s.wrong + s.cancelled;
    s.heldPercent = judged ? Math.round((s.correct / judged) * 100) : null;
    return s;
  }

  /* Build every API file. Returns { 'events.json': object, ... }. */
  function buildAll(data, opts) {
    var o = opts || {};
    var now = o.now || Date.now();
    var cfg = isObj(data.config) ? data.config : {};
    var seasons = seasonsOf(cfg);
    var events = (Array.isArray(data.events) ? data.events : []).filter(function (e) { return isObj(e) && e.draft !== true; });
    var common = { seasons: seasons, now: now, dataBase: o.dataBase, siteUrl: o.siteUrl };
    var all = events.map(function (e) { return normalize(e, common); });
    var byTime = function (a, b) {
      var x = ms(a.endTime), y = ms(b.endTime);
      if (isNaN(x) && isNaN(y)) return 0;
      if (isNaN(x)) return 1;
      if (isNaN(y)) return -1;
      return x - y;
    };
    var upcoming = all.filter(function (e) { return e.status !== 'ended'; }).sort(byTime);
    var history = historyList(data.events, data.archive, cfg, { now: now, dataBase: o.dataBase, siteUrl: o.siteUrl });

    var cats = {};
    all.forEach(function (e) {
      var k = e.category || 'Other';
      var c = cats[k] = cats[k] || { name: k, slug: slug(k), events: 0, counting: 0 };
      c.events++;
      if (e.status !== 'ended') c.counting++;
    });

    var meta = { version: VERSION, generatedAt: new Date(now).toISOString(), site: o.siteUrl || null };
    var seasonOut = seasons.map(function (s) {
      var items = history.filter(function (e) { return e.season === s.name; });
      return { name: s.name, slug: s.slug, startsAt: s.startsAt, endsAt: s.endsAt, current: s.current, stats: seasonStats(items) };
    });
    var files = {
      'index.json': Object.assign({}, meta, {
        about: 'FNBRW Tracking Hub public API. Read-only JSON files, updated whenever the data changes. Work out live countdowns yourself from endTime; "status" is only correct at generatedAt.',
        endpoints: {
          events: 'events.json', upcoming: 'upcoming.json', categories: 'categories.json',
          seasons: 'seasons.json', history: 'history.json', changes: 'changes.json', announcements: 'announcements.json',
          next: 'next', event: 'event/{id}', status: 'status', calendar: 'calendar.ics', rss: 'feed.xml'
        },
        counts: { events: all.length, upcoming: upcoming.length, history: history.length, seasons: seasons.length }
      }),
      'events.json': Object.assign({}, meta, { events: all }),
      'upcoming.json': Object.assign({}, meta, { events: upcoming }),
      'categories.json': Object.assign({}, meta, { categories: Object.keys(cats).map(function (k) { return cats[k]; }) }),
      'seasons.json': Object.assign({}, meta, { seasons: seasonOut }),
      'history.json': Object.assign({}, meta, { events: history })
    };
    if (data.announcements !== undefined) files['announcements.json'] = Object.assign({}, meta, { announcements: announcementsOut(data.announcements) });
    return files;
  }

  /* Announcements that apps can show. Only enabled ones; startDate/endDate are kept so apps can tell what is on now. */
  function stripHtml(t) { return String(t || '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim(); }
  function announcementsOut(list) {
    var arr = Array.isArray(list) ? list : (isObj(list) && Array.isArray(list.announcements) ? list.announcements : []);
    return arr.filter(function (a) { return isObj(a) && a.enabled !== false && (a.title || a.message); }).map(function (a) {
      var o = { id: String(a.id || slug(a.title || a.message)), type: a.type ? String(a.type) : 'info', title: a.title ? String(a.title) : null, message: a.message ? String(a.message) : null, text: stripHtml((a.title ? a.title + ': ' : '') + (a.message || '')) };
      o.startDate = hasDate(a.startDate) ? a.startDate : null;
      o.endDate = hasDate(a.endDate) ? a.endDate : null;
      o.postedAt = hasDate(a.postedAt) ? a.postedAt : null;
      if (a.buttonText && /^https:\/\//i.test(a.buttonUrl || '')) o.button = { text: String(a.buttonText), url: String(a.buttonUrl) };
      if (/^https:\/\//i.test(a.imageUrl || '')) o.image = String(a.imageUrl);
      return o;
    });
  }

  /* What changed between two builds of events.json, for changes.json, the RSS feed and webhooks. */
  var CHANGE_KEEP_DAYS = 60, CHANGE_KEEP_MAX = 300;
  function when(iso) { if (!hasDate(iso)) return 'no date'; return new Date(iso).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'; }
  function brief(e) { return { id: e.id, name: e.name, category: e.category || null, endTime: e.endTime || null, accuracy: e.accuracy || null, link: e.link || null }; }
  function diffEvents(prevList, nextList, at) {
    var prev = {}, next = {}, out = [];
    (Array.isArray(prevList) ? prevList : []).forEach(function (e) { if (e && e.id != null) prev[e.id] = e; });
    (Array.isArray(nextList) ? nextList : []).forEach(function (e) { if (e && e.id != null) next[e.id] = e; });
    var add = function (type, e, from, to, text) { out.push({ id: slug(at + '-' + e.id + '-' + type), type: type, at: at, event: brief(e), from: from === undefined ? null : from, to: to === undefined ? null : to, text: text }); };
    Object.keys(next).forEach(function (id) {
      var n = next[id], p = prev[id];
      if (!p) { add('added', n, null, n.endTime, 'New: ' + n.name + (n.endTime ? ' (' + when(n.endTime) + ')' : '')); return; }
      if (p.name !== n.name) add('renamed', n, p.name, n.name, 'Renamed: ' + p.name + ' is now ' + n.name);
      if ((p.endTime || null) !== (n.endTime || null) && ms(p.endTime) !== ms(n.endTime)) {
        if (!p.endTime) add('dated', n, null, n.endTime, n.name + ' now has a date: ' + when(n.endTime));
        else if (!n.endTime) add('undated', n, p.endTime, null, n.name + ' no longer has a date (was ' + when(p.endTime) + ')');
        else add('moved', n, p.endTime, n.endTime, n.name + ' moved from ' + when(p.endTime) + ' to ' + when(n.endTime));
      }
      if ((p.accuracy || null) !== (n.accuracy || null)) add('accuracy', n, p.accuracy || null, n.accuracy || null, n.name + ' is now ' + (n.accuracy || 'unlabelled') + (p.accuracy ? ' (was ' + p.accuracy + ')' : ''));
      if (!p.delayed && n.delayed) add('delayed', n, false, true, n.name + ' is delayed');
      if (!p.endedEarly && n.endedEarly) add('ended-early', n, false, true, n.name + ' ended early');
    });
    Object.keys(prev).forEach(function (id) { if (!next[id]) add('removed', prev[id], prev[id].endTime, null, 'Removed: ' + prev[id].name); });
    return out;
  }
  function diffAnnouncements(prevList, nextList, at) {
    var seen = {};
    (Array.isArray(prevList) ? prevList : []).forEach(function (a) { if (a) seen[a.id] = 1; });
    return (Array.isArray(nextList) ? nextList : []).filter(function (a) { return a && !seen[a.id]; }).map(function (a) {
      return { id: slug(at + '-ann-' + a.id), type: 'announcement', at: at, event: null, announcement: { id: a.id, type: a.type, title: a.title, text: a.text }, from: null, to: null, text: 'Announcement: ' + a.text };
    });
  }
  function mergeChanges(fresh, old, now) {
    var cut = now - CHANGE_KEEP_DAYS * 86400000, seen = {};
    return fresh.concat(Array.isArray(old) ? old : []).filter(function (c) {
      if (!c || !c.id || seen[c.id] || !(ms(c.at) >= cut)) return false;
      seen[c.id] = 1; return true;
    }).slice(0, CHANGE_KEEP_MAX);
  }

  /* Ignore generatedAt (and statuses, which only drift with time) when deciding whether a file changed. */
  function stableText(obj) {
    return JSON.stringify(obj, function (k, v) { return k === 'generatedAt' ? undefined : v; });
  }

  var api = {
    VERSION: VERSION, OUTCOMES: OUTCOMES, ACCURACY: ACCURACY,
    slug: slug, keyOf: keyOf, hasDate: hasDate,
    seasonsOf: seasonsOf, seasonFor: seasonFor, outcomeOf: outcomeOf, statusOf: statusOf,
    normalize: normalize, historyList: historyList, seasonStats: seasonStats, buildAll: buildAll, stableText: stableText,
    announcementsOut: announcementsOut, diffEvents: diffEvents, diffAnnouncements: diffAnnouncements, mergeChanges: mergeChanges
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.FNBRWHistory = api;

  /* ---- GitHub Actions entry point ---- */
  if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
    var fs = require('fs');
    var path = require('path');
    var dir = process.env.DATA_DIR && process.env.DATA_DIR !== '.' ? process.env.DATA_DIR : '';
    var read = function (name, fallback) {
      var p = path.join(dir, name);
      if (!fs.existsSync(p)) return fallback;
      try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { console.error('Could not read ' + name + ': ' + e.message); process.exit(1); }
    };
    var repo = process.env.GITHUB_REPOSITORY || '';
    var branch = process.env.GITHUB_REF_NAME || 'main';
    var dataBase = process.env.DATA_BASE || (repo ? 'https://raw.githubusercontent.com/' + repo + '/' + branch + '/' + (dir ? dir.replace(/\/?$/, '/') : '') : '');
    var now = Date.now();
    var files = buildAll(
      { events: read('fnevents.json', []), archive: read('archive.json', []), config: read('config.json', {}), announcements: read('announcements.json', []) },
      { dataBase: dataBase, siteUrl: process.env.SITE_URL || '', now: now }
    );
    var outDir = path.join(dir, 'api', 'v' + VERSION);
    fs.mkdirSync(outDir, { recursive: true });
    // changes.json: compare with the files from the last build. The first build records nothing (no flood of "New:").
    var old = function (name) { var p = path.join(outDir, name); if (!fs.existsSync(p)) return null; try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } };
    var prevEvents = old('events.json'), prevAnn = old('announcements.json'), prevChanges = old('changes.json');
    var at = new Date(now).toISOString();
    var fresh = [];
    if (prevEvents && Array.isArray(prevEvents.events)) fresh = fresh.concat(diffEvents(prevEvents.events, files['events.json'].events, at));
    if (prevAnn && Array.isArray(prevAnn.announcements) && files['announcements.json']) fresh = fresh.concat(diffAnnouncements(prevAnn.announcements, files['announcements.json'].announcements, at));
    var merged = mergeChanges(fresh, prevChanges && prevChanges.changes, now);
    files['changes.json'] = { version: VERSION, generatedAt: at, site: process.env.SITE_URL || null, about: 'What changed, newest first. Kept for ' + CHANGE_KEEP_DAYS + ' days.', changes: merged };
    if (fresh.length) console.log('Changes: ' + fresh.map(function (c) { return c.text; }).join(' | '));
    var changed = [];
    Object.keys(files).forEach(function (name) {
      var p = path.join(outDir, name);
      var next = files[name];
      if (fs.existsSync(p)) {
        try { if (stableText(JSON.parse(fs.readFileSync(p, 'utf8'))) === stableText(next)) return; } catch (e) { }
      }
      fs.writeFileSync(p, JSON.stringify(next, null, 2) + '\n');
      changed.push(name);
    });
    console.log(changed.length ? 'Updated: ' + changed.join(', ') : 'API already up to date.');
  }
})(typeof window !== 'undefined' ? window : null);