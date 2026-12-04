// SPDX-License-Identifier: GPL-3.0-or-later
// Records what the page's own timer code (web/app.js) works out from data/wiki-events.json, so
// the Rust core can be checked against it (core/tests/js_parity.rs).
//
//   node tools/js-parity-fixture.cjs
//
// Needs Playwright with Chromium. Run it again after changing the timer code in web/app.js
// or updating data/wiki-events.json.
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'core/tests/fixtures/js-occurrences.json');
const H = 36e5, M = 6e4, D = 864e5;
const MIDNIGHT = Date.UTC(2026, 11, 3);           // a fixed day, so the file only changes with the code
// [offset from MIDNIGHT, length]: windows around midnight, odd minutes, days and months away
const WINDOWS = [
  [0, 3 * H], [7 * M, 3 * H], [59 * M + 30e3, 3 * H], [23 * H + 50 * M, 3 * H],
  [-40 * D + 22 * H + 1 * M, 3 * H], [181 * D + 2 * H + 33 * M, 3 * H], [-3 * H - 1 * M, 6 * H],
];

(async () => {
  const eventData = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/wiki-events.json'), 'utf8'));
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.addInitScript((d) => { window.GW2C_BOOT = { settings: { hiddenMetas: [] }, eventData: d, eventSource: 'fixture' }; }, eventData);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto('file://' + path.join(ROOT, 'web/index.html'));
  const windows = await page.evaluate((wins) => wins.map(([from, to]) => ({
    from, to,
    // one array per occurrence, in the page's order; lead = groupLead()
    occ: occurrences(from, to).map((o) => [o.key, o.seg, o.s, o.e, o.types, o.name, o.wpChat, o.wpBorrowed,
      o.map, o.cat ?? null, o.link || null, o.chat || null, groupLead(o)]),
  })), WINDOWS.map(([off, len]) => [MIDNIGHT + off, MIDNIGHT + off + len]));
  await browser.close();
  if (errors.length) throw new Error('page errors: ' + errors.join('; '));
  const n = windows.reduce((a, w) => a + w.occ.length, 0);
  if (!n) throw new Error('the page found no events');
  const body = windows.map((w) => `{"from":${w.from},"to":${w.to},"occ":[\n${w.occ.map((o) => JSON.stringify(o)).join(',\n')}]}`).join(',\n');
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, `{"dataVersion":${JSON.stringify(eventData.config.version)},"windows":[\n${body}]}\n`);
  console.log(`wrote ${path.relative(ROOT, OUT)}: ${windows.length} windows, ${n} occurrences`);
})().catch((e) => { console.error(e); process.exit(1); });
