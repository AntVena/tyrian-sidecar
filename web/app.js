// SPDX-License-Identifier: GPL-3.0-or-later
/* Tyrian Sidecar — event timers + missing mastery points.
   Runs inside the native wrapper (macos/main.swift or linux/tyrian-sidecar.py); also works in a normal
   browser for testing (settings then fall back to localStorage). */
'use strict';

// ---------------------------------------------------------------- native bridge
const BOOT = window.GW2C_BOOT || {};
const hasNative = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.gw2c);
function native(cmd, extra) {
  if (hasNative) window.webkit.messageHandlers.gw2c.postMessage(Object.assign({ cmd }, extra || {}));
}
// Ask the native shell for something and wait for the answer (fetch, readCache).
function nativeAsk(msg) {
  const h = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.gw2ask;
  if (h) return h.postMessage(msg);                       // macOS: reply-capable handler
  if (window.GW2C_ASK) return window.GW2C_ASK(msg);       // Linux: id-matched reply
  return Promise.reject(new Error('no native shell'));
}
// Big caches stay on disk until a tab needs them (nothing heavy is loaded at startup).
const CACHE = {};
async function loadCache(name, lsKey) {
  if (name in CACHE) return CACHE[name];
  let v = null;
  try {
    if (hasNative) { const t = await nativeAsk({ cmd: 'readCache', name }); v = t ? JSON.parse(t) : null; }
    else v = JSON.parse(localStorage.getItem(lsKey) || 'null');
  } catch { v = null; }
  return (CACHE[name] = v);
}
function saveCache(name, lsKey, value) {
  CACHE[name] = value;
  const s = JSON.stringify(value);
  if (hasNative) native('saveCache', { name, data: s });
  else try { localStorage.setItem(lsKey, s); } catch { /* too big for localStorage: fine for testing */ }
}
const store = {
  settings: BOOT.settings || (() => { try { return JSON.parse(localStorage.getItem('gw2c.settings') || '{}'); } catch { return {}; } })(),
  save() {
    if (hasNative) native('saveSettings', { data: JSON.stringify(this.settings) });
    else try { localStorage.setItem('gw2c.settings', JSON.stringify(this.settings)); } catch {}
  },
};
const S = store.settings;
// Keep the last few script errors in errors.json (next to settings) so problems inside the app
// window can be diagnosed without a debugger.
const ERRS = [];
function logError(msg) {
  ERRS.push({ at: new Date().toISOString(), msg: String(msg).slice(0, 500) });
  ERRS.splice(0, ERRS.length - 20);
  if (hasNative) native('saveCache', { name: 'errors', data: JSON.stringify(ERRS) });
}
window.addEventListener('error', (e) => logError(`${e.message} @ ${(e.filename || '').split('/').pop()}:${e.lineno}`));
window.addEventListener('unhandledrejection', (e) => logError('unhandled: ' + ((e.reason && (e.reason.stack || e.reason.message)) || e.reason)));
let lastRender = 0, lastAlertCheck = 0;   // timer tick bookkeeping (see tick())
S.starred = S.starred || {};          // "eventKey/segKey" -> true
S.hiddenMetas = S.hiddenMetas || null; // array of event keys hidden in the timer list
S.alertLead = S.alertLead || 5;
S.alertMode = S.alertMode || 'on';    // 'on' | 'off' | 'mute' (until S.alertMuteUntil)
S.alerted = S.alerted || {};          // "event@start" -> start ms: already notified, survives restarts
// multi-select filters (older versions kept a single choice)
S.expSel = S.expSel || (S.expOnly ? [S.expOnly] : []); delete S.expOnly;
S.typeSel = S.typeSel || (S.typeOnly ? [S.typeOnly] : []); delete S.typeOnly;
const toggleIn = (arr, v) => (arr.includes(v) ? arr.filter((x) => x !== v) : arr.concat(v));
document.addEventListener('click', (e) => {
  if (e.target.matches('[data-exp-clear]')) { S.expSel = []; store.save(); renderLegend(); renderTimers(); }
  if (e.target.matches('[data-type-clear]')) { S.typeSel = []; store.save(); renderLegend(); renderTimers(); }
});

function openURL(url) { hasNative ? native('open', { url }) : window.open(url, '_blank'); }
function copyText(t) {
  if (hasNative) native('copy', { text: t });
  else navigator.clipboard && navigator.clipboard.writeText(t);
  toast('Copied ' + t + ' — paste it in game chat');
}
function notify(title, body) {
  if (hasNative) native('notify', { title, body });
  else if (window.Notification) {
    Notification.permission === 'granted' ? new Notification(title, { body }) : Notification.requestPermission();
  }
}
let toastTimer;
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg; el.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.add('hidden'), 2200);
}
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const wikiURL = (page) => 'https://wiki.guildwars2.com/index.php?title=Special:Search&go=Go&search=' + encodeURIComponent(page);

document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-open]');
  if (a) { e.preventDefault(); openURL(a.dataset.open); }
});

// ---------------------------------------------------------------- tabs / header
document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === b));
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === b.dataset.tab));
  S.tab = b.dataset.tab; store.save();
  if (b.dataset.tab === 'mastery') masteryAutoLoad();
  if (b.dataset.tab === 'timers') renderTimers();
  if (b.dataset.tab === 'tp' && window.tpOpen) window.tpOpen();
}));

const onTop = $('#ontop');
onTop.checked = !!S.onTop;
onTop.addEventListener('change', () => { S.onTop = onTop.checked; store.save(); native('setOnTop', { on: onTop.checked }); });

const pad = (n) => String(n).padStart(2, '0');
function fmtLocal(ms) { const d = new Date(ms); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
function fmtWhen(ms) {
  const d = new Date(ms), today = new Date();
  return d.toDateString() === today.toDateString() ? fmtLocal(ms)
    : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ' ' + fmtLocal(ms);
}
function fmtCountdown(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}h ${pad(m)}m` : `${m}:${pad(sec)}`;
}

// ================================================================= TIMERS
const HIDE_BY_DEFAULT = (k) => /-dn$/.test(k) || /^core-at/.test(k) || /^festival-/.test(k) || k === 't';
let EVENTS = {};   // key -> event definition (wiki data.json format)
let dataVersion = '';

function setEventData(data, source) {
  if (!data || !data.events) return;
  EVENTS = {};
  for (const [k, v] of Object.entries(data.events)) if (k !== 't') EVENTS[k] = v;
  dataVersion = (data.config && data.config.version) || '';
  $('#ev-src').textContent = (dataVersion ? dataVersion + ', ' : '') + (source || 'bundled');
  if (!S.hiddenMetas) S.hiddenMetas = Object.keys(EVENTS).filter(HIDE_BY_DEFAULT);
  buildFilter(); renderLegend(); renderTimers();
}
window.GW2C_onEventData = (data, source) => setEventData(data, source);

// Expand one day (UTC midnight -> midnight) of an event's sequence: partial once, then pattern repeated.
const dayCache = {};
function expandDay(key) {
  if (dayCache[key]) return dayCache[key];
  const seq = EVENTS[key].sequences, out = [];
  let t = 0;
  const push = (p) => { if (t < 1440) out.push({ r: String(p.r), s: t, e: Math.min(1440, t + p.d) }); t += p.d; };
  (seq.partial || []).forEach(push);
  const patLen = (seq.pattern || []).reduce((a, p) => a + p.d, 0);
  while (patLen > 0 && t < 1440) seq.pattern.forEach(push);
  return (dayCache[key] = out);
}

// All named segments overlapping [from, to] (ms), across yesterday/today/tomorrow.
function occurrences(from, to) {
  const res = [], midnight = Date.UTC(new Date(from).getUTCFullYear(), new Date(from).getUTCMonth(), new Date(from).getUTCDate());
  for (const key of Object.keys(EVENTS)) {
    if (S.hiddenMetas.includes(key)) continue;
    const ev = EVENTS[key];
    for (const dayOff of [-1, 0, 1]) {
      const base = midnight + dayOff * 864e5;
      for (const seg of expandDay(key)) {
        const s = base + seg.s * 6e4, e = base + seg.e * 6e4;
        if (e <= from || s >= to) continue;
        const def = ev.segments[seg.r];
        if (!def || !def.name) continue;
        const chat = def.chatlink || Object.values(ev.segments).map((x) => x.chatlink).find(Boolean) || '';
        res.push({ key, seg: seg.r, s, e, types: typesOf(key, def.name), name: def.name, wpChat: chat, wpBorrowed: !def.chatlink && !!chat, map: ev.name, cat: ev.category, link: def.link || ev.link, chat: def.chatlink });
      }
    }
  }
  // merge adjacent identical segments (e.g. a boss split over two pattern steps)
  res.sort((a, b) => a.s - b.s);
  const merged = [];
  for (const o of res) {
    const m = merged.find((x) => x.key === o.key && x.seg === o.seg && x.e === o.s);
    if (m) m.e = o.e; else merged.push(o);
  }
  return merged;
}

function buildFilter() {
  const box = $('#ev-filter'); box.innerHTML = '';
  let cat = null;
  for (const [k, v] of Object.entries(EVENTS)) {
    if (v.category !== cat) { cat = v.category; box.insertAdjacentHTML('beforeend', `<div class="cat">${esc(cat)}</div>`); }
    box.insertAdjacentHTML('beforeend',
      `<label><input type="checkbox" data-k="${esc(k)}" ${S.hiddenMetas.includes(k) ? '' : 'checked'}> ${esc(v.name)}</label>`);
  }
  box.querySelectorAll('input').forEach((i) => i.addEventListener('change', () => {
    const k = i.dataset.k;
    S.hiddenMetas = S.hiddenMetas.filter((x) => x !== k);
    if (!i.checked) S.hiddenMetas.push(k);
    store.save(); renderLegend(); renderTimers();
  }));
}
$('#ev-filter-btn').addEventListener('click', () => $('#ev-filter').classList.toggle('hidden'));
// Remember a filter control's value across restarts.
function remember(sel, key, evName) {
  const el = $(sel);
  if (S[key] != null) el.value = S[key];
  el.addEventListener(evName || 'input', () => { S[key] = el.value; store.save(); });
}
remember('#ev-search', 'evSearch');
$('#ev-search').addEventListener('input', renderTimers);
$('#ev-starred-only').checked = !!S.starredOnly;
$('#ev-starred-only').addEventListener('change', (e) => { S.starredOnly = e.target.checked; store.save(); renderTimers(); });
$('#alert-lead').value = String(S.alertLead);
$('#alert-lead').addEventListener('change', (e) => { S.alertLead = e.target.value === 'g' ? 'g' : +e.target.value; store.save(); renderTimers(); });
$('#test-alert').addEventListener('click', () => notify('GW2: Test alert', 'Alerts are working.'));
// Notifications: on, muted for a while, or off.
const alertsMuted = () => S.alertMode === 'off' || (S.alertMode === 'mute' && Date.now() < (S.alertMuteUntil || 0));
function paintAlertMode() {
  if (S.alertMode === 'mute' && Date.now() >= (S.alertMuteUntil || 0)) { S.alertMode = 'on'; store.save(); }
  const sel = $('#alert-mode');
  sel.value = S.alertMode === 'mute' ? '' : S.alertMode;
  if (S.alertMode === 'mute' && !sel.value) {
    // show the remaining mute as its own option so the select reads correctly
    let o = sel.querySelector('option[data-muted]');
    if (!o) { o = document.createElement('option'); o.dataset.muted = '1'; o.value = ''; sel.prepend(o); }
    o.textContent = `🔕 Muted until ${fmtLocal(S.alertMuteUntil)}`; sel.value = '';
  } else sel.querySelector('option[data-muted]')?.remove();
  document.querySelector('.alert-lead-wrap').classList.toggle('dim', alertsMuted());
}
$('#alert-mode').addEventListener('change', (e) => {
  const v = e.target.value;
  if (v === 'on' || v === 'off') S.alertMode = v;
  else if (v) { S.alertMode = 'mute'; S.alertMuteUntil = Date.now() + +v * 6e4; }
  store.save(); paintAlertMode();
});
paintAlertMode();

// one colour per expansion / release (wiki category names), in release order
const EXPANSIONS = [
  ['Core Tyria', 'Core', '#b9b4a6'], ['Living World Season 2', 'LW2', '#d6a25a'],
  ['Heart of Thorns', 'HoT', '#4fae4a'], ['Living World Season 3', 'LW3', '#a6d13c'],
  ['Path of Fire', 'PoF', '#d1603a'], ['Living World Season 4', 'LW4', '#e58aa3'],
  ['The Icebrood Saga', 'Icebrood', '#9fd3f2'], ['End of Dragons', 'EoD', '#2fc29a'],
  ['Secrets of the Obscure', 'SotO', '#f0cf45'], ['Janthir Wilds', 'Janthir', '#b07ad6'],
  ['Visions of Eternity', 'VoE', '#4a86e8'], ['Special Events', 'Festivals', '#e05555'],
  ['Public Instances', 'Instances', '#8f8d86'],
];
const EXP = Object.fromEntries(EXPANSIONS.map(([c, s, col]) => [c, { short: s, col }]));
const expOf = (cat) => EXP[cat] || { short: cat || 'Other', col: '#8f8d86' };
// what kind of thing a timer is: by event group, with a few named bosses inside map metas
const TYPES = [
  ['boss', '🐲', 'Bosses', 'World bosses and big named bosses'],
  ['meta', '⚔️', 'Map metas', 'Map-wide meta events in expansion / Living World maps'],
  ['world', '✦', 'World events', 'Ley-line anomalies, invasions, fractal incursions'],
  ['instance', '🌀', 'Instances', 'Public instances: Convergences, Eye of the North strikes'],
  ['pvp', '🏆', 'PvP', 'Automated PvP tournaments'],
  ['festival', '🎉', 'Festivals', 'Festival activities (only during the festival)'],
  ['cycle', '☀️', 'Day/night', 'Day and night cycle'],
];
const TYPE = Object.fromEntries(TYPES.map(([k, sym, label, tip]) => [k, { sym, label, tip }]));
const BOSS_SEGMENTS = /Chak Gerent|Night Bosses|Death-Branded Shatterer|Jade Maw|Icebrood Champions|Octovine/;
// A timer can be several types: Octovine is a boss AND the reason people join the Auric Basin meta.
function typesOf(key, segName) {
  if (/-dn$/.test(key)) return ['cycle'];
  if (/^core-(wb|hwb)$/.test(key)) return ['boss'];
  if (/^core-at/.test(key)) return ['pvp'];
  if (/^festival-/.test(key)) return ['festival'];
  if (/^public-/.test(key)) return ['instance'];
  if (/^core-/.test(key)) return ['world'];
  return BOSS_SEGMENTS.test(segName || '') ? ['boss', 'meta'] : ['meta'];
}
function renderTypeLegend() {
  const present = new Set();
  for (const [key, ev] of Object.entries(EVENTS)) {
    if (S.hiddenMetas.includes(key)) continue;
    for (const sg of Object.values(ev.segments || {})) if (sg.name) typesOf(key, sg.name).forEach((t) => present.add(t));
  }
  S.typeSel = (S.typeSel || []).filter((t) => present.has(t));
  $('#ev-types').innerHTML = TYPES.filter(([k]) => present.has(k)).map(([k, sym, label, tip]) =>
    `<button class="tchip ${S.typeSel.includes(k) ? 'on' : ''} ${S.typeSel.length && !S.typeSel.includes(k) ? 'off' : ''}" data-type="${k}" title="${esc(tip)} — click to add/remove; none selected shows all">${sym} ${esc(label)}</button>`).join('')
    + (S.typeSel.length ? ' <button class="link small" data-type-clear>show all</button>' : '');
}
$('#ev-types').addEventListener('click', (e) => {
  const b = e.target.closest('[data-type]'); if (!b) return;
  S.typeSel = toggleIn(S.typeSel, b.dataset.type); store.save(); renderTypeLegend(); renderTimers();
});

function renderLegend() {
  renderTypeLegend();
  const cats = new Set(Object.values(EVENTS).map((e) => e.category));
  $('#ev-legend').innerHTML = EXPANSIONS.filter(([c]) => cats.has(c)).map(([c, s, col]) =>
    `<button class="xchip ${S.expSel.includes(c) ? 'on' : ''} ${S.expSel.length && !S.expSel.includes(c) ? 'off' : ''}" style="--x:${col}" data-exp="${esc(c)}" title="${esc(c)} — click to add/remove; none selected shows all">${esc(s)}</button>`).join('')
    + (S.expSel.length ? ' <button class="link small" data-exp-clear>show all</button>' : '');
}
$('#ev-legend').addEventListener('click', (e) => {
  const b = e.target.closest('[data-exp]'); if (!b) return;
  S.expSel = toggleIn(S.expSel, b.dataset.exp); store.save(); renderLegend(); renderTimers();
});

// When to start looking for a group: big community bosses and metas fill their maps/squads early.
// (Typical community practice — the in-game LFG isn't available to apps, so this is a rule of thumb.)
const GROUP_LEAD = [
  [/Tequatl|Triple Trouble/, 15],
  [/Octovine|Chak Gerent|Night Bosses|Blighting Towers|Dragon's Stand|Death-Branded Shatterer|Jade Maw|Battle for the Jade Sea|Dragonstorm|Mount Balrior|Outer Nayos|Nexus of Eternity|Twisted Marionette|Battle For Lion's Arch|Tower of Nightmares/, 15],
  [/Karka Queen/, 10],
];
const SQUAD_NAMES = { 'Tequatl the Sunless': 'Teq', 'Triple Trouble': 'TT', 'Battle in Tarir (Octovine)': 'Octo / AB',
  'King of the Jungle (Chak Gerent)': 'Chak / TD', 'Start advancing on the Blighting Towers': 'DS', 'Karka Queen': 'Karka' };
function groupLead(o) {
  const t = o.name + ' ' + o.map;
  for (const [re, m] of GROUP_LEAD) if (re.test(t)) return m;
  if (o.types.includes('pvp') || o.types.includes('cycle')) return 0;
  return o.types.includes('meta') || o.types.includes('instance') ? 10 : 5;
}
const alertLeadMs = (o) => (S.alertLead === 'g' ? groupLead(o) : +S.alertLead) * 6e4;
function lfgHint(o) {
  if (o.types.includes('pvp')) return 'PvP lobby: just queue';
  if (o.types.includes('cycle')) return '';
  const sq = SQUAD_NAMES[o.name];
  return `LFG › Open World${sq ? ` · squads often say “${sq}”` : ''}`;
}

function wpName(chat) {
  if (!WP) return '';
  if (!wpName.idx || wpName.src !== WP) { wpName.idx = Object.fromEntries(WP.map((w) => [w.l, w.n])); wpName.src = WP; }
  return wpName.idx[chat] || '';
}
function liHTML(o, now, isNow) {
  const sk = o.key + '/' + o.seg, starred = !!S.starred[sk], x = expOf(o.cat);
  const soon = !isNow && o.s - now <= alertLeadMs(o);
  const lead = groupLead(o), groupAt = o.s - lead * 6e4;
  const dur = Math.round((o.e - o.s) / 6e4);
  const when = isNow
    ? `<div class="lbl">ends in</div><div class="cd" data-t="${o.e}">${fmtCountdown(o.e - now)}</div>`
    : `<div class="lbl">starts in</div><div class="cd" data-t="${o.s}">${fmtCountdown(o.s - now)}</div>`;
  const grp = isNow || !lead ? ''
    : now >= groupAt ? ` · <span class="grp now" title="Squads usually form about ${lead} min before">👥 group now</span>`
    : ` · <span class="grp" title="Squads usually form about ${lead} min before">👥 group by ${fmtLocal(groupAt)}</span>`;
  const lfg = lfgHint(o);
  const wpn = o.wpChat ? (wpName(o.wpChat) || 'Waypoint') : '';
  const wp = o.wpChat ? `<button class="wpbtn" data-chat="${esc(o.wpChat)}" title="Copy ${esc(o.wpChat)} — paste in game chat and click it${o.wpBorrowed ? ' (waypoint for this map\'s meta)' : ''}">📍 ${esc(wpn)} ⧉</button>` : '';
  const times = `<div class="times">🕑 ${isNow ? `started ${fmtLocal(o.s)}` : `starts ${fmtLocal(o.s)}`} · ends ${fmtLocal(o.e)} <span class="muted">(${dur} min)</span>${grp}</div>`
    + (wp || (lfg && !isNow) ? `<div class="lfg">${wp}${wp && lfg && !isNow ? ' · ' : ''}${lfg && !isNow ? `<span title="Apps can't see the in-game LFG list, so check it in game">${esc(lfg)}</span>` : ''}</div>` : '');
  return `<li class="${isNow ? 'now' : ''} ${soon ? 'soon' : ''} ${starred ? 'starred' : ''}" style="--x:${x.col}">
    <button class="star ${starred ? 'on' : ''}" data-star="${esc(sk)}" title="Star: get an alert before it starts">${starred ? '★' : '☆'}</button>
    <div class="ev-main"><div class="name"><span class="tsym" title="${esc(o.types.map((t) => TYPE[t].label).join(' + '))}">${o.types.map((t) => TYPE[t].sym).join('')}</span><a href="#" data-open="${esc(wikiURL(o.link || o.name))}">${esc(o.name)}</a></div>
      <div class="map"><span class="xtag" title="${esc(o.cat)}">${esc(x.short)}</span>${esc(o.map)}</div>${times}</div>
    <div class="when">${when}</div>
  </li>`;
}

function renderTimers() {
  if (!Object.keys(EVENTS).length) return;
  const now = Date.now(), q = $('#ev-search').value.trim().toLowerCase();
  const keep = (o) => (!q || (o.name + ' ' + o.map).toLowerCase().includes(q)) && (!S.starredOnly || S.starred[o.key + '/' + o.seg]) && (!S.expSel.length || S.expSel.includes(o.cat)) && (!S.typeSel.length || o.types.some((t) => S.typeSel.includes(t)));
  const all = occurrences(now, now + 3 * 36e5).filter(keep);
  const cur = all.filter((o) => o.s <= now).sort((a, b) => a.e - b.e), next = all.filter((o) => o.s > now);
  lastRender = now;
  $('#ev-now').innerHTML = cur.map((o) => liHTML(o, now, true)).join('') || '<li class="empty">Nothing matching right now.</li>';
  $('#ev-next').innerHTML = next.map((o) => liHTML(o, now, false)).join('') || '<li class="empty">Nothing matching in the next 3 hours.</li>';
}
document.addEventListener('click', (e) => {
  const st = e.target.closest('[data-star]');
  if (st) { const k = st.dataset.star; S.starred[k] ? delete S.starred[k] : (S.starred[k] = true); store.save(); renderTimers(); }
  const cp = e.target.closest('[data-chat]');
  if (cp) copyText(cp.dataset.chat);
});

// alerts for starred events
function checkAlerts() {
  const now = Date.now();
  if (Object.values(S.alerted).some((t) => t < now - 36e5)) {          // forget alerts over an hour old
    for (const [k, t] of Object.entries(S.alerted)) if (t < now - 36e5) delete S.alerted[k];
  }
  const due = [];
  for (const o of occurrences(now, now + 20 * 6e4)) {
    const sk = o.key + '/' + o.seg, id = sk + '@' + o.s, lead = alertLeadMs(o);
    if (!S.starred[sk] || S.alerted[id] || !lead) continue;
    if (o.s > now && o.s - now <= lead) { S.alerted[id] = o.s; due.push(o); }
  }
  if (!due.length) return;
  store.save();
  if (alertsMuted()) return;                       // marked as handled, so unmuting doesn't replay them
  const mins = (o) => Math.max(1, Math.round((o.s - now) / 6e4));
  if (due.length === 1) {
    const o = due[0];
    const head = S.alertLead === 'g' ? `Group up: ${o.name}` : `${o.name} in ${mins(o)} min`;
    notify(head, `${o.map} — starts ${fmtLocal(o.s)} (in ${mins(o)} min), ends ${fmtLocal(o.e)}${o.chat ? ' · waypoint ' + o.chat : ''}`);
  } else {                                          // several at once: one notification, not a burst
    notify(`${due.length} ★ events starting soon`, due.map((o) => `${o.name} in ${mins(o)} min`).join(' · '));
  }
}

// Once a second, but only as much work as needed: alerts are checked every 15 s; the list is
// rebuilt when the minute changes (events start and end on the minute); in between only the
// countdown text changes. Nothing is drawn while the window is hidden or another tab is open.
function tick() {
  const now = Date.now();
  if (S.alertMode === 'mute' && now >= (S.alertMuteUntil || 0)) paintAlertMode();   // mute ran out
  const ready = Object.keys(EVENTS).length > 0;
  if (ready && now - lastAlertCheck >= 15000) { lastAlertCheck = now; checkAlerts(); }
  if (document.hidden) return;
  const d = new Date(now);
  $('#clock').textContent = `${fmtLocal(d)} · UTC ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  if (!ready || !document.querySelector('#timers.active')) return;
  if (Math.floor(now / 6e4) !== Math.floor(lastRender / 6e4)) renderTimers();
  else for (const el of document.querySelectorAll('#timers .cd[data-t]')) el.textContent = fmtCountdown(+el.dataset.t - now);
}
setInterval(tick, 1000);
document.addEventListener('visibilitychange', () => { lastRender = 0; tick(); });   // catch up on return

// ================================================================= MASTERY
const API = 'https://api.guildwars2.com/v2';
const REGIONS = [
  ['Tyria', 'Central Tyria'], ['Maguuma', 'Heart of Thorns'], ['Desert', 'Path of Fire'],
  ['Tundra', 'Icebrood Saga'], ['Jade', 'End of Dragons'], ['Sky', 'Secrets of the Obscure'],
  ['Wild', 'Janthir Wilds'], ['Magic', 'Visions of Eternity'],
];
const regionName = (r) => (REGIONS.find((x) => x[0] === r) || [r, r])[1];
let mDefs = null, mAcct = null, mSel = S.mSel || null;

async function getJSON(url) {
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) {
    let msg = r.status + ' ' + r.statusText;
    try { const j = await r.json(); if (j.text) msg = j.text; } catch {}
    throw new Error(msg);
  }
  return r.json();
}
async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}
function status(msg) { $('#m-status').textContent = msg || ''; }

const DEFS_VERSION = 4;
const WIKI_API = 'https://wiki.guildwars2.com/api.php';

// The wiki blocks cross-site browser requests, so in the app the native side fetches it.
async function wikiJSON(url) {
  if (hasNative) return JSON.parse(await nativeAsk({ cmd: 'fetch', url }));
  if (window.GW2C_TEST_PROXY) return getJSON(window.GW2C_TEST_PROXY + encodeURIComponent(url));
  return getJSON(url);
}

// Strip wikitext down to readable plain text.
function wikiPlain(s) {
  return s
    .replace(/\[\[(?:File|Image):[^\]]*\]\]/gi, '')
    .replace(/\{\{\s*[^{}|]+\|([^{}|]+)[^{}]*\}\}/g, '$1')   // {{waypoint|X}}, {{Point of interest|X}} -> X
    .replace(/\{\{[^{}]*\}\}/g, '')
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]+)\]\]/g, '$1')
    .replace(/\[https?:\S+\s([^\]]+)\]/g, '$1')
    .replace(/'''?|<[^>]+>/g, '')
    .replace(/^[*:#;]+\s*/, '').replace(/\s{2,}/g, ' ').trim();
}

// All waypoints (name, map, continent coords, chat link), fetched once and cached.
// Floor 1 = most of Tyria, Cantha, Janthir, Castora; floor 49 = Crystal Desert (PoF, LW4).
let WP = null, wpLoading = null;
function wpFromCache() {
  const c = BOOT.waypoints || (() => { try { return JSON.parse(localStorage.getItem('gw2c.wp') || 'null'); } catch { return null; } })();
  return c && c.v === 1 && c.list && c.list.length ? c.list.map(([n, m, x, y, l]) => ({ n, m, c: [x, y], l })) : null;
}
async function loadWaypoints(force) {
  if (WP && !force) return WP;
  if (!force) { WP = wpFromCache(); if (WP) return WP; }
  if (wpLoading) return wpLoading;
  wpLoading = (async () => {
    const wps = [], seen = new Set();
    for (const fl of [1, 49]) {
      try {
        const floor = await getJSON(API + '/continents/1/floors/' + fl);
        for (const r of Object.values(floor.regions || {}))
          for (const m of Object.values(r.maps || {}))
            for (const p of Object.values(m.points_of_interest || {}))
              if (p.type === 'waypoint' && p.name && !seen.has(p.chat_link)) {
                seen.add(p.chat_link); wps.push({ n: p.name, m: m.name, c: p.coord, l: p.chat_link });
              }
      } catch (e) { console.warn('waypoints floor ' + fl, e); }
    }
    if (wps.length) {
      const payload = JSON.stringify({ v: 1, ts: Date.now(), list: wps.map((w) => [w.n, w.m, Math.round(w.c[0]), Math.round(w.c[1]), w.l]) });
      BOOT.waypoints = JSON.parse(payload);
      if (hasNative) native('saveCache', { name: 'waypoints', data: payload });
      else try { localStorage.setItem('gw2c.wp', payload); } catch {}
      WP = wps;
    }
    wpLoading = null;
    return wps;
  })();
  return wpLoading;
}

// For every map insight: where it is (wiki: sub-area, coordinates, "Getting there") and the
// waypoint to start from (GW2 API chat link), so you can paste it in chat and go.
async function addInsightLocations(insights) {
  if (!insights.length) return;
  status('Looking up insight locations and waypoints…');
  // 1) all waypoints with chat links + continent coordinates (fresh, so new maps are included)
  let wps = await loadWaypoints(true);

  // 2) wiki pages, 20 titles per request (longer URLs get a 403 from the wiki firewall)
  const pages = {};
  const batches = [];
  for (let i = 0; i < insights.length; i += 20) batches.push(insights.slice(i, i + 20));
  let nDone = 0;
  await pool(batches, 3, async (batch) => {
    try {
      const u = WIKI_API + '?action=query&format=json&formatversion=2&origin=*&redirects=1&prop=revisions&rvprop=content&rvslots=main&titles='
        + encodeURIComponent(batch.map((d) => d.name).join('|'));
      const j = await wikiJSON(u);
      const alias = {};
      for (const x of [...(j.query.normalized || []), ...(j.query.redirects || [])]) alias[x.from] = x.to;
      const byTitle = {};
      for (const p of j.query.pages || []) if (p.revisions) byTitle[p.title] = p.revisions[0].slots.main.content;
      for (const d of batch) {
        let t = d.name; for (let k = 0; k < 3 && alias[t]; k++) t = alias[t];
        if (byTitle[t]) { pages[d.id] = byTitle[t]; d.wiki = t; }
      }
    } catch (e) { console.warn('wiki', e); }
    status(`Looking up insight locations… ${Math.round((++nDone / batches.length) * 100)}%`);
  });

  // 3) parse each page and pick a waypoint
  for (const d of insights) {
    const txt = pages[d.id];
    let wpName = '';
    if (txt) {
      const co = txt.match(/\|\s*coordinates\s*=\s*\[\s*([\d.]+)\s*,\s*([\d.]+)\s*\]/);
      if (co) d.coord = [+co[1], +co[2]];
      const loc = txt.match(/\|\s*location\s*=\s*([^\n|]+)/);
      if (loc) d.area = wikiPlain(loc[1]);
      // "== Location ==" lists region / * map / ** area — the single-* line is the map
      const ls = txt.split(/==\s*Location\s*==/i)[1];
      const mapLine = ls && ls.split(/\n==[^=]/)[0].split('\n').find((l) => /^\*[^*]/.test(l));
      // Keep the name's map when it's a real map name ("Seitung Province"); else take the wiki's
      // ("Desolation" -> "The Desolation", "Tower" -> "The Wizard's Tower", "Champions" -> the DRM).
      if (mapLine && (!wps.some((w) => w.m === d.map) || /Dragon Response Mission/i.test(mapLine))) d.map = wikiPlain(mapLine);
      if (/^Dragon Response Mission/i.test(d.map || '')) { d.drm = true; d.map = d.map.replace(/^Dragon Response Mission:\s*/i, ''); }
      const gt = txt.split(/==\s*Getting there\s*==/i)[1];
      if (gt) {
        const sect = gt.split(/\n==[^=]/)[0];
        const w = sect.match(/\{\{\s*waypoint\s*\|([^}|]+)/i);
        if (w) wpName = w[1].trim();
        d.route = sect.split('\n').map(wikiPlain).filter((l) => l.length > 3)
          .slice(0, 3).map((l) => (l.length > 320 ? l.slice(0, 317) + '…' : l));
      }
    }
    // waypoint: the one the wiki route starts from (closest of that name), else the nearest one on the same map
    const named = wps.filter((w) => w.n.toLowerCase() === wpName.toLowerCase());
    let wp = named.length ? (d.coord ? named.reduce((a, b) => (dist(a.c, d.coord) <= dist(b.c, d.coord) ? a : b)) : named[0]) : null;
    if (!wp && d.coord) {
      // DRM insights: nearest waypoint in the open world where the mission is marked
      const same = d.drm ? wps : wps.filter((w) => w.m === d.map);
      if (same.length) wp = same.reduce((a, b) => (dist(a.c, d.coord) <= dist(b.c, d.coord) ? a : b));
    }
    if (wp) { d.wp = wp.n; d.wpLink = wp.l; if (!named.length) d.wpNearest = true; }
  }
}
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// ---- mastery list (what points exist) ------------------------------------------------
// Built once, then kept. Each app start makes ONE request for the achievement ID list;
// only IDs that weren't there before (a new release) are downloaded and checked.
function cachedDefs() {
  const c = CACHE['mastery-defs'];
  return c && c.v === DEFS_VERSION && c.list && c.list.length ? c : null;
}
function saveDefs(payload) {
  saveCache('mastery-defs', 'gw2c.defs', payload);
}
async function fetchAchievements(ids) {
  const batches = []; for (let i = 0; i < ids.length; i += 200) batches.push(ids.slice(i, i + 200));
  let done = 0;
  const parts = await pool(batches, 6, async (b) => {
    const r = await getJSON(API + '/achievements?ids=' + b.join(','));
    if (batches.length > 3) status(`Downloading achievements… ${Math.round((++done / batches.length) * 100)}%`);
    return r;
  });
  return parts.flat();
}
async function categoryNames() {
  const cats = await getJSON(API + '/achievements/categories?ids=all');
  const catOf = {};
  for (const c of cats) for (const a of c.achievements || []) catOf[typeof a === 'object' ? a.id : a] = c.name;
  return catOf;
}
function toMasteryDefs(achs, catOf) {
  const list = [];
  for (const a of achs) {
    const rw = (a.rewards || []).find((r) => r.type === 'Mastery');
    if (!rw) continue;
    const tiers = a.tiers || [];
    // physical pickups: "Verdant Brink Insight: The Corpse Grove". ("Buried Insight" is a story chapter, not one.)
    const insight = /\bInsight:/.test(a.name);
    // "Champions Insight: Fields of Ruin" = only reachable inside that Dragon Response Mission
    const drm = /^Champions Insight:/.test(a.name);
    list.push({ id: a.id, name: a.name, req: a.requirement || a.description || '', region: rw.region,
      cat: catOf[a.id] || 'Other', max: tiers.length ? tiers[tiers.length - 1].count : 0, insight, drm,
      map: insight ? a.name.split(/\s+Insight\b/)[0] : '' });
  }
  return list;
}
// Full build: first run, or the "Rebuild list" button.
async function buildDefinitions() {
  status('Building the mastery point list (first time only, ~30 s)…');
  const ids = await getJSON(API + '/achievements');
  const list = toMasteryDefs(await fetchAchievements(ids), await categoryNames());
  await addInsightLocations(list.filter((d) => d.insight));
  const payload = { v: DEFS_VERSION, ts: Date.now(), ids, list };
  saveDefs(payload);
  status('');
  return payload;
}
// Returns how many new mastery points were added (0 almost always).
async function checkForNewMastery(c) {
  const ids = await getJSON(API + '/achievements');
  if (!c.ids) { c.ids = ids; saveDefs(c); return 0; }   // list from an older version: just remember the IDs
  const known = new Set(c.ids);
  const fresh = ids.filter((i) => !known.has(i));
  if (!fresh.length) return 0;
  const add = toMasteryDefs(await fetchAchievements(fresh), await categoryNames());
  if (add.length) {
    await addInsightLocations(add.filter((d) => d.insight));
    const have = new Set(c.list.map((d) => d.id));
    c.list.push(...add.filter((d) => !have.has(d.id)));
  }
  c.ids = ids; c.ts = Date.now();
  saveDefs(c);
  status('');
  return add.length;
}

// ---- your progress (which ones you have) ---------------------------------------------
// Saved, and only re-fetched when you press "Refresh progress" (or enter a new key).
function cachedProgress() {
  const p = CACHE['mastery-progress'];
  return p && p.ach ? p : null;
}
function saveProgress() {
  const ids = new Set(mDefs.map((d) => d.id));
  const ach = {};
  for (const [id, a] of Object.entries(mAcct.ach)) if (ids.has(+id)) ach[id] = { done: !!a.done, current: a.current, max: a.max };
  const slim = { name: mAcct.name, at: mAcct.at, pts: mAcct.pts, ach };
  saveCache('mastery-progress', 'gw2c.progress', slim);
}
async function refreshProgress() {
  status('Checking your account…');
  $('#m-refresh').disabled = true;
  try {
    const q = '?access_token=' + encodeURIComponent(S.apiKey);
    const [acct, ach, pts] = await Promise.all([
      getJSON(API + '/account' + q), getJSON(API + '/account/achievements' + q),
      getJSON(API + '/account/mastery/points' + q).catch(() => null),
    ]);
    mAcct = { name: acct.name, ach: Object.fromEntries(ach.map((a) => [a.id, a])), pts, at: Date.now() };
    saveProgress();
    status('');
    renderMastery();
  } catch (e) {
    status('Could not refresh progress: ' + e.message);
  } finally { $('#m-refresh').disabled = false; }
}

// Open the tab: show the saved list + saved progress straight away.
async function startMastery() {
  if (!S.apiKey) return;
  $('#key-box').classList.add('hidden'); $('#m-content').classList.remove('hidden');
  try {
    await Promise.all([loadCache('mastery-defs', 'gw2c.defs'), loadCache('mastery-progress', 'gw2c.progress')]);
    const c = cachedDefs() || await buildDefinitions();
    mDefs = c.list;
    const p = cachedProgress();
    if (p) { mAcct = p; renderMastery(); } else await refreshProgress();
    checkForNewMastery(c).then((n) => {
      if (n) { mDefs = c.list; renderMastery(); toast(`${n} new mastery point${n > 1 ? 's' : ''} added to the list`); }
    }).catch((e) => console.warn('new-release check', e));
  } catch (e) {
    status('Could not load the mastery list: ' + e.message);
  }
}
let autoLoaded = false;
function masteryAutoLoad() { if (!autoLoaded && S.apiKey) { autoLoaded = true; startMastery(); } }

$('#key-save').addEventListener('click', async () => {
  const k = $('#api-key').value.trim();
  if (!k) return;
  $('#key-msg').textContent = 'Checking key…';
  try {
    const tok = await getJSON(API + '/tokeninfo?access_token=' + encodeURIComponent(k));
    const perms = tok.permissions || [];
    const missing = ['account', 'progression'].filter((p) => !perms.includes(p));
    if (missing.length) throw new Error('This key is missing the permission(s): ' + missing.join(', '));
  } catch (e) { $('#key-msg').textContent = 'Could not use this key: ' + e.message; return; }
  $('#key-msg').textContent = '';
  S.apiKey = k; store.save(); $('#api-key').value = '';
  saveCache('mastery-progress', 'gw2c.progress', null);   // a new key starts with fresh progress
  autoLoaded = true;
  await startMastery();
  if (cachedProgress() && mAcct && Date.now() - mAcct.at > 5000) refreshProgress();   // new key -> fresh progress
});
$('#api-key').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#key-save').click(); });
$('#key-change').addEventListener('click', () => { $('#key-box').classList.remove('hidden'); $('#m-content').classList.add('hidden'); });
$('#m-refresh').addEventListener('click', refreshProgress);
$('#m-rebuild').addEventListener('click', async () => {
  $('#m-rebuild').disabled = true;
  try { mDefs = (await buildDefinitions()).list; renderMastery(); toast('Mastery list rebuilt'); }
  catch (e) { status('Rebuild failed: ' + e.message); }
  finally { $('#m-rebuild').disabled = false; }
});
remember('#m-search', 'mSearch');
remember('#m-kind', 'mKind', 'change');
$('#m-search').addEventListener('input', renderMastery);
$('#m-kind').addEventListener('change', renderMastery);

function isDone(d) { const a = mAcct.ach[d.id]; return !!(a && a.done); }

function renderMastery() {
  if (!mDefs || !mAcct) return;
  $('#m-account').textContent = `${mAcct.name} · progress as of ${fmtWhen(mAcct.at)}`;
  const earnedAPI = {};
  if (mAcct.pts && mAcct.pts.totals) for (const t of mAcct.pts.totals) earnedAPI[t.region] = t;

  // region cards: map insights (explore) and achievements counted separately
  $('#m-regions').innerHTML = REGIONS.map(([r, label]) => {
    const defs = mDefs.filter((d) => d.region === r);
    if (!defs.length) return '';
    const done = defs.filter(isDone).length;
    const left = (k) => defs.filter((d) => kindOf(d) === k && !isDone(d)).length;
    const mi = left('insight'), md = left('drm'), ma = left('ach');
    const t = earnedAPI[r];
    return `<div class="region ${mSel === r ? 'sel' : ''}" data-region="${r}">
      <div class="rn">${esc(label)}</div>
      <div class="rs">${done} / ${defs.length} earned${t ? ` · ${t.spent}/${t.earned} spent` : ''}<br>
        <span class="miss">${mi} to explore</span>${md ? ` · <span class="miss">${md} in DRMs</span>` : ''} · <span class="miss">${ma} achievements</span></div>
      <div class="bar"><i style="width:${(done / defs.length) * 100}%"></i></div></div>`;
  }).join('');
  document.querySelectorAll('.region').forEach((el) => el.addEventListener('click', () => {
    mSel = mSel === el.dataset.region ? null : el.dataset.region; S.mSel = mSel; store.save(); renderMastery();
  }));

  // missing list
  const q = $('#m-search').value.trim().toLowerCase(), kind = $('#m-kind').value;
  const miss = mDefs.filter((d) => !isDone(d)
    && (!mSel || d.region === mSel)
    && (kind === 'all' || kind === kindOf(d))
    && (!q || [d.name, d.req, d.cat, d.map, d.area, d.wp].join(' ').toLowerCase().includes(q)));
  if (!miss.length) { $('#m-list').innerHTML = '<p class="empty">Nothing missing here — nice!</p>'; return; }

  // group: region -> map insights per map -> Dragon Response Mission insights -> achievement categories
  const order = Object.fromEntries(REGIONS.map((r, i) => [r[0], i]));
  const groups = {};
  for (const d of miss) {
    const kd = kindOf(d);
    const k = d.region + '|' + (kd === 'insight' ? '0|' + (d.map || 'Unknown map') : kd === 'drm' ? '1|Dragon Response Missions' : '2|' + d.cat);
    (groups[k] = groups[k] || []).push(d);
  }
  const keys = Object.keys(groups).sort((a, b) => {
    const [ra, ta, na] = a.split('|'), [rb, tb, nb] = b.split('|');
    return (order[ra] - order[rb]) || ta.localeCompare(tb) || na.localeCompare(nb);
  });
  $('#m-list').innerHTML = keys.map((k) => {
    const [r, type, title] = k.split('|'), items = groups[k].sort((a, b) => a.name.localeCompare(b.name));
    const head = type === '0' ? `🧭 Explore: ${title}` : type === '1' ? `🐉 ${title} (only inside the mission)` : title;
    return `<div class="group"><h3>${esc(regionName(r))} — ${esc(head)} <span class="muted">(${items.length})</span></h3>` +
      items.map((d) => d.insight ? insightHTML(d) : achHTML(d)).join('') + '</div>';
  }).join('');
}

// map insight = walk/fly to it in the open world; drm = only reachable inside a Dragon Response Mission
function kindOf(d) { return d.insight ? (d.drm ? 'drm' : 'insight') : 'ach'; }

function insightHTML(d) {
  const spot = d.drm ? 'Dragon Response Mission: ' + d.map : d.name.replace(/^.*?\bInsight:\s*/, '');
  // waypoint button right next to the title: one click copies the chat link -> paste in GW2 chat, click it, teleport
  const wpBtn = d.wp ? `<button class="wpchip" data-chat="${esc(d.wpLink)}" title="Copy ${esc(d.wpLink)} — paste into GW2 chat and click it to open the map there${d.wpNearest ? ' (nearest waypoint, the wiki names none)' : ''}">⧉ ${esc(d.wp)}${d.wpNearest ? '*' : ''}</button>` : '';
  return `<div class="mp insight ${d.drm ? 'drm' : ''}"><div class="top"><span class="nm">${esc(spot)}${d.area ? ` <span class="muted">· ${esc(d.area)}</span>` : ''}</span>${wpBtn}</div>
    ${d.wpNearest ? `<div class="wp muted">* nearest waypoint${d.drm ? ' to the mission area' : ''}; the wiki doesn't name one</div>` : ''}
    ${(d.route || []).length ? `<div class="req">${d.route.map(esc).join('<br>')}</div>` : `<div class="req">${esc(d.req)}</div>`}
    <div class="links"><a href="#" data-open="${esc(wikiURL(d.wiki || d.name))}">Wiki page (screenshot + route)</a></div></div>`;
}

function achHTML(d) {
  const a = mAcct.ach[d.id];
  const prog = a && a.max ? `${a.current || 0} / ${a.max}` : (d.max > 1 ? `0 / ${d.max}` : '');
  return `<div class="mp"><div class="top"><span class="nm">${esc(d.name)}</span>
    <span class="prog">${esc(prog)}</span></div>
    ${d.req ? `<div class="req">${esc(d.req)}</div>` : ''}
    <div class="links"><a href="#" data-open="${esc(wikiURL(d.name))}">Where / how (wiki)</a>
    <a href="#" data-open="${esc('https://gw2efficiency.com/account/achievements?filter.search=' + encodeURIComponent(d.name))}">gw2efficiency</a></div></div>`;
}

// ---------------------------------------------------------------- start
setEventData(BOOT.eventData, BOOT.eventSource);
// waypoint names for the timers (cached; fetched once in the background otherwise)
WP = wpFromCache();
if (!WP) loadWaypoints().then(() => renderTimers()).catch(() => {});
if (!BOOT.eventData && !hasNative) {
  // browser testing: load the bundled copy next to this page
  fetch('wiki-events.json').then((r) => r.json()).then((d) => setEventData(d, 'bundled')).catch(() => {});
}
tick();
if (S.tab === 'mastery') document.querySelector('.tab[data-tab=mastery]').click();
