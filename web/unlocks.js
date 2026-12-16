// SPDX-License-Identifier: GPL-3.0-or-later
/* Unlocks: account collections you can buy your way through on the Trading Post (dyes, wardrobe
   skins, miniatures, tonics and other novelties, outfits, gliders, mail carriers, finishers),
   cheapest first, so you can see how far a little gold goes.
   Which item unlocks what: the official API lists the unlock item of every dye, mini, novelty,
   outfit, glider, mail carrier and finisher (refreshed weekly); wardrobe skins come from each
   item's default skin in the DataWars2 item list, which also gives every price in one request.
   What you already have needs a key with the `unlocks` permission. */
'use strict';
(() => {
  const DW = 'https://api.datawars2.ie/gw2';
  const UV = 1;                         // cache version
  const DEFS_TTL = 7 * 864e5, PRICE_TTL = 6 * 36e5, PAGE = 100;
  // [key, tab label, tooltip, account endpoint]
  const CATS = [
    ['dye', 'Dyes', 'Dyes: colours for your armour', 'dyes'],
    ['skin', 'Skins', 'Wardrobe skins from weapons, armour and back items', 'skins'],
    ['mini', 'Minis', 'Miniatures', 'minis'],
    ['tonic', 'Tonics', 'Endless tonics (novelties)', 'novelties'],
    ['nov', 'Novelties', 'Chairs, held items, instruments and other novelties', 'novelties'],
    ['outfit', 'Outfits', 'Outfits', 'outfits'],
    ['glider', 'Gliders', 'Glider skins', 'gliders'],
    ['mail', 'Mail', 'Mail carriers', 'mailcarriers'],
    ['fin', 'Finishers', 'Finishers', 'finishers'],
  ];
  const CAT = Object.fromEntries(CATS.map((c) => [c[0], c]));
  // U = {v, defsTs, defs:{itemId:[cat, unlockId, extra]}, ts, rows:[[itemId, name, buy, sell, sold7, cat, unlockId, extra]]}
  // OWN = {ts, sets:{cat:[ids]}} (saved, so the list is right before the account answers)
  let U = null, OWN = null, busy = false, shown = PAGE;
  const st = (m) => { $('#u-status').textContent = m || ''; };
  const box = $('#u-list');

  async function load() {
    if (U) return;
    const c = await loadCache('unlocks', 'gw2c.unlocks');
    U = c && c.v === UV ? c : { v: UV, defs: {}, defsTs: 0, rows: [], ts: 0 };
    OWN = (await loadCache('unlocks-own', 'gw2c.unlocksown')) || null;
  }
  const save = () => saveCache('unlocks', 'gw2c.unlocks', U);

  // Unlock item -> what it unlocks, for everything the API links to an item.
  async function buildDefs() {
    const all = (p) => getJSON(`${API}/${p}?ids=all`);
    const [colors, minis, novs, outfits, gliders, mail, fins] = await Promise.all(
      ['colors', 'minis', 'novelties', 'outfits', 'gliders', 'mailcarriers', 'finishers'].map(all));
    const defs = {}, put = (item, d) => { if (item && !defs[item]) defs[item] = d; };
    for (const c of colors) put(c.item, ['dye', c.id, c.cloth && c.cloth.rgb ? c.cloth.rgb.join(',') : '']);
    for (const m of minis) put(m.item_id, ['mini', m.id]);
    for (const n of novs) for (const i of n.unlock_item || []) put(i, [n.slot === 'Tonic' ? 'tonic' : 'nov', n.id, n.slot]);
    for (const [cat, list] of [['outfit', outfits], ['glider', gliders], ['mail', mail], ['fin', fins]])
      for (const x of list) for (const i of x.unlock_items || []) put(i, [cat, x.id]);
    U.defs = defs; U.defsTs = Date.now();
  }

  async function fetchPrices() {
    const r = await fetch(DW + '/v1/items/json?fields=id,name,type,default_skin,buy_price,sell_price,7d_sell_sold');
    if (!r.ok) throw new Error('DataWars2 HTTP ' + r.status);
    const rows = [];
    for (const i of await r.json()) {
      const buy = i.buy_price || 0, sell = i.sell_price || 0;
      if (!i.name || (!buy && !sell)) continue;
      const d = U.defs[i.id] || (i.default_skin ? ['skin', i.default_skin, i.type || ''] : null);
      if (d) rows.push([i.id, i.name, buy, sell, i['7d_sell_sold'] || 0, d[0], d[1], d[2] || '']);
    }
    U.rows = rows; U.ts = Date.now();
  }

  // What the account has. null when there's no key or it lacks `unlocks`.
  let ownNote = '';
  async function fetchOwned() {
    ownNote = '';
    if (!S.apiKey) { OWN = null; ownNote = 'Add a GW2 API key (Mastery tab) with the unlocks permission to hide what you already have.'; return; }
    const k = encodeURIComponent(S.apiKey);
    const tok = await getJSON(`${API}/tokeninfo?access_token=${k}`);
    if (!(tok.permissions || []).includes('unlocks')) { ownNote = 'Your API key needs the unlocks permission to hide what you already have.'; OWN = null; return; }
    const paths = [...new Set(CATS.map((c) => c[3]))];
    const got = await Promise.all(paths.map((p) => getJSON(`${API}/account/${p}?access_token=${k}`).catch(() => null)));
    const byPath = Object.fromEntries(paths.map((p, i) => [p, got[i]]));
    const sets = {};
    for (const [cat, , , p] of CATS) if (byPath[p]) sets[cat] = byPath[p];
    OWN = { ts: Date.now(), sets };
    saveCache('unlocks-own', 'gw2c.unlocksown', OWN);
  }

  async function refresh(force) {
    if (busy) return; busy = true; $('#u-refresh').disabled = true;
    try {
      await load();
      const own = fetchOwned().catch((e) => { ownNote = 'Could not read your unlocks: ' + e.message; });
      if (force || !U.defsTs || Date.now() - U.defsTs > DEFS_TTL) { st('Reading which items unlock what…'); await buildDefs(); }
      if (force || !U.rows.length || Date.now() - U.ts > PRICE_TTL) { st('Fetching Trading Post prices…'); await fetchPrices(); save(); }
      if (U.rows.length) render();
      st('Checking what you own…');
      await own;
      st('');
      render();
    } catch (e) {
      st('Could not load unlocks: ' + e.message);
    } finally { busy = false; $('#u-refresh').disabled = false; }
  }

  // ---- list ---------------------------------------------------------------------------
  const ownedSet = (() => { let src = null, memo = {}; return (cat) => {
    if (!OWN) return null;
    if (src !== OWN) { src = OWN; memo = {}; }
    return memo[cat] || (OWN.sets[cat] ? (memo[cat] = new Set(OWN.sets[cat])) : null);
  }; })();
  const priceOf = (e) => (S.uPrice === 'bid' ? e.buy : e.sell);
  // One entry per unlock: the cheapest item that gives it.
  function entries() {
    const by = new Map();
    for (const [id, name, buy, sell, sold, cat, uid, extra] of U.rows) {
      const key = cat + ':' + uid, e = { id, name, buy, sell, sold, cat, uid, extra };
      const p = by.get(key);
      if (!p || better(e, p)) by.set(key, e);
    }
    const out = [];
    for (const e of by.values()) { const s = ownedSet(e.cat); e.owned = !!(s && s.has(e.uid)); out.push(e); }
    return out;
  }
  function better(a, b) {
    const pa = priceOf(a) || Infinity, pb = priceOf(b) || Infinity;
    return pa < pb || (pa === pb && a.sold > b.sold);
  }

  function render() {
    if (!U || !U.rows.length) return;
    const tab = CAT[S.uTab] ? S.uTab : 'all', hideOwned = S.uOwned !== 'all' && !!OWN;
    const w = nameWords($('#u-search').value);
    const all = entries(), counts = { all: 0 };
    for (const e of all) if (!(hideOwned && e.owned) && priceOf(e) > 0) { counts.all++; counts[e.cat] = (counts[e.cat] || 0) + 1; }
    const tb = (k, label, tip) => `<button class="${tab === k ? 'on' : ''}${counts[k] ? '' : ' empty'}" data-utab="${k}" title="${esc(tip)}">${label} <span class="n">${(counts[k] || 0).toLocaleString()}</span></button>`;
    $('#u-tabs').innerHTML = tb('all', 'All', 'Every kind of unlock') + CATS.map(([k, l, t]) => tb(k, l, t)).join('');
    const sk = $('#u-skin'); sk.classList.toggle('hidden', tab !== 'skin');

    let list = all.filter((e) => priceOf(e) > 0 && (tab === 'all' || e.cat === tab) && !(hideOwned && e.owned) && nameHit(e.name, w));
    if (tab === 'skin' && S.uSkinType && S.uSkinType !== 'all') list = list.filter((e) => e.extra === S.uSkinType);
    const sort = S.uSort || 'cheap';
    if (sort === 'name') list.sort((a, b) => a.name.localeCompare(b.name));
    else if (sort === 'pricey') list.sort((a, b) => priceOf(b) - priceOf(a));
    else if (sort === 'sold') list.sort((a, b) => b.sold - a.sold || priceOf(a) - priceOf(b));
    else list.sort((a, b) => priceOf(a) - priceOf(b) || b.sold - a.sold);

    // How far gold goes: what the cheapest N cost together (whatever the sort).
    const cheap = list.map(priceOf).sort((a, b) => a - b);
    let sum = 0; const cum = cheap.map((p) => (sum += p));
    const marks = [10, 50, 100, 500].filter((n) => n < cum.length).map((n, i) => `<span title="What the ${n} cheapest cost together">${i ? '' : 'cheapest '}${n}: ${coins(cum[n - 1])}</span>`);
    if (cum.length) marks.push(`<span title="Every one listed">all ${cum.length.toLocaleString()}: ${coins(cum[cum.length - 1])}</span>`);
    const head = `<div class="usum small">${marks.length ? `<span class="muted" title="Cheapest first, ${S.uPrice === 'bid' ? 'buying with orders at the highest bid' : 'buying from the cheapest listing'}">${ic('coins')}</span> ${marks.join(' · ')}` : ''}`
      + `${ownNote ? ` <span class="muted">${esc(ownNote)}</span>` : ''}</div>`;

    let run = 0;
    const rows = list.slice(0, shown).map((e) => {
      const p = priceOf(e); run += p;
      const sw = e.cat === 'dye' && e.extra ? `<i class="sw" style="background:rgb(${esc(e.extra)})"></i>` : '';
      const kind = e.cat === 'skin' ? e.extra : e.cat === 'nov' ? e.extra.replace('HeldItem', 'Held item') : CAT[e.cat][1].replace(/s$/, '');
      const alt = S.uPrice === 'bid' ? e.sell : e.buy;
      return `<div class="urow${e.owned ? ' owned' : ''}">
        <span class="nm" data-copyname="${esc(e.name)}" title="Copy the name for the Trading Post search">${sw}${esc(e.name)}${e.owned ? ' <span class="chip ok" title="Already unlocked">✓</span>' : ''}</span>
        <span class="k muted" title="${esc(CAT[e.cat][2])}">${esc(kind)}</span>
        <span class="p" title="${S.uPrice === 'bid' ? 'Highest bid (buy order)' : 'Cheapest listing (buy now)'}${alt ? `; ${S.uPrice === 'bid' ? 'buy now' : 'highest bid'} ${coins(alt).replace(/<[^>]+>/g, '')}` : ''} · ${e.sold.toLocaleString()} sold last 7 days">${coins(p)}</span>
        <span class="t muted" title="Running total of the rows so far">Σ ${coins(run)}</span></div>`;
    }).join('');
    box.innerHTML = head + (list.length
      ? `<div class="urows">${rows}</div>${list.length > shown ? `<button class="ghost umore" data-umore title="Show more">＋ ${Math.min(PAGE, list.length - shown)} of ${(list.length - shown).toLocaleString()} more</button>` : ''}`
      : `<p class="oclear" title="Nothing left to buy here">✓</p>`);
    if (U.ts) $('#u-age').textContent = 'prices ' + fmtAge(U.ts);
  }
  const fmtAge = (ts) => { const m = Math.round((Date.now() - ts) / 6e4); return m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`; };

  // ---- wiring --------------------------------------------------------------------------
  const keep = () => { const y = window.scrollY; render(); window.scrollTo(0, y); };
  const reset = () => { shown = PAGE; render(); };
  remember('#u-search', 'uSearch');
  let t = null;
  $('#u-search').addEventListener('input', () => { clearTimeout(t); t = setTimeout(reset, 180); });
  for (const [sel, key, def] of [['#u-sort', 'uSort', 'cheap'], ['#u-price', 'uPrice', 'sell'], ['#u-owned', 'uOwned', 'hide'], ['#u-skin', 'uSkinType', 'all']]) {
    $(sel).value = S[key] || def;
    $(sel).addEventListener('change', (e) => { S[key] = e.target.value; store.save(); reset(); });
  }
  document.getElementById('unlocks').addEventListener('click', (e) => {
    const b = e.target.closest('[data-utab]');
    if (b) { S.uTab = b.dataset.utab; store.save(); reset(); return; }
    if (e.target.closest('[data-umore]')) { shown += PAGE; keep(); }
  });
  $('#u-refresh').addEventListener('click', (e) => refresh(e.altKey));

  let opened = false;
  window.unlocksOpen = async () => {
    if (opened) { if (U && (Date.now() - U.ts > PRICE_TTL || !OWN || Date.now() - OWN.ts > 5 * 6e4)) refresh(false); return; }
    opened = true;
    st('Loading…');
    await load();
    if (U.rows.length) render();
    refresh(false);
  };
  if (S.tab === 'unlocks') document.querySelector('.tab[data-tab=unlocks]').click();
})();
