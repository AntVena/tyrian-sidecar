// SPDX-License-Identifier: GPL-3.0-or-later
/* Trading Post: seasonal investment ideas + steady (non-seasonal) flips.
   Uses DataWars2 (api.datawars2.ie, CORS-open): one request gives every item's daily averages
   for a date, so we keep ~2 years of WEEKLY snapshots (mid price) for actively traded items and
   compare: "where was this item at this time last year / the year before, and how high did it go
   in the following N weeks?"  Only new weeks are downloaded on later refreshes.
   Steady flips: items whose buy/sell gap paid after fees in most of the last 26 weekly snapshots.
   Favourites: items you picked to flip regularly; shown as flips whatever the steady-flip tests say.
   Order size: from each shown item's hourly history (last 14 days, recent days weighted more):
   units sold into buy orders per hour x how long a top bid usually lasts before it is outbid. */
'use strict';
(() => {
  const DW = 'https://api.datawars2.ie/gw2';
  const WEEKS = 114;          // k weeks back: 104 = two years ago, + 8 weeks before that for the chart
  const TP_VERSION = 2;
  const RECENT = 26;          // weeks of separate buy/sell history kept for steady flips
  const TAX = 0.85;           // 5% listing fee + 10% exchange fee
  S.tpHold = S.tpHold || 8;

  // A fixed weekly grid (every 7th day since the epoch), so cached snapshots stay reusable.
  const DAY = 864e5;
  function weekDates() {
    const todayIdx = Math.floor(Date.now() / DAY) - 1;              // yesterday: a complete day
    const latest = todayIdx - (todayIdx % 7);
    return Array.from({ length: WEEKS }, (_, i) => new Date((latest - 7 * i) * DAY).toISOString().slice(0, 10));
  }

  const FESTIVALS = [   // [name, short name, from MM-DD, to MM-DD] by when prices peaked
    ['Wintersday', 'Winter', '11-28', '01-12'], ['Lunar New Year', 'Lunar', '01-20', '02-25'],
    ['Super Adventure Festival', 'SAB', '03-20', '04-30'], ['Dragon Bash', 'Bash', '06-01', '07-15'],
    ['Four Winds', 'Winds', '07-16', '08-31'], ['Halloween', 'Hallow', '10-01', '11-15'],
  ];
  function festivalOf(md) {
    for (const [n, e, a, b] of FESTIVALS) if (a <= b ? md >= a && md <= b : md >= a || md <= b) return { n, e };
    return null;
  }
  // Days until a festival's price window opens (0 while it's open), for ordering the tabs.
  function festDays([, , a, b]) {
    const now = new Date(), y = now.getFullYear(), md = now.toISOString().slice(5, 10);
    if (a <= b ? md >= a && md <= b : md >= a || md <= b) return 0;
    let start = new Date(`${y}-${a}T00:00:00Z`); if (start < now) start = new Date(`${y + 1}-${a}T00:00:00Z`);
    return Math.ceil((start - now) / DAY);
  }
  const festRange = ([, , a, b]) => [a, b].map((md) => new Date(`2000-${md}T00:00:00Z`)
    .toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' })).join('–');
  const festWhen = (d) => (d === 0 ? 'now' : d <= 13 ? `${d}d` : d <= 62 ? `${Math.round(d / 7)}w` : `${Math.round(d / 30.4)}mo`);
  // The tab a seasonal idea belongs to: its festival, or '-' (rises outside any festival).
  const subOf = (o) => (o.fest ? o.fest.n : '-');   // festival subtab of a seasonal idea

  // ---- data -------------------------------------------------------------------------
  // Two caches, loaded when the tab first opens: the price history (big, rewritten only after
  // a refresh) and order-size estimates (small, saved as they come in).
  let D = null, FILL = {};
  async function loadData() {
    const h = await loadCache('tp-data', 'gw2c.tp');
    D = h && h.v === TP_VERSION ? h : null;
    FILL = await loadCache('tp-fill', 'gw2c.tpfill');
    if (!FILL) { FILL = (D && D.fill) || {}; if (D && D.fill) saveFill(); }   // older caches kept fills inside
    if (D) delete D.fill;
  }
  function saveHistory() { saveCache('tp-data', 'gw2c.tp', D); }
  function saveFill() {
    const old = Date.now() - 4 * FILL_TTL;
    for (const [id, f] of Object.entries(FILL)) if (!f || f.ts < old) delete FILL[id];
    saveCache('tp-fill', 'gw2c.tpfill', FILL);
  }

  async function dwJSON(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error('DataWars2 HTTP ' + r.status);
    return r.json();
  }
  const st = (m) => { $('#tp-status').textContent = m; };

  let busy = false;
  async function refresh(full) {
    if (busy) return; busy = true; $('#tp-refresh').disabled = true;
    try {
      st('Fetching current prices…');
      const live = await dwJSON(DW + '/v1/items/json?fields=id,name,buy_price,sell_price,7d_sell_sold,7d_buy_sold');
      const items = {}, fav = favs(), every = [];
      for (const i of live) {
        if (i.name && (i.buy_price > 0 || i.sell_price > 0)) every.push([i.id, i.name, i.buy_price || 0, i.sell_price || 0, i['7d_sell_sold'] || 0, i['7d_buy_sold'] || 0]);
        if ((((i['7d_sell_sold'] || 0) >= 50 || (i['7d_buy_sold'] || 0) >= 50) && (i.buy_price || 0) >= 20 && (i.sell_price || 0) > 0)
          || (fav[i.id] && i.buy_price > 0 && i.sell_price > 0))   // favourites stay tracked even when they go quiet
          items[i.id] = [i.name, i.buy_price, i.sell_price, i['7d_sell_sold'] || 0, i['7d_buy_sold'] || 0];
      }
      const dates = weekDates();
      const old = !full && D ? D : null;
      const oldCol = {}; if (old) old.dates.forEach((d, i) => { oldCol[d] = i; });
      const ids = Object.keys(items);
      const mid = {}, bb = {}, ss = {};
      for (const id of ids) { mid[id] = new Array(dates.length).fill(0); bb[id] = new Array(RECENT).fill(0); ss[id] = new Array(RECENT).fill(0); }
      // reuse what we have
      if (old) for (const id of ids) {
        const o = old.mid[id]; if (!o) continue;
        dates.forEach((d, j) => {
          if (!(d in oldCol)) return;
          const oj = oldCol[d];
          mid[id][j] = o[oj] || 0;
          if (j < RECENT && oj < RECENT && old.bb[id]) { bb[id][j] = old.bb[id][oj]; ss[id][j] = old.ss[id][oj]; }
        });
      }
      const missing = dates.map((d, j) => [d, j]).filter(([d]) => !old || !(d in oldCol));
      let done = 0;
      await pool(missing, 4, async ([d, j]) => {
        const end = new Date(Date.parse(d) + DAY).toISOString().slice(0, 10);
        const rows = await dwJSON(`${DW}/v2/history/json?start=${d}&end=${end}&fields=itemID,buy_price_avg,sell_price_avg`);
        for (const r of rows) {
          const m = mid[r.itemID]; if (!m) continue;
          const b = r.buy_price_avg || 0, s = r.sell_price_avg || 0;
          if (b && s) {
            m[j] = Math.round((b + s) / 2);
            if (j < RECENT) { bb[r.itemID][j] = Math.round(b); ss[r.itemID][j] = Math.round(s); }
          }
        }
        st(`Downloading price history (first time ~1 min)… ${Math.round((++done / missing.length) * 100)}%`);
      });
      every.sort((x, y) => (y[4] + y[5]) - (x[4] + x[5]));
      D = { v: TP_VERSION, ts: Date.now(), dates, items, mid, bb, ss, all: every };
      memo = {};
      saveHistory();
      st('');
      // favourites added since the last download have no past weeks yet
      const bare = Object.keys(fav).filter((id) => items[id] && !mid[id].some(Boolean));
      if (bare.length) history(bare);
      render();
    } catch (e) {
      st('Could not refresh prices: ' + e.message);
    } finally { busy = false; $('#tp-refresh').disabled = false; }
  }

  // ---- analysis ----------------------------------------------------------------------
  // Analysis only changes when the data or the hold period does, so it's computed once per change
  // (not on every keystroke or click).
  let memo = {};
  function analyse(H) { return memo['s' + H] || (memo['s' + H] = analyseSeason(H, false)); }
  // Selling what you own: the same seasonal projection for any item with two years of history,
  // without the buy-side filters (liquidity, spread, minimum return). Keyed by id.
  function ownedSeason() {
    const k = 'own' + S.tpHold;
    return memo[k] || (memo[k] = Object.fromEntries(analyseSeason(+S.tpHold, true).map((o) => [o.id, o])));
  }
  function analyseSteady() { return memo.steady || (memo.steady = analyseSteadyRaw()); }
  function analyseSeason(H, keepAll) {
    const out = [];
    for (const [id, [name, buy, sell, sold7, bsold7]] of Object.entries(D.items)) {
      if (!keepAll && (buy < 30 || sold7 < 140 || sell / buy > 1.5)) continue;   // liquid, normal spread
      const ser = D.mid[id]; if (!ser) continue;
      const rs = [], peaks = [], when = [], buyW = [], buyR = [], sellW = [], sureR = [], sureLv = [], sureW = [];
      let ok = true;
      for (const base of [52, 104]) {                                // k weeks back -> index k-1
        const at = (k) => ser[k - 1] || 0;
        const start = [base - 1, base, base + 1].map(at).filter(Boolean).sort((a, b) => a - b);
        const win = []; for (let k = base - H; k <= base; k++) if (at(k)) win.push([k, at(k)]);
        if (!start.length || win.length < H * 0.7) { ok = false; break; }
        const s0 = start[Math.floor(start.length / 2)];
        const sorted = win.map((w) => w[1]).sort((a, b) => b - a);
        const pk = sorted.length > 1 ? sorted[1] : sorted[0];        // 2nd-highest week: ignore one-off spikes
        const top = win.reduce((a, b) => (b[1] > a[1] ? b : a));
        rs.push(pk / s0); peaks.push(pk); when.push(D.dates[top[0] - 1]);
        // "safe" price: the level the season held for 4+ weeks (4th-highest week), and when it did
        const sus = sorted[Math.min(3, sorted.length - 1)];
        const held = win.filter((w) => w[1] >= sus).map((w) => base - w[0]);
        sureR.push(sus / s0); sureLv.push(sus); sureW.push([Math.min(...held), Math.max(...held)]);
        // weeks from "now" (same calendar week that year): sell = highest week, buy = cheapest week before it
        const wp = base - top[0];
        let wb = 0, lowest = Infinity;
        for (let w = 0; w <= wp; w++) { const v = at(base - w) || (w === 0 ? s0 : 0); if (v && v < lowest) { lowest = v; wb = w; } }
        sellW.push(wp); buyW.push(wb); buyR.push(Math.min(lowest, s0) / s0);
      }
      if (!ok) continue;
      const r = Math.min(...rs), midNow = (buy + sell) / 2;
      const exp = Math.min(midNow * r, ((peaks[0] + peaks[1]) / 2) * 1.15);
      // a price that sold in BOTH past seasons for weeks: the one to list at for a definite sale
      const sure = Math.min(exp, midNow * Math.min(...sureR), ((sureLv[0] + sureLv[1]) / 2) * 1.15);
      const a0 = Math.max(sureW[0][0], sureW[1][0]), a1 = Math.min(sureW[0][1], sureW[1][1]);
      const sureWin = a0 <= a1 ? [a0, a1] : [Math.min(sureW[0][0], sureW[1][0]), Math.max(sureW[0][1], sureW[1][1])];
      // Wait to buy only if BOTH years got cheaper first (by 3%+); assume the smaller dip.
      const dip = Math.max(...buyR), wait = dip <= 0.97 && Math.min(...buyW) > 0;
      const buyAt = wait ? Math.round(buy * dip) : buy;
      const profitNow = TAX * exp - buy, roiNow = profitNow / buy;
      const profit = TAX * exp - buyAt, roi = profit / buyAt;
      if (!keepAll && (roi < 0.1 || r < 1.15)) continue;
      const buyWin = wait ? [Math.min(...buyW), Math.max(...buyW)] : null;
      const sellWin = [Math.min(...sellW), Math.max(...sellW)];
      // peak date shifted to this season (same week-of-year)
      const nextPeak = (d, yrs) => new Date(Date.parse(d) + yrs * 364 * DAY);
      const p1 = nextPeak(when[0], 1), p2 = nextPeak(when[1], 2);
      const gapDays = Math.abs(p1 - p2) / DAY;
      const md = (d) => d.toISOString().slice(5, 10);
      const fest = festivalOf(md(p1)) || festivalOf(md(p2));
      out.push({ kind: 'season', id: +id, name, buy, sell, sold7, bsold7, exp: Math.round(exp), sure: Math.round(sure), sureWin, profit: Math.round(profit), roi, rs, buyAt, buyWin, sellWin, roiNow, dip,
        p1, p2, regular: gapDays <= 21, fest, ser });
    }
    return out.sort((a, b) => b.roi - a.roi);
  }

  // Steady flips: bid 1c over the top buy order, list 1c under the lowest listing.
  // flipOf works one item out as a flip; `weak` lists the steady-flip tests it fails (none = a steady flip).
  function flipOf(id) {
    const it = D.items[id]; if (!it) return null;
    const [name, buy, sell, sold7, bsold7] = it;
    const b = D.bb[id] || [], s = D.ss[id] || [];
    let n = 0, good = 0; const mids = [];
    for (let j = 0; j < b.length; j++) if (b[j] && s[j]) {
      n++; mids.push((b[j] + s[j]) / 2);
      if ((TAX * s[j] - b[j]) / b[j] >= 0.05) good++;
    }
    mids.sort((x, y) => x - y);
    const drift = n ? (buy + sell) / 2 / mids[n >> 1] : 1;
    const bid = buy + 1, ask = sell - 1, profit = Math.round(TAX * ask - bid), roi = profit / bid;
    const weak = [];
    // each: [colour, chip, tooltip]; a null chip is a failed test the card already shows (the coloured %)
    if (buy < 30) weak.push(['warn', '&lt;30c', 'Under 30c (steady flips need 30c+)']);
    if (sold7 < 140 || bsold7 < 140) weak.push(['bad', `${ic('slow')} ${Math.round(Math.min(sold7, bsold7) / 7).toLocaleString()}/d`, 'Traded per day on the slower side (steady flips need 20+)']);
    if (n < 20) weak.push(['warn', `${n ? n + ' wks' : '– wks'}`, 'Weeks of price history (steady flips need 20+; fills in after a full refresh)']);
    else if (good / n < 0.8) weak.push(['bad', `wks ${good}/${n}`, 'Weeks the gap paid 5%+ after fees (steady flips need 80%)']);
    if (n && (drift < 0.85 || drift > 1.15)) weak.push(['warn', `${drift > 1 ? '↗' : '↘'} ${Math.round(Math.abs(drift - 1) * 100)}%`, 'Price now vs its 6-month middle (steady flips stay within 15%)']);
    if (roi < 0.05) weak.push([profit > 0 ? 'warn' : 'bad', null, 'Under 5% after fees right now']);
    return { kind: 'steady', id: +id, name, buy: bid, sell: ask, profit, roi, good, n, sold7, bsold7, b, s, gap: sell / buy - 1, weak };
  }
  function analyseSteadyRaw() {
    const out = [];
    for (const id of Object.keys(D.items)) { const o = flipOf(id); if (o && !o.weak.length) out.push(o); }
    return out;
  }
  // ---- favourites: { id: name } in S.tpFav ------------------------------------------------
  const favs = () => (S.tpFav && typeof S.tpFav === 'object' ? S.tpFav : (S.tpFav = {}));
  const isFav = (id) => !!favs()[id];
  const favBtn = (o) => `<button class="favbtn ${isFav(o.id) ? 'on' : ''}" data-fav="${o.id}" data-name="${esc(o.name)}" title="${isFav(o.id) ? 'Remove from Favourites' : 'Add to Favourites'}">${isFav(o.id) ? '★' : '☆'}</button>`;
  // Under a favourite's name: chips for the steady-flip tests it fails (✓ if none) and the gap before fees.
  const chip = (cls, txt, tip) => `<span class="chip ${cls}" title="${esc(tip)}">${txt}</span>`;
  const gapChip = (g) => chip('', `Δ${Math.round(g * 100)}%`, 'Gap between buy and sell before the 15% fees');
  function favNote(o) {
    if (!isFav(o.id) || !o.weak) return '';
    const fails = o.weak.filter((w) => w[1]);
    return `<div class="favnote">${fails.length ? fails.map((w) => chip(...w)).join('') : o.weak.length ? '' : chip('ok', '✓', 'Passes the steady-flip tests')}${gapChip(o.gap)}</div>`;
  }
  // the % on a flip card: amber under the 5% steady-flip bar, red at a loss
  const roiCls = (o) => (o.roi < 0 ? 'neg' : o.roi < 0.05 ? 'lo' : '');

  // ---- order size: fills before you're likely outbid -----------------------------------
  const FILL_TTL = 6 * 36e5;
  const fillQueue = []; let fillActive = 0, fillSaveTimer = null;
  function niceCount(x) {
    if (x < 20) return Math.max(1, Math.round(x));
    const step = x < 200 ? 5 : x < 2000 ? 50 : x < 20000 ? 500 : 5000;
    return Math.round(x / step) * step;
  }
  async function fetchFill(id) {
    const start = new Date(Date.now() - 14 * DAY).toISOString().slice(0, 10);
    const h = await dwJSON(`${DW}/v2/history/hourly/json?itemID=${id}&start=${start}&fields=date,buy_price_min,buy_price_max,buy_sold,sell_price_min,sell_price_max,sell_sold`);
    h.sort((a, b) => (a.date < b.date ? -1 : 1));
    if (h.length < 24) return null;
    const last = Date.parse(h[h.length - 1].date);
    let W = 0, sold = 0, moved = 0, sSold = 0, sMoved = 0;
    h.forEach((r, j) => {
      const w = Math.pow(0.5, (last - Date.parse(r.date)) / (3 * DAY));   // weighted: half-life 3 days
      const prev = h[j - 1];
      // buy side: the top bid moved (someone outbid it)
      const up = (r.buy_price_max || 0) > (r.buy_price_min || 0) || (prev && (r.buy_price_max || 0) > (prev.buy_price_max || 0));
      // sell side: the cheapest listing moved (someone undercut it)
      const down = (r.sell_price_max || 0) > (r.sell_price_min || 0) || (prev && (r.sell_price_min || 0) < (prev.sell_price_min || 0));
      W += w; sold += w * (r.buy_sold || 0); moved += w * (up ? 1 : 0);
      sSold += w * (r.sell_sold || 0); sMoved += w * (down ? 1 : 0);
    });
    const life = (f) => (f >= 0.95 ? 0.5 : Math.min(24, 1 / Math.max(f, 1 / 24)));  // f = chance per hour it changes
    const perH = sold / W, topH = life(moved / W);
    const sPerH = sSold / W, lowH = life(sMoved / W);
    const fd = { v: 2, ts: Date.now(), perH, topH, est: Math.max(1, perH * topH), sPerH, lowH, sEst: Math.max(1, sPerH * lowH) };
    if (slow()) fd.days = await fetchDays(id);
    return fd;
  }
  // 120 days of each day's range, oldest first: [lowest top bid, highest top bid, lowest listing, highest listing]
  async function fetchDays(id) {
    const ymd = (t) => new Date(t).toISOString().slice(0, 10);
    const rows = (await dwJSON(`${DW}/v2/history/json?itemID=${id}&start=${ymd(Date.now() - 120 * DAY)}&end=${ymd(Date.now() + DAY)}&fields=date,buy_price_min,buy_price_max,sell_price_min,sell_price_max`)) || [];
    rows.sort((a, b) => (a.date < b.date ? -1 : 1));
    return rows.filter((r) => r.buy_price_min > 0 && r.buy_price_max > 0 && r.sell_price_min > 0 && r.sell_price_max > 0)
      .map((r) => [r.buy_price_min, r.buy_price_max, r.sell_price_min, r.sell_price_max]);
  }
  // How often you check the TP, in checks a day. Below one a day (every 2 days up to once a month)
  // flips are read through a patient lens: see patient().
  const checks = () => +S.tpChecks || 2;
  const slow = () => checks() < 1;
  const span = () => Math.round(1 / Math.min(1, checks()));             // days between checks
  const spanTxt = () => ({ 2: '2d', 7: 'wk', 14: '2wk', 30: 'mo' }[span()] || span() + 'd');
  const fillOk = (f) => f && (f.none || (f.v === 2 && (!slow() || f.days))) && Date.now() - f.ts < FILL_TTL;

  // ---- patient orders: checking every few days up to once a month ----------------------------
  // Being outbid for an hour doesn't matter here: a buy order stays up until your next check and
  // fills whenever the top bid sinks to it; a listing sells whenever the cheapest listing climbs to
  // it. From 120 days of each day's lowest and highest top bid and listing, each measured against
  // that week's usual price (so a price that has drifted doesn't skew it), this picks the bid and
  // listing that make the most per period while each price is still reached at least HITS times
  // between checks (on 75% of days for a 2-day span). On a day the price reaches yours, the share of
  // the day it spends there is guessed from where your price sits in the day's range, and you get a
  // quarter of what trades then (patient bids queue at the same prices), using the slower side's
  // daily volume, never more than a quarter of a day's volume.
  const HITS = 3;
  const PAT = new Map();
  function patient(o, fd) {
    const T = span(), key = `${T}:${fd.ts}:${o.buy}:${o.sell}`, memo = PAT.get(o.id);
    if (memo && memo.key === key) return memo.r;
    const r = patientRaw(o, fd.days || [], T);
    PAT.set(o.id, { key, r });
    return r;
  }
  function patientRaw(o, days, T) {
    const N = days.length; if (N < 30) return null;
    const med = (a) => { const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
    const rows = days.map((d, i) => {
      const wk = days.slice(Math.max(0, i - 6), i + 1);
      const rb = med(wk.map((w) => w[1])), rs = med(wk.map((w) => w[2]));   // the week's usual top bid / cheapest listing
      return { bLo: d[0] / rb, bHi: d[1] / rb, sLo: d[2] / rs, sHi: d[3] / rs, rb, rs };
    });
    const now = rows[N - 1], vol = Math.min(o.sold7, o.bsold7 || o.sold7) / 7, need = Math.min(HITS, T * 0.75);
    // per price ratio: price reached on how many days per period, and how many you'd get per period
    const side = (r, buy) => {
      let hit = 0, share = 0;
      for (const d of rows) {
        const lo = buy ? d.bLo : d.sLo, hi = buy ? d.bHi : d.sHi;
        if (buy ? lo > r : hi < r) continue;
        hit++;
        share += hi > lo ? Math.min(1, Math.max(0.05, buy ? (r - lo) / (hi - lo) : (hi - r) / (hi - lo))) : 1;
      }
      return { hits: (hit / N) * T, qty: Math.min((share / N) * 0.25, 0.25) * vol * T };
    };
    const uniq = (a) => [...new Set(a.map((x) => Math.round(x * 1000) / 1000))];
    const bids = uniq(rows.map((d) => d.bLo)).map((r) => ({ r, P: Math.min(o.buy, Math.floor(r * now.rb)), ...side(r, true) })).filter((c) => c.hits >= need && c.P > 0);
    const asks = uniq(rows.map((d) => d.sHi)).map((r) => ({ r, Q: Math.max(o.sell, Math.ceil(r * now.rs)), ...side(r, false) })).filter((c) => c.hits >= need);
    let best = null;
    for (const b of bids) for (const s of asks) {
      const each = Math.round(TAX * s.Q - b.P), qty = Math.floor(Math.min(b.qty, s.qty));
      if (each <= 0 || qty < 1) continue;
      const profit = qty * each;
      if (!best || profit > best.profit) best = { b, s, each, qty, profit };
    }
    if (!best) return null;
    const { b, s, each, qty, profit } = best;
    return { T, P: b.P, Q: s.Q, each, qty, profit, capital: qty * b.P, roi: each / b.P, hitsB: b.hits, hitsS: s.hits,
      canBuy: Math.floor(b.qty), canSell: Math.floor(s.qty),
      buyDays: Math.max(1, Math.round((qty / b.qty) * T)), sellDays: Math.max(1, Math.round((qty / s.qty) * T)) };
  }
  const rate = (x) => (x >= 10 ? Math.round(x).toLocaleString() : x.toFixed(1));
  const lifeTxt = (hrs) => (hrs < 1 ? 'under an hour' : hrs >= 24 ? 'a day or more' : `~${Math.round(hrs)}h`);
  const lifeShort = (hrs) => (hrs < 1 ? '<1h' : hrs >= 24 ? '24h+' : `${Math.round(hrs)}h`);
  function fillHTML(fd, profit) {
    if (!fd) return '<span class="muted" title="Not enough recent hourly data to size an order">' + ic('buy') + ' ?</span>';
    const n = niceCount(fd.est);
    let html = `<span title="Order size: ~${rate(fd.perH)}/h sell into buy orders and a top bid usually lasts ${lifeTxt(fd.topH)} before it's outbid"><b>${ic('buy')} ~${n.toLocaleString()}</b>`
      + ` <span class="muted">${rate(fd.perH)}/h · ${ic('lasts')} ${lifeShort(fd.topH)}${profit > 0 ? ` · ≈ ${coins(profit * n)}` : ''}</span></span>`;
    // sell side: a data point, not part of the ranking
    const per = niceCount(fd.sEst), relists = Math.max(1, Math.ceil(n / per));
    const effort = relists <= 2 ? 'easy' : relists <= 6 ? 'some' : 'slow';
    html += `<div class="sellside ${effort}" title="~${Math.min(per, n).toLocaleString()} sell per listing before you're undercut (~${rate(fd.sPerH)}/h bought from listings; the cheapest listing usually lasts ${lifeTxt(fd.lowH)}) → ${relists === 1 ? 'one listing clears the order' : `~${relists} listings to sell all ${n.toLocaleString()}`}">`
      + `<b>${ic('sell')} ~${Math.min(per, n).toLocaleString()}</b> <span class="muted">${rate(fd.sPerH)}/h · ${ic('lasts')} ${lifeShort(fd.lowH)} · ${relists}×${ic('sell')}${profit > 0 ? ` · ≈ ${coins(profit * Math.min(per, n))}` : ''}</span></div>`;
    return html;
  }
  function pumpFills() {
    while (fillActive < 3 && fillQueue.length) {
      const el = fillQueue.shift(), id = el.dataset.fill;
      fillActive++;
      fetchFill(id).then((fd) => { FILL[id] = fd || { ts: Date.now(), none: true }; })
        .catch(() => {})
        .finally(() => {
          fillActive--;
          paintFillFor(id);
          clearTimeout(fillSaveTimer); fillSaveTimer = setTimeout(saveFill, 10000);
          pumpFills();
        });
    }
  }
  // The one-line answer at the top of each idea: how many to buy, at what, and what it should make.
  function actHTML(fd, a) {
    if (!fd) return '<span title="Not enough recent data to size the order: buy a small batch">' + ic('buy') + ' <b>?</b> small batch</span>';
    const so = a.id && ideaSeason[a.id];
    if (so) {
      const z = seasonSize(so, fd);
      if (z.qty < 1) return '<span title="It sells too slowly to clear even one batch in the sell window">' + ic('stop') + ' <b>Skip</b></span>';
      return `<span title="Buy up to ${z.qty.toLocaleString()}${a.when ? ' ' + esc(a.when) : ''}, paying at most ${esc(coinsTxt(+a.price))} each; sell${a.sellwhen ? ' ' + esc(a.sellwhen) : ''} at ~${esc(coinsTxt(+a.sell))}. Stops at ${Math.round(sellBuf() * 100)}% of what the sell window absorbs.">${ic('buy')} <b>${z.qty.toLocaleString()}</b>${a.when ? ` ${a.when}` : ''} ≤ ${coins(+a.price)} → ${ic('sell')}${a.sellwhen ? ` ${a.sellwhen}` : ''} ~${coins(+a.sell)} · <b class="pg">+${coins(z.profit)}</b></span>`;
    }
    const n = niceCount(fd.est), per = Math.min(niceCount(fd.sEst), n), listings = Math.max(1, Math.ceil(n / per));
    const profit = +a.profit;
    return `<span title="Buy ${n.toLocaleString()}${a.when ? ' ' + esc(a.when) : ''}, paying at most ${esc(coinsTxt(+a.price))} each; sell at ~${esc(coinsTxt(+a.sell))} in ${listings === 1 ? 'one listing' : `~${listings} listings`}">`
      + `${ic('buy')} <b>${n.toLocaleString()}</b>${a.when ? ` ${a.when}` : ''} ≤ ${coins(+a.price)} → ${ic('sell')}${a.sellwhen ? ` ${a.sellwhen}` : ''} ~${coins(+a.sell)}`
      + `${listings > 1 ? ` · ${listings}×${ic('sell')}` : ''}${profit > 0 ? ` · <b class="pg">+${coins(profit * n)}</b>` : ''}</span>`;
  }
  function paintFillFor(id) {
    const fd = FILL[id];
    if (!fillOk(fd)) return false;
    document.querySelectorAll(`#tp-list .fill[data-fill="${id}"]`).forEach((el) => {
      el.innerHTML = fd.none ? fillHTML(null) : fillHTML(fd, +el.dataset.profit);
      const act = el.closest('.tpi') && el.closest('.tpi').querySelector('.act');
      if (act) act.innerHTML = actHTML(fd.none ? null : fd, act.dataset);
    });
    document.querySelectorAll(`#tp-list [data-scard="${id}"]`).forEach((el) => { el.innerHTML = cardInner(id, fd.none ? null : fd, el.dataset.skind); });
    paintTotals();
    return true;
  }
  const showFill = (el) => paintFillFor(el.dataset.fill);
  const fillObserver = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      fillObserver.unobserve(e.target);
      if (!showFill(e.target)) { if (e.target.classList.contains('fill')) e.target.textContent = 'Order size: estimating…'; fillQueue.push(e.target); }
    }
    pumpFills();
  }, { rootMargin: '200px' });

  // ---- render ------------------------------------------------------------------------
  const coinsTxt = (c) => coins(c).replace(/<[^>]+>/g, '');
  const shortDate = (d) => d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

  // week offset w (0 = the analysis' 'now') -> date this season: snapshot k=52-w was 52 weeks before
  // latest-51 weeks, i.e. this year it falls on latest snapshot + (w+1) weeks.
  const weekDate = (w) => new Date(Date.parse(D.dates[0]) + (w + 1) * 7 * DAY);
  function weekRange([a, b]) {
    if (b === 0) return 'now';
    const f = (d, m) => d.toLocaleDateString(undefined, m ? { day: 'numeric', month: 'short' } : { day: 'numeric' });
    const da = weekDate(Math.max(a, 0)), db = weekDate(b);
    if (a === b) return '~' + f(da, true);
    return '~' + (da.getMonth() === db.getMonth() ? f(da) : f(da, true)) + '–' + f(db, true);
  }

  // The years stacked on one calendar: x = weeks from today, y = price relative to that
  // year's price at today's date (2.0 = "doubled from here"). Dashed: 2 years ago,
  // gold: last year, white: this year up to now.
  const PRE = 8;   // weeks shown before today
  function spark(o, H) {
    const POST = H + 4, at = (k) => (k >= 1 ? o.ser[k - 1] || 0 : 0);
    const baseOf = (y) => {
      if (y === 0) return (o.buy + o.sell) / 2;
      const v = [52 * y - 1, 52 * y, 52 * y + 1].map(at).filter(Boolean).sort((p, q) => p - q);
      return v.length ? v[Math.floor(v.length / 2)] : 0;
    };
    const lines = [2, 1, 0].map((y) => {
      const b = baseOf(y), pts = [];
      if (b) for (let w = -PRE; w <= (y ? POST : 0); w++) {
        const v = y === 0 && w === 0 ? b : at(52 * y - w);
        if (v) pts.push([w, v / b]);
      }
      return { y, pts };
    });
    const all = lines.flatMap((l) => l.pts.map((p) => p[1]));
    if (all.length < 4) return '';
    const W = 320, Hh = 84, L = 28, R = 4, T = 6, B = 14;
    const lo = Math.min(0.9, ...all), hi = Math.max(1.1, ...all);
    const x = (w) => L + ((w + PRE) / (PRE + POST)) * (W - L - R);
    const yy = (r) => T + (1 - (r - lo) / (hi - lo)) * (Hh - T - B);
    const path = (pts) => pts.map(([w, r], i) => (i ? 'L' : 'M') + x(w).toFixed(1) + ' ' + yy(r).toFixed(1)).join('');
    let ticks = '';
    for (let w = -PRE + 1; w <= POST; w++) {
      const d = weekDate(w), prev = weekDate(w - 1);
      if (d.getMonth() !== prev.getMonth()) {
        const xm = x(w - (d.getDate() - 1) / 7);
        ticks += `<line x1="${xm}" x2="${xm}" y1="${T}" y2="${Hh - B}" class="grid"/><text x="${xm + 2}" y="${Hh - 3}" class="lbl">${d.toLocaleDateString(undefined, { month: 'short' })}</text>`;
      }
    }
    const pct = (r) => (r >= 1 ? '+' : '−') + Math.abs(Math.round((r - 1) * 100)) + '%';
    const gl = [hi, 1, lo].map((r) => `<text x="${L - 3}" y="${yy(r) + 3}" class="lbl" text-anchor="end">${r === 1 ? 'now' : pct(r)}</text>`).join('');
    return `<svg class="overlay" viewBox="0 0 ${W} ${Hh}"><title>Same calendar weeks stacked: white = this year, gold = last year, dashed = 2 years ago. Each line is scaled to its own price at today's date.</title>
      ${ticks}<line x1="${L}" x2="${W - R}" y1="${yy(1)}" y2="${yy(1)}" class="one"/>
      ${o.buyWin ? `<rect x="${x(o.buyWin[0] - 0.5)}" y="${T}" width="${x(o.buyWin[1] + 0.5) - x(o.buyWin[0] - 0.5)}" height="${Hh - T - B}" class="bwin"/>` : ''}
      <rect x="${x(o.sellWin[0] - 0.5)}" y="${T}" width="${x(o.sellWin[1] + 0.5) - x(o.sellWin[0] - 0.5)}" height="${Hh - T - B}" class="swin"/>
      <line x1="${x(0)}" x2="${x(0)}" y1="${T}" y2="${Hh - B}" class="nowl"/>${gl}
      ${lines.map((l) => (l.pts.length > 1 ? `<path d="${path(l.pts)}" class="y${l.y}"/>` : '')).join('')}</svg>`;
  }

  // Steady flips: last 26 weeks of buy (green) and sell (gold) prices, oldest -> newest.
  function flipChart(o) {
    const b = o.b.slice().reverse(), s = o.s.slice().reverse(), n = b.length;
    const vals = b.concat(s).filter(Boolean); if (vals.length < 4) return '';
    const W = 320, Hh = 50, L = 4, R = 4, T = 4, B = 4;
    const lo = Math.min(...vals), hi = Math.max(...vals);
    const x = (i) => L + (i / (n - 1)) * (W - L - R), y = (v) => T + (1 - (v - lo) / (hi - lo || 1)) * (Hh - T - B);
    const path = (a) => a.map((v, i) => (v ? `${x(i).toFixed(1)} ${y(v).toFixed(1)}` : null)).filter(Boolean).map((p, i) => (i ? 'L' : 'M') + p).join('');
    return `<svg class="overlay" viewBox="0 0 ${W} ${Hh}"><title>Last 26 weeks: green = buy orders, gold = sell listings. The gap between them is the flip margin.</title>
      <path d="${path(b)}" class="fb"/><path d="${path(s)}" class="y1"/></svg>`;
  }

  // gold: profit each x units that change hands per day (whichever side is slower) = size of the opportunity
  // realistic: what one buy order actually makes = profit each x how many fill before you're outbid.
  const freshFill = (o) => { const f = FILL[o.id]; return fillOk(f) && !f.none ? f : null; };
  const proxyEst = (o) => (Math.min(o.sold7, o.bsold7 || o.sold7) / 7 / 24) * 6;   // until estimated: ~6h of fills
  const perOrder = (o) => {
    const f = freshFill(o);
    if (f && slow() && o.kind === 'steady') { const z = patient(o, f); return z ? z.profit : 0; }
    return o.profit * niceCount(f ? f.est : proxyEst(o));
  };
  const buyNow = (o) => o.kind === 'steady' || !o.buyWin;
  const SORTS = {
    real: (a, b) => (buyNow(b) - buyNow(a)) || perOrder(b) - perOrder(a),
    gold: (a, b) => b.profit * Math.min(b.sold7, b.bsold7 || b.sold7) - a.profit * Math.min(a.sold7, a.bsold7 || a.sold7),
    roi: (a, b) => b.roi - a.roi,
    each: (a, b) => b.profit - a.profit,
  };

  // ---- budget plan ---------------------------------------------------------------------
  // How much of an idea you can realistically do: one top order per TP check while buying,
  // one listing per check while selling, never more than 25% of what the market trades a day.
  // Plan to sell at most this share of what the sell window should absorb at today's sell rate,
  // so a slower season (or other sellers) still leaves room to get out before the price drops.
  // Set in the toolbar ("Plan to sell"); 70% by default.
  const sellBuf = () => (+S.tpSellBuf > 0 && +S.tpSellBuf <= 1 ? +S.tpSellBuf : 0.7);
  // Seasonal sizing has no patient lens yet: checks less often than daily count as once a day there.
  const dayRates = (fd) => {
    const c = Math.max(1, checks());
    return { buyDay: Math.min(niceCount(fd.est) * c, fd.perH * 24 * 0.25), sellDay: Math.min(niceCount(fd.sEst) * c, fd.sPerH * 24 * 0.25) };
  };
  // Seasonal: how many to buy so the whole lot can be bought in the buy window AND sold, with the
  // buffer, while the price holds. Sell period = the weeks the price stayed at or above the safe level.
  function seasonSize(o, fd) {
    const { buyDay, sellDay } = dayRates(fd);
    const buyDays = o.buyWin ? (o.buyWin[1] - o.buyWin[0] + 1) * 7 : Math.min(21, Math.max(3, o.sellWin[0] * 7 - 7));
    const w = o.sureWin || o.sellWin;
    const sellDays = Math.max(7, (w[1] - w[0] + 1) * 7);
    const canBuy = buyDay * buyDays, canSell = sellDay * sellDays, safeSell = canSell * sellBuf();
    const qty = Math.floor(Math.min(canBuy, safeSell));
    return { qty, buyDay, sellDay, buyDays, sellDays, canBuy: Math.floor(canBuy), canSell: Math.floor(canSell), safeSell: Math.floor(safeSell),
      limit: safeSell < canBuy ? 'sell' : 'buy', sellFor: qty / Math.max(sellDay, 1e-9), perDay: qty / buyDays,
      capital: qty * o.buyAt, profit: qty * o.profit, profitSafe: qty * (TAX * o.sure - o.buyAt) };
  }
  function capacity(o) {
    const fd = freshFill(o); if (!fd || o.profit <= 0) return null;
    if (o.kind === 'steady' && slow()) {             // one patient cycle: bid until the next check, then list
      const z = patient(o, fd); if (!z) return null;
      return { qty: z.qty, perDay: z.qty / z.T, buyDays: z.T, capital: z.capital, profit: z.profit, steady: true, patient: z };
    }
    if (o.kind === 'steady') {                       // a week of flipping, ~2 days of stock in flight
      const { buyDay, sellDay } = dayRates(fd);
      const perDay = Math.floor(Math.min(buyDay, sellDay)); if (perDay < 1) return null;
      return { qty: perDay * 7, perDay, buyDays: 7, capital: perDay * 2 * o.buy, profit: perDay * 7 * o.profit, steady: true };
    }
    const z = seasonSize(o, fd); if (z.qty < 1) return null;
    return z;
  }
  // Pick the ideas that make the most gold in total, up to the number of items you want to juggle,
  // until the budget runs out (the last one may be partly funded).
  function makePlan(list) {
    const budget = Math.max(0, +S.tpBudget || 0) * 10000, slots = +S.tpSlots || 10;
    let left = budget, profit = 0, room = 0;
    const cands = list.map((o) => ({ o, cap: capacity(o) })).filter((x) => x.cap)
      .sort((a, b) => b.cap.profit - a.cap.profit);
    const rows = [];
    for (const { o, cap } of cands) {
      if (rows.length >= slots) break;
      room += cap.capital;
      if (left <= 0) continue;
      const frac = Math.min(1, left / cap.capital), qty = Math.floor(cap.qty * frac);
      if (qty < 1) continue;
      const capital = Math.round(cap.capital * frac), pr = Math.round(qty * o.profit);
      left -= capital; profit += pr;
      o.plan = { ...cap, qty, perDay: cap.perDay * frac, capital, profit: pr, partial: frac < 1 };
      rows.push(o);
    }
    return { rows: rows.sort((a, b) => b.plan.profit - a.plan.profit), budget, invested: budget - left, profit, room };
  }
  const sv = (c) => Math.round(c / 100) * 100;   // plan totals: nearest silver
  function planLine(o) {
    const p = o.plan; if (!p) return '';
    const per = p.perDay >= 10 ? Math.round(p.perDay).toLocaleString() : p.perDay.toFixed(1);
    const part = p.partial ? ' <span class="chip warn" title="Budget-limited">½ budget</span>' : '';
    if (p.patient) {
      const z = p.patient;
      return `<div class="planl" title="Your plan: a buy order for ${p.qty.toLocaleString()} at ${esc(coinsTxt(z.P))} left up until your next check (~${z.T} days), then listed at ${esc(coinsTxt(z.Q))}; ~${esc(coinsTxt(sv(p.capital)))} in, profit per ${z.T}-day cycle">${ic('buy')} ${p.qty.toLocaleString()} ≤ ${coins(z.P)} → ${ic('sell')} ${coins(z.Q)} · ${ic('coins')} ${coins(sv(p.capital))} → <b class="pg">+${coins(sv(p.profit))}</b>/${spanTxt()}${part}</div>`;
    }
    return p.steady
      ? `<div class="planl" title="Your plan: flip ~${per} a day for a week (${p.qty.toLocaleString()} total) with ~${esc(coinsTxt(sv(p.capital)))} tied up in stock">${ic('held')} ${per}/d × 7d · ${ic('coins')} ${coins(sv(p.capital))} → <b class="pg">+${coins(sv(p.profit))}</b>/wk${part}</div>`
      : `<div class="planl" title="Your plan: buy ${p.qty.toLocaleString()} over ~${p.buyDays} days (~${per} a day)">${ic('held')} ${p.qty.toLocaleString()} · ${p.buyDays}d · ${ic('coins')} ${bigCoins(sv(p.capital))} → <b class="pg">+${bigCoins(sv(p.profit))}</b>${part}</div>`;
  }

  // Search: every word, any order, ignoring case, accents and punctuation ("celest legg" finds Celestial … Leggings).
  const words = nameWords, hit = nameHit;
  // every live item: the full list when we have it, else the tracked ones (older caches)
  function universe() {
    return D.all || Object.entries(D.items).map(([id, it]) => [+id, ...it]);
  }
  // [id, name, buy, sell, sold7, bought7] for every item on the Trading Post, busiest first
  let allP = null;
  function fetchAll() {
    return allP || (allP = dwJSON(DW + '/v1/items/json?fields=id,name,buy_price,sell_price,7d_sell_sold,7d_buy_sold').then((live) => {
      const every = [];
      for (const i of live) if (i.name && (i.buy_price > 0 || i.sell_price > 0)) every.push([i.id, i.name, i.buy_price || 0, i.sell_price || 0, i['7d_sell_sold'] || 0, i['7d_buy_sold'] || 0]);
      return every.sort((x, y) => (y[4] + y[5]) - (x[4] + x[5]));
    }).catch((e) => { allP = null; throw e; }));
  }
  // shared with Crafting's item suggestions
  window.tpAllItems = async () => {
    if (D && D.all) return D.all;
    if (!D) await loadData();
    if (D && D.all) return D.all;
    const all = await fetchAll();
    if (D && !D.all) { D.all = all; saveHistory(); }
    return all;
  };
  function renderKeep() { const y = window.scrollY; render(); window.scrollTo(0, y); }
  let estimating = false;
  async function estimateThenRender(need) {
    if (estimating) return; estimating = true;
    let done = 0;
    try {
      await pool(need, 6, async (o) => {
        try { FILL[o.id] = (await fetchFill(o.id)) || { ts: Date.now(), none: true }; } catch { FILL[o.id] = { ts: Date.now(), none: true }; }
        st(`Estimating order sizes for ranking… ${++done}/${need.length}`);
        if (done % 10 === 0 && done < need.length) renderKeep();   // let the plan fill in as we go
      });
      saveFill();
    } finally { estimating = false; st(''); render(); }
  }

  function render() {
    if (!D) return;
    const H = +S.tpHold;
    const q = words($('#tp-search').value), regOnly = $('#tp-regular').checked;
    const all = analyse(H);
    const inSeason = new Set(all.map((o) => o.id));
    const allSteady = analyseSteady().filter((o) => !inSeason.has(o.id));
    const favIds = Object.keys(favs()), favList = favIds.map(flipOf).filter(Boolean);
    const tab = tpTab(), sub = tab === 'season' ? tpSub() : 'all';
    const wantSeason = tab === 'season', wantSteady = tab === 'steady';
    $('#tp').classList.toggle('steady-only', !wantSeason);
    const seasonal = !wantSeason ? [] : all.filter((o) => (!regOnly || o.regular) && (sub === 'all' || subOf(o) === sub));
    const steady = !wantSteady ? [] : allSteady;
    const counts = { season: 0, steady: allSteady.length };
    for (const o of all) if (!regOnly || o.regular) { counts[subOf(o)] = (counts[subOf(o)] || 0) + 1; counts.season++; }
    counts.all = counts.season + counts.steady;
    renderTabs(counts);
    const total = seasonal.length + steady.length;
    ideaLimit = {}; for (const o of all.concat(allSteady)) ideaLimit[o.id] = o.kind === 'steady' ? o.buy : o.buyAt;
    for (const o of favList) if (!ideaLimit[o.id]) ideaLimit[o.id] = o.buy;
    ideaSeason = {}; for (const o of all) ideaSeason[o.id] = o;
    ideaSteady = {}; for (const o of allSteady) ideaSteady[o.id] = o;      // every seasonal item, whatever the filters
    for (const o of favList) if (!ideaSteady[o.id]) ideaSteady[o.id] = o;   // a favourite always has a flip card
    const sortBy = $('#tp-sort').value;
    const list = seasonal.concat(steady).filter((o) => hit(o.name, q))
      .sort(SORTS[sortBy] || SORTS.roi);
    $('#tp').classList.toggle('plan-mode', sortBy === 'plan');
    list.forEach((o) => { delete o.plan; });
    let planHead = '';
    if (sortBy === 'plan' && list.length) {
      // order sizes for the best ~100 by return, then spread the budget over them
      const need = list.slice(0, 100).filter((o) => !freshFill(o) && !(FILL[o.id] && FILL[o.id].none && Date.now() - FILL[o.id].ts < FILL_TTL));
      if (need.length) estimateThenRender(need);
      const P = makePlan(list.slice(0, 100));
      // favourites stay on screen even when the plan leaves them out: planned ones first
      // …and so does everything a search finds
      const rest = q ? list.filter((o) => !P.rows.includes(o)) : [];
      list.length = 0; list.push(...P.rows, ...rest);
      const g = (c) => bigCoins(sv(c));
      const pq = P.rows.reduce((t, o) => t + (o.plan.steady ? 0 : o.plan.qty), 0), pi = P.rows.reduce((t, o) => t + (o.plan.steady ? 0 : o.plan.capital), 0);
      const idle = P.budget - P.invested > 10000 && !need.length;
      planHead = `<div class="plansum" title="Plan for ${esc(coinsTxt(sv(P.budget)))}: ${P.rows.length} items, ${esc(coinsTxt(sv(P.invested)))} invested${pq ? ` (seasonal avg ${esc(coinsTxt(Math.round(pi / pq)))}/item)` : ''} → ≈ ${esc(coinsTxt(sv(P.profit)))} expected profit. Seasonal profits arrive when you sell; flip profits are per ${slow() ? `${span()}-day cycle (bid until your next check, then list)` : 'week'}.">`
        + `${ic('budget')} <b>${g(P.budget)}</b> → <b>${P.rows.length}</b> items · ${g(P.invested)} in → <b class="pg">+${g(P.profit)}</b>`
        + `${need.length ? ` <span class="chip warn" title="Still estimating order sizes for ${need.length} more items; the plan will update">sizing ${need.length}</span>` : ''}`
        + `${idle ? ` <span class="chip bad" title="${esc(coinsTxt(sv(P.budget - P.invested)))} can't be put to work with ${+S.tpSlots || 10} items at this checking rate (they only absorb ~${esc(coinsTxt(sv(P.room)))}): juggle more items or check more often">idle ${g(P.budget - P.invested)}</span>` : ''}</div>`;
    }
    if (sortBy === 'real') {
      // make sure the strongest candidates have real order-size estimates before ranking on them
      const need = list.slice(0, 60).filter((o) => !freshFill(o) && !(FILL[o.id] && FILL[o.id].none && Date.now() - FILL[o.id].ts < FILL_TTL));
      if (need.length) { estimateThenRender(need); if (!list.some(freshFill)) { st(`Estimating order sizes… 0/${need.length}`); } }
    }
    list.splice(80);
    // an item opened from Your Trading Post stays on screen even if a filter or the plan leaves it out
    const pin = tpPin && ideaSeason[tpPin];
    if (pin && (tab === 'season' && (sub === 'all' || subOf(pin) === sub)) && !list.includes(pin)) list.unshift(pin);
    const asOf = new Date(D.ts);
    const focus = list.find((o) => o.id === S.tpFocus) || null;
    shownIds = new Set(list.map((o) => o.id));
    $('#tp-list').innerHTML = festHead(sub) + planHead + `<p class="small muted listhead" title="Showing ${list.length} of ${total} items · prices as of ${fmtWhen(D.ts)}">${list.length}/${total} · ${fmtWhen(D.ts)}${Date.now() - D.ts > 12 * 36e5 ? ' <span class="chip bad" title="Prices are old: press ↻">' + ic('warn') + ' old</span>' : ''}</p>` + (focus && focus.kind !== 'steady' ? `<p class="tp-legend" title="Same calendar weeks stacked, each year scaled to its own price on today's date">${ic('chart')}<i style="color:#f4f2ec"></i>now<i style="color:var(--accent)"></i>−1y<i style="color:#7f8aa3;border-top-style:dashed"></i>−2y · <span class="when-buy">▮ ${ic('buy')}</span> <span class="when-sell">▮ ${ic('sell')}</span></p>` : '') +
      (focus ? `<div class="focus"><div class="focus-h" title="Details: click any card to show it here">Details <button class="link" id="tp-unfocus" title="Close">✕</button></div>${rowHTML(focus, H)}</div>` : '')
      + '<div id="tp-totals" class="seasontot small"></div>'
      + (list.length ? `<div class="cards">${list.map((o) => (o.kind === 'steady' ? flipCardHTML(o, focus) : bigCardHTML(o, focus))).join('')}</div>`
        : q ? '' : '<p class="empty" title="Nothing matches">∅</p>')
      + (q ? searchMore(q, shownIds) : '');
    document.querySelectorAll('#tp-list [data-fill]').forEach((el) => { if (!showFill(el)) fillObserver.observe(el); });
    shownSeason = list.filter((o) => o.kind !== 'steady');
    paintTotals();
    paintOrders();
  }
  // While searching: every other item on the Trading Post that matches, to favourite or jump to.
  let moreN = 40, moreQ = '';
  function searchMore(q, shown, inMine) {
    const key = q.join(' '); if (key !== moreQ) { moreQ = key; moreN = 40; }
    const hits = []; let extra = 0;
    for (const r of universe()) if (!shown.has(r[0]) && hit(r[1], q)) { if (hits.length < moreN) hits.push(r); else extra++; }
    if (!hits.length) return shown.size ? '' : '<p class="empty" title="No item on the Trading Post matches">∅</p>';
    const fav = favs(), where = (id) => (MY && (MY.by[id] || MY.held[id]) ? chip('', ic('you'), 'You have or trade this') : '')
      + (ideaSeason[id] ? chip('ok', ic('seasonal'), 'An investment idea: see Invest') : ideaSteady[id] && !fav[id] ? chip('ok', ic('flip'), 'A steady flip: see Flip') : '');
    return `<div class="favadd" title="${inMine ? 'Trading Post items matching your search, busiest first: ☆ one to watch it here' : 'Other items matching your search, busiest first'}"><div class="small muted">${inMine ? '☆ watch' : 'More matches'} +${hits.length + extra}</div>${hits.map(([id, name, buy, sell, s7, b7]) => `<div class="far">${favBtn({ id, name })}
      <span class="nm">${esc(name)}</span> <span class="muted">${buy ? coins(buy) : '–'}→${sell ? coins(sell) : '–'}</span>${buy && sell ? gapChip(sell / buy - 1) : ''}${chip(Math.min(s7, b7 || s7) < 50 ? 'warn' : '', `${Math.round(Math.min(s7, b7 || s7) / 7).toLocaleString()}/d`, 'Traded per day on the slower side')}${where(id)}</div>`).join('')}${extra ? `<button class="ghost small" data-tpmore title="Show ${Math.min(extra, 100)} more of ${extra}">＋${Math.min(extra, 100)}</button>` : ''}${D.all ? '' : '<p class="small muted" title="Fetching every Trading Post item…">⏳</p>'}</div>`;
  }
  // A new favourite that isn't tracked yet: start tracking it and fetch its price history.
  async function track(id) {
    if (!D || D.items[id]) return;
    const r = (D.all || []).find((x) => x[0] === +id); if (!r || !(r[2] > 0 && r[3] > 0)) return;
    D.items[id] = r.slice(1);
    D.mid[id] = new Array(D.dates.length).fill(0); D.bb[id] = new Array(RECENT).fill(0); D.ss[id] = new Array(RECENT).fill(0);
    await history([id]);
  }
  async function history(ids) {
    const col = {}; D.dates.forEach((d, j) => { col[d] = j; });
    const end = new Date(Date.parse(D.dates[0]) + DAY).toISOString().slice(0, 10), start = D.dates[D.dates.length - 1];
    await pool(ids, 3, async (id) => {
      try {
        const rows = await dwJSON(`${DW}/v2/history/json?itemID=${id}&start=${start}&end=${end}&fields=date,buy_price_avg,sell_price_avg`);
        for (const r of rows || []) {
          const j = col[String(r.date || '').slice(0, 10)], b = r.buy_price_avg || 0, s = r.sell_price_avg || 0;
          if (j === undefined || !b || !s || !D.mid[id]) continue;
          D.mid[id][j] = Math.round((b + s) / 2);
          if (j < RECENT) { D.bb[id][j] = Math.round(b); D.ss[id][j] = Math.round(s); }
        }
      } catch { /* no history for it: the card shows no week count until it trades */ }
    });
    memo = {}; saveHistory(); renderKeep();
  }
  // Running totals over the seasonal ideas on screen: what goes in, average per item, what comes out.
  let shownSeason = [];
  function paintTotals() {
    const el = $('#tp-totals'); if (!el) return;
    let qty = 0, inv = 0, prof = 0, safe = 0, n = 0, waiting = 0;
    for (const o of shownSeason) {
      const p = o.plan && !o.plan.steady ? o.plan : null, fd = freshFill(o);
      if (!p && !fd) { if (!(FILL[o.id] && FILL[o.id].none)) waiting++; continue; }
      const q = p ? p.qty : seasonSize(o, fd).qty; if (q < 1) continue;
      n++; qty += q; inv += q * o.buyAt; prof += q * o.profit; safe += q * (TAX * o.sure - o.buyAt);
    }
    if (!n) { el.innerHTML = ''; return; }
    el.title = `${n} seasonal ideas, ${qty.toLocaleString()} items: invested (average per item) → expected profit in total; safe = if prices only reach the safe price. Planning to sell ${Math.round(sellBuf() * 100)}% of each window.`;
    el.innerHTML = `<span class="tl">${ic('seasonal')} ${n} · ${ic('held')} ${qty.toLocaleString()}${waiting ? ` <span class="chip warn" title="${waiting} still sizing">sizing ${waiting}</span>` : ''}</span>`
      + `<span title="Invested → profit">${ic('coins')} <b>${bigCoins(sv(inv))}</b> → <b class="pg">+${bigCoins(sv(prof))}</b></span>`
      + `<span title="Average per item: cost → profit">Ø <b>${coins(Math.round(inv / qty))}</b> → <b class="pg">+${coins(Math.round(prof / qty))}</b></span>`;
  }
  // ---- tabs: All / Seasonal / Steady flips / Favourites; Seasonal has one subtab per festival (soonest
  // first). Only the Ideas view has tabs.
  function tpTab() { return S.tpView === 'flip' ? 'steady' : 'season'; }
  function tpSub() { const t = S.tpSub || 'all'; return t === 'all' || t === '-' || FESTIVALS.some(([n]) => n === t) ? t : 'all'; }
  // Invest has one subtab per festival (soonest first); the view buttons carry the counts.
  function renderTabs(counts) {
    const sub = tpSub();
    $('#tp-n-invest').textContent = counts.season || ''; $('#tp-n-flip').textContent = counts.steady || '';
    const fests = FESTIVALS.map((f) => [f, festDays(f)]).sort((x, y) => x[1] - y[1]);
    const num = (n) => ` <span class="n">${n}</span>`;
    const sb = (k, label, n, tip, cls) => `<button class="${sub === k ? 'on' : ''} ${cls || ''}" data-tpsub="${esc(k)}" title="${esc(tip)}">${label}${num(n)}</button>`;
    $('#tp-subtabs').innerHTML = sb('all', 'All', counts.season, 'Every investment idea')
      + fests.map(([f, d]) => sb(f[0], `<span class="ts">${f[1]}</span><span class="tl">${esc(f[0])}</span> <span class="when">${festWhen(d)}</span>`, counts[f[0]] || 0,
        `${f[0]}: prices usually peak ${festRange(f)}`, d === 0 ? 'live' : (counts[f[0]] ? '' : 'empty'))).join('')
      + sb('-', 'Other', counts['-'] || 0, 'Other: rises in the same weeks each year, outside a festival');
    const on = $('#tp-subtabs .on'); if (on) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  // A line under the tabs saying where this festival is in its cycle.
  function festHead(tab) {
    const f = FESTIVALS.find(([n]) => n === tab); if (!f) return '';
    const d = festDays(f);
    return `<div class="festhead small"><b>${esc(f[0])}</b> <span title="Prices usually peak ${festRange(f)}">${ic('peak')} ${festRange(f)}</span> `
      + (d === 0 ? '<span class="chip ok" title="In season now: mostly a time to sell; buys here are for a later rise">now · ' + ic('sell') + '</span>'
        : `<span class="chip" title="Opens in ${festWhen(d)}">opens in ${festWhen(d)}</span> ${d <= 42 ? '<span class="chip warn" title="Buy soon: prices often start climbing a few weeks before">' + ic('buy') + ' soon</span>' : '<span class="chip" title="Early: buy when the idea says, often during a dip">' + ic('buy') + ' later</span>'}`)
      + '</div>';
  }
  function rowHTML(o, H) { return o.kind === 'steady' ? steadyHTML(o) : seasonalHTML(o, H); }
  function seasonalHTML(o, H) {
    return `<div class="tpi">
        <div class="top"><span class="nm copyable" data-copyname="${esc(o.name)}" title="Click to copy the name for the TP search">${o.fest ? `<span class="ftag" title="${esc(o.fest.n)}">${o.fest.e}</span> ` : ''}${esc(o.name)}</span>
          <span class="ob" data-ob="${o.id}"></span>
          <span class="roi" title="Profit per item after the 15% TP fees">+${Math.round(o.roi * 100)}%</span>${favBtn(o)}</div>
        <div class="act" data-id="${o.id}" data-price="${o.buyAt}" data-sell="${o.exp}" data-profit="${o.profit}"
          data-when="${o.buyWin ? esc(weekRange(o.buyWin)) : 'now'}" data-sellwhen="${esc(weekRange(o.sellWin))}">${ic('buy')} …</div>
        ${planLine(o)}
        <div class="tpline" title="Buy ${o.buyWin ? esc(weekRange(o.buyWin)) : 'now'} at ~${esc(coinsTxt(o.buyAt))}, sell ${esc(weekRange(o.sellWin))} at ~${esc(coinsTxt(o.exp))}: ${esc(coinsTxt(o.profit))} profit each after fees"><span class="when-buy">${ic('buy')} ${o.buyWin ? weekRange(o.buyWin) : 'now'}</span> ~${coins(o.buyAt)}
          → <span class="when-sell">${ic('sell')} ${weekRange(o.sellWin)}</span> ~${coins(o.exp)} · <b class="pg">+${coins(o.profit)}</b></div>
        ${o.buyWin ? `<div class="tpline muted" title="Both years dipped ~${Math.round((1 - o.dip) * 100)}%+ first · buying today instead: ${o.roiNow >= 0 ? '+' : ''}${Math.round(o.roiNow * 100)}%">↘ ${Math.round((1 - o.dip) * 100)}% first · today ${o.roiNow >= 0 ? '+' : ''}${Math.round(o.roiNow * 100)}%</div>` : ''}
        <div class="tpline muted" title="Peaked ~${shortDate(o.p1)} last year (×${o.rs[0].toFixed(2)}), ~${shortDate(o.p2)} the year before (×${o.rs[1].toFixed(2)}) · ${o.regular ? 'regular: within 3 weeks of the same date' : 'irregular peak dates'} · ~${Math.round(o.sold7 / 7).toLocaleString()} sold/day">${ic('peak')} ${shortDate(o.p1)} ×${o.rs[0].toFixed(2)} · ${shortDate(o.p2)} ×${o.rs[1].toFixed(2)}
          ${o.regular ? '<span class="chip ok">regular</span>' : '<span class="chip">irregular</span>'} · ${Math.round(o.sold7 / 7).toLocaleString()}/d</div>
        ${spark(o, H)}
        <div class="tpline fill" data-fill="${o.id}" data-profit="${o.profit}"></div>
        <div class="links"><button class="copy" data-copyname="${esc(o.name)}" title="Copy name for the TP search">⧉</button>
          <a href="#" data-open="https://www.gw2bltc.com/en/item/${o.id}" title="gw2bltc chart">${ic('chart')}</a>
          <a href="#" data-open="${esc(wikiURL(o.name))}" title="Wiki">${ic('wiki')}</a></div>
      </div>`;
  }
  // The money row of a card: total in → total profit, and the same per item. Big sums round to whole gold.
  const bigCoins = (c) => coins(Math.abs(c) >= 1e5 ? Math.round(c / 1e4) * 1e4 : c);
  const signed = (c) => (c < 0 ? '−' + coins(-c) : '+' + coins(c));
  const moneyHTML = (inv, prof, tip, each, eachProf, eachTip, per) => `<div class="stats">
      <div class="stat" title="${esc(tip)}"><span>${ic('coins')}</span><b>${inv == null ? '…' : bigCoins(inv)}</b><span class="ar">→</span><b class="${prof != null && prof < 0 ? 'neg' : 'pg'}">${prof == null ? '…' : (prof < 0 ? '−' + bigCoins(-prof) : '+' + bigCoins(prof))}${per || ''}</b></div>
      <div class="stat" title="${esc(eachTip)}"><span>Ø</span><b>${coins(each)}</b><span class="ar">→</span><b class="${eachProf < 0 ? 'neg' : 'pg'}">${signed(eachProf)}</b></div></div>`;
  // Seasonal card: buy side and sell side next to each other, sized so you can sell what you buy.
  function bigCardHTML(o, focus) {
    return `<div class="tcard big ${focus && focus.id === o.id ? 'sel' : ''}" data-focus="${o.id}" data-fill="${o.id}" title="Click for the chart and details">
      <div class="ch"><span class="nm copyable" data-copyname="${esc(o.name)}" title="Click to copy the name for the TP search">${o.fest ? `<span class="ftag">${o.fest.e}</span>` : ic('seasonal')} ${esc(o.name)}</span>
        <span class="roi" title="Profit per item after the 15% TP fees">+${Math.round(o.roi * 100)}%</span>${favBtn(o)}</div>
      <div data-scard="${o.id}">${bigCardInner(o, freshFill(o))}</div></div>`;
  }
  function bigCardInner(o, fd) {
    const z = fd ? seasonSize(o, fd) : null, p = o.plan && !o.plan.steady ? o.plan : null;
    const qty = p ? p.qty : z ? z.qty : null;
    const n = (x) => (x == null ? '…' : Math.round(x).toLocaleString());
    const perDay = (x) => (x >= 10 ? Math.round(x).toLocaleString() : x.toFixed(1));
    const buy = `<div class="side buy"><div class="sh when-buy" title="Buy ${o.buyWin ? esc(weekRange(o.buyWin)) : 'now'}">${ic('buy')} ${o.buyWin ? weekRange(o.buyWin) : 'now'}</div>
      <div class="big" title="How many to buy">${qty == null ? '…' : qty < 1 ? '—' : n(qty)}</div>
      <div title="Max buy price each">≤ ${coins(o.buyAt)}</div>
      ${z ? `<div class="muted" title="Buy orders you can expect to fill per day, over a ${z.buyDays}-day buy window">${perDay(z.buyDay)}/d · ${z.buyDays}d</div>` : ''}</div>`;
    const clears = qty ? Math.max(1, Math.round(qty / Math.max(z ? z.sellDay : 1, 1e-9))) : 0;
    const sell = `<div class="side sell"><div class="sh when-sell" title="Sell ${esc(weekRange(o.sureWin || o.sellWin))}">${ic('sell')} ${weekRange(o.sureWin || o.sellWin)}</div>
      <div class="big" title="Expected sell price">~${coins(o.exp)}</div>
      <div title="Safe price: held 4+ weeks in both past seasons. Usual peak ${esc(weekRange(o.sellWin))}.">${ic('safe')} ${coins(o.sure)}</div>
      ${z ? `<div class="muted" title="You can sell ~${perDay(z.sellDay)} a day; the window lasts ~${z.sellDays} days${qty ? `; yours clear in ~${clears} days` : ''}">${perDay(z.sellDay)}/d · ${z.sellDays}d${qty ? ` · ✓${clears}d` : ''}</div>` : ''}</div>`;
    let bal = '';
    if (z) {
      const top = Math.max(z.canBuy, z.canSell, 1), pc = (x) => Math.min(100, (x / top) * 100).toFixed(1);
      bal = `<div class="bal" title="Bar = what the sell window can absorb at today's sell rate. Green line = what you can buy. The marker is the ${Math.round(sellBuf() * 100)}% safety stop.">
        <div class="bar"><i class="cansell" style="width:${pc(z.canSell)}%"></i><i class="buf" style="left:${pc(z.safeSell)}%"></i><i class="canbuy" style="width:${pc(z.canBuy)}%"></i><i class="qty" style="left:${pc(qty || 0)}%"></i></div>
        <div class="small muted">${qty < 1 ? '<span title="Too slow to sell">' + ic('stop') + ' ' + ic('slow') + '</span>'
          : z.limit === 'sell' ? `<span title="Sell-limited: ~${n(z.canSell)} should sell in the window at today's rate; you plan on ${Math.round(sellBuf() * 100)}% of that and stop at ${n(qty)}. You could buy ${n(z.canBuy)}.">${ic('stop')} <b>${n(qty)}</b> · absorbs ${n(z.canSell)}</span>`
          : `<span title="Buy-limited: you can only buy ~${n(z.canBuy)} in the buy window; the season could take ~${n(z.safeSell)}.">${ic('buy')} <b>${n(z.canBuy)}</b> · absorbs ${n(z.canSell)}</span>`}${p && p.partial ? ' <span class="chip warn" title="Budget-limited">½ budget</span>' : ''}</div></div>`;
    } else bal = `<div class="small muted">${fd === null && FILL[o.id] && FILL[o.id].none ? '<span title="Not enough recent trades to size this: buy a small batch">' + ic('buy') + ' ?</span>' : '<span title="Sizing from recent buy and sell rates">sizing…</span>'}</div>`;
    // the headline: what goes in, what comes out, and the same per item
    const has = qty > 0 && z;
    const money = moneyHTML(has ? sv(qty * o.buyAt) : null, has ? sv(qty * o.profit) : null,
      `Invested → profit: ${has ? n(qty) : 'N'} items at up to ${coinsTxt(o.buyAt)} each, after the 15% fees selling at ~${coinsTxt(o.exp)}${has ? `. If it only reaches the safe price (${coinsTxt(o.sure)}): +${coinsTxt(sv(qty * (TAX * o.sure - o.buyAt)))}` : ''}`,
      o.buyAt, o.profit, `Per item: the most you pay → profit after fees (+${Math.round(o.roi * 100)}%)`);
    return `${money}${mineHTML(o, qty)}<div class="sides">${buy}<div class="arrow">→</div>${sell}</div>${bal}`;
  }
  // "You" strip on a seasonal card: what you hold, list and have on order against the stop point,
  // and the one or two things to do for this item. Your Trading Post links here for seasonal items.
  // Stop point for a seasonal idea you hold or bid on: { total you have/list/bid, stop qty }, or null.
  function stopOf(id) {
    const o = ideaSeason[id]; if (!o || !MY) return null;
    const fd = freshFill(o), qty = o.plan && !o.plan.steady ? o.plan.qty : fd ? seasonSize(o, fd).qty : null;
    if (qty == null) return null;
    const m = MY.by[id] || {};
    return { qty, total: (MY.held[id] || 0) + (m.sellQty || 0) + (m.buyQty || 0) };
  }
  const overStop = (id) => { const x = stopOf(id); return x && x.qty > 0 && x.total > x.qty ? x : null; };
  function mineHTML(o, qty) {
    if (!MY) return '';
    const m = MY.by[o.id] || {}, have = MY.held[o.id] || 0, listed = m.sellQty || 0, onOrder = m.buyQty || 0;
    const total = have + listed + onOrder;
    if (!total) return '';
    const n = (x) => x.toLocaleString(), acts = [];
    const over = qty > 0 && total > qty;
    // over the stop point shows as the red bar; what to do about it is the To do link below
    if (qty > 0 && !over) acts.push(total >= qty ? '<span class="pill ok" title="At the stop point: buy no more">✓ ' + ic('stop') + '</span>' : `<span class="pill hold" title="${n(qty - total)} more until the stop point">+${n(qty - total)}</span>`);
    // what to do about the bids and listings lives in To do; the card only links there
    acts.push(`<span class="mgo" data-mgo="${o.id}"></span>`);
    const pc = qty > 0 ? Math.min(100, (total / qty) * 100) : 100;
    const parts = [have && `${n(have)} held${MY.heldExact ? '' : '*'}`, listed && `${n(listed)} listed`, onOrder && `${n(onOrder)} on order`].filter(Boolean).join(' · ');
    const partsSym = [have && `${ic('held')}${n(have)}${MY.heldExact ? '' : '≈'}`, listed && `${ic('sell')}${n(listed)}`, onOrder && `${ic('buy')}${n(onOrder)}`].filter(Boolean).join(' ');
    return `<div class="mine" title="${MY.heldExact ? '' : '* estimated from your last 90 days of trades'}">
      <div class="mh"><span title="You: ${esc(parts.replace(/\*/, ''))}${qty > 0 ? ` · stop point ${n(qty)}` : ''}">${ic('you')} <b>${n(total)}</b>${qty > 0 ? `/${n(qty)} ${ic('stop')}` : ''} <span class="muted">${partsSym}</span></span></div>
      ${qty > 0 ? `<div class="mbar ${over ? 'over' : ''}"><i style="width:${pc.toFixed(1)}%"></i></div>` : ''}
      <div class="macts">${acts.join(' ')}</div></div>`;
  }
  const cardInner = (id, fd, k) => (k !== 'flip' && ideaSeason[id] ? bigCardInner(ideaSeason[id], fd) : ideaSteady[id] ? flipCardInner(ideaSteady[id], fd) : '');
  // Steady flip card: the same layout as a seasonal card (money, then buy side → sell side, then a
  // balance bar) so the two read as one kind of thing. The time frame is a flip's, not a season's:
  // how big an order fills before you're outbid, how many to list at once before you're undercut,
  // and how long one order takes to sell.
  function flipCardHTML(o, focus) {
    return `<div class="tcard big steady ${isFav(o.id) ? 'fav' : ''} ${focus && focus.id === o.id ? 'sel' : ''}" data-focus="${o.id}" data-fill="${o.id}" title="Click for the chart and details">
      <div class="ch"><span class="nm copyable" data-copyname="${esc(o.name)}" title="Click to copy the name for the TP search">${isFav(o.id) ? '★' : ic('flip')} ${esc(o.name)}</span>
        <span class="roi ${roiCls(o)}" title="Profit per item after the 15% TP fees">${o.roi >= 0 ? '+' : '−'}${(Math.abs(o.roi) * 100).toFixed(o.roi < 0.1 ? 1 : 0)}%</span>${favBtn(o)}</div>
      ${favNote(o)}
      <div data-scard="${o.id}" data-skind="flip">${flipCardInner(o, freshFill(o))}</div></div>`;
  }
  // Patient lens (checking every few days to once a month): a standing bid at a price the top bid
  // sank to at least 3 times per period, then a listing at a price the cheapest listing rose to as often.
  function patientCardInner(o, fd) {
    const z = patient(o, fd), p = o.plan && o.plan.patient ? o.plan : null;
    const qty = p ? p.qty : z && z.qty, T = span(), per = `<small>/${spanTxt()}</small>`;
    const hitsTxt = (h) => (h >= 10 ? Math.round(h) : h.toFixed(1).replace(/\.0$/, ''));
    if (!z) {
      return `<div class="small muted"><span title="In the last 4 months no bid and listing pair is each reached ${Math.min(HITS, T * 0.75)}+ times every ${T} days and still pays after fees">✗ ${Math.min(HITS, T * 0.75)}×/${spanTxt()}</span></div>`;
    }
    const money = moneyHTML(sv(p ? p.capital : z.capital), sv(p ? p.profit : z.profit),
      `Gold your buy order holds → profit once it fills and sells, after the 15% fees: a ${T}-day cycle (bid until your next check, then list)`,
      z.P, z.each, `Per item: your bid → profit after fees (+${Math.round(z.roi * 100)}%; ${Math.round((o.buy - z.P) / o.buy * 100)}% under today's top bid)`, per);
    const buy = `<div class="side buy"><div class="sh when-buy" title="Standing buy order: leave it up until your next check">${ic('buy')} bid</div>
      <div class="big" title="How many to order">${qty.toLocaleString()}</div>
      <div title="Bid price (today's top bid: ${esc(coinsTxt(o.buy - 1))})">≤ ${coins(z.P)}</div>
      <div class="muted" title="The top bid sank to your price on ~${hitsTxt(z.hitsB)} days per ${T} (last 4 months); the order should fill in ~${z.buyDays} days">${hitsTxt(z.hitsB)}× · ✓${z.buyDays}d</div></div>`;
    const sell = `<div class="side sell"><div class="sh when-sell" title="List once it has filled">${ic('sell')} list</div>
      <div class="big" title="Price to list at (today's cheapest listing: ${esc(coinsTxt(o.sell + 1))})">${coins(z.Q)}</div>
      <div title="List them all at once">× ${qty.toLocaleString()}</div>
      <div class="muted" title="The cheapest listing rose to your price on ~${hitsTxt(z.hitsS)} days per ${T} (last 4 months); they should all sell in ~${z.sellDays} days">${hitsTxt(z.hitsS)}× · ✓${z.sellDays}d</div></div>`;
    const top = Math.max(z.canBuy, z.canSell, 1), pc = (x) => Math.min(100, (x / top) * 100).toFixed(1);
    const lim = z.canSell < z.canBuy ? 'sell' : 'buy';
    const bal = `<div class="bal" title="Bar = what should sell at your listing price per ${T} days. Green line = what should fill at your bid. You order the smaller of the two.">
      <div class="bar"><i class="cansell" style="width:${pc(z.canSell)}%"></i><i class="canbuy" style="width:${pc(z.canBuy)}%"></i><i class="qty" style="left:${pc(qty)}%"></i></div>
      <div class="small muted" title="${qty.toLocaleString()} per ${T}-day cycle · ${lim}-limited · the gap paid in ${o.good} of ${o.n} weeks"><b>${qty.toLocaleString()}</b>${per} · ${lim}-limited · wks ${o.good}/${o.n}${p && p.partial ? ' <span class="chip warn" title="Budget-limited">½ budget</span>' : ''}</div></div>`;
    return `${money}<div class="sides">${buy}<div class="arrow">→</div>${sell}</div>${bal}`;
  }
  function flipCardInner(o, fd) {
    if (fd && slow()) return patientCardInner(o, fd);
    const cap = fd ? capacity(o) : null, p = o.plan && o.plan.steady ? o.plan : cap;
    const n = fd ? niceCount(fd.est) : null, per = fd ? Math.min(niceCount(fd.sEst), n) : null;
    const r = fd ? dayRates(fd) : null;
    const money = moneyHTML(p ? sv(p.capital) : null, p ? sv(p.profit) : null,
      `Stock tied up at once (about two days of flipping at your checking rate) → profit per week${p ? `, flipping ~${rate(p.perDay)} a day, after the 15% fees` : ''}`,
      o.buy, o.profit, `Per item: your buy order price → profit after fees (${o.roi >= 0 ? '+' : '−'}${Math.abs(Math.round(o.roi * 100))}%)`, '<small>/wk</small>');
    // Where your own order sits decides the price: never outbid or undercut yourself.
    //  lead (green): you're the top bid / cheapest listing, so add more at your own price
    //  beat (amber): someone is ahead, so beat them by 1c
    //  stop (red):   beating the top bid would pass the max buy price
    const m = MY && MY.by[o.id];
    const go = (txt, tip) => `<button class="pos golink link" data-tpgo="${o.id}" title="${esc(tip)} · open this item's row">${txt} ›</button>`;
    let bCls = '', bLine = `<span title="Max buy price each">≤ ${coins(o.buy)}</span>`;
    if (m && m.buyQty) {
      if (m.bidOk) { bCls = 'lead'; bLine = `${go('✓', 'The top bid is yours: add more at your price')} ${coins(m.myBid)}`; }
      else if (m.topBid + 1 <= o.buy) { bCls = 'beat'; bLine = `${go('↑', 'Outbid: bid 1c over the top bid')} ${coins(m.topBid + 1)}`; }
      else { bCls = 'stop'; bLine = `${go('max', `Beating the top bid (${coinsTxt(m.topBid)}) would pass the max buy price`)} ${coins(m.topBid)}`; }
    }
    let sCls = '', sPrice = o.sell, sLine = `<span title="${per == null ? '' : `About ${per.toLocaleString()} sell per listing before someone undercuts you`}">× ${per == null ? '…' : per.toLocaleString()}</span>`;
    if (m && m.sellQty) {
      if (m.askOk) { sCls = 'lead'; sPrice = m.myAsk; sLine = go('✓', 'The cheapest listing is yours: list more here'); }
      else { sCls = 'beat'; sPrice = Math.max(1, m.lowAsk - 1); sLine = go('↓', `Undercut: ${coinsTxt(m.lowAsk)} − 1c`); }
    }
    const buy = `<div class="side buy ${bCls}"><div class="sh when-buy" title="Buy order, any time">${ic('buy')} bid</div>
      <div class="big" title="Order size: how many fill before you're outbid">${n == null ? '…' : n.toLocaleString()}</div>
      <div>${bLine}</div>
      ${fd ? `<div class="muted" title="Bought from buy orders per day at your checking rate; a top bid usually lasts ${esc(lifeTxt(fd.topH))} before it's outbid">${rate(r.buyDay)}/d · ${ic('lasts')} ${lifeShort(fd.topH)}</div>` : ''}</div>`;
    const days = fd ? Math.max(1, Math.round(n / Math.max(r.sellDay, 1e-9))) : null;
    const sell = `<div class="side sell ${sCls}"><div class="sh when-sell" title="List as it fills">${ic('sell')} list</div>
      <div class="big" title="Price to list at">${sCls ? '' : '~'}${coins(sPrice)}</div>
      <div>${sLine}</div>
      ${fd ? `<div class="muted" title="Sold from listings per day at your checking rate; one order sells in about ${days} day${days > 1 ? 's' : ''}">${rate(r.sellDay)}/d · ✓${days}d</div>` : ''}</div>`;
    let bal;
    if (fd && cap) {
      const top = Math.max(r.buyDay, r.sellDay, 1), pc = (x) => Math.min(100, (x / top) * 100).toFixed(1);
      bal = `<div class="bal" title="Bar = what sells per day. Green line = what you can buy per day. You flip the smaller of the two.">
        <div class="bar"><i class="cansell" style="width:${pc(r.sellDay)}%"></i><i class="canbuy" style="width:${pc(r.buyDay)}%"></i><i class="qty" style="left:${pc(cap.perDay)}%"></i></div>
        <div class="small muted" title="Flip ~${rate(cap.perDay)} a day · ${r.sellDay < r.buyDay ? 'sell-limited' : 'buy-limited'} · the gap paid in ${o.good} of ${o.n} weeks"><b>${rate(cap.perDay)}</b>/d · ${r.sellDay < r.buyDay ? 'sell' : 'buy'}-limited · wks ${o.good}/${o.n}${p && p.partial ? ' <span class="chip warn" title="Budget-limited">½ budget</span>' : ''}</div></div>`;
    } else bal = `<div class="small muted">${o.profit <= 0 ? '<span title="No profit after fees at today\'s prices: wait for the gap to open">✗ wait</span>' : fd === null && FILL[o.id] && FILL[o.id].none ? '<span title="Not enough recent trades to size this: try a small order">' + ic('buy') + ' ?</span>' : '<span title="Sizing from recent buy and sell rates">sizing…</span>'}</div>`;
    return `${money}<div class="sides">${buy}<div class="arrow">→</div>${sell}</div>${bal}`;
  }
  // ---- Favourites: items you trade and watch -----------------------------------------------
  // A favourite card leads with your position (how many you have, list and bid on, and whether each is
  // on top), then 90 days of its price with your own trades drawn on it, then one line of flip numbers.
  const position = (o) => {
    if (!MY) return 0;
    const m = MY.by[o.id] || {};
    return ((MY.held[o.id] || 0) + (m.sellQty || 0)) * (o.sell || 0) + (m.buyQty || 0) * (m.myBid || 0);
  };
  function favCardHTML(o) { return `<div class="tcard big fcard" data-favcard="${o.id}" data-irow="${o.id}">${favInner(o)}</div>`; }
  function favInner(o) {
    const m = (MY && MY.by[o.id]) || {}, have = MY ? MY.held[o.id] || 0 : null, listed = m.sellQty || 0, bids = m.buyQty || 0;
    const roiTip = `Profit per item after the 15% TP fees, bidding 1c over the top and listing 1c under the cheapest${o.weak.length ? '. Fails the steady-flip tests: ' + o.weak.map((w) => w[2]).join('; ') : ''}`;
    const pos = !MY ? `<span class="muted" title="${S.apiKey ? 'Checking your Trading Post' : 'Add an API key with tradingpost (and inventories) in Mastery to see what you have'}">${ic('you')} …</span>`
      : `<span class="fhave" title="You have ${nn(have + listed)}: ${nn(have)} held${MY.heldExact ? '' : ' (estimated from your last 90 days of trades)'} + ${nn(listed)} listed">${ic('held')} <b>${nn(have + listed)}</b>${MY.heldExact ? '' : '≈'}</span>`
        + (listed ? `<span class="fp ${m.askOk ? 'ok' : 'bad'}" title="${nn(listed)} listed, cheapest at ${esc(coinsTxt(m.myAsk))}: ${m.askOk ? 'yours is the cheapest' : `undercut, the cheapest is ${esc(coinsTxt(m.lowAsk))}`}">${ic('sell')} ${nn(listed)} @ ${coins(m.myAsk)} ${m.askOk ? '✓' : '✗'}</span>` : '')
        + (bids ? `<span class="fp ${m.bidOk ? 'ok' : 'bad'}" title="Bidding for ${nn(bids)} at ${esc(coinsTxt(m.myBid))}: ${m.bidOk ? 'yours is the top bid' : `outbid, the top bid is ${esc(coinsTxt(m.topBid))}`}">${ic('buy')} ${nn(bids)} @ ${coins(m.myBid)} ${m.bidOk ? '✓' : '✗'}</span>` : '')
        + (!have && !listed && !bids ? '<span class="muted" title="Nothing held, listed or bid on">∅</span>' : '');
    const vol = Math.round(Math.min(o.sold7, o.bsold7 || o.sold7) / 7);
    return `<div class="ch"><span class="nm copyable" data-copyname="${esc(o.name)}" title="Click to copy the name for the TP search">★ ${esc(o.name)}</span>
        <span class="roi ${roiCls(o)}" title="${esc(roiTip)}">${o.roi >= 0 ? '+' : '−'}${(Math.abs(o.roi) * 100).toFixed(o.roi < 0.1 ? 1 : 0)}%</span>${favBtn(o)}</div>
      <div class="fpos">${pos}</div>
      ${favChart(o)}
      <div class="fline small"><span title="Flip now: bid ${esc(coinsTxt(o.buy))}, list at ${esc(coinsTxt(o.sell))}, ${esc(coinsTxt(o.profit))} each after fees · ~${vol.toLocaleString()} a day trade on the slower side"><span class="when-buy">${ic('buy')}</span> ${coins(o.buy)} → <span class="when-sell">${ic('sell')}</span> ${coins(o.sell)} · <b class="${o.profit < 0 ? 'neg' : 'pg'}">${signed(o.profit)}</b> · ${vol.toLocaleString()}/d</span>
        <span class="flinks"><button class="link" data-copyname="${esc(o.name)}" title="Copy name for the TP search">⧉</button><a href="#" data-open="https://www.gw2bltc.com/en/item/${o.id}" title="gw2bltc chart">${ic('chart')}</a><a href="#" data-open="${esc(wikiURL(o.name))}" title="Wiki">${ic('wiki')}</a></span></div>`;
  }
  // 90 days of buy (green) and sell (gold) prices, daily where fetched, else weekly. Your fills are dots
  // (green = bought, gold = sold, bigger = more); your open orders are rings from when you placed them, with
  // a dashed line along their price to today.
  function favChart(o) {
    const now = Date.now(), t0 = now - 90 * DAY, id = o.id;
    let rows = ((FAVH && FAVH[id] && FAVH[id].rows) || []).filter((r) => r[0] >= t0);
    if (rows.length < 3) {
      rows = [];
      for (let j = (D.bb[id] || []).length - 1; j >= 0; j--) { const t = Date.parse(D.dates[j]); if (t >= t0 && D.bb[id][j] && D.ss[id][j]) rows.push([t, D.bb[id][j], D.ss[id][j]]); }
    }
    const live = D.items[id]; if (live) rows.push([now, live[1], live[2]]);
    const tx = ((histCache && histCache.tx && histCache.tx[id]) || []).filter((x) => x.t >= t0);
    const open = (MY && MY.by[id] && MY.by[id].open) || [];
    const vals = rows.flatMap((r) => [r[1], r[2]]).concat(tx.map((x) => x.p), open.map((x) => x.p)).filter((v) => v > 0);
    if (vals.length < 3) return '<p class="muted small" title="No price history yet">…</p>';
    let lo = Math.min(...vals), hi = Math.max(...vals); const pad = (hi - lo || hi * 0.1) * 0.08; lo = Math.max(0, lo - pad); hi += pad;
    const W = 480, H = 132, L = 34, R = 5, T = 6, B = 15;
    const x = (t) => (L + ((Math.max(t, t0) - t0) / (now - t0)) * (W - L - R)).toFixed(1), y = (v) => (T + (1 - (v - lo) / (hi - lo)) * (H - T - B)).toFixed(1);
    const path = (k) => rows.map((r, i) => `${i ? 'L' : 'M'}${x(r[0])} ${y(r[k])}`).join('');
    let svg = '';
    for (const v of [hi - pad, (hi + lo) / 2, lo + pad]) svg += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${L - 3}" y="${+y(v) + 3}" class="lbl" text-anchor="end">${shortC(v)}</text>`;
    const d0 = new Date(t0);
    for (let m1 = new Date(d0.getFullYear(), d0.getMonth() + 1, 1); +m1 <= now; m1 = new Date(m1.getFullYear(), m1.getMonth() + 1, 1))
      svg += `<line x1="${x(+m1)}" x2="${x(+m1)}" y1="${T}" y2="${H - B}" class="grid"/><text x="${+x(+m1) + 2}" y="${H - 4}" class="lbl">${m1.toLocaleDateString(undefined, { month: 'short' })}</text>`;
    if (rows.length > 1) svg += `<path d="${path(1)}" class="fb"/><path d="${path(2)}" class="y1"/>`;
    const r = (q) => (2.5 + Math.min(5, Math.log10(q + 1) * 1.8)).toFixed(1), day = (t) => shortDate(new Date(t));
    for (const k of open) svg += `<line x1="${x(k.t)}" x2="${x(now)}" y1="${y(k.p)}" y2="${y(k.p)}" class="ord ${k.side}"/>`
      + `<circle cx="${x(k.t)}" cy="${y(k.p)}" r="${r(k.q)}" class="ring ${k.side}" title="${k.side === 'b' ? 'Bidding for' : 'Listed'} ${nn(k.q)} @ ${esc(coinsTxt(k.p))} since ${day(k.t)}"/>`;
    for (const k of tx) svg += `<circle cx="${x(k.t)}" cy="${y(k.p)}" r="${r(k.q)}" class="dot ${k.side}" title="${k.side === 'b' ? 'Bought' : 'Sold'} ${nn(k.q)} @ ${esc(coinsTxt(k.p))} · ${day(k.t)}"/>`;
    return `<svg class="fchart" viewBox="0 0 ${W} ${H}" title="Last 90 days: green line = top bid, gold line = cheapest listing. Dots = your fills (green bought, gold sold, bigger = more); rings with a dashed line = your open orders since you placed them.">${svg}</svg>`;
  }
  // Daily prices for favourites (DataWars2, 90 days, kept 12 hours) and your trade history, fetched when
  // the Favourites tab shows; each kind is tried again only after a while if it fails.
  let FAVH = null, favBusy = false, txTried = 0;
  async function ensureFavData() {
    if (favBusy || !D) return; favBusy = true;
    try {
      if (!FAVH) FAVH = (await loadCache('tp-favh', 'gw2c.tpfavh')) || {};
      const fav = favs(), jobs = [];
      const stale = Object.keys(fav).filter((id) => !(FAVH[id] && Date.now() - FAVH[id].ts < 12 * 36e5));
      if (stale.length) {
        const start = new Date(Date.now() - 91 * DAY).toISOString().slice(0, 10), end = new Date(Date.now() + DAY).toISOString().slice(0, 10);
        jobs.push(pool(stale, 3, async (id) => {
          let rows = [];
          try {
            rows = (await dwJSON(`${DW}/v2/history/json?itemID=${id}&start=${start}&end=${end}&fields=date,buy_price_avg,sell_price_avg`) || [])
              .map((r) => [Date.parse(r.date), Math.round(r.buy_price_avg || 0), Math.round(r.sell_price_avg || 0)]).filter((r) => r[0] && r[1] && r[2]).sort((a, b) => a[0] - b[0]);
          } catch { /* shown weekly until the next try */ }
          FAVH[id] = { ts: Date.now(), rows };
        }).then(() => { for (const id of Object.keys(FAVH)) if (!fav[id]) delete FAVH[id]; saveCache('tp-favh', 'gw2c.tpfavh', FAVH); }));
      }
      if (MY && S.apiKey && !(histCache && Date.now() - histCache.ts < 30 * 6e4) && Date.now() - txTried > 5 * 6e4) {
        txTried = Date.now(); jobs.push(txHistory().catch(() => {}));
      }
      if (jobs.length) { await Promise.all(jobs); paintOrders(); }
    } finally { favBusy = false; }
  }
  function steadyHTML(o) {
    return `<div class="tpi steady">
      <div class="top"><span class="nm copyable" data-copyname="${esc(o.name)}" title="Click to copy the name for the TP search"><span title="${isFav(o.id) ? 'Favourite' : 'Steady flip (not seasonal)'}">${isFav(o.id) ? '★' : ic('flip')}</span> ${esc(o.name)}</span>
        <span class="ob" data-ob="${o.id}"></span>
        <span class="roi ${roiCls(o)}" title="Profit per item after the 15% TP fees">${o.roi >= 0 ? '+' : '−'}${(Math.abs(o.roi) * 100).toFixed(o.roi < 0.1 ? 1 : 0)}%</span>${favBtn(o)}</div>
      ${favNote(o)}
      <div class="act" data-price="${o.buy}" data-sell="${o.sell}" data-profit="${o.profit}" data-when="" data-sellwhen="">${ic('buy')} …</div>
      ${planLine(o)}
      <div class="tpline" title="Buy order at ~${esc(coinsTxt(o.buy))}, list at ~${esc(coinsTxt(o.sell))}: ${esc(coinsTxt(o.profit))} each after fees"><span class="when-buy">${ic('buy')}</span> ~${coins(o.buy)} → <span class="when-sell">${ic('sell')}</span> ~${coins(o.sell)} · <b class="${o.profit < 0 ? 'neg' : 'pg'}">${signed(o.profit)}</b></div>
      <div class="tpline muted" title="The gap paid after fees in ${o.good} of the last ${o.n} weeks · ~${Math.round(o.sold7 / 7).toLocaleString()}/day bought from listings · ~${Math.round(o.bsold7 / 7).toLocaleString()}/day sold to buy orders">wks ${o.good}/${o.n} · ${ic('sell')} ${Math.round(o.sold7 / 7).toLocaleString()}/d · ${ic('buy')} ${Math.round(o.bsold7 / 7).toLocaleString()}/d</div>
      ${flipChart(o)}
      <div class="tpline fill" data-fill="${o.id}" data-profit="${o.profit}"></div>
      <div class="links"><button class="copy" data-copyname="${esc(o.name)}" title="Copy name for the TP search">⧉</button>
        <a href="#" data-open="https://www.gw2bltc.com/en/item/${o.id}" title="gw2bltc chart">${ic('chart')}</a>
        <a href="#" data-open="${esc(wikiURL(o.name))}" title="Wiki">${ic('wiki')}</a></div>
    </div>`;
  }

  // ---- your own TP orders (official API, needs the 'tradingpost' key permission) --------
  // The API refreshes your order list about every 5 minutes; prices are live.
  let MY = null, myBusy = false, myMsg = '';
  async function paged(path, key) {
    const out = [];
    for (let page = 0; page < 20; page++) {
      let r;
      try { r = await getJSON(`${API}${path}?page_size=200&page=${page}&access_token=${encodeURIComponent(key)}`); }
      catch (e) { if (page && /page/i.test(e.message)) break; throw e; }
      out.push(...r); if (r.length < 200) break;
    }
    return out;
  }
  // What you own, for seasonal "hold / sell now" advice. With the inventories permission it's an
  // exact count (bank, materials, shared slots, bags with characters, delivery box). With only
  // tradingpost it's an estimate: bought in the last 90 days minus sold and currently listed.
  let histCache = null;
  async function loadHoldings(perms, by) {
    const k = encodeURIComponent(S.apiKey), held = {};
    const addN = (id, n) => { if (id && n) held[id] = (held[id] || 0) + n; };
    if (perms.includes('inventories')) {
      const [deliv, bank, mats, shared] = await Promise.all([
        getJSON(`${API}/commerce/delivery?access_token=${k}`).catch(() => null),
        ...['bank', 'materials', 'inventory'].map((p) => getJSON(`${API}/account/${p}?access_token=${k}`).catch(() => []))]);
      for (const it of (deliv && deliv.items) || []) addN(it.id, it.count);
      for (const sl of [...bank, ...mats, ...shared]) if (sl) addN(sl.id, sl.count);
      if (perms.includes('characters')) {
        const chars = await getJSON(`${API}/characters?ids=all&access_token=${k}`).catch(() => []);
        for (const c of chars) for (const bag of c.bags || []) if (bag) for (const sl of bag.inventory || []) if (sl) addN(sl.id, sl.count);
      }
      return { held, heldExact: true, heldChars: perms.includes('characters') };
    }
    await txHistory();
    for (const [id, n] of Object.entries(histCache.net)) addN(+id, Math.max(0, n - ((by[id] && by[id].sellQty) || 0)));
    return { held, heldExact: false };
  }
  // Your last 90 days of trades (the API keeps no more): a net count per item, and each fill for the
  // favourite charts. History changes slowly, so it's fetched at most every 30 minutes.
  async function txHistory() {
    if (histCache && Date.now() - histCache.ts < 30 * 6e4) return histCache;
    const [hb, hs] = await Promise.all([paged('/commerce/transactions/history/buys', S.apiKey), paged('/commerce/transactions/history/sells', S.apiKey)]);
    const net = {}, tx = {};
    const put = (t, side) => {
      net[t.item_id] = (net[t.item_id] || 0) + (side === 'b' ? t.quantity : -t.quantity);
      (tx[t.item_id] = tx[t.item_id] || []).push({ side, p: t.price, q: t.quantity, t: Date.parse(t.purchased || t.created) || 0 });
    };
    hb.forEach((t) => put(t, 'b')); hs.forEach((t) => put(t, 's'));
    return (histCache = { ts: Date.now(), net, tx });
  }
  // Seasonal advice for an item you own or list. The aim is a definite sale at a good profit, so
  // the price to list at is the "safe" price: one the season held for 3+ weeks in both past years.
  // The window runs from that up to the usual peak.
  function seasonAdvice(id) {
    if (!MY || !D) return null;            // your orders can arrive before the price history on a first start
    const o = ideaSeason[id] || ownedSeason()[id]; if (!o) return null;
    const mine = MY.by[id] || {}, have = MY.held[id] || 0;
    if (!have && !mine.sellQty) return null;
    const lowAsk = mine.lowAsk || o.sell, lo = o.sure, hi = Math.max(o.sure, o.exp);
    const sellNow = lowAsk > lo;                                       // the market already pays the safe price
    const listAt = sellNow ? (mine.askOk ? mine.myAsk : lowAsk - 1) : cleanPrice(lo);
    // a listing is fine anywhere near the window: only clearly-too-cheap or over-the-peak ones need a change.
    // Once the market already pays the safe price, the window says nothing about your listings (the price has
    // moved past its history): they're plain listings, checked for undercuts like any other.
    const tagOf = (p) => sellNow ? 'ok' : p < lo * 0.9 ? 'low' : p > hi * 1.1 ? 'high' : 'ok';
    const groups = Object.entries(mine.asks || {}).map(([p, q]) => ({ p: +p, q, tag: tagOf(+p) }))
      .sort((x, y) => x.p - y.p);
    const qty = (t) => groups.filter((g) => g.tag === t).reduce((n, g) => n + g.q, 0);
    return { o, have, mine, lowAsk, lo, hi, sellNow, listAt, groups, lowQty: qty('low'), highQty: qty('high'), okQty: qty('ok'),
      listed: mine.sellQty || 0, rises: lo > lowAsk * 1.05,
      inSeason: !!ideaSeason[id] && o.sureWin[0] <= 0,   // a real seasonal pick whose sell window is open now
      need: have + qty('low') + qty('high'), sureWhen: weekRange(o.sureWin), peakWhen: weekRange(o.sellWin) };
  }
  // round down to a price that's easy to type: 10c steps under 1g, 1s steps above
  const cleanPrice = (c) => (c >= 10000 ? Math.floor(c / 100) * 100 : c >= 100 ? Math.floor(c / 10) * 10 : Math.max(1, Math.floor(c)));
  // seasonal = still waiting for its season (rising, or listed ahead of it), or a seasonal pick you own whose
  // window is open and the market already pays the safe price. Anything else that trades above its old
  // seasonal prices (bank materials, gear) is just an ordinary item, and its listings ordinary listings.
  const isSeasonal = (a) => a && (a.rises || (a.listed && !a.sellNow) || (a.sellNow && a.have > 0 && a.inSeason));
  const countTxt = (n) => `${n.toLocaleString()}${MY.heldExact ? '' : ' (estimated from your last 90 days of trades)'}`;
  async function loadMyOrders() {
    if (!S.apiKey) { paintOrders(); return; }
    if (myBusy) return; myBusy = true;
    myMsg = '';
    try {
      const tok = await getJSON(`${API}/tokeninfo?access_token=${encodeURIComponent(S.apiKey)}`);
      if (!(tok.permissions || []).includes('tradingpost')) {
        myMsg = '<p class="empty" title="Your API key lacks the tradingpost permission, so your own orders can\'t be checked. Make a key with account, progression and tradingpost and paste it in the Mastery tab.">Key lacks <span class="chip bad">tradingpost</span>: change it in Mastery</p>';
        MY = null; paintMine(); return;
      }
      const [buys, sells] = await Promise.all([paged('/commerce/transactions/current/buys', S.apiKey), paged('/commerce/transactions/current/sells', S.apiKey)]);
      const ids = [...new Set(buys.concat(sells).map((t) => t.item_id))];
      const live = {}, names = {};
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200).join(',');
        const [pr, it] = await Promise.all([getJSON(`${API}/commerce/prices?ids=${chunk}`).catch(() => []), getJSON(`${API}/items?ids=${chunk}`).catch(() => [])]);
        for (const p of pr) live[p.id] = { buy: p.buys.unit_price, sell: p.sells.unit_price };
        for (const x of it) names[x.id] = x.name;
      }
      const by = {};
      const add = (t, side) => { const o = (by[t.item_id] = by[t.item_id] || { id: t.item_id, buyQty: 0, sellQty: 0, open: [] });
        o.open.push({ side, p: t.price, q: t.quantity, t: Date.parse(t.created) || Date.now() });
        if (side === 'b') { o.buyQty += t.quantity; o.myBid = Math.max(o.myBid || 0, t.price); }
        else { o.sellQty += t.quantity; o.myAsk = Math.min(o.myAsk || Infinity, t.price); (o.asks = o.asks || {})[t.price] = (o.asks[t.price] || 0) + t.quantity; } };
      buys.forEach((t) => add(t, 'b')); sells.forEach((t) => add(t, 's'));
      for (const o of Object.values(by)) {
        const l = live[o.id] || {};
        o.name = names[o.id] || (D && D.items[o.id] && D.items[o.id][0]) || '#' + o.id;
        o.topBid = l.buy || 0; o.lowAsk = l.sell || 0;
        if (o.buyQty) o.bidOk = o.myBid >= o.topBid;
        if (o.sellQty) o.askOk = o.myAsk <= o.lowAsk;
      }
      const held = await loadHoldings(tok.permissions || [], by);
      MY = { ts: Date.now(), by, ...held };
    } catch (e) {
      myMsg = '<p class="muted small" title="Could not check your orders">' + ic('warn') + ' ' + esc(e.message) + '</p>'; MY = null; paintMine(); return;
    } finally { myBusy = false; }
    paintOrders();
  }
  // per-idea advice: compare the live top bid with the price this idea was worked out at
  // buy price each current idea was worked out at (set by render) — "is re-bidding still worth it?"
  let ideaLimit = {}, ideaSeason = {}, ideaSteady = {}, shownIds = new Set(), tpPin = null;
  function advice(o) {
    if (!o.buyQty || o.bidOk) return null;
    const limit = ideaLimit[o.id];
    if (!limit) return 'other';                       // not one of today's ideas: just report it
    return o.topBid + 1 <= limit ? 'rebid' : 'leave';
  }
  // ---- Your items: one model per item, used by To do, My items and the idea-card badges -----------
  // Every item you bid on, list, or hold for a season becomes ONE row carrying all of its actions,
  // so an item never shows up in two places. The details (prices, listings, window) live only in
  // the row's expandable panel.
  const ICON = { stop: ic('stop'), rebid: '↑', leave: ic('stop'), outbid: '✗', list: ic('sell'), relist: ic('sell') };
  const nn = (x) => Math.round(x).toLocaleString();
  const when = (a) => (a.sellNow ? ic('sell') + ' now' : ic('seasonal') + ' ~' + esc(a.sureWhen.replace(/^~/, '')));
  // Each action: k = kind, g = the To do group it goes in, t/sub/tip = its short text (idea-card badges and My
  // items), qty/from/to = what to do in numbers, worth = the gold it's about (after fees when selling;
  // the profit at stake when re-bidding), which decides whether it's worth a place in To do.
  function itemState(id) {
    const m = MY.by[id] || {}, a = seasonAdvice(id), sa = isSeasonal(a) ? a : null, o = ideaSeason[id];
    const name = m.name || (sa && sa.o.name) || (o && o.name) || (D && D.items[id] && D.items[id][0]) || '#' + id;
    const acts = [], stat = [];
    if (m.buyQty) {
      const stop = overStop(id), adv = advice(m), idea = ideaSeason[id] || ideaSteady[id];
      if (stop) {
        const q = Math.min(m.buyQty, stop.total - stop.qty);
        acts.push({ k: 'stop', g: 'cancel', qty: q, from: m.myBid, stop, t: `Cancel ${nn(q)}`, sub: '&gt; ' + ic('stop'), tip: `Cancel bids: ${nn(q)} over the stop point`, worth: q * m.myBid });
      } else if (m.bidOk) stat.push(['ok', ic('buy') + ' top', 'Your bid is on top']);
      else if (adv === 'rebid') {
        const to = m.topBid + 1, sellAt = idea ? (idea.kind === 'steady' ? idea.sell : idea.exp) : 0;
        acts.push({ k: 'rebid', g: 'bid', qty: m.buyQty, from: m.myBid, to, max: ideaLimit[id], t: `Re-bid ${coins(to)}`, sub: `${nn(m.buyQty)} left`, tip: `Re-bid at ${coinsTxt(to)}: ${nn(m.buyQty)} left to buy`,
          worth: Math.max(0, Math.round(m.buyQty * (TAX * sellAt - to))) });
      } else if (adv === 'leave') acts.push({ k: 'leave', g: 'cancel', qty: m.buyQty, from: m.myBid, max: ideaLimit[id], t: 'Cancel?', sub: `top ${coins(m.topBid)} &gt; max`, tip: `Leave or cancel the bid: the highest bid ${coinsTxt(m.topBid)} is over the max buy price`, worth: m.buyQty * m.myBid });
      else acts.push({ k: 'outbid', g: 'bid', qty: m.buyQty, from: m.myBid, to: m.topBid + 1, t: 'Outbid', sub: `top ${coins(m.topBid)} · you ${coins(m.myBid)}`, tip: `Outbid: highest bid ${coinsTxt(m.topBid)}, yours ${coinsTxt(m.myBid)}`, worth: m.buyQty * m.myBid });
    }
    if (m.sellQty && !(sa && !sa.sellNow)) {                  // ordinary listings: just stay cheapest
      if (m.askOk) stat.push(['ok', ic('sell') + ' cheapest', 'Your listing is the cheapest']);
      else {
        const to = Math.max(1, m.lowAsk - 1), drop = 1 - m.lowAsk / m.myAsk;   // a big gap often means one cheap seller: worth a look first
        acts.push({ k: 'relist', g: 'relist', qty: m.sellQty, from: m.myAsk, to, drop, t: `Relist ${coins(to)}`, sub: `${nn(m.sellQty)} @ ${coins(m.myAsk)}${drop > 0.15 ? ` <b class="warn">${ic('warn')} −${Math.round(drop * 100)}%</b>` : ''}`,
          tip: `Relist at ${coinsTxt(to)}: ${nn(m.sellQty)} listed at ${coinsTxt(m.myAsk)}${drop > 0.15 ? `. The cheapest is ${Math.round(drop * 100)}% below yours: check the listings first` : ''}`, worth: Math.round(TAX * m.sellQty * to) });
      }
    }
    if (sa) {                                                 // seasonal: list at the safe price, or wait
      const bad = sa.lowQty + sa.highQty;
      if (sa.need) acts.push({ k: 'list', g: 'list', qty: sa.need, to: sa.listAt, bad, t: `List ${nn(sa.need)} @ ${coins(sa.listAt)}`, sub: bad ? `✗ ${nn(bad)} ${sa.lowQty ? '↓' : '↑'}` : when(sa),
        tip: `List ${nn(sa.need)} at ${coinsTxt(sa.listAt)}${bad ? `, including ${nn(bad)} to cancel (${sa.lowQty ? 'too low' : 'above the peak'})` : ''}`, worth: Math.round(TAX * sa.need * sa.listAt) });
      else if (sa.okQty && !sa.sellNow) stat.push(['hold', when(sa), 'Waiting for the season']);
    }
    const worth = acts.reduce((t, x) => t + x.worth, 0);
    return { id, name, m, sa, o, acts, stat, worth, coin: worth };
  }
  // To do only lists what's worth handling: favourites, and items whose actions are worth at least this much
  // in total (30s by default). The rest fold into one line at the bottom.
  const minWorth = () => (S.tpMinWorth == null ? 3000 : +S.tpMinWorth);
  const worthy = (it) => isFav(it.id) || it.worth >= minWorth();
  let ITEMS = [];
  function buildItems() {
    if (!MY) { ITEMS = []; return; }
    const ids = new Set(Object.keys(MY.by).map(Number));
    for (const id of Object.keys(MY.held)) if (isSeasonal(seasonAdvice(+id))) ids.add(+id);
    ITEMS = [...ids].map(itemState).sort((x, y) => (y.acts.length > 0) - (x.acts.length > 0) || y.coin - x.coin || x.name.localeCompare(y.name));
  }
  const openCards = new Set();                       // which rows are expanded, kept across repaints
  function itemRowHTML(it) {
    const fest = (it.sa && it.sa.o.fest) || (it.o && it.o.fest);
    const doing = it.acts.length
      ? it.acts.map((x) => `<span class="a ${x.k}" title="${esc(x.tip || '')}">${ICON[x.k]} <b>${x.t}</b> <span class="muted">${x.sub}</span></span>`).join('')
      : it.stat.map(([c, t, tip]) => `<span class="pill ${c}" title="${esc(tip || '')}">${c === 'ok' ? '✓ ' : ''}${t}</span>`).join(' ');
    return `<details class="irow ${it.acts.length ? '' : 'done'}" data-okey="i:${it.id}" data-irow="${it.id}" ${openCards.has('i:' + it.id) ? 'open' : ''}>
      <summary><span class="nm">${fest ? `<span class="ftag" title="${esc(fest.n)}">${fest.e}</span> ` : ''}${esc(it.name)}</span><span class="do">${doing}</span></summary>
      ${detailHTML(it)}</details>`;
  }
  // The one place an item's numbers are shown.
  function detailHTML(it) {
    const { id, m, sa } = it, rows = [];
    const kv = (k, v) => v && rows.push(`<dt>${k}</dt><dd>${v}</dd>`);
    // label (symbol + short word), value, tooltip
    const kt = (k, v, tip) => v && rows.push(`<dt title="${esc(tip)}">${k}</dt><dd title="${esc(tip)}">${v}</dd>`);
    if (m.buyQty) {
      kt(ic('buy') + ' you', `${coins(m.myBid)} · ${nn(m.buyQty)} left`, 'Your bid · how many are left to buy');
      kt(ic('buy') + ' top', coins(m.topBid), 'Highest bid');
      if (ideaLimit[id]) kt('max buy', coins(ideaLimit[id]), "Max buy price: the idea's profit assumes you pay this or less");
    }
    const st = stopOf(id);
    if (st && st.qty > 0) kt(ic('stop') + ' stop', `${nn(st.total)} / ${nn(st.qty)}`, 'Held + listed + on order, vs what the sell window should take');
    if (sa) {
      const tag = { low: '<span class="tag bad" title="Too low">↓</span>', high: '<span class="tag bad" title="Above the peak">↑</span>', ok: '<span class="tag ok" title="In the price window">✓</span>' };
      kt(ic('held') + ' held', sa.have ? `${nn(sa.have)}${MY.heldExact ? '' : '≈'}` : '0', sa.have ? `Owned: ${countTxt(sa.have)}` : 'None outside the TP');
      kv(ic('sell') + ' listed', sa.groups.map((g) => `${nn(g.q)} @ ${coins(g.p)}${sa.sellNow ? '' : ' ' + tag[g.tag]}`).join(' · '));
      kt('window', `${ic('safe')} <b>${coins(sa.lo)}</b> – ${ic('peak')} ${coins(sa.hi)}`, 'Price window. Safe price: what it sold at for 4+ weeks in both of the last two seasons, so a listing there should sell. The window runs up to the usual peak; listings within 10% of it count as fine.');
      kt(ic('seasonal') + ' sells', sa.sellNow ? 'now' : `~${esc(sa.sureWhen.replace(/^~/, ''))}${sa.peakWhen !== sa.sureWhen ? ` · ${ic('peak')} ${esc(sa.peakWhen)}` : ''}`, sa.sellNow ? 'Now: the cheapest listing already pays the safe price' : 'When it sells at the safe price · usual peak');
      kt(ic('sell') + ' low', coins(sa.lowAsk), 'Cheapest listing now');
      if (sa.have) {
        const gain = Math.round(TAX * (sa.listAt - Math.max(1, sa.lowAsk - 1)) * sa.have), fee = Math.ceil(0.05 * sa.listAt * sa.have);
        kt(ic('coins') + ' get', `≈ ${coins(Math.round(TAX * sa.listAt * sa.have))}${gain > 0 ? ` · <span class="pg">+${coins(gain)}</span>` : ''} · fee ${coins(fee)}`,
          `You get ≈ ${coinsTxt(Math.round(TAX * sa.listAt * sa.have))} after fees${gain > 0 ? `, ${coinsTxt(gain)} more than selling today` : ''}. Listing fee ${coinsTxt(fee)} now, not refunded if you cancel.`);
      }
    } else if (m.sellQty) {
      kt(ic('sell') + ' yours', Object.entries(m.asks || {}).sort((x, y) => x[0] - y[0]).map(([p, q]) => `${nn(q)} @ ${coins(+p)}`).join(' · '), 'Your listings');
      kt(ic('sell') + ' low', coins(m.lowAsk), 'Cheapest listing now');
    }
    const links = [`<button class="link" data-copyname="${esc(it.name)}" title="Copy name for the TP search">⧉</button>`,
      it.o ? `<button class="link" data-tpcard="${id}" title="Idea card">${ic('seasonal')} ›</button>` : shownIds.has(id) ? `<button class="link" data-tpfocus="${id}" title="Idea">${ic('flip')} ›</button>` : '',
      `<a href="#" data-open="https://www.gw2bltc.com/en/item/${id}" title="gw2bltc chart">${ic('chart')}</a>`, `<a href="#" data-open="${esc(wikiURL(it.name))}" title="Wiki">${ic('wiki')}</a>`];
    return `<div class="idet"><dl class="kv">${rows.join('')}</dl><div class="obtn">${links.filter(Boolean).join(' ')}</div></div>`;
  }
  function paintOrders() {
    document.querySelectorAll('#tp-list [data-scard]').forEach((el) => {
      const id = el.dataset.scard, o = (el.dataset.skind !== 'flip' && ideaSeason[id]) || ideaSteady[id]; if (o) el.innerHTML = cardInner(id, freshFill(o), el.dataset.skind);
    });
    buildItems();
    const byId = new Map(ITEMS.map((it) => [it.id, it]));
    // idea cards only say "this one's yours" and link to its row: the details live there
    document.querySelectorAll('#tp-list .ob, #tp-list .mgo').forEach((el) => {
      const it = byId.get(+(el.dataset.ob || el.dataset.mgo));
      el.innerHTML = !it || (!it.acts.length && el.closest('.fcard')) ? '' : it.acts.length
        ? `<button class="pill bad golink" data-tpgo="${it.id}" title="Open in To do: ${esc(it.acts.map((x) => x.tip || x.t.replace(/<[^>]+>/g, '')).join(' · '))}">${ICON[it.acts[0].k]} ${it.acts[0].t}${it.acts.length > 1 ? ' +' + (it.acts.length - 1) : ''} ›</button>`
        : `<button class="pill ok golink" data-tpgo="${it.id}" title="Yours: open in My items">✓ ${ic('you')} ›</button>`;
    });
    const todo = ITEMS.filter((it) => it.acts.length && worthy(it));
    $('#tp-n-mine').textContent = MY && todo.length ? todo.length : '';
    paintMine();
  }
  // Mine: everything you have, in the order you act on it. What to do now (cards, grouped by the move),
  // then the items you watch (★, with their charts), then everything else you hold, list or bid on.
  // Searching here lists every Trading Post item, to ☆ one and watch it.
  function paintMine() {
    const box = $('#tp-orders');
    if (S.tpView !== 'mine') return;
    const q = words($('#tp-search').value), out = [];
    if (q && q.length && D) out.push(searchMore(q, new Set(), true));
    if (!S.apiKey) out.push('<p class="empty small" title="Add an API key with the tradingpost permission (plus inventories and characters for exact counts) in the Mastery tab to see your orders and items">Key with <span class="chip">tradingpost</span> in Mastery for your orders</p>');
    else if (!MY) out.push(myMsg || '<p class="muted small" title="Checking your Trading Post">Checking…</p>');
    else {
      const buys = ITEMS.filter((it) => it.m.buyQty), plain = ITEMS.filter((it) => it.m.sellQty && !(it.sa && !it.sa.sellNow));
      const waiting = ITEMS.filter((it) => it.stat.some(([c]) => c === 'hold')).length;
      const pick = `<select id="tp-minworth" class="small" title="To do lists favourites and moves worth at least this in total; smaller ones stay in the list below. Worth = what a listing brings in after fees, the gold a bid ties up, or the profit at stake when re-bidding.">${WORTHS.map(([v, l]) => `<option value="${v}" ${v === minWorth() ? 'selected' : ''}>≥ ${l}</option>`).join('')}</select>`;
      out.push(`<div class="ohead small"><span class="muted" title="Checked ${fmtWhen(MY.ts)}">checked ${fmtWhen(MY.ts)}</span> <button class="link" id="tp-orders-refresh" title="Check again (GW2 updates your orders every ~5 min)">↻</button>
      ${buys.length ? `<span class="pill ${buys.every((it) => it.m.bidOk) ? 'ok' : 'bad'}" title="Bids on top">${ic('buy')} ${buys.filter((it) => it.m.bidOk).length}/${buys.length}</span>` : ''}
      ${plain.length ? `<span class="pill ${plain.every((it) => it.m.askOk) ? 'ok' : 'bad'}" title="Listings that are the cheapest">${ic('sell')} ${plain.filter((it) => it.m.askOk).length}/${plain.length}</span>` : ''}
      ${waiting ? `<span class="pill hold" title="Waiting for the season">waiting ${waiting}</span>` : ''}
      ${MY.heldExact ? '' : '<span class="muted" title="Owned counts are estimated from your last 90 days of trades: add inventories (and characters) to your key for exact counts">' + ic('held') + '≈</span>'}<span class="grow"></span>${pick}</div>`);
      out.push(todoHTML());
    }
    out.push(watchHTML());
    if (MY) {
      const rest = ITEMS.filter((it) => !isFav(it.id) && !(it.acts.length && worthy(it)));   // not already a card above
      if (rest.length) out.push(`<section class="tdg rest"><h3 title="Everything else you hold for a season, list or bid on, including moves too small for To do">${ic('mine')} Other <span class="n">${rest.length}</span></h3><div class="irows">${rest.map(itemRowHTML).join('')}</div></section>`);
    }
    box.innerHTML = out.join('');
    if (D && Object.keys(favs()).length) ensureFavData();
  }
  function watchHTML() {
    if (!D) return '';
    const os = Object.keys(favs()).map((id) => ideaSteady[id] || flipOf(id)).filter(Boolean)
      .sort((a, b) => position(b) - position(a) || a.name.localeCompare(b.name));
    if (!os.length) return '<p class="empty small" title="Search an item above and tap ☆ to watch it here, with its price chart and your trades">★ ∅ · search + ☆</p>';
    return `<section class="tdg watch"><h3 title="Items you watch (★): what you have of each, and its last 90 days with your trades">★ Watching <span class="n">${os.length}</span></h3><div class="cards">${os.map(favCardHTML).join('')}</div></section>`;
  }
  // ---- To do: one card per action, grouped by what you do in game -----------------------------
  // Cancel first (it frees gold), then relist, list, re-bid. Each card says the move in numbers
  // (how many, from what price to what) and draws where your order sits against the market.
  const GROUPS = [['cancel', 'Cancel', ic('stop'), 'Cancel these orders'], ['relist', 'Relist', ic('sell'), 'Undercut: cancel and list again 1c under the cheapest'],
    ['list', 'List', ic('sell'), 'Seasonal: list at the safe price'], ['bid', 'Re-bid', ic('buy'), 'Outbid: cancel and bid 1c over the top']];
  const WORTHS = [[0, 'all'], [1000, '10s'], [3000, '30s'], [10000, '1g'], [50000, '5g']];
  function todoHTML() {
    const big = ITEMS.filter((it) => it.acts.length && worthy(it));
    let html = '';
    for (const [g, label, icon, tip] of GROUPS) {
      const rows = [];
      for (const it of big) for (const a of it.acts) if (a.g === g) rows.push([it, a]);
      if (!rows.length) continue;
      rows.sort((x, y) => isFav(y[0].id) - isFav(x[0].id) || y[1].worth - x[1].worth);
      const tot = rows.reduce((t, [, a]) => t + a.worth, 0);
      html += `<section class="tdg ${g}"><h3 title="${esc(tip)} · worth ${esc(coinsTxt(tot))} in total">${icon} ${label} <span class="n">${rows.length}</span><span class="tdsum">${bigCoins(sv(tot))}</span></h3>`
        + rows.map(([it, a]) => todoCard(it, a)).join('') + '</section>';
    }
    return html;
  }
  function todoCard(it, a) {
    const fest = (it.sa && it.sa.o.fest) || (it.o && it.o.fest), key = `t:${it.id}:${a.k}`;
    const q = `<b class="q">${nn(a.qty)}</b>`, to = (c) => `<b class="to">${coins(c)}</b>`, was = (c) => `<span class="was">${coins(c)}</span>`;
    let move = '', note = '';
    if (a.k === 'relist') { move = `${q} ${was(a.from)} → ${to(a.to)}`; if (a.drop > 0.15) note = chip('bad', `${ic('warn')} −${Math.round(a.drop * 100)}%`, 'The cheapest listing is far below yours: one cheap seller? Check the listings before matching it'); }
    else if (a.k === 'list') { move = `${q} @ ${to(a.to)}`; note = (a.bad ? chip('bad', `✗ ${nn(a.bad)}`, `Cancel ${nn(a.bad)} listed ${it.sa.lowQty ? 'too low' : 'above the peak'} and list them again at this price`) : '') + chip(it.sa.sellNow ? 'ok' : 'hold', when(it.sa), it.sa.sellNow ? 'The cheapest listing already pays the safe price: sell now' : 'When it sells at the safe price'); }
    else if (a.k === 'rebid' || a.k === 'outbid') { move = `${q} ${was(a.from)} → ${to(a.to)}`; if (a.k === 'outbid') note = chip('warn', '?', 'Not one of the current ideas: re-bid only if you still want it'); }
    else if (a.k === 'stop') { move = `${q} ${ic('buy')} @ ${coins(a.from)}`; note = chip('bad', `&gt; ${ic('stop')} ${nn(a.stop.qty)}`, `You'd have ${nn(a.stop.total)}; the sell window only takes ${nn(a.stop.qty)}`); }
    else if (a.k === 'leave') { move = `${q} ${ic('buy')} @ ${coins(a.from)}`; note = chip('bad', `top &gt; max`, `The top bid ${coinsTxt(it.m.topBid)} is over the max buy price ${coinsTxt(a.max || 0)}: the idea no longer pays`); }
    return `<details class="tdc ${a.g}" data-okey="${key}" data-irow="${it.id}" ${openCards.has(key) ? 'open' : ''}>
      <summary><div class="tdh"><span class="nm">${isFav(it.id) ? '<span class="fv" title="Favourite">★</span> ' : ''}${fest ? `<span class="ftag" title="${esc(fest.n)}">${fest.e}</span> ` : ''}${esc(it.name)}</span>
        <span class="tdw" title="Worth: ${esc(a.tip)}">${coins(sv(a.worth) || a.worth)}</span></div>
        <div class="tdo" title="${esc(a.tip)}">${move} ${note}</div>
        ${a.k === 'stop' ? qtyBar(it, a) : ladder(it, a)}</summary>
      ${detailHTML(it)}</details>`;
  }
  // a price in the fewest characters, for chart labels: 1g23 · 45s · 12c
  const shortC = (c) => { c = Math.round(c); const g = Math.floor(c / 1e4), s = Math.floor((c % 1e4) / 100);
    return g ? (g >= 100 || !s ? `${g}g` : `${g}g${String(s).padStart(2, '0')}`) : s ? `${s}s${c % 100 && s < 10 ? String(c % 100).padStart(2, '0') : ''}` : `${c}c`; };
  // Price ladder: one line from cheap (left) to dear (right). Your orders are dots (bigger = more), the market's
  // top bid and cheapest listing are ticks, the price to move to is the white line, and for a seasonal item
  // the gold band is the window it sells in.
  function ladder(it, a) {
    const m = it.m, marks = [];
    const you = (p, q, bad) => marks.push({ v: p, c: 'you', q, bad });
    if (a.g === 'relist' || a.g === 'list') {
      if (a.g === 'list') for (const g of it.sa.groups) you(g.p, g.q, g.tag !== 'ok');
      else for (const [p, q] of Object.entries(m.asks || {})) you(+p, q, +p > a.to);
      if (m.lowAsk) marks.push({ v: m.lowAsk, c: 'ask', l: shortC(m.lowAsk), tip: 'Cheapest listing' });
      if (m.topBid || (D && D.items[it.id])) { const tb = m.topBid || D.items[it.id][1]; marks.push({ v: tb, c: 'bid', l: shortC(tb), tip: 'Top bid' }); }
    } else {
      you(a.from, a.qty, true);
      if (m.topBid) marks.push({ v: m.topBid, c: 'bid', l: shortC(m.topBid), tip: 'Top bid' });
      if (m.lowAsk || (D && D.items[it.id])) { const la = m.lowAsk || D.items[it.id][2]; marks.push({ v: la, c: 'ask', l: shortC(la), tip: 'Cheapest listing' }); }
      if (a.max) marks.push({ v: a.max, c: 'max', l: 'max', tip: `Max buy price ${coinsTxt(a.max)}` });
    }
    if (a.to) marks.push({ v: a.to, c: 'to', l: shortC(a.to), tip: 'Move to' });
    const band = a.g === 'list' ? [it.sa.lo, it.sa.hi] : null;
    const vals = marks.map((x) => x.v).concat(band || []).filter((v) => v > 0);
    if (vals.length < 2) return '';
    let lo = Math.min(...vals), hi = Math.max(...vals); const pad = (hi - lo || hi * 0.1) * 0.08; lo -= pad; hi += pad;
    const W = 320, H = 40, L = 6, R = 6, Y = 20, x = (v) => (L + ((v - lo) / (hi - lo)) * (W - L - R)).toFixed(1);
    let svg = `<line x1="${L}" x2="${W - R}" y1="${Y}" y2="${Y}" class="trk"/>`;
    if (band) svg += `<rect x="${x(band[0])}" y="${Y - 7}" width="${Math.max(2, x(band[1]) - x(band[0]))}" height="14" rx="3" class="band"><title>Sells ${coinsTxt(band[0])}–${coinsTxt(band[1])}</title></rect>`;
    const t = marks.find((k) => k.c === 'to');
    for (const k of marks.filter((k) => k.c === 'you')) {
      const r = (3 + Math.min(5, Math.log10(k.q + 1) * 2)).toFixed(1);
      if (t && k.bad) svg += `<line x1="${x(k.v)}" x2="${x(t.v)}" y1="${Y}" y2="${Y}" class="mv"/>`;
      svg += `<circle cx="${x(k.v)}" cy="${Y}" r="${r}" class="you ${k.bad ? 'bad' : 'ok'}"><title>You: ${nn(k.q)} @ ${coinsTxt(k.v)}</title></circle>`;
    }
    // labels: market ticks below the line, the move-to price above; a label too close to the last is dropped
    const below = marks.filter((k) => k.c !== 'you' && k.c !== 'to').sort((p, q) => p.v - q.v); let last = -99;
    for (const k of below) {
      svg += `<line x1="${x(k.v)}" x2="${x(k.v)}" y1="${Y - 6}" y2="${Y + 6}" class="${k.c}"><title>${esc(k.tip)}: ${coinsTxt(k.v)}</title></line>`;
      if (+x(k.v) - last > 30) { svg += `<text x="${x(k.v)}" y="${H - 2}" class="lbl ${k.c}" text-anchor="middle">${k.l}</text>`; last = +x(k.v); }
    }
    if (t) svg += `<line x1="${x(t.v)}" x2="${x(t.v)}" y1="${Y - 9}" y2="${Y + 9}" class="to"/><text x="${Math.min(W - 16, Math.max(16, +x(t.v)))}" y="9" class="lbl to" text-anchor="middle">${t.l}</text>`;
    return `<svg class="ladder" viewBox="0 0 ${W} ${H}" title="Price ladder: dots = your orders (red = to move), white = the price to move to, green tick = top bid, gold tick = cheapest listing${band ? ', gold band = the seasonal sell window' : ''}${a.max ? ', red tick = max buy price' : ''}">${svg}</svg>`;
  }
  // Over the stop point: what you have, list and bid on, against what the sell window takes.
  function qtyBar(it, a) {
    const m = it.m, have = MY.held[it.id] || 0, listed = m.sellQty || 0, bids = m.buyQty || 0, st = a.stop;
    const top = Math.max(st.total, st.qty) * 1.04 || 1, W = 320, H = 30, w = (n) => ((n / top) * (W - 8)).toFixed(1);
    let x0 = 4, svg = '';
    for (const [n, c, l] of [[have, 'held', 'held'], [listed, 'ask', 'listed'], [bids, 'bid', 'bids']]) {
      if (!n) continue; svg += `<rect x="${x0.toFixed(1)}" y="8" width="${w(n)}" height="10" class="${c}"><title>${nn(n)} ${l}</title></rect>`; x0 += +w(n);
    }
    svg += `<rect x="${(4 + +w(st.qty)).toFixed(1)}" y="6" width="${w(st.total - st.qty)}" height="14" class="over"/><line x1="${(4 + +w(st.qty)).toFixed(1)}" x2="${(4 + +w(st.qty)).toFixed(1)}" y1="3" y2="23" class="max"/>`
      + `<text x="${(4 + +w(st.qty)).toFixed(1)}" y="${H - 1}" class="lbl max" text-anchor="middle">${nn(st.qty)}</text>`;
    return `<svg class="ladder" viewBox="0 0 ${W} ${H}" title="Held (grey) + listed (gold) + bids (green) against the stop point (red line): the red part is more than the sell window should take">${svg}</svg>`;
  }
  // Three views: Mine (what you have, to do first), Invest (seasonal holds by festival), Flip (steady flips).
  const VIEWS = ['mine', 'invest', 'flip'];
  function setView(v) {
    S.tpView = VIEWS.includes(v) ? v : 'mine';
    const tp = $('#tp');
    for (const k of VIEWS) tp.classList.toggle('view-' + k, S.tpView === k);
    tp.classList.toggle('view-ideas', S.tpView !== 'mine');
    document.querySelectorAll('#tp [data-tpview]').forEach((b) => b.classList.toggle('on', b.dataset.tpview === S.tpView));
    $('#tp-search').placeholder = S.tpView === 'mine' ? 'Search items to watch…' : 'Search items…';
    render(); paintMine();
  }
  // older views: To do and My items are now Mine; Ideas splits into Invest and Flip by its old tab
  if (S.tpView === 'todo' || S.tpView === 'sell') S.tpView = 'mine';
  if (S.tpView === 'ideas') S.tpView = S.tpTab === 'steady' ? 'flip' : 'invest';
  if (S.tpTab && !['all', 'season', 'steady', 'fav'].includes(S.tpTab)) S.tpSub = S.tpTab;
  for (const k of ['tpTab', 'tpKindSel', 'tpFestSel', 'tpKind', 'tpFest']) delete S[k];
  document.addEventListener('click', (e) => {
    const b = e.target.closest('#tp [data-tpview]'); if (!b) return;
    tpPin = null; setView(b.dataset.tpview); store.save();
  });
  setView(S.tpView || (S.apiKey ? 'mine' : 'invest'));
  document.addEventListener('click', (e) => { if (e.target.id === 'tp-orders-refresh') loadMyOrders(); });
  document.addEventListener('change', (e) => { if (e.target.id === 'tp-minworth') { S.tpMinWorth = +e.target.value; store.save(); paintOrders(); } });
  document.addEventListener('toggle', (e) => {
    const d = e.target; if (!d.dataset || !d.dataset.okey) return;
    if (d.open) openCards.add(d.dataset.okey); else openCards.delete(d.dataset.okey);
  }, true);
  document.addEventListener('click', (e) => { if (e.target.closest('#tp [data-tpmore]')) { moreN += 100; renderKeep(); paintMine(); } });
  // ☆/★ on a card or a search hit: add or remove a favourite
  document.addEventListener('click', (e) => {
    const b = e.target.closest('#tp [data-fav]'); if (!b) return;
    e.preventDefault(); e.stopPropagation();
    const fav = favs(), id = b.dataset.fav;
    if (fav[id]) { delete fav[id]; toast(`Removed "${b.dataset.name}" from favourites`); }
    else { fav[id] = b.dataset.name; toast(`★ Added "${b.dataset.name}" to favourites`); track(id); }
    store.save(); renderKeep(); paintMine();
  }, true);
  const flash = (el) => { if (!el) return; el.scrollIntoView({ block: 'start', behavior: 'smooth' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1600); };
  // idea card → its row; row → its idea card
  document.addEventListener('click', (e) => {
    const g = e.target.closest('[data-tpgo]'); if (!g) return;
    e.preventDefault(); e.stopPropagation();
    const id = +g.dataset.tpgo, it = ITEMS.find((x) => x.id === id);
    if (!(it && it.acts.length && worthy(it))) openCards.add('i:' + id);
    setView('mine'); store.save();
    flash(document.querySelector(`#tp-orders [data-irow="${id}"]`));
  }, true);
  document.addEventListener('click', (e) => {
    const c = e.target.closest('[data-tpcard]'); if (!c) return;
    e.preventDefault(); e.stopPropagation();
    const id = +c.dataset.tpcard, o = ideaSeason[id]; if (!o) return;
    S.tpSub = subOf(o); tpPin = id; $('#tp-search').value = ''; S.tpSearch = '';
    setView('invest'); store.save();
    flash(document.querySelector(`#tp-list .tcard[data-focus="${id}"]`));
  }, true);
  document.addEventListener('click', (e) => {
    const f = e.target.closest('[data-tpfocus]'); if (!f) return;
    S.tpFocus = +f.dataset.tpfocus; setView(ideaSeason[S.tpFocus] ? 'invest' : 'flip'); store.save(); flash(document.querySelector('#tp-list .focus'));
  });
  document.addEventListener('click', (e) => {
    if (e.target.id === 'tp-unfocus') { S.tpFocus = null; store.save(); renderKeep(); return; }
    const c = e.target.closest('#tp-list .tcard[data-focus]');
    if (!c || e.target.closest('[data-copyname]')) return;
    S.tpFocus = +c.dataset.focus; store.save(); render();
    const f = document.querySelector('#tp-list .focus'); if (f) f.scrollIntoView({ block: 'start', behavior: 'smooth' });
  });

  // ---- wiring ------------------------------------------------------------------------
  $('#tp-hold').value = String(S.tpHold);
  $('#tp-regular').checked = !!S.tpRegular;
  const helpShow = () => { $('#tp-intro').classList.toggle('hidden', !S.tpHelp); $('#tp-help').classList.toggle('on', !!S.tpHelp); };
  $('#tp-help').addEventListener('click', () => { S.tpHelp = !S.tpHelp; store.save(); helpShow(); });
  helpShow();
  $('#tp-sellbuf').value = String(sellBuf());
  $('#tp-sellbuf').addEventListener('change', (e) => { S.tpSellBuf = +e.target.value; store.save(); render(); });
  $('#tp-hold').addEventListener('change', (e) => { S.tpHold = +e.target.value; store.save(); render(); });
  $('#tp-regular').addEventListener('change', (e) => { S.tpRegular = e.target.checked; store.save(); render(); });
  remember('#tp-search', 'tpSearch');
  let searchT = null;
  const searchNow = () => { render(); paintMine(); };
  $('#tp-search').addEventListener('input', () => { clearTimeout(searchT); searchT = setTimeout(searchNow, 180); });
  $('#tp-search').addEventListener('keydown', (e) => { if (e.key === 'Enter') { clearTimeout(searchT); searchNow(); e.target.blur(); } });
  $('#tp-sort').value = S.tpSort || 'plan';
  S.tpBudget = S.tpBudget || 300; S.tpChecks = S.tpChecks || 2;
  $('#tp-budget').value = S.tpBudget; $('#tp-checks').value = String(S.tpChecks);
  $('#tp-budget').addEventListener('change', (e) => { S.tpBudget = Math.max(1, +e.target.value || 300); store.save(); render(); });
  S.tpSlots = S.tpSlots || 10; $('#tp-slots').value = String(S.tpSlots);
  $('#tp-slots').addEventListener('change', (e) => { S.tpSlots = +e.target.value; store.save(); render(); });
  $('#tp-checks').addEventListener('change', (e) => { S.tpChecks = +e.target.value; store.save(); render(); });
  $('#tp-sort').addEventListener('change', (e) => { S.tpSort = e.target.value; store.save(); render(); });
  document.getElementById('tp').addEventListener('click', (e) => {
    const u = e.target.closest('[data-tpsub]'); if (!u) return;
    S.tpSub = u.dataset.tpsub;
    tpPin = null;
    store.save();
    render();
  });
  $('#tp-refresh').addEventListener('click', () => { refresh(false); loadMyOrders(); });
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-copyname]');
    if (!b) return;
    if (hasNative) native('copy', { text: b.dataset.copyname }); else navigator.clipboard && navigator.clipboard.writeText(b.dataset.copyname);
    toast('Copied "' + b.dataset.copyname + '" — paste it in the Trading Post search');
  });

  let opened = false;
  // Crafting's buy list: open the Trading Post at Mine with the item searched, to see its prices and ☆ it.
  window.tpShowItem = (name) => {
    $('#tp-search').value = name; S.tpSearch = name; moreQ = '';
    S.tpView = 'mine'; store.save();
    document.querySelector('.tab[data-tab=tp]').click();
    setView('mine'); window.scrollTo(0, 0);
  };
  window.tpOpen = async () => {
    if (opened) { if (!MY || Date.now() - MY.ts > 5 * 6e4) loadMyOrders(); return; }
    opened = true;
    st('Loading…');
    await loadData();
    st('');
    loadMyOrders();
    if (!D) { refresh(true); return; }
    render();
    if (Date.now() - D.ts > 12 * 36e5 || D.dates.length < WEEKS) refresh(false);
    else if (!D.all) fetchAll().then((a) => { if (D && !D.all) { D.all = a; saveHistory(); if ($('#tp-search').value.trim()) renderKeep(); } }).catch(() => {});   // stale (prices + any new week), or an older cache with less history
  };
  if (S.tab === 'tp') document.querySelector('.tab[data-tab=tp]').click();
})();
