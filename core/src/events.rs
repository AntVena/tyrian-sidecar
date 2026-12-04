// SPDX-License-Identifier: GPL-3.0-or-later
//! The GW2 Wiki event-timer data (`Widget:Event_timer/data.json`) and the schedule it describes.
//!
//! Each event (a map meta, a world-boss rotation, …) has numbered segments and a day plan: a
//! `partial` list of steps played once from UTC midnight, then a `pattern` repeated until the day
//! ends. A step is a segment number `r` and a length `d` in minutes.
//!
//! This mirrors `occurrences()`, `typesOf()` and `groupLead()` in `web/app.js` exactly;
//! `tests/js_parity.rs` checks that against output recorded from the page.

use indexmap::IndexMap;
use serde::{Deserialize, Deserializer, Serialize};

const MINUTE: i64 = 60_000;
const DAY: i64 = 86_400_000;

#[derive(Debug, Clone, Deserialize)]
pub struct EventData {
    #[serde(default)]
    pub config: Option<Config>,
    pub events: IndexMap<String, Event>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Config {
    #[serde(default)]
    pub version: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Event {
    #[serde(default, deserialize_with = "non_empty")]
    pub category: Option<String>,
    #[serde(default)]
    pub name: String,
    #[serde(default, deserialize_with = "non_empty")]
    pub link: Option<String>,
    #[serde(default)]
    pub segments: IndexMap<String, Segment>,
    #[serde(default)]
    pub sequences: Sequences,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Segment {
    #[serde(default, deserialize_with = "non_empty")]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "non_empty")]
    pub link: Option<String>,
    #[serde(default, deserialize_with = "non_empty")]
    pub chatlink: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Sequences {
    #[serde(default)]
    pub partial: Vec<Step>,
    #[serde(default)]
    pub pattern: Vec<Step>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Step {
    #[serde(deserialize_with = "any_to_string")]
    pub r: String,
    pub d: i64,
}

/// The page treats "" like a missing value (`a || b`), so the data model does too.
fn non_empty<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Ok(Option::<String>::deserialize(d)?.filter(|s| !s.is_empty()))
}

/// Segment numbers are numbers in `sequences` but object keys in `segments`.
fn any_to_string<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    Ok(match serde_json::Value::deserialize(d)? {
        serde_json::Value::String(s) => s,
        v => v.to_string(),
    })
}

/// One stretch of a segment on a given day, in minutes from UTC midnight.
#[derive(Debug, Clone, PartialEq)]
pub struct DaySlot {
    pub seg: String,
    pub start: i64,
    pub end: i64,
}

/// What kind of thing a timer is (the page's type chips).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Boss,
    Meta,
    World,
    Instance,
    Pvp,
    Festival,
    Cycle,
}

/// One named segment happening at a given time. Field names match the page's objects.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Occurrence {
    pub key: String,
    pub seg: String,
    /// start and end, ms since the Unix epoch
    pub s: i64,
    pub e: i64,
    pub types: Vec<Kind>,
    pub name: String,
    /// The waypoint to show: this segment's own, or else the first one the event has.
    pub wp_chat: String,
    pub wp_borrowed: bool,
    pub map: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cat: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
    /// This segment's own waypoint (used in alert text).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat: Option<String>,
}

impl EventData {
    /// Parses the wiki's data.json. The placeholder event `t` is dropped, as on the page.
    pub fn parse(json: &str) -> Result<Self, serde_json::Error> {
        let mut d: EventData = serde_json::from_str(json)?;
        d.events.shift_remove("t");
        for ev in d.events.values_mut() {
            sort_like_js(&mut ev.segments);
        }
        Ok(d)
    }

    pub fn bundled() -> Self {
        Self::parse(crate::BUNDLED_EVENTS).expect("bundled wiki-events.json is valid")
    }

    pub fn version(&self) -> &str {
        self.config.as_ref().and_then(|c| c.version.as_deref()).unwrap_or("")
    }

    /// Every named segment overlapping `[from, to)` (ms), across yesterday, today and tomorrow
    /// (UTC), for events not in `hidden`. Sorted by start; a segment split over two adjacent
    /// steps is merged into one.
    pub fn occurrences(&self, from: i64, to: i64, hidden: &[String]) -> Vec<Occurrence> {
        let midnight = from.div_euclid(DAY) * DAY;
        let mut res = Vec::new();
        for (key, ev) in &self.events {
            if hidden.iter().any(|h| h == key) {
                continue;
            }
            let day = expand_day(ev);
            let first_chat = ev.segments.values().find_map(|s| s.chatlink.clone());
            for day_off in [-1, 0, 1] {
                let base = midnight + day_off * DAY;
                for slot in &day {
                    let (s, e) = (base + slot.start * MINUTE, base + slot.end * MINUTE);
                    if e <= from || s >= to {
                        continue;
                    }
                    let Some(def) = ev.segments.get(&slot.seg) else { continue };
                    let Some(name) = def.name.clone() else { continue };
                    let wp_chat = def.chatlink.clone().or_else(|| first_chat.clone()).unwrap_or_default();
                    res.push(Occurrence {
                        key: key.clone(),
                        seg: slot.seg.clone(),
                        s,
                        e,
                        types: types_of(key, &name),
                        wp_borrowed: def.chatlink.is_none() && !wp_chat.is_empty(),
                        wp_chat,
                        name,
                        map: ev.name.clone(),
                        cat: ev.category.clone(),
                        link: def.link.clone().or_else(|| ev.link.clone()),
                        chat: def.chatlink.clone(),
                    });
                }
            }
        }
        res.sort_by_key(|o| o.s); // stable, like Array.prototype.sort
        let mut merged: Vec<Occurrence> = Vec::with_capacity(res.len());
        for o in res {
            match merged.iter_mut().find(|x| x.key == o.key && x.seg == o.seg && x.e == o.s) {
                Some(m) => m.e = o.e,
                None => merged.push(o),
            }
        }
        merged
    }
}

/// JS object key order: integer-like keys ascending, then the rest in insertion order. The
/// page picks an event's fallback waypoint in that order, so the port does too.
fn sort_like_js(m: &mut IndexMap<String, Segment>) {
    let index = |k: &str| k.parse::<u32>().ok().filter(|n| n.to_string() == k);
    m.sort_by(|a, _, b, _| match (index(a), index(b)) {
        (Some(x), Some(y)) => x.cmp(&y),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => std::cmp::Ordering::Equal,
    });
}

/// One UTC day of an event: the partial steps once, then the pattern until midnight.
pub fn expand_day(ev: &Event) -> Vec<DaySlot> {
    let mut out = Vec::new();
    let mut t = 0;
    let mut push = |step: &Step, t: &mut i64| {
        if *t < 1440 {
            out.push(DaySlot { seg: step.r.clone(), start: *t, end: (*t + step.d).min(1440) });
        }
        *t += step.d;
    };
    for step in &ev.sequences.partial {
        push(step, &mut t);
    }
    let pattern_len: i64 = ev.sequences.pattern.iter().map(|s| s.d).sum();
    while pattern_len > 0 && t < 1440 {
        for step in &ev.sequences.pattern {
            push(step, &mut t);
        }
    }
    out
}

const BOSS_SEGMENTS: &[&str] =
    &["Chak Gerent", "Night Bosses", "Death-Branded Shatterer", "Jade Maw", "Icebrood Champions", "Octovine"];

/// A timer can be several kinds: Octovine is a boss and the reason people join the Auric Basin meta.
pub fn types_of(key: &str, seg_name: &str) -> Vec<Kind> {
    if key.ends_with("-dn") {
        vec![Kind::Cycle]
    } else if key == "core-wb" || key == "core-hwb" {
        vec![Kind::Boss]
    } else if key.starts_with("core-at") {
        vec![Kind::Pvp]
    } else if key.starts_with("festival-") {
        vec![Kind::Festival]
    } else if key.starts_with("public-") {
        vec![Kind::Instance]
    } else if key.starts_with("core-") {
        vec![Kind::World]
    } else if BOSS_SEGMENTS.iter().any(|b| seg_name.contains(b)) {
        vec![Kind::Boss, Kind::Meta]
    } else {
        vec![Kind::Meta]
    }
}

/// Events whose squads form early, and how many minutes before the start.
/// (Community practice: apps can't see the in-game LFG, so this is a rule of thumb.)
const GROUP_LEAD: &[(&[&str], i64)] = &[
    (&["Tequatl", "Triple Trouble"], 15),
    (
        &[
            "Octovine", "Chak Gerent", "Night Bosses", "Blighting Towers", "Dragon's Stand",
            "Death-Branded Shatterer", "Jade Maw", "Battle for the Jade Sea", "Dragonstorm",
            "Mount Balrior", "Outer Nayos", "Nexus of Eternity", "Twisted Marionette",
            "Battle For Lion's Arch", "Tower of Nightmares",
        ],
        15,
    ),
    (&["Karka Queen"], 10),
];

/// Minutes before the start to look for a group (0: no group needed).
pub fn group_lead(o: &Occurrence) -> i64 {
    let text = format!("{} {}", o.name, o.map);
    for (names, minutes) in GROUP_LEAD {
        if names.iter().any(|n| text.contains(n)) {
            return *minutes;
        }
    }
    if o.types.contains(&Kind::Pvp) || o.types.contains(&Kind::Cycle) {
        0
    } else if o.types.contains(&Kind::Meta) || o.types.contains(&Kind::Instance) {
        10
    } else {
        5
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOUR: i64 = 3_600_000;
    // 2026-12-03 00:00 UTC
    const MIDNIGHT: i64 = 1_796_256_000_000;

    #[test]
    fn bundled_data_parses_without_placeholder() {
        let d = EventData::bundled();
        assert!(!d.events.contains_key("t"));
        assert!(d.events.len() > 30);
        assert_eq!(d.version(), "v5.4");
    }

    #[test]
    fn a_day_is_covered_exactly() {
        let d = EventData::bundled();
        for (key, ev) in &d.events {
            let day = expand_day(ev);
            if day.is_empty() {
                continue;
            }
            assert_eq!(day[0].start, 0, "{key}");
            assert_eq!(day.last().unwrap().end, 1440, "{key}");
            for w in day.windows(2) {
                assert_eq!(w[0].end, w[1].start, "{key}: gap or overlap");
            }
        }
    }

    #[test]
    fn day_and_night_cycles_every_two_hours() {
        let d = EventData::bundled();
        let all: Vec<String> = d.events.keys().filter(|k| *k != "core-dn").cloned().collect();
        let occ = d.occurrences(MIDNIGHT, MIDNIGHT + 24 * HOUR, &all);
        let nights: Vec<_> = occ.iter().filter(|o| o.name == "Night").collect();
        assert!(nights.len() >= 12, "{}", nights.len());
        assert!(nights.iter().all(|o| o.types == vec![Kind::Cycle]));
        // the first night runs on from yesterday (merged across midnight); then every 2 hours
        for w in nights[1..].windows(2) {
            assert_eq!(w[1].s - w[0].s, 2 * HOUR);
        }
    }

    #[test]
    fn adjacent_steps_of_one_segment_merge() {
        let d = EventData::parse(
            r#"{"events":{"x-meta":{"category":"Core Tyria","name":"Map","segments":{"1":{"name":"Boss"},"2":{"name":""}},
               "sequences":{"partial":[],"pattern":[{"r":1,"d":10},{"r":1,"d":5},{"r":2,"d":45}]}}}}"#,
        )
        .unwrap();
        let occ = d.occurrences(MIDNIGHT, MIDNIGHT + HOUR, &[]);
        assert_eq!(occ.len(), 1, "unnamed segments are skipped, the two steps merge");
        assert_eq!((occ[0].s, occ[0].e), (MIDNIGHT, MIDNIGHT + 15 * 60_000));
    }

    #[test]
    fn borrowed_waypoint_is_the_first_by_segment_number() {
        let d = EventData::parse(
            r#"{"events":{"x-meta":{"category":"c","name":"Map","segments":{"3":{"name":"C","chatlink":"[&late]"},"2":{"name":"B","chatlink":"[&early]"},"1":{"name":"A"}},
               "sequences":{"pattern":[{"r":1,"d":60}]}}}}"#,
        )
        .unwrap();
        let o = &d.occurrences(MIDNIGHT, MIDNIGHT + HOUR, &[])[0];
        assert_eq!(o.wp_chat, "[&early]");
        assert!(o.wp_borrowed);
        assert_eq!(o.chat, None);
    }

    #[test]
    fn kinds_and_group_leads() {
        assert_eq!(types_of("core-wb", "Shadow Behemoth"), vec![Kind::Boss]);
        assert_eq!(types_of("hot-ab", "Battle in Tarir (Octovine)"), vec![Kind::Boss, Kind::Meta]);
        assert_eq!(types_of("core-at-na", "Tournament"), vec![Kind::Pvp]);
        let mut o = Occurrence {
            key: "core-wb".into(),
            seg: "1".into(),
            s: 0,
            e: 0,
            types: vec![Kind::Boss],
            name: "Tequatl the Sunless".into(),
            wp_chat: String::new(),
            wp_borrowed: false,
            map: "Sparkfly Fen".into(),
            cat: None,
            link: None,
            chat: None,
        };
        assert_eq!(group_lead(&o), 15);
        o.name = "Shadow Behemoth".into();
        assert_eq!(group_lead(&o), 5);
        o.types = vec![Kind::Meta];
        assert_eq!(group_lead(&o), 10);
        o.types = vec![Kind::Cycle];
        assert_eq!(group_lead(&o), 0);
    }
}
