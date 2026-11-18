//! The workspace cache from `supabase/functions/_shared/workspace-cache.ts`, with the
//! Upstash commands replaced by the `cache` schema (`backend/db/platform/93_cache.sql`).
//! Same rules: an out-of-date entry is served while it is younger than the minimum rebuild
//! interval or while another request rebuilds it, one request per key rebuilds under a
//! short lock, and the cache is never allowed to make a page unavailable (any store error
//! falls back to a direct load).

use std::future::Future;
use std::time::Duration;

use chrono::{DateTime, Utc};
use ring::digest;
use serde_json::{Map, Value, json};

use crate::FnState;
use crate::core::service_tx;
use crate::kit::iso;

const DEFAULT_CACHE_TTL_SECONDS: i32 = 60 * 60;
const DEFAULT_MIN_REBUILD_INTERVAL_MS: i64 = 60_000;
const LOCK_TTL_MS: i32 = 15_000;
const COALESCED_WAIT_MS: u64 = 500;
const COALESCED_POLL_MS: u64 = 100;
const MANUAL_REFRESH_LIMIT: i64 = 3;
/// Dashboard rebuilds are limited to three per 30 minutes, per user and resource.
const MANUAL_REFRESH_WINDOW_MS: i32 = 30 * 60_000;

/// JSON with object keys sorted at every level, as `canonicalize` did.
fn canonicalize(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(canonicalize).collect()),
        Value::Object(object) => {
            let mut keys: Vec<&String> = object.keys().collect();
            keys.sort();
            Value::Object(
                keys.into_iter()
                    .map(|key| (key.clone(), canonicalize(&object[key])))
                    .collect::<Map<_, _>>(),
            )
        }
        other => other.clone(),
    }
}

/// `cacheFingerprint`: SHA-256 hex of the canonical JSON.
pub fn fingerprint(value: &Value) -> String {
    let encoded = canonicalize(value).to_string();
    digest::digest(&digest::SHA256, encoded.as_bytes())
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Hit,
    Stale,
    Miss,
    Coalesced,
    Fallback,
}

impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Status::Hit => "HIT",
            Status::Stale => "STALE",
            Status::Miss => "MISS",
            Status::Coalesced => "COALESCED",
            Status::Fallback => "FALLBACK",
        }
    }
}

pub struct Cached {
    pub value: Value,
    /// The `CacheDiagnostic`.
    pub diagnostic: Value,
}

fn diagnostic(
    status: Status,
    resource: &str,
    version: i64,
    age: Option<i64>,
    synced: Option<&str>,
) -> Value {
    json!({
        "status": status.as_str(),
        "resource": resource,
        "version": version,
        "age_seconds": age,
        "synced_at": synced,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Hit,
    StaleServe,
    Rebuild,
}

/// `classifyCacheEntry` from `cache-freshness.ts`.
pub fn classify(
    entry: &Map<String, Value>,
    current: i64,
    now: DateTime<Utc>,
    min_rebuild_ms: i64,
) -> Decision {
    match entry.get("data_version").and_then(Value::as_f64) {
        None => return Decision::Hit,
        Some(version) if version >= current as f64 => return Decision::Hit,
        Some(_) => {}
    }
    match created_at(entry) {
        Some(built) if (now - built).num_milliseconds() < min_rebuild_ms => Decision::StaleServe,
        _ => Decision::Rebuild,
    }
}

fn created_at(entry: &Map<String, Value>) -> Option<DateTime<Utc>> {
    entry
        .get("created_at")
        .and_then(Value::as_str)
        .and_then(|text| DateTime::parse_from_rfc3339(text).ok())
        .map(|time| time.with_timezone(&Utc))
}

fn age_seconds(entry: &Map<String, Value>) -> Option<i64> {
    created_at(entry).map(|built| (Utc::now() - built).num_seconds().max(0))
}

/// One cache command in its own short service transaction.
async fn command<T, F>(state: &FnState, run: F) -> Result<T, sqlx::Error>
where
    F: for<'c> FnOnce(
        &'c mut sqlx::PgConnection,
    ) -> std::pin::Pin<
        Box<dyn Future<Output = Result<T, sqlx::Error>> + Send + 'c>,
    >,
{
    let mut tx = service_tx(state).await?;
    let value = run(&mut tx).await?;
    tx.commit().await?;
    Ok(value)
}

async fn get_entry(state: &FnState, key: &str) -> Result<Option<Map<String, Value>>, sqlx::Error> {
    let key = key.to_owned();
    let value: Option<Value> = command(state, move |conn| {
        Box::pin(async move {
            sqlx::query_scalar("select cache.get($1)")
                .bind(key)
                .fetch_one(conn)
                .await
        })
    })
    .await?;
    Ok(match value {
        Some(Value::Object(entry)) => Some(entry),
        _ => None,
    })
}

async fn put(state: &FnState, key: &str, value: Value, ttl: i32) -> Result<(), sqlx::Error> {
    let key = key.to_owned();
    command(state, move |conn| {
        Box::pin(async move {
            sqlx::query("select cache.put($1, $2, $3)")
                .bind(key)
                .bind(value)
                .bind(ttl)
                .execute(conn)
                .await
                .map(|_| ())
        })
    })
    .await
}

async fn delete(state: &FnState, key: &str) -> Result<(), sqlx::Error> {
    let key = key.to_owned();
    command(state, move |conn| {
        Box::pin(async move {
            sqlx::query("select cache.del($1)")
                .bind(key)
                .execute(conn)
                .await
                .map(|_| ())
        })
    })
    .await
}

async fn try_lock(state: &FnState, key: &str, token: &str) -> Result<bool, sqlx::Error> {
    let (key, token) = (key.to_owned(), token.to_owned());
    command(state, move |conn| {
        Box::pin(async move {
            sqlx::query_scalar("select cache.try_lock($1, $2, $3)")
                .bind(key)
                .bind(token)
                .bind(LOCK_TTL_MS)
                .fetch_one(conn)
                .await
        })
    })
    .await
}

/// The bounded lock expires by itself; correctness never relies on the release.
async fn unlock(state: &FnState, key: &str, token: &str) {
    let (key, token) = (key.to_owned(), token.to_owned());
    let _ = command(state, move |conn| {
        Box::pin(async move {
            sqlx::query("select cache.unlock($1, $2)")
                .bind(key)
                .bind(token)
                .execute(conn)
                .await
                .map(|_| ())
        })
    })
    .await;
}

/// `INCR` with `PEXPIRE` on the first hit: the count in the window and the milliseconds
/// left in it.
pub async fn consume_window(
    state: &FnState,
    key: &str,
    window_ms: i32,
) -> Result<(i32, i64), sqlx::Error> {
    let key = key.to_owned();
    command(state, move |conn| {
        Box::pin(async move {
            sqlx::query_as("select used, retry_after_ms from cache.consume_window($1, $2)")
                .bind(key)
                .bind(window_ms)
                .fetch_one(conn)
                .await
        })
    })
    .await
}

/// `enforceManualRefresh` / `getManualRefreshStatus`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefreshBudget {
    pub enabled: bool,
    pub allowed: bool,
    pub remaining: Option<i64>,
    pub retry_after_ms: Option<i64>,
}

impl RefreshBudget {
    fn unguarded() -> Self {
        RefreshBudget {
            enabled: false,
            allowed: true,
            remaining: None,
            retry_after_ms: None,
        }
    }
}

fn refresh_key(user_id: &str, resource: &str) -> String {
    let print = fingerprint(&json!({ "userId": user_id, "resource": resource }));
    format!("workspace-refresh:v1:{print}")
}

/// Consumes one of the three refreshes in the window. A store failure never blocks the page.
pub async fn enforce_manual_refresh(
    state: &FnState,
    user_id: &str,
    resource: &str,
) -> RefreshBudget {
    let key = refresh_key(user_id, resource);
    let counted: Result<(i32, i64), sqlx::Error> = command(state, move |conn| {
        Box::pin(async move {
            sqlx::query_as("select used, retry_after_ms from cache.consume_window($1, $2)")
                .bind(key)
                .bind(MANUAL_REFRESH_WINDOW_MS)
                .fetch_one(conn)
                .await
        })
    })
    .await;
    match counted {
        Ok((used, retry_after_ms)) => RefreshBudget {
            enabled: true,
            allowed: i64::from(used) <= MANUAL_REFRESH_LIMIT,
            remaining: Some((MANUAL_REFRESH_LIMIT - i64::from(used)).max(0)),
            retry_after_ms: Some(retry_after_ms.max(0)),
        },
        Err(_) => RefreshBudget::unguarded(),
    }
}

/// Reads the refresh quota without consuming an attempt.
pub async fn manual_refresh_status(
    state: &FnState,
    user_id: &str,
    resource: &str,
) -> RefreshBudget {
    let key = refresh_key(user_id, resource);
    let peeked: Result<(i32, i64), sqlx::Error> = command(state, move |conn| {
        Box::pin(async move {
            sqlx::query_as("select used, retry_after_ms from cache.peek_window($1)")
                .bind(key)
                .fetch_one(conn)
                .await
        })
    })
    .await;
    match peeked {
        Ok((used, retry_after_ms)) => {
            let remaining = (MANUAL_REFRESH_LIMIT - i64::from(used).max(0)).max(0);
            RefreshBudget {
                enabled: true,
                allowed: remaining > 0,
                remaining: Some(remaining),
                retry_after_ms: (remaining == 0).then_some(retry_after_ms.max(0)),
            }
        }
        Err(_) => RefreshBudget::unguarded(),
    }
}

pub struct ReadInput<'a> {
    pub resource: &'a str,
    pub fingerprint_input: Value,
    pub version: i64,
    pub ttl_seconds: Option<i32>,
    pub min_rebuild_interval_ms: Option<i64>,
    pub force_refresh: bool,
}

/// `readWorkspaceCache`. `load` errors propagate only when there is no entry to fall back to.
pub async fn read<E, Fut>(
    state: &FnState,
    input: ReadInput<'_>,
    load: impl Fn() -> Fut,
) -> Result<Cached, E>
where
    Fut: Future<Output = Result<Value, E>>,
{
    let resource = input.resource;
    let version = input.version;
    let fallback = |value: Value| Cached {
        value,
        diagnostic: diagnostic(
            Status::Fallback,
            resource,
            version,
            Some(0),
            Some(&iso(Utc::now())),
        ),
    };
    let serve = |entry: &Map<String, Value>, status: Status| Cached {
        value: entry.get("value").cloned().unwrap_or(Value::Null),
        diagnostic: diagnostic(
            status,
            resource,
            version,
            age_seconds(entry),
            entry.get("created_at").and_then(Value::as_str),
        ),
    };
    let ttl = input
        .ttl_seconds
        .map_or(DEFAULT_CACHE_TTL_SECONDS, |ttl| ttl.max(1));
    let key = format!(
        "workspace-cache:v1:{resource}:{}",
        fingerprint(&input.fingerprint_input)
    );
    let started = Utc::now();

    let Ok(existing) = get_entry(state, &key).await else {
        return Ok(fallback(load().await?));
    };
    if let Some(entry) = existing.as_ref().filter(|_| !input.force_refresh) {
        match classify(
            entry,
            version,
            started,
            input
                .min_rebuild_interval_ms
                .unwrap_or(DEFAULT_MIN_REBUILD_INTERVAL_MS),
        ) {
            Decision::Hit => return Ok(serve(entry, Status::Hit)),
            Decision::StaleServe => return Ok(serve(entry, Status::Stale)),
            Decision::Rebuild => {}
        }
    }
    // A user-triggered refresh removes the old value first, so no later read is handed the
    // stale dashboard while the rebuild runs. A store error here never blocks the rebuild.
    if input.force_refresh && existing.is_some() {
        let _ = delete(state, &key).await;
    }
    let stale_ok = existing.as_ref().filter(|_| !input.force_refresh);

    let lock_key = format!("{key}:lock");
    let token = uuid::Uuid::new_v4().to_string();
    let acquired = match try_lock(state, &lock_key, &token).await {
        Ok(acquired) => acquired,
        Err(_) => {
            if let Some(entry) = stale_ok {
                return Ok(serve(entry, Status::Stale));
            }
            return Ok(fallback(load().await?));
        }
    };
    if !acquired && let Some(entry) = stale_ok {
        return Ok(serve(entry, Status::Stale));
    }
    if acquired {
        let value = match load().await {
            Ok(value) => value,
            Err(error) => {
                unlock(state, &lock_key, &token).await;
                if let Some(entry) = stale_ok {
                    return Ok(serve(entry, Status::Stale));
                }
                return Err(error);
            }
        };
        let created = iso(Utc::now());
        // `version` was read before the load, so a write committed during the rebuild
        // leaves this entry already out of date.
        let stored = put(
            state,
            &key,
            json!({ "value": value, "created_at": created, "data_version": version }),
            ttl,
        )
        .await
        .is_ok();
        unlock(state, &lock_key, &token).await;
        let status = if stored {
            Status::Miss
        } else {
            Status::Fallback
        };
        return Ok(Cached {
            diagnostic: diagnostic(status, resource, version, Some(0), Some(&created)),
            value,
        });
    }

    let deadline = tokio::time::Instant::now() + Duration::from_millis(COALESCED_WAIT_MS);
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            break;
        }
        tokio::time::sleep((deadline - now).min(Duration::from_millis(COALESCED_POLL_MS))).await;
        if tokio::time::Instant::now() >= deadline {
            break;
        }
        let Ok(rebuilt) = get_entry(state, &key).await else {
            return Ok(fallback(load().await?));
        };
        // A forced refresh must not return the entry from before the rebuild began.
        if let Some(entry) = rebuilt
            && (!input.force_refresh || created_at(&entry).is_some_and(|built| built >= started))
        {
            return Ok(serve(&entry, Status::Coalesced));
        }
    }
    // A slow lock holder must not turn into a page stall.
    Ok(fallback(load().await?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprints_ignore_key_order() {
        let a = fingerprint(&json!({ "b": 1, "a": { "y": [1, { "q": 1, "p": 2 }], "x": null } }));
        let b = fingerprint(&json!({ "a": { "x": null, "y": [1, { "p": 2, "q": 1 }] }, "b": 1 }));
        assert_eq!(a, b);
        assert_eq!(a.len(), 64);
        assert_ne!(a, fingerprint(&json!({ "b": 2 })));
    }

    #[test]
    fn freshness_matches_cache_freshness_ts() {
        let now = Utc::now();
        let entry = |version: Option<i64>, age_ms: i64| {
            let mut entry = Map::new();
            entry.insert(
                "created_at".into(),
                json!(iso(now - chrono::Duration::milliseconds(age_ms))),
            );
            if let Some(version) = version {
                entry.insert("data_version".into(), json!(version));
            }
            entry
        };
        assert_eq!(
            classify(&entry(None, 999_999), 9, now, 60_000),
            Decision::Hit
        );
        assert_eq!(
            classify(&entry(Some(9), 999_999), 9, now, 60_000),
            Decision::Hit
        );
        assert_eq!(
            classify(&entry(Some(8), 1_000), 9, now, 60_000),
            Decision::StaleServe
        );
        assert_eq!(
            classify(&entry(Some(8), 61_000), 9, now, 60_000),
            Decision::Rebuild
        );
    }
}
