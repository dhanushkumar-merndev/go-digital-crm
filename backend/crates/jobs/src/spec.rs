//! Every background task the CRM runs, with its queue limits and retry policy.
//!
//! Shared by crm-api (which enqueues for the functions) and crm-worker (which runs the
//! jobs), so the two always agree on names, attempts and start windows. The values are
//! the ones each `trigger/*.ts` task declared.

use std::time::Duration;

use crate::schedule::Cron;

#[derive(Debug, Clone, Copy)]
pub struct Backoff {
    pub min: Duration,
    pub max: Duration,
    pub factor: f64,
}

impl Backoff {
    pub const fn new(min_ms: u64, max_ms: u64, factor: f64) -> Self {
        Self {
            min: Duration::from_millis(min_ms),
            max: Duration::from_millis(max_ms),
            factor,
        }
    }

    /// Delay before the next attempt, after `attempt` attempts (1-based), with up to
    /// 25% random jitter so a burst of failures does not retry in lockstep.
    pub fn delay(&self, attempt: u32, jitter: f64) -> Duration {
        let exponent = attempt.saturating_sub(1).min(30) as i32;
        let base = self.min.as_secs_f64() * self.factor.powi(exponent);
        let capped = base.min(self.max.as_secs_f64());
        let jittered = capped * (1.0 + 0.25 * jitter.clamp(0.0, 1.0));
        Duration::from_secs_f64(jittered.min(self.max.as_secs_f64()))
    }
}

/// The trigger.config.ts default: 5 attempts, 1 s doubling to 30 s.
pub const DEFAULT_BACKOFF: Backoff = Backoff::new(1_000, 30_000, 2.0);

#[derive(Debug, Clone, Copy)]
pub struct TaskSpec {
    pub name: &'static str,
    /// Jobs of this task running at once in one worker copy.
    pub concurrency: usize,
    pub max_attempts: i32,
    pub backoff: Backoff,
    /// Hard time limit for one attempt (Trigger's maxDuration).
    pub timeout: Duration,
    /// A queued job not started within this window is cancelled (Trigger's ttl).
    pub ttl: Option<Duration>,
    /// Runs on this schedule as well as on demand.
    pub cron: Option<&'static str>,
}

const fn spec(name: &'static str) -> TaskSpec {
    TaskSpec {
        name,
        concurrency: 5,
        max_attempts: 5,
        backoff: DEFAULT_BACKOFF,
        timeout: Duration::from_secs(3600),
        ttl: None,
        cron: None,
    }
}

pub const TASKS: &[TaskSpec] = &[
    TaskSpec {
        concurrency: 1,
        max_attempts: 3,
        backoff: Backoff::new(1_000, 30_000, 2.0),
        // A pass that waited longer is stale: the next one is due.
        ttl: Some(Duration::from_secs(300)),
        timeout: Duration::from_secs(300),
        cron: Some("* * * * *"),
        ..spec("minute-dispatch")
    },
    TaskSpec {
        concurrency: 1,
        max_attempts: 3,
        timeout: Duration::from_secs(3600),
        cron: Some("17 21 * * *"),
        ..spec("retention-purge")
    },
    TaskSpec {
        concurrency: 2,
        ..spec("lead-bulk-import")
    },
    TaskSpec {
        concurrency: 10,
        max_attempts: 3,
        backoff: Backoff::new(1_000, 10_000, 2.0),
        timeout: Duration::from_secs(120),
        ttl: Some(Duration::from_secs(120)),
        ..spec("provider-event-dispatch-now")
    },
    TaskSpec {
        // A report someone just asked for, built at once instead of on the next minute pass.
        // The minute pass still claims anything left queued, so a failed run is not lost.
        concurrency: 2,
        max_attempts: 2,
        backoff: Backoff::new(2_000, 10_000, 2.0),
        timeout: Duration::from_secs(300),
        ttl: Some(Duration::from_secs(300)),
        ..spec("report-export-now")
    },
    TaskSpec {
        concurrency: 5,
        // Same as the Trigger task: 7 attempts, 1 s doubling to at most 60 s.
        max_attempts: 7,
        backoff: Backoff::new(1_000, 60_000, 2.0),
        timeout: Duration::from_secs(900),
        ..spec("provider-recording-ingest")
    },
    TaskSpec {
        concurrency: 5,
        max_attempts: 2,
        backoff: Backoff::new(5_000, 30_000, 2.0),
        timeout: Duration::from_secs(600),
        ..spec("portal-inbox-sync")
    },
    TaskSpec {
        // One account at a time per worker slot; Meta's limited tier allows 60 calls / 5 min.
        concurrency: 2,
        max_attempts: 1,
        timeout: Duration::from_secs(600),
        ..spec("meta-ads-sync")
    },
    TaskSpec {
        // Daily per account; GAQL quota is per developer project, so keep it gentle.
        concurrency: 2,
        max_attempts: 1,
        timeout: Duration::from_secs(600),
        ..spec("google-ads-sync")
    },
];

pub fn find(name: &str) -> Option<&'static TaskSpec> {
    TASKS.iter().find(|task| task.name == name)
}

/// Parsed schedules, checked once at start-up.
pub fn schedules() -> Vec<(&'static TaskSpec, Cron)> {
    TASKS
        .iter()
        .filter_map(|task| {
            let cron = task.cron?;
            match Cron::parse(cron) {
                Ok(parsed) => Some((task, parsed)),
                Err(error) => panic!("bad cron for {}: {error}", task.name),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_doubles_and_caps() {
        let backoff = Backoff::new(1_000, 30_000, 2.0);
        assert_eq!(backoff.delay(1, 0.0), Duration::from_secs(1));
        assert_eq!(backoff.delay(3, 0.0), Duration::from_secs(4));
        assert_eq!(backoff.delay(10, 1.0), Duration::from_secs(30));
        assert!(backoff.delay(2, 1.0) <= Duration::from_millis(2_500));
    }

    #[test]
    fn every_task_name_is_unique_and_schedules_parse() {
        let mut names: Vec<_> = TASKS.iter().map(|task| task.name).collect();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), TASKS.len());
        assert_eq!(schedules().len(), 2);
    }
}
