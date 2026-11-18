//! Cron schedules and the scheduler loop.
//!
//! Only the shapes the CRM uses are accepted: minute and hour as `*` or one number, the
//! other three fields `*`, always UTC. Anything else is refused at start-up rather than
//! silently run on the wrong beat.
//!
//! The scheduler enqueues each due slot with the idempotency key `cron:<slot>`. Any
//! number of worker copies may run the scheduler: the unique key means a slot becomes
//! exactly one job.

use std::time::Duration;

use chrono::{DateTime, Duration as ChronoDuration, Timelike, Utc};

use crate::queue::Queue;
use crate::spec::TaskSpec;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cron {
    minute: Option<u32>,
    hour: Option<u32>,
}

fn field(value: &str, max: u32) -> Result<Option<u32>, String> {
    if value == "*" {
        return Ok(None);
    }
    let number: u32 = value
        .parse()
        .map_err(|_| format!("unsupported field {value}"))?;
    if number > max {
        return Err(format!("{number} is out of range"));
    }
    Ok(Some(number))
}

impl Cron {
    pub fn parse(pattern: &str) -> Result<Self, String> {
        let parts: Vec<&str> = pattern.split_whitespace().collect();
        let [minute, hour, day, month, weekday] = parts.as_slice() else {
            return Err("expected 5 fields".into());
        };
        if [day, month, weekday].iter().any(|value| **value != "*") {
            return Err("day, month and weekday must be *".into());
        }
        Ok(Self {
            minute: field(minute, 59)?,
            hour: field(hour, 23)?,
        })
    }

    pub fn matches(&self, at: DateTime<Utc>) -> bool {
        self.minute.is_none_or(|minute| at.minute() == minute)
            && self.hour.is_none_or(|hour| at.hour() == hour)
    }
}

fn minute_floor(at: DateTime<Utc>) -> DateTime<Utc> {
    at.with_second(0)
        .and_then(|value| value.with_nanosecond(0))
        .unwrap_or(at)
}

/// The minute slots in (`after`, `until`] that `cron` fires on. Capped at 10 slots, so a
/// worker that was down for an hour does not replay every missed minute.
pub fn due_slots(cron: &Cron, after: DateTime<Utc>, until: DateTime<Utc>) -> Vec<DateTime<Utc>> {
    let mut slot = minute_floor(after) + ChronoDuration::minutes(1);
    let end = minute_floor(until);
    let mut slots = Vec::new();
    while slot <= end {
        if cron.matches(slot) {
            slots.push(slot);
        }
        slot += ChronoDuration::minutes(1);
    }
    let skip = slots.len().saturating_sub(10);
    slots.split_off(skip)
}

pub fn slot_key(slot: DateTime<Utc>) -> String {
    format!("cron:{}", slot.format("%Y-%m-%dT%H:%MZ"))
}

/// Runs until the process stops. Checks every 5 seconds.
pub async fn run(queue: Queue, schedules: Vec<(&'static TaskSpec, Cron)>) {
    // Start from the previous minute, so a slot that fired while this copy restarted is
    // still enqueued (the key dedups it if another copy already did).
    let mut last = Utc::now() - ChronoDuration::minutes(1);
    let mut ticker = tokio::time::interval(Duration::from_secs(5));
    loop {
        ticker.tick().await;
        let now = Utc::now();
        if minute_floor(now) <= minute_floor(last) {
            continue;
        }
        for (task, cron) in &schedules {
            for slot in due_slots(cron, last, now) {
                let payload = serde_json::json!({ "timestamp": slot.to_rfc3339() });
                if let Err(error) = queue
                    .enqueue(task, &payload, Some(&slot_key(slot)), Some(slot))
                    .await
                {
                    tracing::error!(task = task.name, %error, "schedule enqueue failed");
                }
            }
        }
        last = now;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn at(h: u32, m: u32, s: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 11, 13, h, m, s).unwrap()
    }

    #[test]
    fn parses_supported_shapes_only() {
        assert!(Cron::parse("* * * * *").is_ok());
        assert!(Cron::parse("17 21 * * *").is_ok());
        assert!(Cron::parse("*/5 * * * *").is_err());
        assert!(Cron::parse("0 0 1 * *").is_err());
        assert!(Cron::parse("60 * * * *").is_err());
    }

    #[test]
    fn finds_due_slots() {
        let every = Cron::parse("* * * * *").unwrap();
        assert_eq!(due_slots(&every, at(10, 0, 30), at(10, 3, 5)).len(), 3);
        assert!(due_slots(&every, at(10, 0, 30), at(10, 0, 59)).is_empty());
        let daily = Cron::parse("17 21 * * *").unwrap();
        assert_eq!(
            due_slots(&daily, at(21, 16, 59), at(21, 17, 1)),
            vec![at(21, 17, 0)]
        );
        // Long outage: only the last 10 minutes are replayed.
        let slots = due_slots(&every, at(8, 0, 0), at(10, 0, 0));
        assert_eq!(slots.len(), 10);
        assert_eq!(slots.last(), Some(&at(10, 0, 0)));
        assert_eq!(slot_key(at(21, 17, 0)), "cron:2026-11-13T21:17Z");
    }
}
