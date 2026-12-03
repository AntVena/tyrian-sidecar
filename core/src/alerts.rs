// SPDX-License-Identifier: GPL-3.0-or-later
//! Notifications for ★ events.
//!
//! The page used to check every 15 seconds while it ran (`checkAlerts()` in `web/app.js`). A
//! phone doesn't keep the app running, so alerts are planned ahead instead: [`plan`] says which
//! alerts are due now and which to hand to the system for later. The rules are the page's:
//!
//! - only starred events (`starred["key/seg"]`) that aren't hidden, with a lead above zero
//! - an alert goes off `lead` minutes before the start (or at the group-by time)
//! - each event start alerts once, even across restarts (`State::handled`, like `S.alerted`)
//! - alerts that come due while muted or off are dropped, not replayed afterwards
//! - several alerts due at once become one notification

use std::collections::{BTreeMap, HashSet};

use chrono::{TimeZone, Timelike};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::events::{group_lead, EventData, Occurrence};

const MINUTE: i64 = 60_000;
const HOUR: i64 = 3_600_000;

/// How far ahead to hand alerts to the system, and at most how many. Phones keep delivering
/// them this long after the app was last opened.
pub const HORIZON: i64 = 48 * HOUR;
pub const MAX_SCHEDULED: usize = 60;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Lead {
    Minutes(i64),
    /// at the group-by time (see [`group_lead`])
    GroupBy,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Mode {
    On,
    Off,
    Mute,
}

/// The alert settings, read from the page's settings JSON.
#[derive(Debug, Clone, PartialEq)]
pub struct Prefs {
    pub starred: HashSet<String>,
    /// `None`: never set, so the page's default applies (see [`Prefs::hidden_for`]).
    pub hidden: Option<Vec<String>>,
    pub lead: Lead,
    pub mode: Mode,
    pub mute_until: i64,
}

impl Default for Prefs {
    fn default() -> Self {
        Prefs { starred: HashSet::new(), hidden: None, lead: Lead::Minutes(5), mode: Mode::On, mute_until: 0 }
    }
}

impl Prefs {
    pub fn from_settings(s: &Value) -> Self {
        let starred = s
            .get("starred")
            .and_then(Value::as_object)
            .map(|m| m.iter().filter(|(_, v)| truthy(v)).map(|(k, _)| k.clone()).collect())
            .unwrap_or_default();
        let hidden = s
            .get("hiddenMetas")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect());
        let lead = match s.get("alertLead") {
            Some(Value::String(g)) if g == "g" => Lead::GroupBy,
            Some(v) => match number(v) {
                Some(n) if n != 0 => Lead::Minutes(n),
                _ => Lead::Minutes(5),
            },
            None => Lead::Minutes(5),
        };
        let mode = match s.get("alertMode").and_then(Value::as_str) {
            Some("off") => Mode::Off,
            Some("mute") => Mode::Mute,
            _ => Mode::On,
        };
        let mute_until = s.get("alertMuteUntil").and_then(number).unwrap_or(0);
        Prefs { starred, hidden, lead, mode, mute_until }
    }

    pub fn muted(&self, now: i64) -> bool {
        self.mode == Mode::Off || (self.mode == Mode::Mute && now < self.mute_until)
    }

    /// The hidden events, or the page's default when the user never changed the map filter:
    /// day/night cycles, PvP tournaments and festivals.
    pub fn hidden_for(&self, data: &EventData) -> Vec<String> {
        match &self.hidden {
            Some(h) => h.clone(),
            None => data
                .events
                .keys()
                .filter(|k| k.ends_with("-dn") || k.starts_with("core-at") || k.starts_with("festival-"))
                .cloned()
                .collect(),
        }
    }

    fn lead_ms(&self, o: &Occurrence) -> i64 {
        match self.lead {
            Lead::Minutes(m) => m * MINUTE,
            Lead::GroupBy => group_lead(o) * MINUTE,
        }
    }
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn number(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)),
        Value::String(s) => s.trim().parse::<f64>().ok().map(|f| f as i64),
        _ => None,
    }
}

/// What the shell keeps between runs (in its support folder).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct State {
    /// "key/seg@start" -> start: alerted (or dropped while muted). Forgotten an hour after the start.
    pub handled: BTreeMap<String, i64>,
    /// When alerts were last turned back on by hand: anything due before then was dropped.
    pub enabled_at: i64,
    /// Alerts handed to the system that may still be pending.
    pub scheduled: Vec<Scheduled>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Scheduled {
    pub id: i32,
    pub at: i64,
    pub events: Vec<(String, i64)>,
}

impl State {
    /// Call when the settings change. Turning alerts back on (from off, or muted) means
    /// alerts that came due in the meantime stay dropped.
    pub fn settings_changed(&mut self, before: &Prefs, after: &Prefs, now: i64) {
        if before.muted(now) && !after.muted(now) {
            self.enabled_at = now;
        }
    }

    /// For shells that schedule ahead (phones), before planning again: alerts the system has
    /// delivered by now count as handled. Returns the ids still pending, to cancel; the new
    /// plan schedules them again if they still apply.
    pub fn take_scheduled(&mut self, now: i64) -> Vec<i32> {
        let mut cancel = Vec::new();
        for s in std::mem::take(&mut self.scheduled) {
            if s.at <= now {
                self.handled.extend(s.events);
            } else {
                cancel.push(s.id);
            }
        }
        cancel
    }

    /// For shells that schedule ahead: remember what was handed to the system.
    pub fn record_scheduled(&mut self, alerts: &[Alert]) {
        self.scheduled.extend(alerts.iter().map(|a| Scheduled { id: a.id, at: a.at, events: a.events.clone() }));
    }

    /// Alerts due before this were dropped (muted, off, or turned back on since).
    fn active_since(&self, prefs: &Prefs, now: i64) -> i64 {
        let mute_ended = if prefs.mute_until <= now { prefs.mute_until } else { 0 };
        self.enabled_at.max(mute_ended)
    }
}

/// One notification.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Alert {
    /// Notification id: the same alert always gets the same id.
    pub id: i32,
    /// When it goes off, ms since the Unix epoch.
    pub at: i64,
    pub title: String,
    pub body: String,
    /// The event starts it covers: "key/seg@start" and the start.
    pub events: Vec<(String, i64)>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Plan {
    /// Due now: show it straight away. Already recorded as handled.
    pub now: Option<Alert>,
    /// Due later, soonest first: hand these to the system (phones), or plan again when the
    /// first is due (desktop).
    pub later: Vec<Alert>,
}

/// Works out the alerts from `now` up to `horizon` ahead. Times in the text are shown in `tz`.
pub fn plan<Tz: TimeZone>(
    data: &EventData,
    prefs: &Prefs,
    state: &mut State,
    now: i64,
    horizon: i64,
    tz: &Tz,
) -> Plan {
    state.handled.retain(|_, start| *start >= now - HOUR);
    if prefs.starred.is_empty() {
        return Plan::default();
    }
    let hidden = prefs.hidden_for(data);
    let active_since = state.active_since(prefs, now);
    let muted = prefs.muted(now);
    let mut due_now = Vec::new();
    let mut later: BTreeMap<i64, Vec<Occurrence>> = BTreeMap::new();
    for o in data.occurrences(now, now + horizon, &hidden) {
        let sk = format!("{}/{}", o.key, o.seg);
        let id = format!("{sk}@{}", o.s);
        let lead = prefs.lead_ms(&o);
        if !prefs.starred.contains(&sk) || state.handled.contains_key(&id) || lead <= 0 || o.s <= now {
            continue;
        }
        let at = o.s - lead;
        if at <= now {
            // Already inside its lead time: the page alerts at once, unless that moment fell
            // while alerts were muted or off.
            state.handled.insert(id, o.s);
            if !muted && at >= active_since {
                due_now.push(o);
            }
        } else if prefs.mode != Mode::Off && !(prefs.mode == Mode::Mute && at < prefs.mute_until) {
            later.entry(at).or_default().push(o);
        }
    }
    let now_alert = (!due_now.is_empty()).then(|| alert(&due_now, now, prefs.lead, tz));
    let later = later.into_iter().take(MAX_SCHEDULED).map(|(at, os)| alert(&os, at, prefs.lead, tz)).collect();
    Plan { now: now_alert, later }
}

fn alert<Tz: TimeZone>(os: &[Occurrence], at: i64, lead: Lead, tz: &Tz) -> Alert {
    let mins = |o: &Occurrence| (((o.s - at) as f64 / MINUTE as f64).round() as i64).max(1);
    let (title, body) = if let [o] = os {
        let title = match lead {
            Lead::GroupBy => format!("Group up: {}", o.name),
            Lead::Minutes(_) => format!("{} in {} min", o.name, mins(o)),
        };
        let wp = o.chat.as_ref().map(|c| format!(" · waypoint {c}")).unwrap_or_default();
        let body = format!(
            "{} — starts {} (in {} min), ends {}{wp}",
            o.map,
            local_hm(o.s, tz),
            mins(o),
            local_hm(o.e, tz)
        );
        (title, body)
    } else {
        let names: Vec<String> = os.iter().map(|o| format!("{} in {} min", o.name, mins(o))).collect();
        (format!("{} ★ events starting soon", os.len()), names.join(" · "))
    };
    let events: Vec<(String, i64)> = os.iter().map(|o| (format!("{}/{}@{}", o.key, o.seg, o.s), o.s)).collect();
    let id = notification_id(at, &events);
    Alert { id, at, title, body, events }
}

/// A stable, positive 31-bit id (FNV-1a), so planning twice gives the same ids.
fn notification_id(at: i64, events: &[(String, i64)]) -> i32 {
    let mut h: u32 = 0x811c_9dc5;
    let mut eat = |bytes: &[u8]| {
        for b in bytes {
            h ^= *b as u32;
            h = h.wrapping_mul(0x0100_0193);
        }
    };
    eat(&at.to_le_bytes());
    for (id, _) in events {
        eat(id.as_bytes());
    }
    (h & 0x7fff_ffff) as i32
}

/// "HH:MM" in the given time zone, as `fmtLocal()` on the page.
pub fn local_hm<Tz: TimeZone>(ms: i64, tz: &Tz) -> String {
    match tz.timestamp_millis_opt(ms).single() {
        Some(t) => format!("{:02}:{:02}", t.hour(), t.minute()),
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{FixedOffset, Utc};
    use serde_json::json;

    // 2026-12-03 00:00 UTC
    const MIDNIGHT: i64 = 1_796_256_000_000;

    /// One boss every 2 hours from midnight UTC (on the hour, 15 minutes long), one map meta
    /// at :30 every hour, both with waypoints.
    fn data() -> EventData {
        EventData::parse(
            r#"{"events":{
              "core-wb":{"category":"Core Tyria","name":"World bosses","segments":{
                "1":{"name":"Shadow Behemoth","chatlink":"[&BPcAAAA=]"},"2":{"name":""}},
                "sequences":{"partial":[],"pattern":[{"r":1,"d":15},{"r":2,"d":105}]}},
              "hot-ab":{"category":"Heart of Thorns","name":"Auric Basin","segments":{
                "1":{"name":"Battle in Tarir (Octovine)","chatlink":"[&BN0HAAA=]"},"2":{"name":""}},
                "sequences":{"partial":[{"r":2,"d":30}],"pattern":[{"r":1,"d":20},{"r":2,"d":40}]}},
              "core-dn":{"category":"Core Tyria","name":"Day and night","segments":{"1":{"name":"Night"}},
                "sequences":{"pattern":[{"r":1,"d":60}]}}
            }}"#,
        )
        .unwrap()
    }

    fn prefs(v: Value) -> Prefs {
        Prefs::from_settings(&v)
    }

    #[test]
    fn settings_are_read_like_the_page() {
        let p = prefs(json!({"starred": {"core-wb/1": true, "x/1": false}, "alertLead": "g", "alertMode": "mute", "alertMuteUntil": 5}));
        assert_eq!(p.starred, HashSet::from(["core-wb/1".to_string()]));
        assert_eq!((p.lead, p.mode, p.mute_until), (Lead::GroupBy, Mode::Mute, 5));
        assert_eq!(prefs(json!({"alertLead": 10})).lead, Lead::Minutes(10));
        assert_eq!(prefs(json!({})), Prefs::default());
        assert_eq!(prefs(json!({})).hidden_for(&data()), vec!["core-dn".to_string()]);
    }

    #[test]
    fn nothing_without_stars() {
        let p = plan(&data(), &prefs(json!({})), &mut State::default(), MIDNIGHT, HORIZON, &Utc);
        assert_eq!(p, Plan::default());
    }

    #[test]
    fn starred_boss_alerts_ahead_with_the_page_text() {
        let p = prefs(json!({"starred": {"core-wb/1": true}, "alertLead": 5}));
        let plan = plan(&data(), &p, &mut State::default(), MIDNIGHT + 10 * MINUTE, 6 * HOUR, &FixedOffset::east_opt(3600).unwrap());
        assert!(plan.now.is_none());
        let at: Vec<i64> = plan.later.iter().map(|a| (a.at - MIDNIGHT) / MINUTE).collect();
        assert_eq!(at, vec![115, 235, 355]);
        let a = &plan.later[0];
        assert_eq!(a.title, "Shadow Behemoth in 5 min");
        assert_eq!(a.body, "World bosses — starts 03:00 (in 5 min), ends 03:15 · waypoint [&BPcAAAA=]");
        assert_eq!(a.events, vec![(format!("core-wb/1@{}", MIDNIGHT + 2 * HOUR), MIDNIGHT + 2 * HOUR)]);
    }

    #[test]
    fn group_by_uses_each_events_own_lead() {
        let p = prefs(json!({"starred": {"core-wb/1": true, "hot-ab/1": true}, "alertLead": "g"}));
        let plan = plan(&data(), &p, &mut State::default(), MIDNIGHT + 10 * MINUTE, 2 * HOUR, &Utc);
        let got: Vec<(i64, &str)> = plan.later.iter().map(|a| ((a.at - MIDNIGHT) / MINUTE, a.title.as_str())).collect();
        // Octovine: 15 min before :30; the world boss: 5 min before 02:00
        assert_eq!(got, vec![(15, "Group up: Battle in Tarir (Octovine)"), (75, "Group up: Battle in Tarir (Octovine)"), (115, "Group up: Shadow Behemoth")]);
    }

    #[test]
    fn simultaneous_alerts_become_one() {
        // a second boss rotation on the same hours as the first
        let mut d = data();
        let mut twin = d.events["core-wb"].clone();
        twin.segments.get_mut("1").unwrap().name = Some("Fire Elemental".into());
        d.events.insert("core-hwb".into(), twin);
        let p = prefs(json!({"starred": {"core-wb/1": true, "core-hwb/1": true}, "alertLead": 10}));
        let plan = plan(&d, &p, &mut State::default(), MIDNIGHT + 10 * MINUTE, 2 * HOUR, &Utc);
        assert_eq!(plan.later.len(), 1);
        let a = &plan.later[0];
        assert_eq!(a.at, MIDNIGHT + 110 * MINUTE);
        assert_eq!(a.title, "2 ★ events starting soon");
        assert_eq!(a.body, "Shadow Behemoth in 10 min · Fire Elemental in 10 min");
        assert_eq!(a.events.len(), 2);
    }

    #[test]
    fn already_inside_the_lead_alerts_now_once() {
        let p = prefs(json!({"starred": {"core-wb/1": true}, "alertLead": 15}));
        let mut st = State::default();
        let now = MIDNIGHT + 2 * HOUR - 3 * MINUTE;
        let first = plan(&data(), &p, &mut st, now, HOUR, &Utc);
        assert_eq!(first.now.as_ref().map(|a| a.title.as_str()), Some("Shadow Behemoth in 3 min"));
        let again = plan(&data(), &p, &mut st, now + 30_000, HOUR, &Utc);
        assert!(again.now.is_none(), "an event start alerts once");
        // and that survives a restart
        let saved: State = serde_json::from_str(&serde_json::to_string(&st).unwrap()).unwrap();
        assert_eq!(saved, st);
    }

    #[test]
    fn hidden_events_and_zero_leads_never_alert() {
        let p = prefs(json!({"starred": {"core-dn/1": true}, "alertLead": "g", "hiddenMetas": []}));
        assert_eq!(plan(&data(), &p, &mut State::default(), MIDNIGHT, 6 * HOUR, &Utc), Plan::default());
        let p = prefs(json!({"starred": {"core-wb/1": true}, "hiddenMetas": ["core-wb"]}));
        assert_eq!(plan(&data(), &p, &mut State::default(), MIDNIGHT, 6 * HOUR, &Utc), Plan::default());
    }

    #[test]
    fn mute_drops_alerts_in_its_window_and_never_replays_them() {
        let now = MIDNIGHT + 10 * MINUTE;
        let mute_until = MIDNIGHT + 3 * HOUR;
        let muted = prefs(json!({"starred": {"core-wb/1": true}, "alertMode": "mute", "alertMuteUntil": mute_until}));
        let mut st = State::default();
        let p = plan(&data(), &muted, &mut st, now, 6 * HOUR, &Utc);
        let at: Vec<i64> = p.later.iter().map(|a| (a.at - MIDNIGHT) / MINUTE).collect();
        assert_eq!(at, vec![235, 355], "01:55 falls in the mute; later ones are planned already");

        // the mute ran out at 03:00; at 03:57 the 04:00 alert (03:55) is due: nothing was missed
        // between, but the 01:55 one must not come back either
        let p = plan(&data(), &muted, &mut st, MIDNIGHT + 237 * MINUTE, HOUR, &Utc);
        assert_eq!(p.now.map(|a| a.at), Some(MIDNIGHT + 237 * MINUTE));

        // muted while inside a lead: dropped, and not replayed when unmuted
        let mut st = State::default();
        let inside = MIDNIGHT + 2 * HOUR - 2 * MINUTE;
        assert!(plan(&data(), &muted, &mut st, inside, HOUR, &Utc).now.is_none());
        let on = prefs(json!({"starred": {"core-wb/1": true}}));
        st.settings_changed(&muted, &on, inside + MINUTE);
        assert!(plan(&data(), &on, &mut st, inside + MINUTE, HOUR, &Utc).now.is_none());
    }

    #[test]
    fn off_plans_nothing_and_turning_on_plans_again() {
        let off = prefs(json!({"starred": {"core-wb/1": true}, "alertMode": "off"}));
        let mut st = State::default();
        assert_eq!(plan(&data(), &off, &mut st, MIDNIGHT, 6 * HOUR, &Utc), Plan::default());
        let on = prefs(json!({"starred": {"core-wb/1": true}}));
        st.settings_changed(&off, &on, MIDNIGHT + MINUTE);
        assert_eq!(plan(&data(), &on, &mut st, MIDNIGHT + MINUTE, 6 * HOUR, &Utc).later.len(), 3);
    }

    #[test]
    fn scheduled_alerts_count_as_delivered_once_due() {
        let p = prefs(json!({"starred": {"core-wb/1": true}, "alertLead": 5}));
        let mut st = State::default();
        let first = plan(&data(), &p, &mut st, MIDNIGHT + 10 * MINUTE, 6 * HOUR, &Utc);
        st.record_scheduled(&first.later);
        // reopened at 02:02: the 01:55 alert went off while the app was closed
        let cancel = st.take_scheduled(MIDNIGHT + 122 * MINUTE);
        assert_eq!(cancel, vec![first.later[1].id, first.later[2].id]);
        let again = plan(&data(), &p, &mut st, MIDNIGHT + 122 * MINUTE, 6 * HOUR, &Utc);
        assert!(again.now.is_none());
        assert_eq!(again.later[0].id, first.later[1].id, "same alert, same id");
    }

    #[test]
    fn ids_are_stable_and_positive() {
        let a = notification_id(1, &[("x".into(), 1)]);
        assert_eq!(a, notification_id(1, &[("x".into(), 1)]));
        assert_ne!(a, notification_id(2, &[("x".into(), 1)]));
        assert!(a >= 0);
    }
}
