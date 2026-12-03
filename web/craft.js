// SPDX-License-Identifier: GPL-3.0-or-later
/* Crafting: a recipe table for one item (default: the legendary greatsword Exordium), laid out like
   recipetables.com: raw materials on the left, each crafting step spanning the rows of its inputs,
   the finished item on the right. What you already own (bank, material storage, shared slots, bags,
   wallet) is taken off first, so finished steps fold away and the table shrinks as you progress.
   Recipes come from the wiki's structured data, which has crafting and Mystic Forge recipes with
   ingredient ids (the API has no forge recipes and can only look up one item at a time). The API is
   used for what it alone knows: names/icons, what you own, and prices. */
'use strict';
(() => {
  const CV = 3;                    // recipe cache version
  const EXORDIUM = 90551;
  const MAX_DEPTH = 12;
  // Bound materials whose wiki forge recipes are gambles or detours, not how you'd get them.
  const NO_EXPAND = new Set([19925 /* Obsidian Shard */, 19675 /* Mystic Clover */]);
  S.craftRoot = S.craftRoot || EXORDIUM;
  S.craftQty = S.craftQty || 1;
  S.craftAlt = S.craftAlt || {};   // item id -> which recipe to use when there are several
  let trail = [S.craftRoot];       // focus path, root first
  let R = null;                    // {v, items:{key:{n,i,b,cur}}, rec:{key:[{src,out,ins:[{id,n}]}]}, wiki:{name:key|0}}
  let OWN = null, PRICE = {}, busy = false;
  const box = $('#craft-body'), st = (m) => { $('#c-status').textContent = m || ''; };

  // ---- data -----------------------------------------------------------------------------------
  async function loadR() {
    if (R) return R;
    const c = await loadCache('craft-recipes', 'gw2c.craft');
    R = c && c.v === CV ? c : { v: CV, items: {}, rec: {}, wiki: {} };
    return R;
  }
  const saveR = () => saveCache('craft-recipes', 'gw2c.craft', R);
  const isCur = (k) => String(k)[0] === 'c';

  async function itemInfo(keys) {
    const items = keys.filter((k) => typeof k === 'number' && !R.items[k]), curs = keys.filter((k) => isCur(k) && !R.items[k]);
    for (let i = 0; i < items.length; i += 150) {
      for (const it of await getJSON(`${API}/items?ids=${items.slice(i, i + 150).join(',')}`).catch(() => [])) {
        const f = it.flags || [];
        R.items[it.id] = { n: it.name, i: it.icon, b: f.includes('AccountBound') || f.includes('SoulbindOnAcquire') };
      }
    }
    for (const k of keys) if (!R.items[k] && NAMES[k]) R.items[k] = { n: NAMES[k], b: true };
    if (curs.length) {
      for (const c of await getJSON(`${API}/currencies?ids=${curs.map((k) => k.slice(1)).join(',')}`).catch(() => []))
        R.items['c' + c.id] = { n: c.name, i: c.icon, b: true, cur: true };
    }
  }

  // Wiki page text for several titles at once -> {asked title: wikitext}
  async function wikiPages(titles) {
    const out = {};
    for (let i = 0; i < titles.length; i += 40) {
      const part = titles.slice(i, i + 40);
      const j = await wikiJSON(WIKI_API + '?action=query&format=json&formatversion=2&origin=*&redirects=1&prop=revisions&rvprop=content&rvslots=main&titles='
        + encodeURIComponent(part.join('|')));
      const q = j.query || {}, alias = {};
      for (const m of [...(q.normalized || []), ...(q.redirects || [])]) alias[m.from] = m.to;
      const byTitle = {};
      for (const p of q.pages || []) if (p.revisions) byTitle[p.title] = p.revisions[0].slots.main.content;
      for (const t of part) { let x = t; for (let k = 0; k < 3 && alias[x]; k++) x = alias[x]; if (byTitle[x]) out[t] = byTitle[x]; }
    }
    return out;
  }
  // Item names -> ids, read from the infobox on each name's wiki page (currencies become 'c<id>').
  async function resolveNames(names) {
    const need = [...new Set(names)].filter((n) => !(n in R.wiki));
    if (!need.length) return;
    const pages = await wikiPages(need);
    for (const n of need) {
      const t = pages[n] || '', id = t.match(/\|\s*id\s*=\s*(\d+)/);
      R.wiki[n] = id ? (/\{\{\s*currency infobox/i.test(t) ? 'c' + id[1] : +id[1]) : 0;
    }
  }

  // Recipes from the wiki's structured data (Semantic MediaWiki): every crafting and Mystic Forge
  // recipe with its ingredient ids. The wiki refuses OR-queries over ~12 items, so batches of 10 go in parallel.
  const NAMES = {};                // ingredient id -> wiki name, for anything the items API doesn't know
  async function recipes(keys) {
    const todo = keys.filter((k) => typeof k === 'number' && !NO_EXPAND.has(k) && !(k in R.rec));
    const batches = [];
    for (let i = 0; i < todo.length; i += 10) batches.push(todo.slice(i, i + 10));
    await pool(batches, 4, async (part) => {
      const got = {};
      for (let off = 0; ;) {
        const q = `[[Has context::Recipe]][[Has output game id::${part.join('||')}]]|?Has output game id|?Has output quantity`
          + `|?Has recipe source|?Requires discipline|?Requires rating|?Has ingredient with id|limit=500|offset=${off}`;
        const j = await wikiJSON(WIKI_API + '?action=ask&format=json&origin=*&query=' + encodeURIComponent(q));
        const err = j.error || (j.query && j.query.errors && j.query.errors.length && j.query.errors);
        if (err) throw new Error('wiki recipe query failed');   // don't cache "no recipe" for a refused query
        for (const [key, v] of Object.entries((j.query && j.query.results) || {})) {
          const p = v.printouts, one = (k) => (p[k] || [])[0];
          const ins = (p['Has ingredient with id'] || []).map((x) => {
            const f = (k) => x[k] && x[k].item[0], name = f('Has ingredient name');
            const id = f('Has ingredient id') || 'w:' + (name ? name.fulltext : '?');
            if (name) NAMES[id] = name.fulltext;
            return { at: f('Has ingredient index') || 0, id, n: f('Has ingredient quantity') || 1 };
          }).sort((x, y) => x.at - y.at).map(({ id, n }) => ({ id, n }));
          const from = one('Has recipe source') || '', forge = /mystic forge/i.test(from);
          const disc = (p['Requires discipline'] || []).map((d) => d.fulltext).join(' / ');
          (got[one('Has output game id')] = got[one('Has output game id')] || []).push({
            // 'Other' is the wiki's stand-in for "traded in at a vendor" (e.g. 250 Shard of Glory)
            src: forge ? 'Mystic Forge' : /^other$/i.test(from) ? 'Vendor exchange' : `${disc || from || 'Crafted'} ${one('Requires rating') || ''}`.trim(),
            out: one('Has output quantity') || 1, ins, forge, at: +(key.match(/(\d+)$/) || [0, 0])[1],
          });
        }
        if (!j['query-continue-offset']) break;
        off = j['query-continue-offset'];
      }
      // Crafting-station recipes first; forge ones (often promotions) are the alternatives.
      for (const id of part) R.rec[id] = (got[id] || []).sort((x, y) => x.forge - y.forge || x.at - y.at).map(({ src, out, ins }) => ({ src, out, ins }));
    });
  }

  const pick = (id) => { const rs = (!NO_EXPAND.has(id) && R.rec[id]) || []; return rs.length ? rs[Math.min(S.craftAlt[id] || 0, rs.length - 1)] : null; };
  // Fetch recipes only for steps you still need (after what you own), one tree level per round.
  async function resolveTree(root, qty) {
    await itemInfo([root]);
    for (let d = 0; d < MAX_DEPTH; d++) {
      const open = new Set();
      const find = (n) => { if (!n.kids.length && n.rem > 0 && typeof n.id === 'number' && !NO_EXPAND.has(n.id) && !(n.id in R.rec)) open.add(n.id); n.kids.forEach(find); };
      find(build(root, qty, true));
      if (!open.size) break;
      st(`Reading recipes… (level ${d + 1})`);
      await recipes([...open]);
    }
    // Names, icons and tradeability for everything in the tree, in one go.
    const all = new Set(); const add = (n) => { all.add(n.id); n.kids.forEach(add); };
    add(build(root, qty, true));
    for (const id of all) for (const r of R.rec[id] || []) for (const x of r.ins) all.add(x.id);
    await itemInfo([...all]);
    saveR();
  }

  // What the account owns, by item id ('c<id>' for wallet currencies).
  async function loadOwned() {
    if (!S.apiKey) return { held: {}, note: 'Add an API key in the Mastery tab to count what you own.' };
    const k = encodeURIComponent(S.apiKey), held = {}, add = (id, n) => { if (id && n) held[id] = (held[id] || 0) + n; };
    const tok = await getJSON(`${API}/tokeninfo?access_token=${k}`);
    const p = tok.permissions || [];
    const miss = ['inventories', 'characters', 'wallet'].filter((x) => !p.includes(x));
    const get = (path) => getJSON(`${API}${path}${path.includes('?') ? '&' : '?'}access_token=${k}`).catch(() => null);
    const inv = p.includes('inventories'), chars = inv && p.includes('characters');
    const [bank, mats, shared, deliv, cs, wallet] = await Promise.all([
      inv && get('/account/bank'), inv && get('/account/materials'), inv && get('/account/inventory'),
      inv && get('/commerce/delivery'), chars && get('/characters?ids=all'), p.includes('wallet') && get('/account/wallet')]);
    for (const sl of [...(bank || []), ...(mats || []), ...(shared || [])]) if (sl) add(sl.id, sl.count);
    for (const it of (deliv && deliv.items) || []) add(it.id, it.count);
    for (const c of cs || []) {
      for (const bag of c.bags || []) if (bag) for (const sl of bag.inventory || []) if (sl) add(sl.id, sl.count);
      for (const eq of c.equipment || []) if (eq) add(eq.id, 1);
    }
    for (const w of wallet || []) add('c' + w.id, w.value);
    return { held, note: miss.length ? `Your key lacks ${miss.join(', ')}, so some of what you own isn't counted.` : '' };
  }
  async function loadPrices(keys) {
    const ids = keys.filter((k) => !isCur(k) && R.items[k] && !R.items[k].b && !(k in PRICE));
    for (let i = 0; i < ids.length; i += 150) {
      for (const p of await getJSON(`${API}/commerce/prices?ids=${ids.slice(i, i + 150).join(',')}`).catch(() => []))
        PRICE[p.id] = { buy: p.buys.unit_price, sell: p.sells.unit_price };
    }
    for (const id of ids) if (!(id in PRICE)) PRICE[id] = null;
  }

  // ---- tree -----------------------------------------------------------------------------------
  // Owned items are used up as the walk meets them, so a step you already hold has no inputs left to show.
  // A tradeable step is only expanded when crafting it (from what you own plus bought inputs) costs
  // less than buying it outright; otherwise it's a "buy" leaf.
  function build(root, qty, full) {
    const left = Object.assign({}, OWN ? OWN.held : {});
    const walk = (id, need, path) => {
      const have = Math.min(left[id] || 0, need); left[id] = (left[id] || 0) - have;
      const n = { id, need, have, rem: need - have, kids: [], r: null, crafts: 0 }, p = price(id);
      n.cost = n.rem ? (p ? p.sell * n.rem : Infinity) : 0;
      const r = pick(id);
      if (r && n.rem > 0 && !NO_EXPAND.has(id) && !path.includes(id) && path.length < MAX_DEPTH) {
        const snap = p && Object.assign({}, left), crafts = Math.ceil(n.rem / r.out);
        const kids = r.ins.map((x) => walk(x.id, x.n * crafts, path.concat(id)));
        const cc = kids.reduce((a, k) => a + k.cost, 0);
        if (!full && p && p.sell * n.rem <= cc) { Object.assign(left, snap); n.cheaper = true; }
        else Object.assign(n, { r, crafts, kids, cost: cc });
      }
      n.ready = n.kids.length > 0 && n.kids.every((k) => k.rem === 0);
      return n;
    };
    return walk(root, qty, []);
  }
  const leaves = (n) => n.kids.length ? n.kids.reduce((a, k) => a + leaves(k), 0) : 1;
  const depth = (n) => n.kids.length ? 1 + Math.max(...n.kids.map(depth)) : 0;
  const nm = (id) => (R.items[id] && R.items[id].n) || ('Item ' + id);
  const icon = (id) => R.items[id] && R.items[id].i ? `<img class="ci" src="${esc(R.items[id].i)}" alt="" loading="lazy">` : '';
  const price = (id) => PRICE[id] || null;

  function cell(n, span, isRoot) {
    const it = R.items[n.id] || {}, p = price(n.id), alts = (R.rec[n.id] || []).length;
    let cls, line;
    if (n.rem === 0) { cls = 'done'; line = `✓ Have ${n.need.toLocaleString()}`; }
    else if (n.ready) { cls = 'ready'; line = `⚒ Ready: craft ${n.crafts > 1 ? n.crafts + '×' : ''}`; }
    else if (n.kids.length) { cls = 'need'; line = `Need ${n.rem.toLocaleString()}` + (n.have ? ` <span class="muted">(have ${n.have})</span>` : ''); }
    else { cls = 'get'; line = `🛒 Get ${n.rem.toLocaleString()}` + (n.have ? ` <span class="muted">(have ${n.have})</span>` : ''); }
    const how = n.r ? `${esc(n.r.src)}${n.r.out > 1 ? ` · makes ${n.r.out}` : ''}`
      : n.rem && !n.kids.length ? (p ? `≈ ${coins(p.sell * n.rem)} to buy${n.cheaper ? ', cheaper than crafting' : ''}` : it.cur ? 'Wallet currency' : 'Not on the TP') : '';
    const alt = alts > 1 && n.r ? ` <button class="link calt" data-calt="${n.id}" title="This item has ${alts} recipes">↻ other recipe</button>` : '';
    const focus = n.kids.length && !isRoot ? ` data-cfocus="${n.id}" title="Show only ${esc(nm(n.id))}"` : '';
    return `<td class="cn ${cls}"${span > 1 ? ` rowspan="${span}"` : ''}${focus}><div class="cn-in">
      <div class="cn-h">${icon(n.id)}<span class="cn-n">${esc(nm(n.id))}</span></div>
      <div class="cn-q">${line}</div>${how || alt ? `<div class="cn-s">${how}${alt}</div>` : ''}
      ${!n.kids.length && n.rem ? `<div class="cn-s"><button class="link" data-ccopy="${esc(nm(n.id))}" title="Copy the name for the TP search">⧉ copy</button> <a href="#" data-open="${esc(wikiURL(nm(n.id)))}">how to get</a></div>` : ''}</div></td>`;
  }
  function tableHTML(root) {
    const D = depth(root), rows = [];
    const emit = (n, d, starts) => {
      if (!n.kids.length) {
        rows.push((D - d ? `<td class="pad" colspan="${D - d}"></td>` : '') + cell(n, 1, d === 0) + starts.map((a) => cell(a.n, a.span, a.n === root)).join(''));
        return;
      }
      n.kids.forEach((k, i) => emit(k, d + 1, i === 0 ? [{ n, span: leaves(n) }, ...starts] : []));
    };
    emit(root, 0, []);
    return `<div class="ctable-wrap"><table class="ctable"><tbody>${rows.map((r) => `<tr>${r}</tr>`).join('')}</tbody></table></div>`;
  }
  // Everything still to get, merged by item: what to buy (with cost) and what to earn.
  function shopHTML(root) {
    const get = {}, ready = [];
    const walk = (n) => {
      if (n.ready) ready.push(n);
      if (!n.kids.length && n.rem) get[n.id] = (get[n.id] || 0) + n.rem;
      n.kids.forEach(walk);
    };
    walk(root);
    const buy = [], earn = [];
    for (const [id, n] of Object.entries(get)) (price(id) ? buy : earn).push({ id, n });
    buy.sort((a, b) => price(b.id).sell * b.n - price(a.id).sell * a.n);
    const now = buy.reduce((a, x) => a + price(x.id).sell * x.n, 0), ord = buy.reduce((a, x) => a + (price(x.id).buy + 1) * x.n, 0);
    const list = (xs, f) => xs.length <= 10 ? `<ul>${xs.map(f).join('')}</ul>`
      : `<ul>${xs.slice(0, 8).map(f).join('')}</ul><details><summary class="small">Show ${xs.length - 8} more</summary><ul>${xs.slice(8).map(f).join('')}</ul></details>`;
    const li = (x, extra) => `<li>${icon(x.id)}<span class="cs-n">${x.n.toLocaleString()} × ${esc(nm(x.id))}</span>${extra}</li>`;
    if (root.rem === 0) return `<div class="cshop"><p class="cdone">✓ You have ${esc(nm(root.id))}${root.need > 1 ? ` ×${root.need}` : ''}. Nothing left to craft.</p></div>`;
    return `<div class="cshop">
      ${ready.length ? `<section><h3>⚒ Ready to craft <span class="muted small">you have every input</span></h3>${list(ready, (n) => li({ id: n.id, n: n.rem }, `<span class="muted small">${esc(n.r.src)}</span>`))}</section>` : ''}
      ${buy.length ? `<section><h3>🛒 Buy on the TP <span class="muted small">${coins(now)} now · ~${coins(ord)} with buy orders</span></h3>
        ${list(buy, (x) => li(x, `<span class="small">${coins(price(x.id).sell * x.n)}</span>`))}</section>` : ''}
      ${earn.length ? `<section><h3>🎯 Earn or collect <span class="muted small">not sold on the TP</span></h3>
        ${list(earn, (x) => li(x, `<a href="#" class="small" data-open="${esc(wikiURL(nm(x.id)))}">how to get</a>`))}</section>` : ''}
    </div>`;
  }

  function render() {
    const id = trail[trail.length - 1], qty = trail.length === 1 ? S.craftQty : 1;
    const root = build(id, qty);
    $('#c-trail').innerHTML = trail.map((t, i) => i === trail.length - 1 ? `<b>${esc(nm(t))}</b>`
      : `<button class="link" data-ctrail="${i}">${esc(nm(t))}</button>`).join(' › ');
    box.innerHTML = shopHTML(root) + (root.rem ? tableHTML(root) : '');
    st(OWN ? OWN.note : '');
  }

  async function refresh(full) {
    if (busy) return; busy = true;
    try {
      await loadR();
      if (full) { R = { v: CV, items: {}, rec: {}, wiki: {} }; }
      st('Counting what you own…');
      OWN = await loadOwned().catch((e) => ({ held: {}, note: 'Could not read your account: ' + e.message }));
      await resolveTree(trail[0], S.craftQty);
      PRICE = {};
      await loadPrices(Object.keys(R.items));
      render();
    } catch (e) { st('Could not load recipes: ' + e.message); }
    finally { busy = false; }
  }

  // Pick an item to craft by its wiki page name.
  async function setTarget(name) {
    if (!name.trim()) return;
    await loadR();
    st('Looking up ' + name + '…');
    delete R.wiki[name.trim()];
    await resolveNames([name.trim()]);
    const id = R.wiki[name.trim()];
    if (!id || isCur(id)) { st(`Couldn't find an item called “${name}” on the wiki.`); return; }
    S.craftRoot = id; store.save(); trail = [id];
    await refresh(false);
  }

  $('#craft').addEventListener('click', (e) => {
    const f = e.target.closest('[data-cfocus]'), t = e.target.closest('[data-ctrail]'), a = e.target.closest('[data-calt]'), c = e.target.closest('[data-ccopy]');
    if (c) { e.stopPropagation(); copyText(c.dataset.ccopy); return; }
    if (e.target.closest('a,[data-open]')) return;
    if (a) {
      const id = a.dataset.calt; S.craftAlt[id] = ((S.craftAlt[id] || 0) + 1) % R.rec[id].length; store.save();
      refresh(false); return;
    }
    if (f) { trail.push(isCur(f.dataset.cfocus) ? f.dataset.cfocus : +f.dataset.cfocus); render(); $('#craft').scrollIntoView(); return; }
    if (t) { trail = trail.slice(0, +t.dataset.ctrail + 1); render(); }
  });
  $('#c-go').addEventListener('click', () => setTarget($('#c-target').value));
  $('#c-target').addEventListener('keydown', (e) => { if (e.key === 'Enter') setTarget(e.target.value); });
  $('#c-qty').value = S.craftQty;
  $('#c-qty').addEventListener('change', (e) => { S.craftQty = Math.max(1, +e.target.value || 1); store.save(); refresh(false); });
  $('#c-refresh').addEventListener('click', (e) => refresh(e.altKey));

  let opened = false;
  window.craftOpen = () => { if (!opened) { opened = true; refresh(false); } };
  if (S.tab === 'craft') document.querySelector('.tab[data-tab=craft]').click();
})();
