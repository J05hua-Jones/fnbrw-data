/*
 * FNBRW wishlist alerts (runs in GitHub Actions after fnbrw-game-data.js: node .github/scripts/fnbrw-alerts.js)
 *
 * Once a day, after the Item Shop resets, tells people when something on their wishlist is in the shop:
 *   - a Discord DM from your bot (they need to share a server with it, for example your FNBRW Discord)
 *   - a post to their own Discord webhook
 *   - a browser notification on the devices they switched it on for
 * An item is only announced on the day it arrives, and again on its last day if they asked for "last day" reminders.
 *
 * Settings (data repo > Settings > Secrets and variables > Actions):
 *   secret   FNBRW_ALERTS_KEY    the same value as ALERTS_KEY in the fnbrw-api worker (required)
 *   variable FNBRW_API_URL       optional, default https://tracking.fnbrw.com
 *   secret   DISCORD_BOT_TOKEN   for DMs (Discord developer portal > your app > Bot > Reset Token)
 *   variable VAPID_PUBLIC_KEY    \ for browser notifications, from make-vapid-keys.mjs
 *   secret   VAPID_PRIVATE_KEY   /
 * Without FNBRW_ALERTS_KEY this does nothing. It only remembers the last shop date it handled (game/alerts-state.json).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR === undefined ? 'data' : process.env.DATA_DIR;
const OUT = path.join(process.cwd(), DATA_DIR, 'game');
const API = (process.env.FNBRW_API_URL || 'https://tracking.fnbrw.com').replace(/\/+$/, '');
const SITE = (process.env.FNBRW_SITE_URL || API).replace(/\/+$/, '') + '/';
const DISCORD = (process.env.DISCORD_API || 'https://discord.com/api/v10').replace(/\/+$/, '');
const NOW = process.env.FNBRW_NOW ? Date.parse(process.env.FNBRW_NOW) : Date.now();
const MAX_PEOPLE = 3000;
const log = (...a) => console.log('[alerts]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } }
const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

/* ---------- browser notifications (Web Push with VAPID, no message body: the page's service worker fetches what to show) ---------- */
let VAPID = null;
function vapid() {
  if (VAPID !== null) return VAPID;
  VAPID = false;
  const pub = process.env.VAPID_PUBLIC_KEY, priv = process.env.VAPID_PRIVATE_KEY;
  if (!pub || !priv) return VAPID;
  try {
    const raw = unb64u(pub);
    if (raw.length !== 65 || raw[0] !== 4) throw new Error('VAPID_PUBLIC_KEY should be 65 bytes starting with 04');
    const key = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: priv, x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33)) }, format: 'jwk' });
    // Check the two halves belong together, so a copy-paste slip is reported instead of failing quietly.
    const pubKey = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33)) }, format: 'jwk' });
    const probe = crypto.sign('sha256', Buffer.from('fnbrw'), { key, dsaEncoding: 'ieee-p1363' });
    if (!crypto.verify('sha256', Buffer.from('fnbrw'), { key: pubKey, dsaEncoding: 'ieee-p1363' }, probe)) throw new Error('VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY are not a pair (run make-vapid-keys.mjs again and copy both)');
    VAPID = { pub, key, subject: process.env.VAPID_SUBJECT || SITE.replace(/\/$/, '') };
  } catch (e) { log('browser notifications off: ' + e.message); }
  return VAPID;
}
function vapidHeader(endpoint) {
  const v = vapid();
  const aud = new URL(endpoint).origin;
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud, exp: Math.floor(NOW / 1000) + 12 * 3600, sub: v.subject }));
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + body), { key: v.key, dsaEncoding: 'ieee-p1363' });
  return 'vapid t=' + head + '.' + body + '.' + b64u(sig) + ', k=' + v.pub;
}
async function sendPush(sub) {
  if (!vapid()) return 'off';
  try {
    const u = new URL(sub.endpoint);
    if (u.protocol !== 'https:' && !process.env.ALERTS_ALLOW_HTTP) return 'bad';
    const res = await fetch(sub.endpoint, { method: 'POST', headers: { Authorization: vapidHeader(sub.endpoint), TTL: '86400', Urgency: 'normal', 'Content-Length': '0' }, signal: AbortSignal.timeout(20000) });
    if (res.status === 404 || res.status === 410) return 'gone';
    return res.ok ? 'ok' : 'error';
  } catch (e) { return 'error'; }
}

/* ---------- Discord ---------- */
async function discord(method, p, body) {
  for (let i = 0; i < 4; i++) {
    const res = await fetch(DISCORD + p, { method, headers: { Authorization: 'Bot ' + process.env.DISCORD_BOT_TOKEN, 'Content-Type': 'application/json', 'User-Agent': 'DiscordBot (https://tracking.fnbrw.com, 1)' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
    if (res.status === 429) { const j = await res.json().catch(() => ({})); await sleep(Math.min(30, Number(j.retry_after) || 2) * 1000 + 100); continue; }
    const j = await res.json().catch(() => ({}));
    return { status: res.status, ok: res.ok, j };
  }
  return { status: 429, ok: false, j: {} };
}
async function sendDm(userId, payload) {
  if (!process.env.DISCORD_BOT_TOKEN) return 'off';
  try {
    const ch = await discord('POST', '/users/@me/channels', { recipient_id: userId });
    if (!ch.ok || !ch.j.id) return ch.status === 401 ? 'bot_token' : 'blocked';
    const m = await discord('POST', '/channels/' + ch.j.id + '/messages', payload);
    if (m.ok) return 'ok';
    if (m.j.code === 50007 || m.status === 403) return 'blocked';   // not in a server with the bot, or DMs closed
    return m.status === 401 ? 'bot_token' : 'error';
  } catch (e) { return 'error'; }
}
async function sendHook(url, payload) {
  try {
    const res = await fetch(url + (url.includes('?') ? '&' : '?') + 'wait=false', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ username: 'FNBRW' }, payload)), signal: AbortSignal.timeout(20000) });
    if (res.status === 404 || res.status === 401) return 'gone';
    if (res.status === 429) { await sleep(2000); return sendHook(url, payload); }
    return res.ok ? 'ok' : 'error';
  } catch (e) { return 'error'; }
}
function message(items) {
  const n = items.length;
  const lines = items.slice(0, 15).map((i) => '**' + i.name + '**' + (i.price ? ' · ' + i.price.toLocaleString('en-US') + ' V-Bucks' : '') + (i.lastDay && i.isNew ? ' · today only' : i.lastDay ? ' · last day' : i.daysAway > 90 ? ' · first time in ' + i.daysAway + ' days' : i.firstTime ? ' · first time ever' : ''));
  if (n > 15) lines.push('…and ' + (n - 15) + ' more');
  const lastOnly = items.every((i) => i.lastDay && !i.isNew);
  return {
    embeds: [{
      title: lastOnly ? (n === 1 ? items[0].name + ' leaves the shop tonight' : n + ' wishlist items leave the shop tonight') : (n === 1 ? items[0].name + ' is in the Item Shop' : n + ' items from your wishlist are in the Item Shop'),
      url: SITE + '#shop', description: lines.join('\n'), color: 0xff7a9c,
      thumbnail: items[0].image ? { url: items[0].image } : undefined,
      footer: { text: 'FNBRW · change alerts on the Item Shop page > Wishlist' }, timestamp: new Date(NOW).toISOString()
    }],
    allowed_mentions: { parse: [] }
  };
}

(async () => {
  if (!process.env.FNBRW_ALERTS_KEY) { log('off (no FNBRW_ALERTS_KEY secret)'); return; }
  const shop = readJson(path.join(OUT, 'shop.json'));
  if (!shop || !shop.date) { log('no shop yet'); return; }
  const today = new Date(NOW).toISOString().slice(0, 10);
  const shopDay = String(shop.date).slice(0, 10);
  if (shopDay !== today) { log('shop is from ' + shopDay + ', waiting for today\'s'); return; }
  const statePath = path.join(OUT, 'alerts-state.json');
  const state = readJson(statePath) || {};
  if (state.date === today && !process.env.ALERTS_FORCE) { log('already sent for ' + today); return; }

  // Yesterday's items, so only new arrivals are announced.
  const hist = readJson(path.join(OUT, 'shop-history', 'index.json')) || { days: [] };
  const prevDay = (hist.days || []).map((d) => d.date).filter((d) => d < today).sort().pop();
  const prev = new Set();
  if (prevDay) { const p = readJson(path.join(OUT, 'shop-history', prevDay + '.json')); ((p && p.offers) || []).forEach((o) => (o.items || []).forEach((id) => prev.add(String(id).toLowerCase()))); }
  const reset = Date.parse(shop.resetsAt || 0);
  const items = new Map();
  for (const sec of shop.sections || []) for (const o of sec.offers || []) for (const it of o.items || []) {
    const id = String(it.id).toLowerCase();
    if (items.has(id)) continue;
    const out = Date.parse(o.outDate || 0);
    items.set(id, { id, name: it.name || id, image: it.image || null, price: o.price && o.price.final, daysAway: it.daysAway || 0, firstTime: !!it.firstTime, isNew: !prev.has(id), lastDay: !!(out && reset && out <= reset + 60000) });
  }

  let list;
  try {
    const res = await fetch(API + '/api/internal/alerts', { headers: { 'X-FNBRW-Key': process.env.FNBRW_ALERTS_KEY }, signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    list = await res.json();
  } catch (e) { log('could not get the list from the API worker: ' + e.message); return; }
  if (list.vapidPublicKey && !process.env.VAPID_PUBLIC_KEY) process.env.VAPID_PUBLIC_KEY = list.vapidPublicKey;

  const results = [];
  let people = 0, dms = 0, hooks = 0, pushes = 0;
  for (const s of (list.subscribers || []).slice(0, MAX_PEOPLE)) {
    const hits = (s.wish || []).map((id) => items.get(String(id).toLowerCase())).filter(Boolean).filter((i) => i.isNew || (s.leaving && i.lastDay));
    if (!hits.length) continue;
    people++;
    const payload = message(hits);
    const r = { id: s.id, sent: today };
    if (s.dm) { r.dm = await sendDm(s.id, payload); if (r.dm === 'ok') dms++; if (r.dm === 'off') delete r.dm; await sleep(300); }
    if (s.hook) { r.hook = await sendHook(s.hook, payload); if (r.hook === 'ok') hooks++; }
    if (s.push && s.push.length) {
      const gone = [];
      for (const d of s.push) { const v = await sendPush(d); if (v === 'gone') gone.push(d.endpoint); if (v === 'ok') pushes++; }
      if (gone.length) r.pushGone = gone;
    }
    results.push(r);
  }
  log(people + ' people had wishlist items in today\'s shop: ' + dms + ' DMs, ' + hooks + ' webhook posts, ' + pushes + ' browser notifications');
  if (results.some((r) => r.dm === 'bot_token')) log('Discord refused the bot token: make a new one (Developer Portal > Bot > Reset Token) and update DISCORD_BOT_TOKEN');
  if (results.length) {
    try {
      await fetch(API + '/api/internal/alerts', { method: 'POST', headers: { 'X-FNBRW-Key': process.env.FNBRW_ALERTS_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ results }), signal: AbortSignal.timeout(60000) });
    } catch (e) { log('could not save the results: ' + e.message); }
  }
  fs.writeFileSync(statePath, JSON.stringify({ date: today, people, dms, hooks, pushes }) + '\n');
})().catch((e) => { console.error('[alerts] ' + (e && e.stack || e)); process.exit(0); });
