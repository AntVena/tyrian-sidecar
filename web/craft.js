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
  // Only this many levels under the item on screen are read and shown; anything deeper is a › to open.
  // Opening a part (›) shows it on its own, like a search for it, with a breadcrumb back.
  const VIEW_DEPTH = 3;
  // Bound materials whose wiki forge recipes are gambles or detours, not how you'd get them.
  const NO_EXPAND = new Set([19925 /* Obsidian Shard */, 19675 /* Mystic Clover */]);
  S.craftRoot = S.craftRoot || EXORDIUM;
  S.craftQty = S.craftQty || 1;
  S.craftAlt = S.craftAlt || {};   // item id -> which recipe to use when there are several
  S.craftFavs = S.craftFavs || []; // [{id, name, alt, v}]: favourite recipes, v = which way to make it (e.g. Gift of Maguuma Mastery)
  S.craftPath = Array.isArray(S.craftPath) ? S.craftPath : [];   // [{id, q}]: the parts opened under the recipe, in order
  const focus = () => S.craftPath[S.craftPath.length - 1] || { id: S.craftRoot, q: S.craftQty };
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
      const find = (n) => { if (n.unread) open.add(n.id); n.kids.forEach(find); };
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
    return [...all];
  }

  // What the account owns, by item id ('c<id>' for wallet currencies).
  async function loadOwned() {
    if (!S.apiKey) return { held: {}, note: 'No API key: add one in the Mastery tab to count what you own' };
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
    return { held, note: miss.length ? `Key lacks ${miss.join(', ')}: some of what you own isn't counted` : '' };
  }
  async function loadPrices(keys) {
    const ids = keys.filter((k) => !isCur(k) && R.items[k] && !R.items[k].b && !(k in PRICE));
    for (let i = 0; i < ids.length; i += 150) {
      for (const p of await getJSON(`${API}/commerce/prices?ids=${ids.slice(i, i + 150).join(',')}`).catch(() => []))
        PRICE[p.id] = { buy: p.buys.unit_price, sell: p.sells.unit_price };
    }
    for (const id of ids) if (!(id in PRICE)) PRICE[id] = null;
  }

  // ---- vendors --------------------------------------------------------------------------------
  // Who sells an item and for what, from the wiki's vendor data (one query, only when you open the list).
  // Costs name a currency ("Volatile Magic", "Coin") or an item ("Memory of Battle"): currencies map to the
  // wallet ('c<id>') through one cached list of every currency, items through their wiki page.
  const SRC_TTL = 7 * 864e5, srcOpen = new Set();
  async function currencyKeys() {
    if (R.curs) return R.curs;
    const all = await getJSON(`${API}/currencies?ids=all`);
    R.curs = {};
    for (const c of all) if (c.name) { R.curs[c.name] = 'c' + c.id; R.items['c' + c.id] = { n: c.name, i: c.icon, b: true, cur: true }; }
    return R.curs;
  }
  async function vendorSources(id) {
    R.src = R.src || {};
    const have = R.src[id];
    if (have && Date.now() - have.t < SRC_TTL) return have;
    const q = `[[Sells item::${nm(id)}]][[Has vendor.Is historical::N]]|?Has vendor|?Has item cost|?Has item quantity|?Is historical`
      + '|?Has daily purchase cap|?Has weekly purchase cap|limit=200';
    const [j, curs] = await Promise.all([wikiJSON(WIKI_API + '?action=ask&format=json&origin=*&query=' + encodeURIComponent(q)), currencyKeys()]);
    if (j.error) throw new Error('wiki vendor query failed');
    const rows = Object.values((j.query && j.query.results) || {}).map((v) => v.printouts).filter((p) => !/^t/i.test((p['Is historical'] || [])[0] || ''));
    const names = new Set();
    for (const p of rows) for (const c of p['Has item cost'] || []) { const n = c['Has item currency'].item[0]; if (!curs[n]) names.add(n); }
    await resolveNames([...names]);
    const key = (n) => curs[n] || R.wiki[n] || 'w:' + n;
    // the same deal at many vendors (100 Volatile Magic + 96c, at every Lake Doric vendor) is one row
    const deals = {};
    for (const p of rows) {
      const cost = (p['Has item cost'] || []).map((c) => ({ k: key(c['Has item currency'].item[0]), n: +c['Has item value'].item[0] || 0 }))
        .filter((c) => c.n > 0).sort((a, b) => String(a.k).localeCompare(String(b.k)));
      const out = +(p['Has item quantity'] || [1])[0] || 1, day = (p['Has daily purchase cap'] || [])[0], week = (p['Has weekly purchase cap'] || [])[0];
      const sig = JSON.stringify([cost, out, day, week]), who = ((p['Has vendor'] || [])[0] || {}).fulltext || '?';
      (deals[sig] = deals[sig] || { cost, out, cap: day ? [+day, 'day'] : week ? [+week, 'week'] : null, who: [] }).who.push(who);
    }
    await itemInfo([...new Set(Object.values(deals).flatMap((d) => d.cost.map((c) => c.k)).filter((k) => !String(k).startsWith('w:')))]);
    R.src[id] = { t: Date.now(), deals: Object.values(deals) };
    saveR();
    return R.src[id];
  }
  // What's left of everything you own once the whole recipe (not just the part on screen) has taken its share.
  const spare = () => build(S.craftRoot, S.craftQty, false, true).left;
  // A material's vendors, best for you first: how many of each deal your spare currencies pay for.
  function srcHTML(id, need) {
    const d = R.src && R.src[id];
    if (!d) return `<div class="csrc muted small">${ic('vendor')} …</div>`;
    if (!d.deals.length) return `<div class="csrc muted small" title="The wiki lists no current vendor for it">${ic('vendor')} ∅</div>`;
    const left = OWN && Object.keys(OWN.held).length ? spare() : null;
    const cname = (k) => (R.items[k] && R.items[k].n) || String(k).replace(/^w:/, '');
    const rows = d.deals.map((x) => {
      const can = left ? Math.min(...x.cost.map((c) => Math.floor(Math.max(0, left[c.k] || 0) / c.n)), x.cap ? x.cap[0] : Infinity) : 0;
      return Object.assign({ can: can === Infinity ? 0 : can }, x);
    }).sort((a, b) => b.can * b.out - a.can * a.out || a.cost.length - b.cost.length);
    const shown = rows.filter((x, i) => x.can || i < 8), more = rows.length - shown.length;
    return `<div class="csrc">${shown.map((x) => {
      const got = x.can * x.out, spareTip = left ? ' · spare after this recipe: ' + x.cost.map((c) => `${num(Math.max(0, left[c.k] || 0))} ${cname(c.k)}`).join(', ') : '';
      const cost = x.cost.map((c) => (c.k === 'c1' ? coins(c.n) : `<span class="cc" title="${esc(cname(c.k))}">${icon(c.k) || esc(cname(c.k)) + ' '}${num(c.n)}</span>`)).join(' ');
      const tip = `${x.who.slice(0, 6).join(', ')}${x.who.length > 6 ? ` +${x.who.length - 6}` : ''}${x.cap ? ` · ${x.cap[0]} per ${x.cap[1]}` : ''}${spareTip}`;
      return `<div class="csrc-row${left && !x.can ? ' dim' : ''}" title="${esc(tip)}">${cost}<span class="muted">→ ${num(x.out)}</span>${x.cap ? `<span class="chip">${x.cap[0]}/${x.cap[1][0]}</span>` : ''}`
        + (left ? `<b class="csrc-can${got >= need ? ' ok' : ''}" title="Your spare currency buys ${num(x.can)} of these: ${num(got)} ${esc(nm(id))}${got >= need ? ', enough' : ` of the ${num(need)} you still need`}">×${num(x.can)}</b>` : '') + '</div>';
    }).join('')}${more ? `<div class="muted small" title="${more} more vendor deals${left ? ' your spare currency can\'t pay for' : ''}">+${more}</div>` : ''}</div>`;
  }
  const srcAfter = (n) => (srcOpen.has(n.id) && n.rem > 0 ? srcHTML(n.id, n.rem) : '');
  // The vendor button, on materials that aren't on the TP (bound, so earned or bought with currencies).
  const srcBtn = (n) => (n.rem > 0 && typeof n.id === 'number' && !price(n.id) && R.items[n.id] && R.items[n.id].b && !n.kids.length
    ? `<button class="link csrcb${srcOpen.has(n.id) ? ' on' : ''}" data-csrc="${n.id}" title="Vendors that sell it, and what your spare currencies (after this recipe) could buy">${ic('vendor')}</button>` : '');

  // ---- tree -----------------------------------------------------------------------------------
  // Owned items are used up as the walk meets them, so a step you already hold has no inputs left to show.
  // A tradeable step is only expanded when crafting it (from what you own plus bought inputs) costs
  // less than buying it outright; otherwise it's a "buy" leaf.
  // Recipes name currencies by their old item (Spirit Shard is item 69910); what you hold is in the wallet.
  const ownKey = (id) => (R.curs && R.items[id] && !R.items[id].cur && R.curs[R.items[id].n]) || id;
  function build(root, qty, full, all) {
    const left = Object.assign({}, OWN ? OWN.held : {});
    const walk = (id, need, path) => {
      const k = ownKey(id), have = Math.min(left[k] || 0, need); left[k] = (left[k] || 0) - have;
      const n = { id, need, have, rem: need - have, kids: [], r: null, crafts: 0 }, p = price(id);
      n.cost = n.rem ? (p ? p.sell * n.rem : Infinity) : 0;
      const r = pick(id), deep = !all && path.length >= VIEW_DEPTH;
      if (r && n.rem > 0 && !NO_EXPAND.has(id) && !path.includes(id) && path.length < MAX_DEPTH) {
        if (deep) n.more = true;                       // has a recipe, but below what's shown: › opens it
        else {
          const snap = p && Object.assign({}, left), crafts = Math.ceil(n.rem / r.out);
          const kids = r.ins.map((x) => walk(x.id, x.n * crafts, path.concat(id)));
          const cc = kids.reduce((a, k) => a + k.cost, 0), unknown = kids.some((k) => k.unknown);
          // only call a step cheaper to buy when every part of its cost is known
          if (!full && p && !unknown && p.sell * n.rem <= cc) { Object.assign(left, snap); n.cheaper = true; }
          else Object.assign(n, { r, crafts, kids, cost: cc, unknown });
        }
      } else if (n.rem > 0 && typeof id === 'number' && !NO_EXPAND.has(id) && !(id in R.rec)) {
        if (deep) n.cut = true; else n.unread = true;  // recipe not read yet (read when shown, or when opened)
      }
      if ((n.more || n.cut || n.unread) && !p) { n.cost = 0; n.unknown = true; }
      n.ready = n.kids.length > 0 && n.kids.every((k) => k.rem === 0);
      return n;
    };
    const out = walk(root, qty, []);
    out.left = left;
    return out;
  }
  const leaves = (n) => n.kids.length ? n.kids.reduce((a, k) => a + leaves(k), 0) : 1;
  const height = (n) => n.kids.length ? 1 + Math.max(...n.kids.map(height)) : 0;
  const nm = (id) => (R.items[id] && R.items[id].n) || ('Item ' + id);
  const icon = (id) => R.items[id] && R.items[id].i ? `<img class="ci" src="${esc(R.items[id].i)}" alt="" loading="lazy">` : '';
  const price = (id) => PRICE[id] || null;
  const num = (n) => n.toLocaleString();

  // The "cooking for engineers" table: every raw material in the first column, one line each; each
  // step is a short instruction in the column of its height (how many steps sit under it), spanning
  // the rows of its inputs, so the finished item is the last column.
  // Progress as a bar plus "have / need", so the numbers can't be misread as "need N, have M".
  const bar = (have, need) => `<span class="cbar" title="You have ${num(have)} of ${num(need)}${have < need ? `, ${num(need - have)} to go` : ''}">`
    + `<i style="width:${Math.min(100, Math.round(100 * have / need))}%"></i></span><span class="ccnt"><b>${num(have)}</b> / ${num(need)}</span>`;
  // › opens a part on its own: any step, and anything below what's shown that may have a recipe.
  const canOpen = (n) => n.kids.length || n.more || (n.cut && R.items[n.id] && R.items[n.id].b);
  const drill = (n) => (canOpen(n) ? `<button class="link cdrill" data-cdrill="${n.id}" data-cq="${n.need}" title="Show just ${esc(nm(n.id))}${n.more || n.cut ? ' (its recipe is read when you open it)' : ''}">›</button>` : '');
  function ingCell(n) {
    if (n.sum) return `<td class="ing sum" title="${n.sum === 1 ? 'Input' : `All ${n.sum} inputs`} on hand">✓ ${n.sum > 1 ? '×' + n.sum : ''}</td>`;
    const name = esc(nm(n.id));
    return `<td class="ing${n.more ? ' more' : ''}" data-ccopy="${name}" title="Click to copy the name for the TP search"><div class="crow"><span class="cname">${name}</span>${drill(n)}${srcBtn(n)}${bar(n.have, n.need)}</div>${srcAfter(n)}</td>`;
  }
  // How a step is made, as icons: ✓ ready · forge / vendor / hammer + discipline · ×N per craft · shuffle = other recipe
  function howHTML(n) {
    const r = n.r, forge = r.src === 'Mystic Forge', vendor = r.src === 'Vendor exchange';
    // Forge promotions (e.g. planks from logs) aren't real alternatives to a crafting recipe.
    const alts = n.id === focus().id ? 0 : (R.rec[n.id] || []).filter((x) => (x.src === 'Mystic Forge') === forge).length;   // the item on screen's are swapped on its part cards
    const disc = r.src.match(/^(.*?)\s*(\d+)$/), parts = disc ? disc[1].split(' / ') : [];
    const where = forge ? ic('forge') : vendor ? ic('vendor') : `${ic('craft')} ${parts.length > 1 ? `${esc(parts[0])} +${parts.length - 1}` : esc(disc ? disc[1] : r.src)}${disc ? ' · ' + disc[2] : ''}`;
    return `${n.ready ? '<span class="cready" title="Ready to make: every input on hand">' + ic('craft') + '✓</span> ' : ''}<span title="${esc(forge ? 'Mystic Forge' : vendor ? 'Vendor exchange' : 'Craft: ' + r.src)}">${where}</span>`
      + `${r.out > 1 ? ` <span title="Makes ${r.out} each time">×${r.out}</span>` : ''}${alts > 1 ? ` <button class="link calt" data-calt="${n.id}" title="${alts} ways to make this: show another recipe">${ic('alt')}</button>` : ''}`;
  }
  function stepCell(n) {
    // Same shape as a material row: name, then have / need with a bar, then how it's made.
    return `<td class="step${n.ready ? ' ready' : ''}" rowspan="${leaves(n)}"><div class="cn-in">
      <div class="cname"><b>${esc(nm(n.id))}</b>${n.id === focus().id ? '' : drill(n)}</div>
      <div class="crow">${bar(n.have, n.need)}</div>
      <div class="cn-s">${howHTML(n)}</div></div></td>`;
  }
  // Phones: the same tree as an indented outline, the finished item at the top, each step's inputs under it.
  function treeHTML(root, partsOnly) {
    const node = (n) => {
      if (n.sum) return `<div class="tleaf sum" title="${n.sum === 1 ? 'Input' : `All ${n.sum} inputs`} on hand">✓ ${n.sum > 1 ? '×' + n.sum : ''}</div>`;
      const name = esc(nm(n.id));
      if (!n.kids.length) return `<div class="tleaf${n.more ? ' more' : ''}" data-ccopy="${name}" title="Click to copy the name for the TP search">${icon(n.id)}<span class="cname">${name}</span>${drill(n)}${srcBtn(n)}${bar(n.have, n.need)}</div>${srcAfter(n)}`;
      return `<details class="tnode" open><summary class="tstep${n.ready ? ' ready' : ''}"><div class="crow">${icon(n.id)}<span class="cname"><b>${name}</b></span>${drill(n)}${bar(n.have, n.need)}</div>`
        + `<div class="cn-s">${howHTML(n)}</div></summary><div class="tkids">${n.kids.map(node).join('')}</div></details>`;
    };
    return `<div class="ctree">${partsOnly ? prune(root).kids.map(node).join('') : node(prune(root))}</div>`;
  }
  // Materials you already have enough of leave the table (they're listed under "Already on hand"),
  // and a step with every input on hand keeps one summary row, so the table only shows what's left.
  function prune(n) {
    if (!n.kids.length) return n.rem ? n : null;
    const kids = n.kids.map(prune).filter(Boolean);
    return Object.assign({}, n, { kids: kids.length ? kids : [{ id: 'sum' + n.id, sum: n.kids.length, kids: [] }] });
  }
  // partsOnly: leave out the item's own column (its card's header already says it)
  function tableHTML(root, partsOnly) {
    const rows = [];
    root = prune(root);
    const gap = (w, h) => w > 0 ? `<td class="gap" colspan="${w}"${h > 1 ? ` rowspan="${h}"` : ''}></td>` : '';
    const emit = (n, parentH, after) => {
      const h = height(n), seg = (n.kids.length ? stepCell(n) : ingCell(n)) + gap(parentH - h - 1, leaves(n)) + after;
      if (!n.kids.length) { rows.push(seg); return; }
      n.kids.forEach((k, i) => emit(k, h, i === 0 ? seg : ''));
    };
    if (partsOnly) root.kids.forEach((k) => emit(k, height(root), ''));
    else emit(root, height(root) + 1, '');
    return `<div class="ctable-wrap"><table class="ctable"><tbody>${rows.map((r) => `<tr>${r}</tr>`).join('')}</tbody></table></div>`;
  }
  function onHandHTML(root) {
    const got = {};
    const walk = (n) => { if (!n.kids.length && !n.rem) got[n.id] = (got[n.id] || 0) + n.need; n.kids.forEach(walk); };
    walk(root);
    const ids = Object.keys(got);
    if (!ids.length) return '';
    return `<details class="cfold" data-fold="craftHaveOpen"${S.craftHaveOpen ? ' open' : ''}><summary title="Already on hand: ${ids.length} materials">✓ <span class="muted">${ids.length}</span></summary>
      <ul>${ids.map((id) => `<li>${icon(id)}<span class="cs-n">${esc(nm(id))}</span><span class="small muted" title="${num(got[id])} needed, ${num((OWN && OWN.held[ownKey(id)]) || 0)} owned">${num(got[id])} / ${num((OWN && OWN.held[ownKey(id)]) || 0)}</span></li>`).join('')}</ul></details>`;
  }
  // "Missing something?": everything still to get, merged by item, with what buying it costs.
  function missingHTML(root) {
    const get = {};
    const walk = (n) => { if (!n.kids.length && n.rem) get[n.id] = (get[n.id] || 0) + n.rem; n.kids.forEach(walk); };
    walk(root);
    const buy = [], earn = [], make = [], deeper = {};
    const mark = (n) => { if (!n.kids.length && (n.more || n.cut)) deeper[n.id] = n; n.kids.forEach(mark); };
    mark(root);
    for (const [id, n] of Object.entries(get)) (price(id) ? buy : deeper[id] && deeper[id].more ? make : earn).push({ id, n });
    if (!buy.length && !earn.length && !make.length) return '';
    buy.sort((a, b) => price(b.id).sell * b.n - price(a.id).sell * a.n);
    const now = buy.reduce((a, x) => a + price(x.id).sell * x.n, 0), ord = buy.reduce((a, x) => a + (price(x.id).buy + 1) * x.n, 0);
    const li = (x, extra) => `<li>${icon(x.id)}<span class="cs-n"><b>${num(x.n)}</b> ${esc(nm(x.id))}</span>${extra}</li>`;
    const dr = (x) => `<button class="link cdrill" data-cdrill="${x.id}" data-cq="${x.n}" title="Show just ${esc(nm(x.id))}">›</button>`;
    return `<details class="cfold" data-fold="craftMissOpen"${S.craftMissOpen ? ' open' : ''}><summary title="Missing: ${buy.length} to buy on the TP (${esc(coins(now).replace(/<[^>]+>/g, ''))}), ${make.length} to make (open them to see how), ${earn.length} to earn or collect">${[buy.length && `${ic('buy')} ${buy.length} · ${coins(now)}`, make.length && `${ic('craft')} ${make.length}`, earn.length && `earn ${earn.length}`].filter(Boolean).join(' · ')}</summary>
      ${buy.length ? `<h3 title="Buy on the TP: ${esc(coins(now).replace(/<[^>]+>/g, ''))} now, ~${esc(coins(ord).replace(/<[^>]+>/g, ''))} with buy orders">${ic('buy')} TP <span class="muted small">${coins(now)} · orders ~${coins(ord)}</span></h3>
        <ul>${buy.map((x) => li(x, `<span class="small">${coins(price(x.id).sell * x.n)}</span><button class="link ctp" data-ctp="${esc(nm(x.id))}" title="Open ${esc(nm(x.id))} in the Trading Post: prices, and ☆ to watch it">${ic('tp')}</button>`)).join('')}</ul>` : ''}
      ${make.length ? `<h3 title="Made from other things: open one (›) to see its recipe">${ic('craft')} Make</h3>
        <ul>${make.map((x) => li(x, dr(x))).join('')}</ul>` : ''}
      ${earn.length ? `<h3 title="Earn or collect: not sold on the TP">Earn or collect</h3>
        <ul>${earn.map((x) => li(x, `${deeper[x.id] ? dr(x) : ''}${srcBtn({ id: +x.id, rem: x.n, kids: [] })}<a href="#" class="small wk" data-open="${esc(wikiURL(nm(x.id)))}" title="How to get it (wiki)">${ic('wiki')}</a>`)
          + (srcOpen.has(+x.id) ? `<li class="csrc-li">${srcHTML(+x.id, x.n)}</li>` : '')).join('')}</ul>` : ''}
    </details>`;
  }

  const narrow = matchMedia('(max-width: 600px)');
  // What tells one of an item's recipes apart from the others: the inputs only some recipes use
  // (Exordium: Gift of Maguuma Mastery or Gift of Desert Mastery). nameOf(ingredient) -> its name.
  function variantLabels(rs, nameOf) {
    return rs.map((r, i) => {
      const own = r.ins.filter((x) => rs.some((o) => o !== r && !o.ins.some((y) => y.id === x.id)));
      return own.map(nameOf).join(' + ') || `recipe ${i + 1}`;
    });
  }
  const inName = (x) => (R.items[x.id] && R.items[x.id].n) || NAMES[x.id] || String(x.id).replace(/^w:/, '');
  const srcIcon = (r) => (r.src === 'Mystic Forge' ? ic('forge') : r.src === 'Vendor exchange' ? ic('vendor') : ic('craft'));
  const favOf = (id) => S.craftFavs.find((f) => f.id === id);
  // Above the recipe: ☆ to favourite it, and when there are several ways to make it, each one by name.
  function rootHead(root) {
    const rs = R.rec[root.id] || [], cur = pick(root.id), labels = variantLabels(rs, inName), fav = favOf(root.id);
    const vars = rs.length > 1 ? `<span class="cvars">${rs.map((r, i) => `<button class="${r === cur ? 'on' : ''}" data-cvar="${root.id}:${i}" title="${esc(r.src)}: ${esc(r.ins.map((x) => `${x.n} ${inName(x)}`).join(', '))}">${srcIcon(r)} ${esc(labels[i])}</button>`).join('')}</span>` : '';
    // the way back up: the recipe you searched for, then each part you opened
    const crumbs = S.craftPath.length ? `<div class="ccrumbs">${[{ id: S.craftRoot }, ...S.craftPath.slice(0, -1)].map((c, i) => `<button class="link" data-ccrumb="${i}" title="Back to ${esc(nm(c.id))}">${esc(nm(c.id))}</button>`).join(' › ')} ›</div>` : '';
    return `${crumbs}<div class="chead"><button class="favbtn ${fav ? 'on' : ''}" data-cfav title="${fav ? 'Remove from favourite recipes' : 'Add to favourite recipes'}">${fav ? '★' : '☆'}</button>`
      + `<b>${esc(nm(root.id))}</b>${root.need > 1 ? ` <span class="muted">×${num(root.need)}</span>` : ''}${vars}</div>`;
  }
  // The item on screen, one card per part it's made from, so each gift or component stands on its own.
  // Loose materials share one card. Where the item has other recipes, the part they swap out carries the
  // swap (Exordium: Gift of Maguuma Mastery ⇄ Gift of Desert Mastery), so you flip just that part. A part
  // with its own choice of recipes carries those too.
  function partsHTML(root) {
    const rs = R.rec[root.id] || [], cur = pick(root.id), labels = variantLabels(rs, inName);
    const own = cur && rs.length > 1 ? new Set(cur.ins.filter((x) => rs.some((o) => o !== cur && !o.ins.some((y) => y.id === x.id))).map((x) => x.id)) : new Set();
    const swaps = (k) => {
      let out = '';
      if (own.has(k.id)) out += rs.map((r, i) => (r === cur ? '' : `<button class="cswap" data-cvar="${root.id}:${i}" title="Make ${esc(nm(root.id))} with ${esc(labels[i])} instead: only this part changes">⇄ ${esc(labels[i])}</button>`)).join('');
      const kr = (R.rec[k.id] || []), kc = pick(k.id);
      if (kc && kr.length > 1) {
        const same = kr.filter((x) => (x.src === 'Mystic Forge') === (kc.src === 'Mystic Forge')), kl = variantLabels(same, inName);
        if (same.length > 1) out += same.map((r, i) => (r === kc ? '' : `<button class="cswap" data-cvar="${k.id}:${kr.indexOf(r)}" title="Make ${esc(nm(k.id))} with ${esc(kl[i])} instead">⇄ ${esc(kl[i])}</button>`)).join('');
      }
      return out;
    };
    const steps = root.kids.filter((k) => k.kids.length || k.more || k.cut || k.rem === 0 && pick(k.id));
    const mats = root.kids.filter((k) => !steps.includes(k));
    const card = (k) => {
      const done = k.rem === 0;
      const head = `<div class="csh"><span class="cname">${icon(k.id)}<b>${esc(nm(k.id))}</b></span>${done ? `<span class="cok" title="You have ${num(k.have)}: done">✓ ${num(k.need)}</span>`
        : `<span class="crow">${bar(k.have, k.need)}</span>${k.r ? `<span class="cn-s">${howHTML(k)}</span>` : ''}`}${swaps(k)}${done ? '' : drill(k)}</div>`;
      const body = done ? '' : k.kids.length ? (narrow.matches ? treeHTML(k, true) : tableHTML(k, true))
        : `<div class="ctree"><div class="tleaf more">${icon(k.id)}<span class="cname">${esc(nm(k.id))}</span>${drill(k)}${bar(k.have, k.need)}</div></div>`;
      return `<section class="csec${done ? ' done' : ''}">${head}${body}</section>`;
    };
    const left = mats.filter((k) => k.rem > 0);
    const matCard = left.length ? `<section class="csec"><div class="csh"><span class="cname"><b>Materials</b></span></div><div class="ctree">${left.map((k) => `<div class="tleaf" data-ccopy="${esc(nm(k.id))}" title="Click to copy the name for the TP search">${icon(k.id)}<span class="cname">${esc(nm(k.id))}</span>${swaps(k)}${srcBtn(k)}${bar(k.have, k.need)}</div>${srcAfter(k)}`).join('')}</div></section>` : '';
    return `<div class="cparts">${steps.filter((k) => k.rem > 0).map(card).join('')}${matCard}${steps.filter((k) => k.rem === 0).map(card).join('')}</div>`;
  }
  // Favourite recipes, as a row of chips under the search box.
  function renderFavs() {
    const el = $('#c-favs');
    el.innerHTML = S.craftFavs.map((f) => `<span class="cfav ${f.id === S.craftRoot ? 'on' : ''}"><button class="link" data-cfavgo="${f.id}" title="Show this recipe">★ ${esc(f.name)}${f.v ? ` <span class="muted">· ${esc(f.v)}</span>` : ''}</button>`
      + `<button class="link rm" data-cfavrm="${f.id}" title="Remove from favourites">✕</button></span>`).join('');
    el.classList.toggle('hidden', !S.craftFavs.length);
  }

  function render() {
    if (!R) return;
    renderFavs();
    const f = focus(), root = build(f.id, f.q);
    box.innerHTML = rootHead(root) + (root.rem === 0
      ? `<p class="cdone" title="You have it: nothing left to craft">✓ ${esc(nm(root.id))}${root.need > 1 ? ` ×${root.need}` : ''}</p>`
      : !root.kids.length ? `<p class="muted" title="No recipe on the wiki">∅ ${esc(nm(root.id))}</p>`
      : `<div class="cfolds">${missingHTML(root)}${onHandHTML(root)}</div>` + partsHTML(root));
    for (const d of box.querySelectorAll('[data-fold]')) d.addEventListener('toggle', () => { S[d.dataset.fold] = d.open; store.save(); });
    st(OWN ? OWN.note : '');
  }

  async function refresh(full) {
    if (busy) return; busy = true;
    try {
      await loadR();
      if (full) { R = { v: CV, items: {}, rec: {}, wiki: {} }; }
      st('Counting what you own…');
      OWN = await loadOwned().catch((e) => ({ held: {}, note: 'Could not read your account: ' + e.message }));
      await currencyKeys().catch(() => null);   // once: wallet currencies by name (cached)
      const f = focus(), keys = await resolveTree(f.id, f.q);
      PRICE = {};
      await loadPrices(keys);   // only what's on screen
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
    S.craftRoot = id; S.craftPath = []; store.save();
    await refresh(false);
  }

  $('#craft').addEventListener('click', (e) => {
    const a = e.target.closest('[data-calt]'), c = e.target.closest('[data-ccopy]');
    const v = e.target.closest('[data-cvar]'), fv = e.target.closest('[data-cfav]');
    const go = e.target.closest('[data-cfavgo]'), rm = e.target.closest('[data-cfavrm]');
    const dr = e.target.closest('[data-cdrill]'), cr = e.target.closest('[data-ccrumb]'), tp = e.target.closest('[data-ctp]');
    const sb = e.target.closest('[data-csrc]');
    if (sb) {  // a material's vendors: read them the first time it's opened
      e.preventDefault(); e.stopPropagation();
      const id = +sb.dataset.csrc;
      if (srcOpen.has(id)) { srcOpen.delete(id); render(); return; }
      srcOpen.add(id); render();
      if (!(R.src && R.src[id] && Date.now() - R.src[id].t < SRC_TTL)) {
        vendorSources(id).then(render, (er) => { srcOpen.delete(id); render(); st('Could not read vendors: ' + er.message); });
      }
    } else if (tp) {  // a material to buy: open it in the Trading Post
      e.preventDefault(); if (window.tpShowItem) window.tpShowItem(tp.dataset.ctp);
    } else if (dr) {  // open a part on its own
      e.preventDefault(); e.stopPropagation();
      S.craftPath.push({ id: +dr.dataset.cdrill, q: Math.max(1, +dr.dataset.cq || 1) }); store.save(); refresh(false); window.scrollTo(0, 0);
    } else if (cr) {   // back up the breadcrumb
      S.craftPath = S.craftPath.slice(0, +cr.dataset.ccrumb); store.save(); refresh(false);
    } else if (v) {   // pick one of an item's recipes by name
      const [sid, si] = v.dataset.cvar.split(':'), id = +sid, i = +si, f = favOf(id);
      S.craftAlt[id] = i;
      if (f) f.v = variantLabels(R.rec[id], inName)[i];
      store.save(); refresh(false);
    } else if (fv) {
      const id = focus().id, f = favOf(id), rs = R.rec[id] || [];
      if (f) S.craftFavs = S.craftFavs.filter((x) => x !== f);
      else S.craftFavs.push({ id, name: nm(id), v: rs.length > 1 ? variantLabels(rs, inName)[rs.indexOf(pick(id))] : '' });
      store.save(); render();
    } else if (go) {
      S.craftRoot = +go.dataset.cfavgo; S.craftPath = []; $('#c-target').value = ''; store.save(); refresh(false);
    } else if (rm) {
      S.craftFavs = S.craftFavs.filter((x) => x.id !== +rm.dataset.cfavrm); store.save(); render();
    } else if (a) {   // next recipe of the same kind (crafting or forge)
      const id = a.dataset.calt, rs = R.rec[id], cur = pick(id), forge = (x) => x.src === 'Mystic Forge';
      let i = rs.indexOf(cur);
      do i = (i + 1) % rs.length; while (forge(rs[i]) !== forge(cur));
      S.craftAlt[id] = i; store.save(); refresh(false);
    }
    else if (c && !c.classList.contains('done')) copyText(c.dataset.ccopy);
  });
  // Wiki page titles -> only items with a recipe (skins, minis and unlock items have none), one row per
  // way to make it when there are a few (Exordium: Maguuma or Desert), in the same order as R.rec.
  async function craftable(titles) {
    const ask = async (q) => { const j = await wikiJSON(WIKI_API + '?action=ask&format=json&origin=*&query=' + encodeURIComponent(q)); return (j.query && j.query.results) || {}; };
    const idOf = {};
    for (const [t, v] of Object.entries(await ask(`[[${titles.join('||')}]]|?Has context|?Has game id|limit=50`))) {
      const p = v.printouts, id = (p['Has game id'] || [])[0];
      if (id && (p['Has context'] || []).includes('Item')) idOf[t] = id;
    }
    const ids = Object.values(idOf);
    if (!ids.length) return [];
    const by = {};
    const q = `[[Has context::Recipe]][[Has output game id::${ids.join('||')}]]|?Has output game id|?Has recipe source|?Has ingredient with id|limit=200`;
    for (const [key, v] of Object.entries(await ask(q))) {
      const p = v.printouts, id = (p['Has output game id'] || [])[0];
      const ins = (p['Has ingredient with id'] || []).map((x) => {
        const f = (k) => x[k] && x[k].item[0], name = f('Has ingredient name');
        return { id: f('Has ingredient id') || 'w:' + (name ? name.fulltext : '?'), name: name ? name.fulltext : '?' };
      });
      (by[id] = by[id] || []).push({ forge: /mystic forge/i.test((p['Has recipe source'] || [])[0] || ''), at: +(key.match(/(\d+)$/) || [0, 0])[1], ins });
    }
    const rows = [];
    for (const t of titles) {
      const id = idOf[t], rs = (by[id] || []).sort((x, y) => x.forge - y.forge || x.at - y.at);
      if (!rs.length) continue;
      if (rs.length > 1 && rs.length <= 4) variantLabels(rs, (x) => x.name).forEach((v, i) => rows.push({ name: t, wid: id, alt: i, v }));
      else rows.push({ name: t, wid: id });
    }
    return rows;
  }
  // Suggestions while typing: Trading Post items (instant, any word order) and wiki items that have a recipe (account-bound gear too).
  let sugT = null, sugN = 0;
  const sugEl = $('#c-sugg');
  const hideSug = () => { clearTimeout(sugT); sugN++; sugEl.classList.add('hidden'); sugEl.innerHTML = ''; };
  async function suggest(q) {
    const n = ++sugN, w = nameWords(q);
    if (!w || q.trim().length < 2) { hideSug(); return; }
    const show = (rows) => {
      if (n !== sugN || document.activeElement !== $('#c-target')) return;
      sugEl.innerHTML = rows.map((r) => r.id
        ? `<button data-sid="${r.id}" data-sname="${esc(r.name)}" title="On the Trading Post">${esc(r.name)}</button>`
        : `<button data-sname="${esc(r.name)}" data-wid="${r.wid}"${r.alt != null ? ` data-alt="${r.alt}"` : ''} title="From the wiki${r.v ? `: made with ${esc(r.v)}` : ''}">${ic('wiki')} ${esc(r.name)}${r.v ? ` <span class="v">· ${esc(r.v)}</span>` : ''}</button>`).join('');
      sugEl.classList.toggle('hidden', !rows.length);
    };
    const local = [];
    try { for (const r of await window.tpAllItems()) if (nameHit(r[1], w)) { local.push({ id: r[0], name: r[1] }); if (local.length >= 8) break; } } catch { /* no TP list: wiki only */ }
    show(local);
    try {
      const j = await wikiJSON(WIKI_API + '?action=opensearch&format=json&origin=*&namespace=0&limit=12&search=' + encodeURIComponent(q.trim()));
      if (n !== sugN) return;
      const have = new Set(local.map((r) => foldName(r.name)));
      const titles = (j[1] || []).filter((t) => !have.has(foldName(t)) && !/[[\]|{}]/.test(t));
      const wiki = titles.length ? await craftable(titles) : [];
      show(local.concat(wiki.slice(0, Math.max(4, 12 - local.length))));
    } catch { /* offline: TP items only */ }
  }
  $('#c-target').addEventListener('input', (e) => { clearTimeout(sugT); const v = e.target.value; sugT = setTimeout(() => suggest(v), 200); });
  $('#c-target').addEventListener('blur', () => setTimeout(hideSug, 200));
  sugEl.addEventListener('mousedown', (e) => e.preventDefault());   // keep focus so the click lands
  sugEl.addEventListener('click', async (e) => {
    const b = e.target.closest('button'); if (!b) return;
    $('#c-target').value = b.dataset.sname; hideSug(); $('#c-target').blur();
    S.craftPath = [];
    if (b.dataset.sid) { await loadR(); S.craftRoot = +b.dataset.sid; store.save(); refresh(false); }
    else if (b.dataset.wid) {
      await loadR(); const id = +b.dataset.wid;
      R.wiki[b.dataset.sname] = id; S.craftRoot = id;
      if (b.dataset.alt != null) S.craftAlt[id] = +b.dataset.alt;
      store.save(); refresh(false);
    }
    else setTarget(b.dataset.sname);
  });
  $('#c-go').addEventListener('click', () => { hideSug(); setTarget($('#c-target').value); });
  $('#c-target').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hideSug();
    if (e.key === 'ArrowDown' && sugEl.firstChild) { e.preventDefault(); sugEl.firstChild.focus(); }
    if (e.key === 'Enter') { hideSug(); setTarget(e.target.value); }
  });
  sugEl.addEventListener('keydown', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (e.key === 'ArrowDown' && b.nextSibling) { e.preventDefault(); b.nextSibling.focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); (b.previousSibling || $('#c-target')).focus(); }
    if (e.key === 'Escape') { hideSug(); $('#c-target').focus(); }
  });
  $('#c-qty').value = S.craftQty;
  $('#c-qty').addEventListener('change', (e) => { S.craftQty = Math.max(1, +e.target.value || 1); S.craftPath = []; store.save(); refresh(false); });
  $('#c-refresh').addEventListener('click', (e) => refresh(e.altKey));

  narrow.addEventListener('change', () => { if (opened && !busy) render(); });
  let opened = false;
  window.craftOpen = () => { if (!opened) { opened = true; refresh(false); } };
  if (S.tab === 'craft') document.querySelector('.tab[data-tab=craft]').click();
})();
