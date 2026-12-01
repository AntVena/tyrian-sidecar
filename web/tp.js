// SPDX-License-Identifier: GPL-3.0-or-later
/* Trading Post: seasonal investment ideas + steady (non-seasonal) flips.
   Uses DataWars2 (api.datawars2.ie, CORS-open): one request gives every item's daily averages
   for a date, so we keep ~2 years of WEEKLY snapshots (mid price) for actively traded items and
   compare: "where was this item at this time last year / the year before, and how high did it go
   in the following N weeks?"  Only new weeks are downloaded on later refreshes.
   Steady flips: items whose buy/sell gap paid after fees in most of the last 26 weekly snapshots.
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

  const FESTIVALS = [   // [name, emoji, from MM-DD, to MM-DD] by when prices peaked
    ['Wintersday', '🎄', '11-28', '01-12'], ['Lunar New Year', '🧧', '01-20', '02-25'],
    ['Super Adventure Festival', '🍄', '03-20', '04-30'], ['Dragon Bash', '🐉', '06-01', '07-15'],
    ['Four Winds', '🌬️', '07-16', '08-31'], ['Halloween', '🎃', '10-01', '11-15'],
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
  const festWhen = (d) => (d === 0 ? 'now' : d <= 13 ? `in ${d}d` : d <= 62 ? `in ${Math.round(d / 7)} wk` : `in ${Math.round(d / 30.4)} mo`);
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
      const items = {};
      for (const i of live) {
        if (((i['7d_sell_sold'] || 0) >= 50 || (i['7d_buy_sold'] || 0) >= 50) && (i.buy_price || 0) >= 20 && (i.sell_price || 0) > 0)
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
      D = { v: TP_VERSION, ts: Date.now(), dates, items, mid, bb, ss };
      memo = {};
      saveHistory();
      st('');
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
  function analyseSteadyRaw() {
    const out = [];
    for (const [id, [name, buy, sell, sold7, bsold7]] of Object.entries(D.items)) {
      if (buy < 30 || sold7 < 140 || bsold7 < 140) continue;          // both sides trade 20+/day
      const b = D.bb[id], s = D.ss[id]; if (!b) continue;
      let n = 0, good = 0; const mids = [];
      for (let j = 0; j < b.length; j++) if (b[j] && s[j]) {
        n++; mids.push((b[j] + s[j]) / 2);
        if ((TAX * s[j] - b[j]) / b[j] >= 0.05) good++;
      }
      if (n < 20 || good / n < 0.8) continue;                          // gap paid in 80%+ of weeks
      mids.sort((x, y) => x - y);
      const drift = (buy + sell) / 2 / mids[n >> 1];
      if (drift < 0.85 || drift > 1.15) continue;                      // not trending away right now
      const bid = buy + 1, ask = sell - 1, profit = Math.round(TAX * ask - bid), roi = profit / bid;
      if (roi < 0.05) continue;
      out.push({ kind: 'steady', id: +id, name, buy: bid, sell: ask, profit, roi, good, n, sold7, bsold7, b, s });
    }
    return out;
  }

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
    return { v: 2, ts: Date.now(), perH, topH, est: Math.max(1, perH * topH), sPerH, lowH, sEst: Math.max(1, sPerH * lowH) };
  }
  const rate = (x) => (x >= 10 ? Math.round(x).toLocaleString() : x.toFixed(1));
  const lifeTxt = (hrs) => (hrs < 1 ? 'under an hour' : hrs >= 24 ? 'a day or more' : `~${Math.round(hrs)}h`);
  function fillHTML(fd, profit) {
    if (!fd) return 'Order size: not enough recent hourly data';
    const n = niceCount(fd.est);
    let html = `<b>Order ~${n.toLocaleString()}</b> <span class="muted">· ~${rate(fd.perH)}/h sell into buy orders and a top bid usually lasts ${lifeTxt(fd.topH)} before it's outbid`
      + (profit > 0 ? ` · ≈ ${coins(profit * n)} per order` : '') + '</span>';
    // sell side: a data point, not part of the ranking
    const per = niceCount(fd.sEst), relists = Math.max(1, Math.ceil(n / per));
    const effort = relists <= 2 ? 'easy' : relists <= 6 ? 'some' : 'slow';
    const perList = profit > 0 ? ` · ≈ ${coins(profit * Math.min(per, n))} per listing` : '';
    html += `<div class="sellside ${effort}"><b>Sell ~${Math.min(per, n).toLocaleString()} per listing</b>`
      + ` <span class="muted">before you're undercut (~${rate(fd.sPerH)}/h bought from listings; the cheapest listing usually lasts ${lifeTxt(fd.lowH)})`
      + ` → ${relists === 1 ? 'one listing clears the order' : `~${relists} listings to sell all ${n.toLocaleString()}`}${perList}</span></div>`;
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
    if (!fd) return '🛒 <b>Buy a small batch</b> <span class="muted">(not enough recent data to size the order)</span>';
    const so = a.id && ideaSeason[a.id];
    if (so) {
      const z = seasonSize(so, fd);
      if (z.qty < 1) return '🛑 <b>Skip</b> <span class="muted">— it sells too slowly to clear even one batch in the sell window</span>';
      return `🛒 <b>Buy up to ${z.qty.toLocaleString()}</b>${a.when ? ` ${a.when}` : ''} · max ${coins(+a.price)} each → <b>sell</b>${a.sellwhen ? ` ${a.sellwhen}` : ''} at ~${coins(+a.sell)}`
        + ` · ≈ <b class="pg">${coins(z.profit)}</b> profit <span class="muted">(stops at ${Math.round(sellBuf() * 100)}% of what the sell window absorbs)</span>`;
    }
    const n = niceCount(fd.est), per = Math.min(niceCount(fd.sEst), n), listings = Math.max(1, Math.ceil(n / per));
    const profit = +a.profit;
    return `🛒 <b>Buy ${n.toLocaleString()}</b>${a.when ? ` ${a.when}` : ''} · <span title="Max buy price: the profit shown assumes you pay this or less">max ${coins(+a.price)} each</span>`
      + ` → <b>sell</b>${a.sellwhen ? ` ${a.sellwhen}` : ''} at ~${coins(+a.sell)}`
      + ` in ${listings === 1 ? 'one listing' : `~${listings} listings`}`
      + (profit > 0 ? ` · ≈ <b class="pg">${coins(profit * n)}</b> profit` : '');
  }
  function paintFillFor(id) {
    const fd = FILL[id];
    if (!(fd && (fd.none || fd.v === 2) && Date.now() - fd.ts < FILL_TTL)) return false;
    document.querySelectorAll(`#tp-list .fill[data-fill="${id}"]`).forEach((el) => {
      el.innerHTML = fd.none ? fillHTML(null) : fillHTML(fd, +el.dataset.profit);
      const act = el.closest('.tpi') && el.closest('.tpi').querySelector('.act');
      if (act) act.innerHTML = actHTML(fd.none ? null : fd, act.dataset);
    });
    document.querySelectorAll(`#tp-list [data-scard="${id}"]`).forEach((el) => {
      const o = ideaSeason[id]; if (o) el.innerHTML = bigCardInner(o, fd.none ? null : fd);
    });
    paintTotals();
    // cards: "Buy N" and the per-order profit
    document.querySelectorAll(`#tp-list [data-cbn="${id}"]`).forEach((el) => { el.textContent = fd.none ? 'a few' : niceCount(fd.est).toLocaleString(); });
    document.querySelectorAll(`#tp-list [data-cpr="${id}"]`).forEach((el) => {
      if (!fd.none) el.innerHTML = `≈ <b>${coins(Math.round(+el.dataset.profit * niceCount(fd.est) / 100) * 100)}</b> per order`;
    });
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
  function coins(c) {
    c = Math.round(c); const neg = c < 0; c = Math.abs(c);
    const g = Math.floor(c / 10000), s = Math.floor((c % 10000) / 100), cu = c % 100;
    const parts = [];
    if (g) parts.push(`<span class="g">${g.toLocaleString()}g</span>`);
    if ((g && (s || cu)) || (!g && s)) parts.push(`<span class="s">${s}s</span>`);
    if (cu || (!g && !s)) parts.push(`<span class="c">${cu}c</span>`);
    return (neg ? '−' : '') + parts.join(' ');
  }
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
  const freshFill = (o) => { const f = FILL[o.id]; return f && !f.none && f.v === 2 && Date.now() - f.ts < FILL_TTL ? f : null; };
  const proxyEst = (o) => (Math.min(o.sold7, o.bsold7 || o.sold7) / 7 / 24) * 6;   // until estimated: ~6h of fills
  const perOrder = (o) => { const f = freshFill(o); return o.profit * niceCount(f ? f.est : proxyEst(o)); };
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
  const dayRates = (fd) => {
    const c = +S.tpChecks || 2;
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
    return p.steady
      ? `<div class="planl">📦 <b>Your plan:</b> flip ~${per} a day for a week (${p.qty.toLocaleString()} total) · ~${coins(sv(p.capital))} tied up in stock → ≈ <b>${coins(sv(p.profit))}</b> profit/week${p.partial ? ' <span class="muted">(budget-limited)</span>' : ''}</div>`
      : `<div class="planl">📦 <b>Your plan:</b> buy ${p.qty.toLocaleString()} over ~${p.buyDays} days (~${per} a day) · ${coins(sv(p.capital))} in → ≈ <b>${coins(sv(p.profit))}</b> profit${p.partial ? ' <span class="muted">(budget-limited)</span>' : ''}</div>`;
  }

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
    const q = $('#tp-search').value.trim().toLowerCase(), regOnly = $('#tp-regular').checked;
    const all = analyse(H);
    const inSeason = new Set(all.map((o) => o.id));
    const allSteady = analyseSteady().filter((o) => !inSeason.has(o.id));
    const tab = tpTab(), sub = tab === 'season' ? tpSub() : 'all';
    const wantSeason = tab !== 'steady', wantSteady = tab !== 'season';
    $('#tp').classList.toggle('steady-only', !wantSeason);
    const seasonal = !wantSeason ? [] : all.filter((o) => (!regOnly || o.regular) && (sub === 'all' || subOf(o) === sub));
    const steady = !wantSteady ? [] : allSteady;
    const counts = { season: 0, steady: allSteady.length };
    for (const o of all) if (!regOnly || o.regular) { counts[subOf(o)] = (counts[subOf(o)] || 0) + 1; counts.season++; }
    counts.all = counts.season + counts.steady;
    renderTabs(counts);
    const total = seasonal.length + steady.length;
    ideaLimit = {}; for (const o of seasonal.concat(steady)) ideaLimit[o.id] = o.kind === 'steady' ? o.buy : o.buyAt;
    ideaSeason = {}; for (const o of all) ideaSeason[o.id] = o;      // every seasonal item, whatever the filters
    const list = seasonal.concat(steady).filter((o) => !q || o.name.toLowerCase().includes(q))
      .sort(SORTS[$('#tp-sort').value] || SORTS.roi);
    const sortBy = $('#tp-sort').value;
    $('#tp').classList.toggle('plan-mode', sortBy === 'plan');
    list.forEach((o) => { delete o.plan; });
    let planHead = '';
    if (sortBy === 'plan') {
      // order sizes for the best ~100 by return, then spread the budget over them
      const need = list.slice(0, 100).filter((o) => !freshFill(o) && !(FILL[o.id] && FILL[o.id].none && Date.now() - FILL[o.id].ts < FILL_TTL));
      if (need.length) estimateThenRender(need);
      const P = makePlan(list.slice(0, 100));
      list.length = 0; list.push(...P.rows);
      const g = (c) => coins(sv(c));
      const pq = P.rows.reduce((t, o) => t + (o.plan.steady ? 0 : o.plan.qty), 0), pi = P.rows.reduce((t, o) => t + (o.plan.steady ? 0 : o.plan.capital), 0);
      planHead = `<div class="plansum">💰 <b>Plan for ${g(P.budget)}</b>: ${P.rows.length} items · <b>${g(P.invested)}</b> invested${pq ? ` <span class="muted">(seasonal avg ${coins(pi / pq)}/item)</span>` : ''} → ≈ <b class="pg">${g(P.profit)}</b> expected profit total
        <div class="small muted">${need.length ? `Still estimating order sizes for ${need.length} more items; the plan will update. ` : ''}Seasonal profits arrive when you sell (see each sell window); flip profits are per week of flipping.
        ${P.budget - P.invested > 10000 && !need.length ? ` <b>${g(P.budget - P.invested)} can't be put to work</b> with ${+S.tpSlots || 10} items at this checking rate (they only absorb ~${g(P.room)}) — juggle more items or check more often to use it.` : ''}</div></div>`;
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
    $('#tp-list').innerHTML = festHead(sub) + planHead + `<p class="small muted">Showing ${list.length} of ${total} items · prices as of ${fmtWhen(D.ts)}${Date.now() - D.ts > 12 * 36e5 ? ' <b>(old — press Refresh prices)</b>' : ''}</p>` + (focus && focus.kind !== 'steady' ? `<p class="tp-legend">Charts:<i style="color:#f4f2ec"></i>this year<i style="color:var(--accent)"></i>last year<i style="color:#7f8aa3;border-top-style:dashed"></i>2 years ago · scaled to each year's price on today's date · <span class="when-buy">▮ buy</span> <span class="when-sell">▮ sell</span> windows</p>` : '') +
      (focus ? `<div class="focus"><div class="focus-h">📌 <b>Details</b> <span class="muted">— click any card to show it here</span> <button class="link" id="tp-unfocus">close</button></div>${rowHTML(focus, H)}</div>` : '')
      + '<div id="tp-totals" class="seasontot small"></div>'
      + (list.length ? `<div class="cards">${list.map((o) => (o.kind === 'steady' ? cardHTML(o, focus) : bigCardHTML(o, focus))).join('')}</div>` : '<p class="empty">Nothing matches.</p>');
    document.querySelectorAll('#tp-list [data-fill]').forEach((el) => { if (!showFill(el)) fillObserver.observe(el); });
    shownSeason = list.filter((o) => o.kind !== 'steady');
    paintTotals();
    paintOrders();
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
    el.innerHTML = `<span class="tl">📅 ${n} ideas · ${qty.toLocaleString()} items${waiting ? ` <span class="muted">(${waiting} sizing…)</span>` : ''}</span>`
      + `<span>Invested <b>${coins(sv(inv))}</b></span><span>Profit <b class="pg">+${coins(sv(prof))}</b></span>`
      + `<span>Avg / item <b>${coins(inv / qty)}</b></span><span>Profit / item <b class="pg">+${coins(prof / qty)}</b></span>`;
  }
  // ---- tabs: All / 📅 Seasonal / 🔁 Steady flips; Seasonal has one subtab per festival (soonest
  // first). "Sell what I own" is all seasonal, so it shows only the festival subtabs.
  function tpTab() { return ['all', 'season', 'steady'].includes(S.tpTab) ? S.tpTab : 'all'; }
  function tpSub() { const t = S.tpSub || 'all'; return t === 'all' || t === '-' || FESTIVALS.some(([n]) => n === t) ? t : 'all'; }
  function renderTabs(counts) {
    const sell = S.tpView === 'sell', tab = tpTab(), sub = tpSub();
    const num = (n) => (sell || n == null ? '' : ` <span class="n">${n}</span>`);
    const fests = FESTIVALS.map((f) => [f, festDays(f)]).sort((x, y) => x[1] - y[1]);
    const live = fests.find(([, d]) => d === 0);
    $('#tp-tabs').innerHTML = sell ? '' : [['all', 'All', counts.all, 'Every idea'],
      ['season', `📅 Seasonal${live ? ` <span class="when">${live[0][1]} now</span>` : ''}`, counts.season, 'Buy ahead of a festival, sell into it'],
      ['steady', '🔁 Steady flips', counts.steady, 'Buy/sell gap that has paid almost every week for six months']]
      .map(([k, label, n, tip]) => `<button class="${tab === k ? 'on' : ''}" data-tptab="${k}" title="${esc(tip)}">${label}${num(n)}</button>`).join('');
    const showSub = sell || tab === 'season';
    $('#tp-subtabs').classList.toggle('hidden', !showSub);
    if (!showSub) return;
    const sb = (k, label, n, tip, cls) => `<button class="${sub === k ? 'on' : ''} ${cls || ''}" data-tpsub="${esc(k)}" title="${esc(tip)}">${label}${num(n)}</button>`;
    $('#tp-subtabs').innerHTML = sb('all', 'All seasons', sell ? null : counts.season, 'Every seasonal idea')
      + fests.map(([f, d]) => sb(f[0], `${f[1]} ${esc(f[0])} <span class="when">${festWhen(d)}</span>`, counts[f[0]] || 0,
        `Prices usually peak ${festRange(f)}`, d === 0 ? 'live' : (sell || counts[f[0]] ? '' : 'empty'))).join('')
      + sb('-', 'Other', counts['-'] || 0, 'Rises in the same weeks each year, outside a festival');
    const on = $('#tp-subtabs .on'); if (on) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  // A line under the tabs saying where this festival is in its cycle.
  function festHead(tab) {
    const f = FESTIVALS.find(([n]) => n === tab); if (!f) return '';
    const d = festDays(f);
    return `<div class="festhead small">${f[1]} <b>${esc(f[0])}</b>: prices usually peak ${festRange(f)}`
      + (d === 0 ? ' — <b>in season now</b>: mostly a time to sell; buys here are for a later rise.'
        : ` — opens ${festWhen(d)}. ${d <= 42 ? 'Buy soon: prices often start climbing a few weeks before.' : 'Early: buy when the idea says, often during a dip.'}`)
      + '</div>';
  }
  function rowHTML(o, H) { return o.kind === 'steady' ? steadyHTML(o) : seasonalHTML(o, H); }
  function seasonalHTML(o, H) {
    return `<div class="tpi">
        <div class="top"><span class="nm copyable" data-copyname="${esc(o.name)}" title="Click to copy the name for the TP search">${o.fest ? `<span title="${esc(o.fest.n)}">${o.fest.e}</span> ` : ''}${esc(o.name)}</span>
          <span class="ob" data-ob="${o.id}"></span>
          <span class="roi" title="Profit per item after the 15% TP fees">+${Math.round(o.roi * 100)}%</span></div>
        <div class="act" data-id="${o.id}" data-price="${o.buyAt}" data-sell="${o.exp}" data-profit="${o.profit}"
          data-when="${o.buyWin ? esc(weekRange(o.buyWin)) : 'now'}" data-sellwhen="${esc(weekRange(o.sellWin))}">🛒 Working out how many to buy…</div>
        ${planLine(o)}
        <div class="myord" data-my="${o.id}"></div>
        <div class="tpline"><span class="when-buy">Buy ${o.buyWin ? weekRange(o.buyWin) : 'now'}</span> ~${coins(o.buyAt)}
          → <span class="when-sell">Sell ${weekRange(o.sellWin)}</span> ~${coins(o.exp)} · <b>${coins(o.profit)}</b> each</div>
        ${o.buyWin ? `<div class="tpline muted">Both years dipped ~${Math.round((1 - o.dip) * 100)}%+ first · buying today instead: ${o.roiNow >= 0 ? '+' : ''}${Math.round(o.roiNow * 100)}%</div>` : ''}
        <div class="tpline muted">Peaked ~${shortDate(o.p1)} last year (×${o.rs[0].toFixed(2)}), ~${shortDate(o.p2)} the year before (×${o.rs[1].toFixed(2)})
          ${o.regular ? '<span class="tag reg">regular</span>' : '<span class="tag">irregular</span>'} · ~${Math.round(o.sold7 / 7).toLocaleString()} sold/day</div>
        ${spark(o, H)}
        <div class="tpline fill" data-fill="${o.id}" data-profit="${o.profit}"></div>
        <div class="links"><button class="copy" data-copyname="${esc(o.name)}" title="Copy name for the TP search">⧉</button>
          <a href="#" data-open="https://www.gw2bltc.com/en/item/${o.id}">gw2bltc chart</a>
          <a href="#" data-open="${esc(wikiURL(o.name))}">wiki</a></div>
      </div>`;
  }
  // Seasonal card: buy side and sell side next to each other, sized so you can sell what you buy.
  function bigCardHTML(o, focus) {
    return `<div class="tcard big ${focus && focus.id === o.id ? 'sel' : ''}" data-focus="${o.id}" data-fill="${o.id}" title="Click for the chart and details">
      <div class="ch"><span class="nm copyable" data-copyname="${esc(o.name)}" title="Click to copy the name for the TP search">${o.fest ? o.fest.e : '📅'} ${esc(o.name)}</span>
        <span class="roi" title="Profit per item after the 15% TP fees">+${Math.round(o.roi * 100)}%</span></div>
      <div data-scard="${o.id}">${bigCardInner(o, freshFill(o))}</div></div>`;
  }
  function bigCardInner(o, fd) {
    const z = fd ? seasonSize(o, fd) : null, p = o.plan && !o.plan.steady ? o.plan : null;
    const qty = p ? p.qty : z ? z.qty : null;
    const n = (x) => (x == null ? '…' : Math.round(x).toLocaleString());
    const perDay = (x) => (x >= 10 ? Math.round(x).toLocaleString() : x.toFixed(1));
    const buy = `<div class="side buy"><div class="sh when-buy">🛒 Buy ${o.buyWin ? weekRange(o.buyWin) : 'now'}</div>
      <div class="big">${qty == null ? '…' : qty < 1 ? '—' : n(qty)}</div>
      <div>max ${coins(o.buyAt)} each</div>
      ${z ? `<div class="muted" title="Buy orders you can expect to fill per day, over the buy window">${perDay(z.buyDay)}/day · ${z.buyDays}d</div>` : ''}</div>`;
    const sell = `<div class="side sell"><div class="sh when-sell">🏷️ Sell ${weekRange(o.sureWin || o.sellWin)}</div>
      <div class="big">~${coins(o.exp)}</div>
      <div title="Safe price: held 4+ weeks in both past seasons. Usual peak ${esc(weekRange(o.sellWin))}.">safe ${coins(o.sure)}</div>
      ${z ? `<div class="muted" title="You can sell ~${perDay(z.sellDay)} a day; the window lasts ~${z.sellDays} days${qty ? `; yours clear in ~${Math.max(1, Math.round(qty / Math.max(z.sellDay, 1e-9)))} days` : ''}">${perDay(z.sellDay)}/day · ${z.sellDays}d${qty ? ` · clears ${Math.max(1, Math.round(qty / Math.max(z.sellDay, 1e-9)))}d` : ''}</div>` : ''}</div>`;
    let bal = '';
    if (z) {
      const top = Math.max(z.canBuy, z.canSell, 1), pc = (x) => Math.min(100, (x / top) * 100).toFixed(1);
      bal = `<div class="bal" title="Bar = what the sell window can absorb at today's sell rate. Green line = what you can buy. The marker is the ${Math.round(sellBuf() * 100)}% safety stop.">
        <div class="bar"><i class="cansell" style="width:${pc(z.canSell)}%"></i><i class="buf" style="left:${pc(z.safeSell)}%"></i><i class="canbuy" style="width:${pc(z.canBuy)}%"></i><i class="qty" style="left:${pc(qty || 0)}%"></i></div>
        <div class="small muted">${qty < 1 ? '🛑 Too slow to sell'
          : z.limit === 'sell' ? `<span title="~${n(z.canSell)} should sell in the window at today's rate; you plan on ${Math.round(sellBuf() * 100)}% of that. You could buy ${n(z.canBuy)}.">⚖️ Stop <b>${n(qty)}</b> · sells ~${n(z.canSell)}</span>`
          : `<span title="You can only buy ~${n(z.canBuy)} in the buy window; the season could take ~${n(z.safeSell)}.">⚖️ Buy-limited · sells ~${n(z.canSell)}</span>`}${p && p.partial ? ' · part-funded' : ''}</div></div>`;
    } else bal = `<div class="small muted">${fd === null && FILL[o.id] && FILL[o.id].none ? 'Not enough recent trades to size this; buy a small batch.' : 'Sizing from recent buy and sell rates…'}</div>`;
    // the headline: what goes in, what comes out, and the same per item
    const has = qty > 0 && z;
    const stat = (label, val, tip, cls) => `<div class="stat ${cls || ''}" title="${esc(tip)}"><span>${label}</span><b>${val}</b></div>`;
    const money = `<div class="stats">
      ${stat('Invested', has ? coins(sv(qty * o.buyAt)) : '…', `${has ? n(qty) : 'N'} items at up to ${coinsTxt(o.buyAt)} each`)}
      ${stat('Profit', has ? '+' + coins(sv(qty * o.profit)) : '…', has ? `After the 15% fees, selling at ~${coinsTxt(o.exp)}. If it only reaches the safe price (${coinsTxt(o.sure)}): +${coinsTxt(sv(qty * (TAX * o.sure - o.buyAt)))}` : '', 'pg')}
      ${stat('Avg / item', coins(o.buyAt), 'Average cost per item (the most you pay each)')}
      ${stat('Profit / item', '+' + coins(o.profit), `After fees · +${Math.round(o.roi * 100)}%`, 'pg')}</div>`;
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
    if (qty > 0) acts.push(over ? `<span class="pill bad" title="You hold, list and have on order more than this window should sell">🛑 ${n(total - qty)} over stop${onOrder ? ' · cancel bids' : ''}</span>`
      : total >= qty ? '<span class="pill ok">✓ At stop · buy no more</span>' : `<span class="pill hold">${n(qty - total)} more to stop</span>`);
    if (onOrder && !over) {
      const adv = advice(m);
      acts.push(m.bidOk ? '<span class="pill ok">✓ Bid on top</span>'
        : adv === 'rebid' ? `<span class="pill act">👉 Re-bid ${coins(m.topBid + 1)}</span>`
          : `<span class="pill bad" title="Highest bid ${esc(coinsTxt(m.topBid))} is over the max buy price">🛑 Outbid · don't re-bid</span>`);
    }
    const a = seasonAdvice(o.id);
    if (a && isSeasonal(a)) {
      if (a.lowQty + a.highQty) acts.push(`<span class="pill bad" title="${a.lowQty ? 'Under the safe price' : 'Above the usual peak'}">⚠ Relist ${n(a.lowQty + a.highQty)}</span>`);
      if (a.have) acts.push(`<span class="pill ${a.sellNow ? 'act' : 'hold'}" title="Price window ${esc(coinsTxt(a.lo))}–${esc(coinsTxt(a.hi))}${a.sellNow ? '' : `; sells ~${esc(a.sureWhen.replace(/^~/, ''))}`}">🏷️ List ${n(a.have)} @ ${coinsTxt(a.listAt)}</span>`);
      else if (a.okQty && !(a.lowQty + a.highQty)) acts.push('<span class="pill ok">✓ Listed in window</span>');
    }
    const pc = qty > 0 ? Math.min(100, (total / qty) * 100) : 100;
    const parts = [have && `${n(have)} held${MY.heldExact ? '' : '*'}`, listed && `${n(listed)} listed`, onOrder && `${n(onOrder)} on order`].filter(Boolean).join(' · ');
    return `<div class="mine" title="${MY.heldExact ? '' : '* estimated from your last 90 days of trades'}">
      <div class="mh"><span>You <b>${n(total)}</b>${qty > 0 ? ` / ${n(qty)} stop` : ''} <span class="muted">${parts}</span></span></div>
      ${qty > 0 ? `<div class="mbar ${over ? 'over' : ''}"><i style="width:${pc.toFixed(1)}%"></i></div>` : ''}
      <div class="macts">${acts.join(' ')}</div></div>`;
  }
  // Compact card: how many to buy, then when to sell (holding) or "flip anytime", and the profit.
  function cardHTML(o, focus) {
    const p = o.plan, steady = o.kind === 'steady';
    const per = p ? (p.perDay >= 10 ? Math.round(p.perDay).toLocaleString() : p.perDay.toFixed(1)) : '';
    const icon = steady ? '🔁' : o.fest ? o.fest.e : '📅';
    const buy = p
      ? (steady ? `Buy ~${per}/day` : `Buy ${p.qty.toLocaleString()}${o.buyWin ? ' ' + weekRange(o.buyWin) : ''} <span class="muted">over ~${p.buyDays}d</span>`)
      : `Buy <span data-cbn="${o.id}">…</span>${steady ? '' : ' ' + (o.buyWin ? weekRange(o.buyWin) : 'now')}`;
    const sell = steady
      ? `<span class="muted">🔁 flip anytime</span> · list ~${coins(o.sell)}`
      : `<span class="when-sell">Hold → sell ${weekRange(o.sellWin)}</span> ~${coins(o.exp)}`;
    const profit = p
      ? `≈ <b>${coins(sv(p.profit))}</b>${steady ? '/week' : ''}`
      : `<span data-cpr="${o.id}" data-profit="${o.profit}">${coins(o.profit)} each</span>`;
    return `<div class="tcard ${steady ? 'steady' : ''} ${focus && focus.id === o.id ? 'sel' : ''}" data-focus="${o.id}" data-fill="${o.id}" title="Click for the chart and details">
      <div class="ch"><span class="nm copyable" data-copyname="${esc(o.name)}" title="Click to copy the name for the TP search">${icon} ${esc(o.name)}</span><span class="ob" data-ob="${o.id}"></span></div>
      <div class="cl" title="Max buy price: the profit shown assumes you pay this or less"><span class="when-buy">${buy}</span> · max ${coins(steady ? o.buy : o.buyAt)}</div>
      <div class="cl">${sell}</div>
      <div class="cp">${profit} <span class="roi">+${Math.round(o.roi * 100)}%</span></div>
    </div>`;
  }
  function steadyHTML(o) {
    return `<div class="tpi steady">
      <div class="top"><span class="nm copyable" data-copyname="${esc(o.name)}" title="Click to copy the name for the TP search"><span title="Steady flip (not seasonal)">🔁</span> ${esc(o.name)}</span>
        <span class="ob" data-ob="${o.id}"></span>
        <span class="roi" title="Profit per item after the 15% TP fees">+${Math.round(o.roi * 100)}%</span></div>
      <div class="act" data-price="${o.buy}" data-sell="${o.sell}" data-profit="${o.profit}" data-when="" data-sellwhen="">🛒 Working out how many to buy…</div>
      ${planLine(o)}
      <div class="myord" data-my="${o.id}"></div>
      <div class="tpline"><span class="when-buy">Buy order</span> ~${coins(o.buy)} → <span class="when-sell">list</span> ~${coins(o.sell)} · <b>${coins(o.profit)}</b> each</div>
      <div class="tpline muted">Steady flip: the gap paid after fees in ${o.good} of the last ${o.n} weeks · ~${Math.round(o.sold7 / 7).toLocaleString()}/day bought from listings · ~${Math.round(o.bsold7 / 7).toLocaleString()}/day sold to buy orders</div>
      ${flipChart(o)}
      <div class="tpline fill" data-fill="${o.id}" data-profit="${o.profit}"></div>
      <div class="links"><button class="copy" data-copyname="${esc(o.name)}" title="Copy name for the TP search">⧉</button>
        <a href="#" data-open="https://www.gw2bltc.com/en/item/${o.id}">gw2bltc chart</a>
        <a href="#" data-open="${esc(wikiURL(o.name))}">wiki</a></div>
    </div>`;
  }

  // ---- your own TP orders (official API, needs the 'tradingpost' key permission) --------
  // The API refreshes your order list about every 5 minutes; prices are live.
  let MY = null, myBusy = false;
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
    if (!histCache || Date.now() - histCache.ts > 30 * 6e4) {   // history changes slowly: at most every 30 min
      const [hb, hs] = await Promise.all([paged('/commerce/transactions/history/buys', S.apiKey), paged('/commerce/transactions/history/sells', S.apiKey)]);
      const net = {};
      for (const t of hb) net[t.item_id] = (net[t.item_id] || 0) + t.quantity;
      for (const t of hs) net[t.item_id] = (net[t.item_id] || 0) - t.quantity;
      histCache = { ts: Date.now(), net };
    }
    for (const [id, n] of Object.entries(histCache.net)) addN(+id, Math.max(0, n - ((by[id] && by[id].sellQty) || 0)));
    return { held, heldExact: false };
  }
  // Seasonal advice for an item you own or list. The aim is a definite sale at a good profit, so
  // the price to list at is the "safe" price: one the season held for 3+ weeks in both past years.
  // The window runs from that up to the usual peak.
  function seasonAdvice(id) {
    if (!MY) return null;
    const o = ideaSeason[id] || ownedSeason()[id]; if (!o) return null;
    const mine = MY.by[id] || {}, have = MY.held[id] || 0;
    if (!have && !mine.sellQty) return null;
    const lowAsk = mine.lowAsk || o.sell, lo = o.sure, hi = Math.max(o.sure, o.exp);
    const sellNow = lowAsk > lo;                                       // the market already pays the safe price
    const listAt = sellNow ? lowAsk - 1 : cleanPrice(lo);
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
    const box = $('#tp-orders');
    if (!S.apiKey) { box.innerHTML = '<span class="muted">To see whether your own bids are still on top, add an API key with the <b>tradingpost</b> permission (Mastery tab → key).</span>'; return; }
    if (myBusy) return; myBusy = true;
    box.innerHTML = '<span class="muted">Checking your Trading Post orders…</span>';
    try {
      const tok = await getJSON(`${API}/tokeninfo?access_token=${encodeURIComponent(S.apiKey)}`);
      if (!(tok.permissions || []).includes('tradingpost')) {
        box.innerHTML = '<span class="muted">Your API key lacks the <b>tradingpost</b> permission, so your own orders can\'t be checked. Make a key with account, progression and tradingpost and paste it in the Mastery tab (Change key).</span>';
        MY = null; return;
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
      const add = (t, side) => { const o = (by[t.item_id] = by[t.item_id] || { id: t.item_id, buyQty: 0, sellQty: 0 });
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
      box.innerHTML = '<span class="muted">Could not check your orders: ' + esc(e.message) + '</span>'; MY = null; return;
    } finally { myBusy = false; renderSell(); }
    paintOrders();
  }
  // per-idea advice: compare the live top bid with the price this idea was worked out at
  // buy price each current idea was worked out at (set by render) — "is re-bidding still worth it?"
  let ideaLimit = {}, ideaSeason = {}, shownIds = new Set(), tpPin = null;
  function advice(o) {
    if (!o.buyQty || o.bidOk) return null;
    const limit = ideaLimit[o.id];
    if (!limit) return 'other';                       // not one of today's ideas: just report it
    return o.topBid + 1 <= limit ? 'rebid' : 'leave';
  }
  function seasonBadge(a) {
    if (!isSeasonal(a)) return '';
    const out = [];
    if (a.lowQty) out.push(`<span class="pill bad" title="Under the safe seasonal price of ${esc(coinsTxt(a.lo))}">⚠ ${a.lowQty.toLocaleString()} listed too low</span>`);
    if (a.highQty) out.push(`<span class="pill bad" title="Above the usual peak of ${esc(coinsTxt(a.hi))}, so it may not sell">⚠ ${a.highQty.toLocaleString()} listed above the peak</span>`);
    if (a.need) out.push(`<span class="pill ${a.sellNow ? 'act' : 'hold'}" title="Price window ${esc(coinsTxt(a.lo))}–${esc(coinsTxt(a.hi))}">🏷️ List ${a.need.toLocaleString()} at ${coinsTxt(a.listAt)}</span>`);
    if (!out.length && a.okQty) out.push(`<span class="pill ok">✓ Listed in the price window</span>`);
    return out.join(' ');
  }
  function badgeHTML(o) {
    const out = [];
    if (o.buyQty) out.push(o.bidOk
      ? `<span class="pill ok" title="Your buy order at ${esc(coinsTxt(o.myBid))} is the highest bid">✓ Your bid is highest</span>`
      : `<span class="pill bad" title="Yours ${esc(coinsTxt(o.myBid))} · highest bid now ${esc(coinsTxt(o.topBid))}">✗ Outbid by ${coinsTxt(o.topBid - o.myBid)}</span>`);
    const sa = seasonAdvice(o.id);
    if (o.sellQty && !(isSeasonal(sa) && !sa.sellNow)) out.push(o.askOk
      ? `<span class="pill ok" title="Your listing at ${esc(coinsTxt(o.myAsk))} is the cheapest">✓ Your listing is cheapest</span>`
      : `<span class="pill bad" title="Yours ${esc(coinsTxt(o.myAsk))} · cheapest now ${esc(coinsTxt(o.lowAsk))}">✗ Undercut by ${coinsTxt(o.myAsk - o.lowAsk)}</span>`);
    out.push(seasonBadge(sa));
    return out.filter(Boolean).join(' ');
  }
  // ---- "Your Trading Post": one section per thing to do, one expandable card per item ----------
  const openCards = new Set();                       // which cards are expanded, kept across repaints
  function osec(key, title, sub, cards, collapsed) {
    if (!cards.length) return '';
    const head = `<span class="ot">${title}</span> <span class="on">${cards.length}</span>${sub ? ` <span class="muted">${sub}</span>` : ''}`;
    const body = `<div class="ocards">${cards.join('')}</div>`;
    return collapsed ? `<details class="osec ${key}" ${openCards.has('sec:' + key) ? 'open' : ''} data-okey="sec:${key}"><summary>${head}</summary>${body}</details>`
      : `<section class="osec ${key}"><h4>${head}</h4>${body}</section>`;
  }
  function ocard(kind, id, name, act, rows, btns, warn) {
    const key = kind + ':' + id;
    const dl = rows.filter(([, v]) => v).map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
    const rid = +String(id).replace(/^[as]/, ''), card = ideaSeason[rid];
    const links = [`<button class="link" data-copyname="${esc(name)}">⧉ Copy name</button>`,
      !card && shownIds.has(id) ? `<button class="link" data-tpfocus="${id}">Show the idea</button>` : '', ...(btns || [])].filter(Boolean).join(' ');
    return `<details class="ocard ${kind}" data-okey="${key}" ${openCards.has(key) ? 'open' : ''}>
      <summary><span class="nm">${esc(name)}</span><span class="oact">${act}</span>${warn ? `<span class="owarn">${warn}</span>` : ''}${card ? `<button class="link go" data-tpcard="${rid}" title="Seasonal idea: see how many to hold and where to stop">📅 Card ›</button>` : ''}</summary>
      <dl class="kv">${dl}</dl><div class="obtn">${links}</div></details>`;
  }
  const left = (n, what) => `${n.toLocaleString()} ${what}`;
  const rebidCard = (o) => ocard('rebid', o.id, o.name, `Re-bid at <b>${coins(o.topBid + 1)}</b>`,
    [['Your bid', coins(o.myBid)], ['Highest bid', coins(o.topBid)], ['Max buy price', coins(ideaLimit[o.id])], ['Left to buy', left(o.buyQty, 'items')]]);
  const relistCard = (o) => ocard('relist', o.id, o.name, `Relist at <b>${coins(Math.max(1, o.lowAsk - 1))}</b>`,
    [['Your price', coins(o.myAsk)], ['Cheapest now', coins(o.lowAsk)], ['Left to sell', left(o.sellQty, 'items')]]);
  const leaveCard = (o) => ocard('leave', o.id, o.name, 'Leave it or cancel',
    [['Your bid', coins(o.myBid)], ['Highest bid', coins(o.topBid)], ['Max buy price', coins(ideaLimit[o.id])], ['Left to buy', left(o.buyQty, 'items')],
     ['Why', 'Buying above the max price leaves too little profit. Cancel to get your coin back, or leave the bid in case prices drop.']]);
  const stopCard = (o) => { const x = overStop(o.id);
    return ocard('leave', o.id, o.name, `Cancel bids · <b>${(x.total - x.qty).toLocaleString()}</b> over`,
      [['You', `${x.total.toLocaleString()} (incl. ${o.buyQty.toLocaleString()} on order)`], ['Stop at', x.qty.toLocaleString()]]); };
  const otherCard = (o) => ocard('other', o.id, o.name, `Highest bid <b>${coins(o.topBid)}</b>`,
    [['Your bid', coins(o.myBid)], ['Highest bid', coins(o.topBid)], ['Left to buy', left(o.buyQty, 'items')]]);
  const fineBidCard = (o) => ocard('fine', o.id, o.name, 'Your bid is highest',
    [['Your bid', coins(o.myBid)], ['Left to buy', left(o.buyQty, 'items')]]);
  const fineAskCard = (o) => ocard('fine', 'a' + o.id, o.name, 'Your listing is cheapest',
    [['Your price', coins(o.myAsk)], ['Left to sell', left(o.sellQty, 'items')]]);
  const sellBtn = (a) => `<button class="link" data-tpsell="${a.o.id}">Open in Sell what I own</button>`;
  const seasonRows = (a) => {
    const tag = { low: '<span class="tag bad">too low</span>', high: '<span class="tag bad">above peak</span>', ok: '<span class="tag ok">in window</span>' };
    return [['Listed', a.groups.map((g) => `${g.q.toLocaleString()} at ${coins(g.p)} ${tag[g.tag]}`).join('<br>')],
      ['Price window', `<b>${coins(a.lo)}</b> safe – ${coins(a.hi)} peak`],
      ['Sells', a.sellNow ? 'now' : '~' + esc(a.sureWhen.replace(/^~/, ''))]];
  };
  const listCard = (a) => {
    const relist = a.lowQty + a.highQty;
    return ocard('list', 's' + a.o.id, a.o.name, `List <b>${a.need.toLocaleString()}</b> at <b>${coins(a.listAt)}</b>`,
      [['To list', [a.have ? `${countTxt(a.have)} from bags and storage` : '', relist ? `${relist.toLocaleString()} to cancel and relist` : ''].filter(Boolean).join(' + ')], ...seasonRows(a)],
      [sellBtn(a)], relist ? `⚠ ${relist.toLocaleString()} ${a.lowQty ? 'listed too low' : 'listed above the peak'}` : '');
  };
  const waitCard = (a) => ocard('fine', 's' + a.o.id, a.o.name, 'Listed in the price window', seasonRows(a), [sellBtn(a)]);
  function paintOrders() {
    const box = $('#tp-orders');
    document.querySelectorAll('#tp-list [data-scard]').forEach((el) => {
      const o = ideaSeason[el.dataset.scard]; if (o) el.innerHTML = bigCardInner(o, freshFill(o));
    });
    document.querySelectorAll('#tp-list .ob').forEach((el) => { el.innerHTML = ''; });
    document.querySelectorAll('#tp-list .myord').forEach((el) => { el.innerHTML = ''; });
    renderSell();
    if (!MY) return;
    const list = Object.values(MY.by);
    const buys = list.filter((o) => o.buyQty), sells = list.filter((o) => o.sellQty);
    // seasonal bids past the stop point: stop buying, whatever the bid's position
    const stop = buys.filter((o) => overStop(o.id));
    const live2 = buys.filter((o) => !overStop(o.id));
    const top = live2.filter((o) => o.bidOk), rebid = live2.filter((o) => advice(o) === 'rebid');
    const leave = live2.filter((o) => advice(o) === 'leave'), other = live2.filter((o) => advice(o) === 'other');
    const seasonIds = [...new Set(Object.keys(MY.held).concat(Object.keys(MY.by)))].map(Number);
    const sAdv = seasonIds.map(seasonAdvice).filter(isSeasonal);
    const seasonalListed = new Set(sAdv.filter((a) => a.listed && !a.sellNow).map((a) => a.o.id));
    const under = sells.filter((o) => !o.askOk && !seasonalListed.has(o.id));   // seasonal listings wait for the season
    const toList = sAdv.filter((a) => a.need), waiting = sAdv.filter((a) => a.okQty);
    const plainSells = sells.filter((o) => !seasonalListed.has(o.id));
    const waitOnly = waiting.filter((a) => !a.need);
    const cheapest = plainSells.filter((o) => o.askOk);
    box.innerHTML = `<div class="ordsum"><div class="oh"><b>Your Trading Post</b> <span class="muted">checked ${fmtWhen(MY.ts)} · GW2 refreshes this every ~5 min</span>
      <button class="link" id="tp-orders-refresh" title="Check again">↻</button></div>
      <div class="ostat">${[
        buys.length ? `<span class="pill ${top.length === buys.length ? 'ok' : 'bad'}">${top.length} of ${buys.length} bids highest</span>` : '',
        plainSells.length ? `<span class="pill ${under.length ? 'bad' : 'ok'}">${cheapest.length} of ${plainSells.length} listings cheapest</span>` : '',
        waitOnly.length ? `<span class="pill hold">⏳ ${waitOnly.length} waiting for the season</span>` : '',
        !buys.length && !sells.length && !toList.length ? '<span class="muted">No open bids or listings.</span>' : ''].filter(Boolean).join(' ')}</div>
      ${osec('leave', '🛑 Stop buying', 'Past the stop point for its sell window', stop.map(stopCard))}
      ${osec('rebid', '👉 Re-bid', 'Outbid, but still under the max buy price', rebid.map(rebidCard))}
      ${osec('relist', '🏷️ Relist', 'Someone listed cheaper than you', under.map(relistCard))}
      ${osec('list', '🏷️ List seasonal items', 'At a price that held for weeks in past seasons', toList.sort((x, y) => (y.lowQty + y.highQty) - (x.lowQty + x.highQty)).map(listCard))}
      ${osec('leave', '🛑 Don\'t re-bid', 'Outbid, and the highest bid is over the max buy price', leave.map(leaveCard))}
      ${osec('other', '✗ Outbid', 'Not in today\'s ideas, so there\'s no max buy price to check', other.map(otherCard))}
      ${stop.length + rebid.length + under.length + toList.length + leave.length + other.length ? '' : '<p class="oclear">✓ Nothing needs doing.</p>'}
      ${osec('fine', '✓ Nothing to do', '', top.map(fineBidCard).concat(cheapest.map(fineAskCard), waitOnly.map(waitCard)), true)}
      </div>`;
    for (const a of sAdv) if (!MY.by[a.o.id]) {           // owned but no open orders: badges still go on the card
      document.querySelectorAll(`#tp-list .ob[data-ob="${a.o.id}"]`).forEach((el) => { el.innerHTML = seasonBadge(a); });
      document.querySelectorAll(`#tp-list .myord[data-my="${a.o.id}"]`).forEach((el) => { el.innerHTML = seasonLines(a).map((l) => `<div>${l}</div>`).join(''); });
    }
    for (const o of list) {
      document.querySelectorAll(`#tp-list .ob[data-ob="${o.id}"]`).forEach((el) => { el.innerHTML = badgeHTML(o); });
      document.querySelectorAll(`#tp-list .myord[data-my="${o.id}"]`).forEach((el) => {
        const lines = [], adv = advice(o);
        if (o.buyQty) {
          const left = `${o.buyQty.toLocaleString()} left to buy`;
          if (o.bidOk) lines.push(`✓ <b>Your bid is highest.</b> Your bid: ${coins(o.myBid)} · ${left}. Nothing to do.`);
          else if (adv === 'leave') lines.push(`🛑 <b>Outbid — don't re-bid.</b> Your bid: ${coins(o.myBid)} · Highest bid: ${coins(o.topBid)} · Max buy price: ${coins(ideaLimit[o.id])} · ${left}.`);
          else if (adv === 'rebid') lines.push(`👉 <b>Outbid — re-bid at ${coins(o.topBid + 1)}.</b> Your bid: ${coins(o.myBid)} · Highest bid: ${coins(o.topBid)} · Max buy price: ${coins(ideaLimit[o.id])} · ${left}.`);
          else lines.push(`✗ <b>Outbid.</b> Your bid: ${coins(o.myBid)} · Highest bid: ${coins(o.topBid)} · ${left}.`);
        }
        const sa = seasonAdvice(o.id);
        if (o.sellQty && !(isSeasonal(sa) && !sa.sellNow)) lines.push(o.askOk ? `✓ <b>Your listing is cheapest.</b> Your price: ${coins(o.myAsk)} · ${o.sellQty.toLocaleString()} left to sell. Nothing to do.`
          : `🏷️ <b>Undercut — relist.</b> Your price: ${coins(o.myAsk)} · Cheapest listing: ${coins(o.lowAsk)} · ${o.sellQty.toLocaleString()} left to sell.`);
        if (sa) lines.push(...seasonLines(sa));
        el.innerHTML = lines.map((l) => `<div>${l}</div>`).join('');
      });
    }
  }
  function seasonLines(a) {
    if (!isSeasonal(a)) return [];
    const out = [];
    if (a.lowQty) out.push(`⚠ <b>${a.lowQty.toLocaleString()} listed under the safe price.</b> Cancel them; they're counted in the list total below.`);
    if (a.highQty) out.push(`⚠ <b>${a.highQty.toLocaleString()} listed above the usual peak</b> and may not sell. Cancel them; they're counted in the list total below.`);
    if (a.need) out.push(`🏷️ <b>List ${a.need.toLocaleString()} at ${coins(a.listAt)}.</b> Price window ${coins(a.lo)}–${coins(a.hi)} · ${a.sellNow ? 'sells now' : `sells ~${esc(a.sureWhen.replace(/^~/, ''))}`}.`);
    if (!out.length && a.okQty) out.push(`✓ <b>Listed in the price window — nothing to do.</b> Sells ~${esc(a.sureWhen.replace(/^~/, ''))}.`);
    return out;
  }
  // ---- "Sell what I own": list seasonal items now, at a price that sold for weeks in past seasons --
  function renderSell() {
    const box = $('#tp-sell');
    if (!$('#tp').classList.contains('sell-view')) return;
    renderTabs({});
    if (!D) { box.innerHTML = '<p class="muted small">Loading prices…</p>'; return; }
    if (!S.apiKey) { box.innerHTML = '<p class="empty">Add an API key with the <b>tradingpost</b> and <b>inventories</b> permissions (Mastery tab → key) to see what you own.</p>'; return; }
    if (!MY) { box.innerHTML = myBusy ? '<p class="muted small">Checking what you own…</p>' : '<p class="empty">Couldn\'t read what you own (see the message above).</p>'; return; }
    const ids = [...new Set(Object.keys(MY.held).concat(Object.keys(MY.by).filter((id) => MY.by[id].sellQty)))].map(Number);
    const sub = tpSub();
    const rows = ids.map(seasonAdvice).filter(isSeasonal).filter((a) => sub === 'all' || subOf(a.o) === sub).map((a) => Object.assign(a, {
      gain: Math.round(TAX * (a.listAt - Math.max(1, a.lowAsk - 1)) * a.have),
    }));
    const todo = rows.filter((a) => a.need).sort((x, y) => y.gain - x.gain), done = rows.filter((a) => !a.need);
    const hold = { 4: '1 month', 8: '2 months', 13: '3 months', 26: '6 months' }[S.tpHold] || `${S.tpHold} weeks`;
    const total = todo.reduce((t, a) => t + Math.max(0, a.gain), 0);
    const head = `<div class="sellhead small">
      <div><b>Seasonal items you own</b>, with a price to list them at now instead of holding them.</div>
      <div class="muted">List price = the <b>safe price</b>: what the item sold at for 4+ weeks in both of the last two seasons, so it should sell.
        The <b>price window</b> runs up to the usual peak. Covers rises within ${hold} (the "I can hold for" setting).</div>
      ${MY.heldExact ? '' : '<div class="muted">Counts are estimated from your last 90 days of trades. Add <b>inventories</b> (and <b>characters</b>) to your key for exact counts.</div>'}
      ${total > 0 ? `<div>Listing everything below instead of selling today: ≈ <b class="pg">+${coins(total)}</b> after fees.</div>` : ''}</div>`;
    if (!rows.length) { box.innerHTML = head + `<p class="empty">Nothing you own has a seasonal rise coming up${sub === 'all' ? '' : ' in this tab'}.</p>`; return; }
    box.innerHTML = head
      + (todo.length ? `<h3 class="sellh">To list (${todo.length})</h3>` + todo.map(sellRowHTML).join('') : '')
      + (done.length ? `<h3 class="sellh">Listed, nothing to do (${done.length})</h3>` + done.map(sellRowHTML).join('') : '')
      + `<p class="small muted">The 5% listing fee is paid when you list and isn't refunded if you cancel. Listings above today's price can sit until the season, so check back around the sell date.</p>`;
  }
  function sellRowHTML(a) {
    const nm = `<span class="nm copyable" data-copyname="${esc(a.o.name)}" title="Click to copy the name for the TP search">${esc(a.o.name)}</span>`;
    const fest = a.o.fest ? `<span class="muted small">${a.o.fest.e} ${esc(a.o.fest.n)}</span>` : '';
    const sw = a.sureWhen.replace(/^~/, ''), pw = a.peakWhen.replace(/^~/, '');
    const when = a.sellNow ? 'now: the cheapest listing is already above the safe price' : `~${esc(sw)} at the safe price${pw !== sw ? ` (peak ~${esc(pw)})` : ''}`;
    const tag = { low: '<span class="tag bad">too low</span>', high: '<span class="tag bad">above peak</span>', ok: '<span class="tag ok">in window</span>' };
    const listed = a.groups.length ? a.groups.map((g) => `${g.q.toLocaleString()} at ${coins(g.p)} ${tag[g.tag]}`).join(' · ') : '<span class="muted">none</span>';
    const relist = a.lowQty + a.highQty;
    const act = a.need ? `🏷️ <b>List ${a.need.toLocaleString()} at ${coins(a.listAt)} each</b>` : '✓ <b>Nothing to do</b> <span class="muted">— your listings are in the price window</span>';
    const toList = [a.have ? `${countTxt(a.have)} from your bags and storage` : '', relist ? `${relist.toLocaleString()} to relist (cancel the ones marked below)` : ''].filter(Boolean).join(' + ');
    const get = a.have ? (() => {
      const fee = Math.ceil(0.05 * a.listAt * a.have), got = Math.round(TAX * a.listAt * a.have);
      return `≈ <b>${coins(got)}</b> after fees${a.gain > 0 ? ` · <span class="pg">+${coins(a.gain)}</span> vs selling today` : ''} · listing fee ${coins(fee)} now`;
    })() : '';
    const kv = (k, v) => v ? `<dt>${k}</dt><dd>${v}</dd>` : '';
    return `<div class="sellrow ${a.need ? '' : 'done'}" data-sell="${a.o.id}"><div class="head"><span>${nm}</span>${fest}</div>
      <div class="do">${act}</div>
      <dl class="kv">
        ${kv('To list', toList || '<span class="muted">none</span>')}
        ${kv('Listed', listed)}
        ${kv('Price window', `<b>${coins(a.lo)}</b> safe – ${coins(a.hi)} peak`)}
        ${kv('Sells', when)}
        ${kv('Today', `cheapest listing ${coins(a.lowAsk)}`)}
        ${kv('You get', get)}
      </dl></div>`;
  }
  function setView(v) {
    S.tpView = v === 'sell' ? 'sell' : 'ideas';
    $('#tp').classList.toggle('sell-view', S.tpView === 'sell');
    document.querySelectorAll('#tp [data-tpview]').forEach((b) => b.classList.toggle('on', b.dataset.tpview === S.tpView));
    if (S.tpView === 'sell') renderSell(); else render();
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest('#tp [data-tpview]'); if (!b) return;
    setView(b.dataset.tpview); store.save();
  });
  setView(S.tpView);
  document.addEventListener('click', (e) => { if (e.target.id === 'tp-orders-refresh') loadMyOrders(); });
  // remember which summary cards are open; jump from a card to its idea or its Sell row
  document.addEventListener('toggle', (e) => {
    const d = e.target; if (!d.dataset || !d.dataset.okey) return;
    if (d.open) openCards.add(d.dataset.okey); else openCards.delete(d.dataset.okey);
  }, true);
  const flash = (el) => { if (!el) return; el.scrollIntoView({ block: 'start', behavior: 'smooth' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1600); };
  document.addEventListener('click', (e) => {
    const c = e.target.closest('[data-tpcard]'); if (!c) return;
    e.preventDefault(); e.stopPropagation();
    const id = +c.dataset.tpcard, o = ideaSeason[id]; if (!o) return;
    S.tpTab = 'season'; S.tpSub = subOf(o); tpPin = id; $('#tp-search').value = ''; S.tpSearch = '';
    store.save(); setView('ideas');
    flash(document.querySelector(`#tp-list .tcard[data-focus="${id}"]`));
  }, true);
  document.addEventListener('click', (e) => {
    const f = e.target.closest('[data-tpfocus]'), sl = e.target.closest('[data-tpsell]');
    if (f) { setView('ideas'); S.tpFocus = +f.dataset.tpfocus; store.save(); render(); flash(document.querySelector('#tp-list .focus')); }
    else if (sl) { setView('sell'); store.save(); flash(document.querySelector(`#tp-sell [data-sell="${sl.dataset.tpsell}"]`)); }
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
  $('#tp-search').addEventListener('input', render);
  $('#tp-sort').value = S.tpSort || 'plan';
  S.tpBudget = S.tpBudget || 300; S.tpChecks = S.tpChecks || 2;
  $('#tp-budget').value = S.tpBudget; $('#tp-checks').value = String(S.tpChecks);
  $('#tp-budget').addEventListener('change', (e) => { S.tpBudget = Math.max(1, +e.target.value || 300); store.save(); render(); });
  S.tpSlots = S.tpSlots || 10; $('#tp-slots').value = String(S.tpSlots);
  $('#tp-slots').addEventListener('change', (e) => { S.tpSlots = +e.target.value; store.save(); render(); });
  $('#tp-checks').addEventListener('change', (e) => { S.tpChecks = +e.target.value; store.save(); render(); });
  $('#tp-sort').addEventListener('change', (e) => { S.tpSort = e.target.value; store.save(); render(); });
  // older versions had multi-select chips for kind and festival: keep a single pick as the tab
  // and the previous version had one tab per festival: that becomes Seasonal + its subtab
  if (!S.tpTab) {
    const f = S.tpFestSel || (S.tpFest ? [S.tpFest] : []), k = S.tpKindSel || (S.tpKind ? [S.tpKind] : []);
    S.tpTab = f.length === 1 ? f[0] : k.length === 1 ? k[0] : 'all';
  }
  if (!['all', 'season', 'steady'].includes(S.tpTab)) { S.tpSub = S.tpTab; S.tpTab = 'season'; }
  for (const k of ['tpKindSel', 'tpFestSel', 'tpKind', 'tpFest']) delete S[k];
  document.getElementById('tp').addEventListener('click', (e) => {
    const t = e.target.closest('[data-tptab]'), u = e.target.closest('[data-tpsub]'); if (!t && !u) return;
    if (t) S.tpTab = t.dataset.tptab; else S.tpSub = u.dataset.tpsub;
    tpPin = null;
    store.save();
    if (S.tpView === 'sell') renderSell(); else render();
  });
  $('#tp-refresh').addEventListener('click', () => { refresh(false); loadMyOrders(); });
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-copyname]');
    if (!b) return;
    if (hasNative) native('copy', { text: b.dataset.copyname }); else navigator.clipboard && navigator.clipboard.writeText(b.dataset.copyname);
    toast('Copied "' + b.dataset.copyname + '" — paste it in the Trading Post search');
  });

  let opened = false;
  window.tpOpen = async () => {
    if (opened) { if (!MY || Date.now() - MY.ts > 5 * 6e4) loadMyOrders(); return; }
    opened = true;
    st('Loading…');
    await loadData();
    st('');
    loadMyOrders();
    if (!D) { refresh(true); return; }
    render();
    if (Date.now() - D.ts > 12 * 36e5 || D.dates.length < WEEKS) refresh(false);   // stale (prices + any new week), or an older cache with less history
  };
  if (S.tab === 'tp') document.querySelector('.tab[data-tab=tp]').click();
})();
