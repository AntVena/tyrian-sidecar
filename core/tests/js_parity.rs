// SPDX-License-Identifier: GPL-3.0-or-later
//! The core must work out the same timers as the page did. `fixtures/js-occurrences.json` was
//! recorded from `web/app.js` itself (`node tools/js-parity-fixture.cjs`); this checks the Rust
//! port against it, field by field and in the same order.

use serde_json::{json, Value};
use tyrian_core::events::{group_lead, EventData};

#[test]
fn occurrences_match_the_page() {
    let fixture: Value = serde_json::from_str(include_str!("fixtures/js-occurrences.json")).unwrap();
    let data = EventData::bundled();
    assert_eq!(
        fixture["dataVersion"].as_str(),
        Some(data.version()),
        "data/wiki-events.json changed: run `node tools/js-parity-fixture.cjs` again"
    );
    let windows = fixture["windows"].as_array().unwrap();
    let mut checked = 0;
    for w in windows {
        let (from, to) = (w["from"].as_i64().unwrap(), w["to"].as_i64().unwrap());
        let want = w["occ"].as_array().unwrap();
        let got: Vec<Value> = data
            .occurrences(from, to, &[])
            .iter()
            .map(|o| {
                json!([o.key, o.seg, o.s, o.e, o.types, o.name, o.wp_chat, o.wp_borrowed,
                       o.map, o.cat, o.link, o.chat, group_lead(o)])
            })
            .collect();
        for (i, (g, w)) in got.iter().zip(want).enumerate() {
            assert_eq!(g, w, "window {from}..{to}, occurrence {i}");
        }
        assert_eq!(got.len(), want.len(), "window {from}..{to}: number of occurrences");
        checked += got.len();
    }
    assert!(checked > 1000, "{checked}");
}
