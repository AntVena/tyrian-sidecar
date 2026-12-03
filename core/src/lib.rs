// SPDX-License-Identifier: GPL-3.0-or-later
//! Tyrian Sidecar's logic, shared by every platform.
//!
//! The UI is still the web page in `web/`; this crate holds the parts that must work the same
//! everywhere and, on phones, without the page running:
//!
//! - [`events`]: the GW2 Wiki event-timer data and the schedule worked out from it
//! - [`alerts`]: which ★ events need a notification, and when
//!
//! Every function takes the current time as an argument, so all of it is testable.

pub mod alerts;
pub mod events;

/// The schedule shipped with the app, used until the wiki has been reached once.
pub const BUNDLED_EVENTS: &str = include_str!("../../data/wiki-events.json");
