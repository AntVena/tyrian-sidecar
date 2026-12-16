// SPDX-License-Identifier: GPL-3.0-or-later
/* Tyrian Sidecar — event timers + missing mastery points.
   Runs inside the native shell (app/src-tauri, desktop and Android); also works in a normal browser
   for testing (settings then fall back to localStorage). */
'use strict';

// ---------------------------------------------------------------- native bridge
const BOOT = window.GW2C_BOOT || {};
// The shell (app/src-tauri/src/lib.rs) takes {cmd, …} messages through its `bridge` command, and
// requests with an answer through `ask`.
const TAURI = window.__TAURI__ && window.__TAURI__.core;
const hasNative = !!TAURI;
function native(cmd, extra) {
  if (TAURI) TAURI.invoke('bridge', { msg: Object.assign({ cmd }, extra || {}) }).catch((e) => console.warn('bridge ' + cmd, e));
}
// Ask the native shell for something and wait for the answer (fetch, readCache).
function nativeAsk(msg) {
  if (TAURI) return TAURI.invoke('ask', { req: msg }).catch((e) => { throw new Error(String(e)); });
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
// Coin amount as g/s/c spans (shared by the Trading Post and Crafting tabs).
function coins(c) {
  c = Math.round(c); const neg = c < 0; c = Math.abs(c);
  const g = Math.floor(c / 10000), s = Math.floor((c % 10000) / 100), cu = c % 100;
  const parts = [];
  if (g) parts.push(`<span class="g">${g.toLocaleString()}g</span>`);
  if ((g && (s || cu)) || (!g && s)) parts.push(`<span class="s">${s}s</span>`);
  if (cu || (!g && !s)) parts.push(`<span class="c">${cu}c</span>`);
  return (neg ? '−' : '') + parts.join(' ');
}

document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-open]');
  if (a) { e.preventDefault(); openURL(a.dataset.open); }
});

// ---------------------------------------------------------------- tabs / header
document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === b));
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === b.dataset.tab));
  S.tab = b.dataset.tab; store.save();
  fitHeader();
  if (b.dataset.tab === 'mastery') masteryAutoLoad();
  if (b.dataset.tab === 'timers') renderTimers();
  if (b.dataset.tab === 'tp' && window.tpOpen) window.tpOpen();
  if (b.dataset.tab === 'craft' && window.craftOpen) window.craftOpen();
  if (b.dataset.tab === 'unlocks' && window.unlocksOpen) window.unlocksOpen();
}));

// Phones: no window to keep on top; the layout tightens up (style.css, body.mobile).
const MOBILE = BOOT.platform === 'android' || BOOT.platform === 'ios';
if (MOBILE) document.body.classList.add('mobile');
// Touch screens have no hover, so the tooltips that explain the symbols open by touch instead:
//  - tap something that only explains (a chip, a number, a label): its explanation pops up;
//    tap it again while it's showing to do what it does, if anything (e.g. open the card it's on)
//  - long-press anything with an explanation, buttons too: it pops up and the tap is cancelled
// Any other tap, a scroll, or 8 seconds close it.
const TOUCH = MOBILE || matchMedia('(hover: none)').matches;
const ACTS = 'button, a, input, select, textarea, label, summary, [data-focus], [data-copyname], [data-ccopy], [data-chat], [data-region], .shot';
let tipFor = null, tipTimer = null;
function hideTip() { $('#tip').classList.add('hidden'); tipFor = null; clearTimeout(tipTimer); }
function showTip(el) {
  const t = el.getAttribute('title'); if (!t) return;
  const tip = $('#tip');
  tip.textContent = t; tip.classList.remove('hidden');
  const r = el.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
  const left = Math.max(6, Math.min(innerWidth - w - 6, r.left + r.width / 2 - w / 2));
  const top = r.bottom + 6 + h < innerHeight ? r.bottom + 6 : Math.max(6, r.top - h - 6);
  tip.style.left = left + 'px'; tip.style.top = top + 'px';
  tipFor = el; clearTimeout(tipTimer); tipTimer = setTimeout(hideTip, 8000);
}
if (TOUCH) {
  document.body.classList.add('touch');
  let press = null, pressed = false, start = null;
  // Explain-only: has an explanation and isn't (inside) a control of its own, or sits inside one (a chip on a card).
  const explainOnly = (el) => {
    const t = el && el.closest('[title]'), act = el && el.closest(ACTS);
    return t && t !== tipFor && !(act && (act === t || t.contains(act))) ? t : null;
  };
  window.addEventListener('touchstart', (e) => {
    pressed = false; clearTimeout(press);
    const p = e.touches[0]; start = p ? { x: p.clientX, y: p.clientY } : null;
    const el = e.target.closest && e.target.closest('[title]');
    if (el) press = setTimeout(() => { pressed = true; showTip(el); }, 450);
  }, { passive: true, capture: true });
  window.addEventListener('touchmove', (e) => {
    const p = e.touches[0];
    if (!start || !p || Math.hypot(p.clientX - start.x, p.clientY - start.y) > 10) { clearTimeout(press); start = null; }
  }, { passive: true, capture: true });
  // A short tap is judged where the finger actually was: the browser's tap targeting would otherwise move a
  // tap on a small chip to the nearest link or button, which isn't what was tapped.
  window.addEventListener('touchend', (e) => {
    clearTimeout(press);
    if (pressed || !start) return;
    const t = explainOnly(document.elementFromPoint(start.x, start.y));
    if (t) { e.preventDefault(); showTip(t); }          // no click follows
  }, { passive: false, capture: true });
  window.addEventListener('scroll', () => { if (tipFor) hideTip(); }, { passive: true, capture: true });
  window.addEventListener('contextmenu', (e) => { if (pressed) e.preventDefault(); }, true);
  // Runs before every other click handler (window, capture), so an explanation can take the tap.
  window.addEventListener('click', (e) => {
    if (pressed) { pressed = false; e.preventDefault(); e.stopPropagation(); return; }   // the long-press showed it
    const t = explainOnly(e.target);                                                     // taps without touch events (pens)
    if (t) { e.preventDefault(); e.stopPropagation(); showTip(t); return; }
    if (tipFor) hideTip();                                                              // second tap: let it act
  }, true);
}
// Desktop app: Ctrl+R (⌘R) reloads and fetches the schedule again, Ctrl+Q quits.
if (TAURI && !MOBILE) document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
  const k = e.key.toLowerCase();
  if (k === 'r') { e.preventDefault(); native('reload'); } else if (k === 'q') { e.preventDefault(); native('quit'); }
});
// The header keeps the tab names while they fit; otherwise it steps down to symbols.
function fitHeader() {
  const h = document.querySelector('header');
  for (const level of [0, 1, 2, 3]) {
    if (level) h.dataset.fit = level; else delete h.dataset.fit;
    if (h.scrollWidth <= h.clientWidth + 1) return;
  }
}
new ResizeObserver(fitHeader).observe(document.querySelector('header'));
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
    o.textContent = `Muted until ${fmtLocal(S.alertMuteUntil)}`; sel.value = '';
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
  ['boss', ic('boss'), 'Bosses', 'World bosses and big named bosses'],
  ['meta', ic('meta'), 'Map metas', 'Map-wide meta events in expansion / Living World maps'],
  ['world', ic('world'), 'World events', 'Ley-line anomalies, invasions, fractal incursions'],
  ['instance', ic('instance'), 'Instances', 'Public instances: Convergences, Eye of the North strikes'],
  ['pvp', ic('pvp'), 'PvP', 'Automated PvP tournaments'],
  ['festival', ic('festival'), 'Festivals', 'Festival activities (only during the festival)'],
  ['cycle', ic('cycle'), 'Day/night', 'Day and night cycle'],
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
    `<button class="tchip ${S.typeSel.includes(k) ? 'on' : ''} ${S.typeSel.length && !S.typeSel.includes(k) ? 'off' : ''}" data-type="${k}" title="${esc(tip)} — click to add/remove; none selected shows all">${sym}<span class="tl"> ${esc(label)}</span></button>`).join('')
    + (S.typeSel.length ? ' <button class="link small" data-type-clear title="Show all">✕</button>' : '');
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
    + (S.expSel.length ? ' <button class="link small" data-exp-clear title="Show all">✕</button>' : '');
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
  // the countdown: time left for a running event, time to its start for a coming one (the section says which)
  const when = isNow
    ? `<div class="cd" data-t="${o.e}" title="Ends in">${fmtCountdown(o.e - now)}</div>`
    : `<div class="cd" data-t="${o.s}" title="Starts in">${fmtCountdown(o.s - now)}</div>`;
  const sq = SQUAD_NAMES[o.name];
  const grp = isNow || !lead ? ''
    : `<span class="grp ${now >= groupAt ? 'now' : ''}" title="Squads usually form about ${lead} min before${o.types.includes('pvp') ? '' : ` · LFG › Open World${sq ? `, squads often say “${esc(sq)}”` : ''}`}">${ic('squad')}${now >= groupAt ? '' : ' ' + fmtLocal(groupAt)}${sq ? ' ' + esc(sq) : ''}</span>`;
  const wpn = o.wpChat ? (wpName(o.wpChat) || 'Waypoint') : '';
  const wp = o.wpChat ? `<button class="wpbtn" data-chat="${esc(o.wpChat)}" title="${esc(wpn)}: copy ${esc(o.wpChat)}, paste in game chat and click it${o.wpBorrowed ? ' (waypoint for this map\'s meta)' : ''}">${ic('wp')}⧉</button>` : '';
  const times = `<span class="tm" title="${isNow ? 'Started' : 'Starts'} ${fmtLocal(o.s)}, ends ${fmtLocal(o.e)} (${dur} min)">${fmtLocal(o.s)}–${fmtLocal(o.e)}</span>`;
  return `<li class="${isNow ? 'now' : ''} ${soon ? 'soon' : ''} ${starred ? 'starred' : ''}" style="--x:${x.col}">
    <button class="star ${starred ? 'on' : ''}" data-star="${esc(sk)}" title="Star: get an alert before it starts">${starred ? '★' : '☆'}</button>
    <div class="ev-main"><div class="name"><span class="tsym" title="${esc(o.types.map((t) => TYPE[t].label).join(' + '))}">${o.types.map((t) => TYPE[t].sym).join('')}</span><a href="#" data-open="${esc(wikiURL(o.link || o.name))}">${esc(o.name)}</a></div>
      <div class="map"><span class="xtag" title="${esc(o.cat)}">${esc(x.short)}</span><span class="mn" title="${esc(o.map)}">${esc(o.map)}</span>${times}${grp}${wp}</div></div>
    <div class="when">${when}</div>
  </li>`;
}

// In the app the schedule is worked out by the Rust core (core/src/events.rs, checked against
// occurrences() above by core/tests/js_parity.rs); in a browser by occurrences().
let renderSeq = 0;
function timersFor(from, to) {
  if (!BOOT.core || !TAURI) return Promise.resolve(occurrences(from, to));
  return TAURI.invoke('occurrences', { from, to, hidden: S.hiddenMetas || [] });
}
async function renderTimers() {
  if (!Object.keys(EVENTS).length) return;
  const now = Date.now(), seq = ++renderSeq;
  lastRender = now;
  let found;
  try { found = await timersFor(now, now + 3 * 36e5); } catch (e) { logError('timers: ' + e); found = occurrences(now, now + 3 * 36e5); }
  if (seq !== renderSeq) return;   // a newer render started meanwhile
  const q = $('#ev-search').value.trim().toLowerCase();
  const keep = (o) => (!q || (o.name + ' ' + o.map).toLowerCase().includes(q)) && (!S.starredOnly || S.starred[o.key + '/' + o.seg]) && (!S.expSel.length || S.expSel.includes(o.cat)) && (!S.typeSel.length || o.types.some((t) => S.typeSel.includes(t)));
  const all = found.filter(keep);
  const cur = all.filter((o) => o.s <= now).sort((a, b) => a.e - b.e), next = all.filter((o) => o.s > now);
  $('#ev-now').innerHTML = cur.map((o) => liHTML(o, now, true)).join('') || '<li class="empty" title="Nothing matching right now">∅</li>';
  $('#ev-next').innerHTML = next.map((o) => liHTML(o, now, false)).join('') || '<li class="empty" title="Nothing matching in the next 3 hours">∅</li>';
}
document.addEventListener('click', (e) => {
  const st = e.target.closest('[data-star]');
  if (st) { const k = st.dataset.star; S.starred[k] ? delete S.starred[k] : (S.starred[k] = true); store.save(); renderTimers(); }
  const cp = e.target.closest('[data-chat]');
  if (cp) copyText(cp.dataset.chat);
});

// alerts for starred events, when testing in a browser (the app plans them itself from the saved
// settings, so they also arrive while it's closed: core/src/alerts.rs)
function checkAlerts() {
  if (BOOT.nativeAlerts) return;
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
  const utc = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  if ($('#clock-utc').textContent !== utc) {
    $('#clock-local').textContent = fmtLocal(d); $('#clock-utc').textContent = utc;
    $('#clock').title = `Your time ${fmtLocal(d)} · server time (UTC) ${utc}`;
  }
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

const DEFS_VERSION = 6;   // 5: full insight routes + wiki images · 6: route headings, waypoint IDs resolved
const WIKI_API = 'https://wiki.guildwars2.com/api.php';

// The wiki blocks cross-site browser requests, so in the app the native side fetches it.
// Name search: every word, any order, ignoring case, accents and punctuation ("celest legg" finds Celestial … Leggings).
const foldName = (t) => t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f'’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
function nameWords(q) { const f = foldName(q); return f ? f.split(' ') : null; }
const NAME_FOLD = new Map();
function nameHit(name, w) {
  if (!w) return true;
  let n = NAME_FOLD.get(name); if (n === undefined) { n = ' ' + foldName(name); NAME_FOLD.set(name, n); }
  return w.every((x) => n.includes(' ' + x) || (x.length > 2 && n.includes(x)));
}

async function wikiJSON(url) {
  if (hasNative) return JSON.parse(await nativeAsk({ cmd: 'fetch', url }));
  if (window.GW2C_TEST_PROXY) return getJSON(window.GW2C_TEST_PROXY + encodeURIComponent(url));
  return getJSON(url);
}

// [[File:...]] links can hold nested [[links]] in their caption, so find their ends by counting brackets.
// Returns the text without them, and the files found ([name, caption]).
function takeFiles(s) {
  const files = [];
  let out = '', i = 0;
  const re = /\[\[\s*(?:File|Image)\s*:/gi;
  for (let m; (m = re.exec(s));) {
    let depth = 0, j = m.index;
    for (; j < s.length; j++) {
      if (s.startsWith('[[', j)) { depth++; j++; } else if (s.startsWith(']]', j)) { depth--; j++; if (!depth) break; }
    }
    const parts = s.slice(m.index + m[0].length, j - 1).split('|');
    const cap = parts.slice(1).filter((p) => !/^\s*(thumb|thumbnail|frame|frameless|left|right|center|none|upright.*|\d+(x\d+)?px|link=.*|alt=.*)\s*$/i.test(p)).pop();
    files.push([parts[0].trim(), cap ? wikiPlain(cap) : '']);
    out += s.slice(i, m.index); i = j + 1; re.lastIndex = i;
  }
  return { text: out + s.slice(i), files };
}
// Strip wikitext down to readable plain text.
function wikiPlain(s) {
  return takeFiles(s).text
    .replace(/\{\{\s*waypoint\s*\|\s*(\d+)\s*\}\}/gi, (_, id) => { const w = WP && WP.find((x) => x.id === +id); return w ? w.n : 'the waypoint'; })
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
  return c && c.v === 2 && c.list && c.list.length ? c.list.map(([n, m, x, y, l, id]) => ({ n, m, c: [x, y], l, id })) : null;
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
                seen.add(p.chat_link); wps.push({ n: p.name, m: m.name, c: p.coord, l: p.chat_link, id: p.id });
              }
      } catch (e) { console.warn('waypoints floor ' + fl, e); }
    }
    if (wps.length) {
      const payload = JSON.stringify({ v: 2, ts: Date.now(), list: wps.map((w) => [w.n, w.m, Math.round(w.c[0]), Math.round(w.c[1]), w.l, w.id]) });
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
        if (w) { wpName = w[1].trim(); if (/^\d+$/.test(wpName)) { const x = wps.find((p) => p.id === +wpName); wpName = x ? x.n : ''; } }
        d.route = sectionLines(sect);
      }
      const notes = txt.split(/==\s*Notes\s*==/i)[1];
      d.notes = notes ? sectionLines(notes.split(/\n==[^=]/)[0]) : [];
      d.imgs = pageImages(txt);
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
  await addImageURLs(insights);
}
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// A wiki section as [depth, text] lines: depth = how many bullets it had (0 = plain paragraph).
function sectionLines(sect) {
  return takeFiles(sect.replace(/<gallery[^>]*>[\s\S]*?<\/gallery>/gi, '')).text.split('\n')
    .map((l) => { const h = l.match(/^\s*(={2,6})\s*(.*?)\s*\1\s*$/); return h ? [-h[1].length, wikiPlain(h[2])] : [(l.match(/^[*#]+/) || [''])[0].length, wikiPlain(l)]; })
    .filter(([dep, t]) => (dep < 0 ? t.length > 0 : t.length > 3) && !/^\{\{|^\}\}/.test(t));
}
// The screenshots / map crops on an insight page: [[File:...]] links, <gallery> lines and infobox images.
// Icons are left out. At most 4, map first.
function pageImages(txt) {
  const got = takeFiles(txt).files;
  for (const g of txt.match(/<gallery[^>]*>[\s\S]*?<\/gallery>/gi) || [])
    for (const l of g.split('\n').slice(1, -1)) {
      const [f, ...cap] = l.replace(/^\s*(?:File|Image)\s*:/i, '').split('|');
      if (/\.(jpe?g|png|gif|webp)\s*$/i.test(f)) got.push([f.trim(), wikiPlain(cap.join('|'))]);
    }
  for (const m of txt.matchAll(/\|\s*(?:image|map)\s*=\s*([^\n|}]+\.(?:jpe?g|png|gif|webp))/gi)) got.push([m[1].trim(), '']);
  const seen = new Set(), out = [];
  for (const [f, cap] of got) {
    const k = f.replace(/_/g, ' ').toLowerCase();
    if (seen.has(k) || /icon|\.svg$|mastery point|^\s*$/i.test(f)) continue;
    seen.add(k); out.push({ f: f.replace(/_/g, ' '), cap });
  }
  return out.sort((a, b) => /map/i.test(b.f) - /map/i.test(a.f)).slice(0, 4);
}
// Turn file names into image URLs (a 640px thumbnail where the wiki makes one), 20 files per request.
async function addImageURLs(defs) {
  const files = [...new Set(defs.flatMap((d) => (d.imgs || []).map((i) => i.f)))];
  const url = {};
  const batches = []; for (let i = 0; i < files.length; i += 20) batches.push(files.slice(i, i + 20));
  let n = 0;
  await pool(batches, 3, async (b) => {
    try {
      const j = await wikiJSON(WIKI_API + '?action=query&format=json&formatversion=2&origin=*&prop=imageinfo&iiprop=url&iiurlwidth=640&titles='
        + encodeURIComponent(b.map((f) => 'File:' + f).join('|')));
      const alias = {};
      for (const x of j.query.normalized || []) alias[x.from] = x.to;
      const byTitle = {};
      for (const p of j.query.pages || []) if (p.imageinfo) byTitle[p.title] = p.imageinfo[0];
      for (const f of b) { const ii = byTitle[alias['File:' + f] || 'File:' + f]; if (ii) url[f] = [ii.thumburl || ii.url, ii.url]; }
    } catch (e) { console.warn('wiki images', e); }
    status(`Looking up insight screenshots… ${Math.round((++n / batches.length) * 100)}%`);
  });
  for (const d of defs) if (d.imgs) d.imgs = d.imgs.filter((i) => url[i.f]).map((i) => ({ ...i, u: url[i.f][0], full: url[i.f][1] }));
}
// Images are fetched by the app (the wiki may refuse them inside the window), kept in memory as data URLs.
const IMG = {};
function wikiImage(u) {
  if (!hasNative) return Promise.resolve(u);
  return IMG[u] || (IMG[u] = nativeAsk({ cmd: 'fetchImage', url: u }).catch((e) => { delete IMG[u]; throw e; }));
}
const imgObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    imgObserver.unobserve(e.target);
    const el = e.target;
    wikiImage(el.dataset.wimg).then((src) => { el.src = src; el.classList.add('ok'); })
      .catch(() => { el.closest('.shot').classList.add('failed'); });
  }
}, { rootMargin: '300px' });

// ---- mastery list (what points exist) ------------------------------------------------
// Built once, then kept. Each app start makes ONE request for the achievement ID list;
// only IDs that weren't there before (a new release) are downloaded and checked.
function cachedDefs() {
  const c = CACHE['mastery-defs'];
  return c && c.v >= 4 && c.v <= DEFS_VERSION && c.list && c.list.length ? c : null;
}
// A v4 list is fine to show at once; only its insights need the wiki again (full route + images).
async function upgradeDefs(c) {
  if (c.v === DEFS_VERSION) return false;
  await addInsightLocations(c.list.filter((d) => d.insight));
  c.v = DEFS_VERSION; saveDefs(c); status('');
  return true;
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
    upgradeDefs(c).then((up) => { if (up) { mDefs = c.list; renderMastery(); } }).catch((e) => console.warn('insight upgrade', e));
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
  $('#m-account').innerHTML = `${ic('you')} ${esc(mAcct.name)} · checked ${fmtWhen(mAcct.at)}`;
  $('#m-account').title = `${mAcct.name}: progress as of ${fmtWhen(mAcct.at)}`;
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
    const chip = (n, sym, tip) => (n ? `<span class="chip warn" title="${n} ${tip}">${sym} ${n}</span>` : '');
    return `<div class="region ${mSel === r ? 'sel' : ''}" data-region="${r}" title="${esc(label)}: ${done} of ${defs.length} earned${t ? `, ${t.spent} of ${t.earned} spent` : ''}">
      <div class="rh"><span class="rn">${esc(label)}</span><span class="rs">${done}/${defs.length}</span></div>
      <div class="bar"><i style="width:${(done / defs.length) * 100}%"></i></div>
      <div class="rc">${done === defs.length ? '<span class="chip ok">✓</span>' : chip(mi, ic('mastery'), 'insights to explore') + chip(md, 'DRM', 'insights inside Dragon Response Missions') + chip(ma, ic('ach'), 'achievements')}</div></div>`;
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
  if (!miss.length) { $('#m-list').innerHTML = '<p class="empty" title="Nothing missing here">✓</p>'; return; }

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
    const head = type === '0' ? `${ic('mastery')} ${esc(title)}` : type === '1' ? 'DRM' : `${ic('ach')} ${esc(title)}`;   // HTML: icon + escaped title
    const tip = type === '0' ? `Insights to explore in ${title}` : type === '1' ? 'Dragon Response Missions: only inside the mission' : `Achievements: ${title}`;
    return `<div class="group"><h3 title="${esc(regionName(r))} · ${esc(tip)}">${mSel ? '' : `<span class="muted">${esc(regionName(r))} ·</span> `}${head} <span class="n">${items.length}</span></h3>` +
      items.map((d) => d.insight ? insightHTML(d) : achHTML(d)).join('') + '</div>';
  }).join('');
  document.querySelectorAll('#m-list img[data-wimg]').forEach((el) => imgObserver.observe(el));
}

// map insight = walk/fly to it in the open world; drm = only reachable inside a Dragon Response Mission
function kindOf(d) { return d.insight ? (d.drm ? 'drm' : 'insight') : 'ach'; }

function insightHTML(d) {
  const spot = d.drm ? 'Dragon Response Mission: ' + d.map : d.name.replace(/^.*?\bInsight:\s*/, '');
  // waypoint button right next to the title: one click copies the chat link -> paste in GW2 chat, click it, teleport
  const wpBtn = d.wp ? `<button class="wpchip" data-chat="${esc(d.wpLink)}" title="${esc(d.wp)}: copy ${esc(d.wpLink)}, paste into GW2 chat and click it to open the map there${d.wpNearest ? ` (≈ nearest waypoint${d.drm ? ' to the mission area' : ''}: the wiki names none)` : ''}">${ic('wp')}${d.wpNearest ? '≈' : ''} ${esc(d.wp)} ⧉</button>` : '';
  return `<div class="mp insight ${d.drm ? 'drm' : ''}"><div class="top"><span class="nm">${esc(spot)}${d.area ? ` <span class="muted">· ${esc(d.area)}</span>` : ''}</span>
      <a class="wk" href="#" data-open="${esc(wikiURL(d.wiki || d.name))}" title="Wiki page">${ic('wiki')}</a></div>
    ${wpBtn ? `<div class="wp">${wpBtn}</div>` : ''}
    <div class="ibody">${shotsHTML(d)}<div class="itext">
      ${(d.route || []).length ? routeHTML(d.route) : `<div class="req">${esc(d.req)}</div>`}
      ${(d.notes || []).length ? `<div class="inotes" title="Notes">${ic('notes')}${routeHTML(d.notes)}</div>` : ''}</div></div></div>`;
}
// v4 lists kept routes as plain strings; v5 as [depth, text]
function routeHTML(lines) {
  return '<div class="route">' + lines.map((l) => (typeof l === 'string' ? [0, l] : l))
    .map(([dep, t]) => { const h = String(t).match(/^(={2,6})\s*(.*?)\s*=+$/); if (h) { dep = -h[1].length; t = h[2]; } return [dep, t]; })
    .map(([dep, t]) => (dep < 0 ? `<div class="rh h${Math.min(-dep, 5)}">${esc(t)}</div>` : `<div class="rl d${Math.min(dep, 3)}">${esc(t)}</div>`)).join('') + '</div>';
}
function shotsHTML(d) {
  const imgs = d.imgs || []; if (!imgs.length) return '';
  return `<div class="shots">${imgs.map((i, k) => `<figure class="shot ${k ? 'more' : ''}" data-full="${esc(i.full || i.u)}" data-cap="${esc(i.cap || i.f)}" title="${esc(i.cap || i.f)} — click to enlarge">
    <img alt="${esc(i.cap || i.f)}" data-wimg="${esc(i.u)}"><figcaption>${esc(i.cap || i.f.replace(/\.\w+$/, ''))}</figcaption></figure>`).join('')}</div>`;
}
// click a screenshot: show it big inside the window
document.addEventListener('click', (e) => {
  const f = e.target.closest('.shot'); const box = $('#lightbox');
  if (f && !f.classList.contains('failed')) {
    const img = box.querySelector('img'); img.removeAttribute('src');
    box.querySelector('p').textContent = f.dataset.cap;
    const small = f.querySelector('img').src; if (small) img.src = small;
    wikiImage(f.dataset.full).then((src) => { img.src = src; }).catch(() => {});
    box.classList.remove('hidden');
  } else if (e.target.closest('#lightbox')) box.classList.add('hidden');
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#lightbox').classList.add('hidden'); });

function achHTML(d) {
  const a = mAcct.ach[d.id];
  const prog = a && a.max ? `${a.current || 0} / ${a.max}` : (d.max > 1 ? `0 / ${d.max}` : '');
  return `<div class="mp"><div class="top"><span class="nm">${esc(d.name)}</span>
    <span class="prog">${esc(prog)}</span>
    <a class="wk" href="#" data-open="${esc(wikiURL(d.name))}" title="Where / how (wiki)">${ic('wiki')}</a>
    <a class="wk" href="#" data-open="${esc('https://gw2efficiency.com/account/achievements?filter.search=' + encodeURIComponent(d.name))}" title="gw2efficiency">gw2eff</a></div>
    ${d.req ? `<div class="req">${esc(d.req)}</div>` : ''}</div>`;
}

// ================================================================= UPDATES
// The native shell checks this repository's GitHub releases. A newer one is downloaded,
// checked against its SHA-256 and installed in place (unless auto-install is off); then a
// bar offers a restart. A copy that can't update itself (run from source) only shows a link.
const UPD_EVERY = 12 * 36e5;
S.autoUpdate = S.autoUpdate !== false;
let updBusy = false;
const verParts = (v) => String(v || '').split(/[.-]/).slice(0, 3).map((x) => parseInt(x, 10) || 0);
function newerVersion(a, b) {   // a > b ?
  const x = verParts(a), y = verParts(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}
function updateBar(html) {
  const el = $('#update-bar');
  el.innerHTML = html || ''; el.classList.toggle('hidden', !html);
}
function showUpdate(rel, state, err) {
  const notes = rel.url ? ` <a href="#" data-open="${esc(rel.url)}">What's new</a>` : '';
  const auto = BOOT.updatable ? ` <button class="link small" data-upd="toggle">${S.autoUpdate ? 'Turn off auto-install' : 'Install updates automatically'}</button>` : '';
  if (state === 'installed') updateBar(`${ic('update')} <b>Updated to ${esc(rel.version)}</b>.${notes} <button data-upd="restart">Restart now</button>`);
  else if (state === 'installing') updateBar(`${ic('update')} Installing ${esc(rel.version)}…`);
  else if (!BOOT.updatable) updateBar(`${ic('update')} <b>${esc(rel.version)} is out</b> (you have ${esc(BOOT.version)}).${notes}${rel.url ? ` <a href="#" data-open="${esc(rel.url)}">Download</a>` : ''} <button class="link small" data-upd="later">Later</button>`);
  else updateBar(`${ic('update')} <b>${esc(rel.version)} is out</b> (you have ${esc(BOOT.version)}).${notes} <button data-upd="install">Install</button> <button class="link small" data-upd="later">Later</button>${auto}`
    + (err ? `<div class="small bad">Couldn't install: ${esc(err)}</div>` : ''));
}
let lastRel = null;
async function checkUpdate(manual) {
  if (!hasNative || !BOOT.version || updBusy) return;
  if (!manual && Date.now() - (S.updChecked || 0) < UPD_EVERY) return;
  updBusy = true;
  try {
    const rel = JSON.parse(await nativeAsk({ cmd: 'checkUpdate' }));
    S.updChecked = Date.now(); store.save();
    lastRel = rel;
    if (!rel.version || !newerVersion(rel.version, BOOT.version)) { if (manual) toast(`You have the latest version (${BOOT.version})`); return; }
    if (S.updInstalled === rel.version) { showUpdate(rel, 'installed'); return; }
    if (!manual && S.updSkip === rel.version) return;
    if (BOOT.updatable && S.autoUpdate && rel.asset) { updBusy = false; await installUpdate(rel); return; }
    showUpdate(rel);
  } catch (e) {
    if (manual) toast("Couldn't check for updates: " + e.message);
  } finally { updBusy = false; }
}
async function installUpdate(rel) {
  if (updBusy) return; updBusy = true;
  showUpdate(rel, 'installing');
  try {
    await nativeAsk({ cmd: 'installUpdate', version: rel.version });
    S.updInstalled = rel.version; store.save();
    showUpdate(rel, 'installed');
    notify('Tyrian Sidecar updated', `Version ${rel.version} is installed. Restart the app to use it.`);
  } catch (e) {
    showUpdate(rel, null, e.message || String(e));
  } finally { updBusy = false; }
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-upd]'); if (!b || !lastRel) return;
  const a = b.dataset.upd;
  if (a === 'install') installUpdate(lastRel);
  else if (a === 'restart') native('restart');
  else if (a === 'later') { S.updSkip = lastRel.version; store.save(); updateBar(''); }
  else if (a === 'toggle') { S.autoUpdate = !S.autoUpdate; store.save(); showUpdate(lastRel); }
});
if (BOOT.version) {
  $('#ver').textContent = 'v' + BOOT.version; $('#ver').classList.remove('hidden'); fitHeader();
  $('#ver').addEventListener('click', () => checkUpdate(true));
  if (S.updInstalled && !newerVersion(S.updInstalled, BOOT.version)) { delete S.updInstalled; store.save(); }   // restarted into it
  setTimeout(() => checkUpdate(false), 20000);          // after startup, so it never slows the first paint
  setInterval(() => { if (!document.hidden) checkUpdate(false); }, 60 * 6e4);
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
if (TAURI) native('ready');   // the shell then fetches the live schedule
