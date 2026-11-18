//! `crm-load`: mixed load for the stress test. Each virtual user signs in as one of the demo
//! telecallers (spread over the demo dealerships) and repeats, with a pause between:
//!
//! - page view (`--read-share`, default 80%): My Leads (two pages), Follow-ups or a lead
//!   detail, plus the reminder and call-bar polls the app shell makes on every page
//! - intake: `create_lead` -> `record_telecaller_lead_contact` -> `resolve_lead_customer`
//!   (new customer) -> `transfer_lead_to_sales`
//! - follow-up: `create_lead` -> `create_followup` -> `complete_followup`
//!
//! `--ramp=10,25,50,100` runs one step per user count (`--step` seconds each) and prints a
//! line per step, so one run finds where reply times break. `METRICS_ADDR` serves
//! `/metrics` (active users, calls and errors) for Prometheus and the Grafana dashboard.
//!
//! Leads are named `Load Test …` with source detail `crm-load`. It refuses any API that is
//! not on this machine or a private network, so it can never write into production.
//!
//! ```text
//! CRM_API_URL=http://127.0.0.1:56081 ANON_KEY=… DEMO_TEST_PASSWORD=… \
//!   crm-load --users=25 --seconds=30 --think=1000
//! crm-load --ramp=10,25,50,100,200,300 --step=60 --think=1000
//! ```

use std::collections::BTreeMap;
use std::io::Write;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use reqwest::Client;
use serde_json::{Value, json};
use uuid::Uuid;

/// Every demo telecaller in the four demo dealerships, so writes spread over many teams
/// and lead lists stay a realistic size.
const DEFAULT_USERS: &str = "telecaller-bdc@demo.go-digital.invalid,\
telecaller-bdc-2@demo.go-digital.invalid,telecaller-bdc-3@demo.go-digital.invalid,\
telecaller-bdc-4@demo.go-digital.invalid,telecaller-bdc@pioneer.demo.go-digital.invalid,\
telecaller-bdc-2@pioneer.demo.go-digital.invalid,telecaller-bdc-3@pioneer.demo.go-digital.invalid,\
telecaller-bdc-4@pioneer.demo.go-digital.invalid,telecaller-bdc@royal.demo.go-digital.invalid,\
telecaller-bdc-2@royal.demo.go-digital.invalid,telecaller-bdc-3@royal.demo.go-digital.invalid,\
telecaller-bdc-4@royal.demo.go-digital.invalid,telecaller-bdc@sapphire.demo.go-digital.invalid,\
telecaller-bdc-2@sapphire.demo.go-digital.invalid,telecaller-bdc-3@sapphire.demo.go-digital.invalid,\
telecaller-bdc-4@sapphire.demo.go-digital.invalid";

struct Config {
    api: String,
    anon: String,
    password: String,
    emails: Vec<String>,
    /// User counts, one step each. A plain run is one step of `--users`.
    stages: Vec<usize>,
    step_seconds: u64,
    think_ms: u64,
    read_share: u64,
    metrics_addr: Option<String>,
}

impl Config {
    fn from_env_and_args() -> Result<Self> {
        let env = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
        let args: Vec<String> = std::env::args().skip(1).collect();
        let raw = |name: &str| {
            args.iter()
                .find_map(|arg| arg.strip_prefix(&format!("--{name}=")))
                .map(str::to_owned)
        };
        let flag = |name: &str, fallback: u64| -> Result<u64> {
            match raw(name) {
                Some(value) => value
                    .parse()
                    .with_context(|| format!("--{name} must be a number")),
                None => Ok(fallback),
            }
        };
        let api = env("CRM_API_URL").unwrap_or_else(|| "http://127.0.0.1:56081".into());
        let api = api.trim_end_matches('/').to_owned();
        if !is_local(&api) {
            bail!(
                "refusing {api}: crm-load writes test leads, so it only runs against localhost or a private address"
            );
        }
        let emails = env("LOAD_USER_EMAILS")
            .or_else(|| env("LOAD_USER_EMAIL"))
            .unwrap_or_else(|| DEFAULT_USERS.into());
        let emails: Vec<String> = emails
            .split(',')
            .map(|email| email.trim().to_owned())
            .filter(|email| !email.is_empty())
            .collect();
        let stages = match raw("ramp") {
            Some(list) => parse_stages(&list)?,
            None => vec![usize::try_from(flag("users", 10)?)?.max(1)],
        };
        let step_seconds = if raw("ramp").is_some() {
            flag("step", 60)?
        } else {
            flag("seconds", 30)?
        };
        Ok(Self {
            api,
            anon: env("ANON_KEY").context("ANON_KEY is required")?,
            password: env("DEMO_TEST_PASSWORD").context("DEMO_TEST_PASSWORD is required")?,
            emails,
            stages,
            step_seconds: step_seconds.max(1),
            think_ms: flag("think", 1000)?,
            read_share: flag("read-share", 80)?.min(100),
            metrics_addr: env("METRICS_ADDR"),
        })
    }
}

fn parse_stages(list: &str) -> Result<Vec<usize>> {
    let stages = list
        .split(',')
        .map(|part| part.trim().parse::<usize>().map(|n| n.max(1)))
        .collect::<std::result::Result<Vec<_>, _>>()
        .context("--ramp must be a comma list of user counts")?;
    if stages.is_empty() || stages.windows(2).any(|pair| pair[1] < pair[0]) {
        bail!("--ramp must list rising user counts, e.g. 10,25,50");
    }
    Ok(stages)
}

/// Only loopback and private (RFC 1918) hosts, plus compose service names without dots.
fn is_local(api: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(api) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    if host == "localhost" || !host.contains('.') {
        return true;
    }
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) => ip.is_loopback() || ip.is_private(),
        Ok(std::net::IpAddr::V6(ip)) => ip.is_loopback(),
        Err(_) => false,
    }
}

/// Live counters for Prometheus.
#[derive(Default)]
struct Live {
    users: AtomicU64,
    stage: AtomicU64,
    /// [read ok, read error, write ok, write error]
    calls: [AtomicU64; 4],
}

impl Live {
    fn render(&self) -> String {
        let calls = |i: usize| self.calls[i].load(Ordering::Relaxed);
        format!(
            "# TYPE crm_load_active_users gauge\ncrm_load_active_users {}\n\
             # TYPE crm_load_stage_users gauge\ncrm_load_stage_users {}\n\
             # TYPE crm_load_calls_total counter\n\
             crm_load_calls_total{{kind=\"read\",result=\"ok\"}} {}\n\
             crm_load_calls_total{{kind=\"read\",result=\"error\"}} {}\n\
             crm_load_calls_total{{kind=\"write\",result=\"ok\"}} {}\n\
             crm_load_calls_total{{kind=\"write\",result=\"error\"}} {}\n",
            self.users.load(Ordering::Relaxed),
            self.stage.load(Ordering::Relaxed),
            calls(0),
            calls(1),
            calls(2),
            calls(3),
        )
    }
}

/// A bare HTTP/1.1 responder: every request gets the metrics page.
async fn serve_metrics(addr: String, live: Arc<Live>) -> Result<()> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind(&addr).await?;
    loop {
        let (mut socket, _) = listener.accept().await?;
        let live = Arc::clone(&live);
        tokio::spawn(async move {
            let mut buffer = [0_u8; 1024];
            let _ = socket.read(&mut buffer).await;
            let body = live.render();
            let reply = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: text/plain; version=0.0.4\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = socket.write_all(reply.as_bytes()).await;
        });
    }
}

#[derive(Clone)]
struct Session {
    http: Client,
    api: String,
    anon: String,
    token: String,
    organization_id: String,
    branch_id: String,
    user_id: String,
}

#[derive(Default)]
struct Stats {
    /// step -> (latencies ms, error code -> count)
    steps: BTreeMap<&'static str, (Vec<f64>, BTreeMap<String, u64>)>,
    flows_done: u64,
}

/// Read steps start with `page_` or `poll_`; everything else writes.
fn is_read(step: &str) -> bool {
    step.starts_with("page_") || step.starts_with("poll_")
}

impl Stats {
    fn record(&mut self, step: &'static str, ms: f64, error: Option<String>) {
        let entry = self.steps.entry(step).or_default();
        entry.0.push(ms);
        if let Some(code) = error {
            *entry.1.entry(code).or_default() += 1;
        }
    }

    /// (calls, errors, p50, p95) over the read or the write steps.
    fn summary(&self, read: bool) -> (usize, u64, f64, f64) {
        let mut all = Vec::new();
        let mut errors = 0;
        for (step, (ms, codes)) in &self.steps {
            if is_read(step) == read {
                all.extend_from_slice(ms);
                errors += codes.values().sum::<u64>();
            }
        }
        all.sort_by(f64::total_cmp);
        (
            all.len(),
            errors,
            percentile(&all, 50.0),
            percentile(&all, 95.0),
        )
    }
}

impl Session {
    async fn rpc(&self, name: &str, body: Value) -> std::result::Result<Value, String> {
        let response = self
            .http
            .post(format!("{}/rest/v1/rpc/{name}", self.api))
            .header("apikey", &self.anon)
            .bearer_auth(&self.token)
            .json(&body)
            .send()
            .await
            .map_err(|error| format!("NETWORK {}", error.without_url()))?;
        let status = response.status();
        let value: Value = response.json().await.unwrap_or(Value::Null);
        if status.is_success() {
            Ok(value)
        } else {
            let code = value
                .get("message")
                .and_then(Value::as_str)
                .or_else(|| value.get("code").and_then(Value::as_str))
                .unwrap_or("UNKNOWN");
            Err(format!("{} {code}", status.as_u16()))
        }
    }

    async fn lead_row(&self, lead_id: &str) -> std::result::Result<Value, String> {
        let response = self
            .http
            .get(format!(
                "{}/rest/v1/leads?select=team_id,branch_id,updated_at&id=eq.{lead_id}",
                self.api
            ))
            .header("apikey", &self.anon)
            .bearer_auth(&self.token)
            .send()
            .await
            .map_err(|error| format!("NETWORK {}", error.without_url()))?;
        let status = response.status();
        let rows: Value = response.json().await.unwrap_or(Value::Null);
        rows.get(0)
            .cloned()
            .ok_or_else(|| format!("{} LEAD_NOT_VISIBLE", status.as_u16()))
    }
}

async fn timed<T>(
    stats: &Mutex<Stats>,
    step: &'static str,
    call: impl Future<Output = std::result::Result<T, String>>,
) -> Option<T> {
    let started = Instant::now();
    let result = call.await;
    let ms = started.elapsed().as_secs_f64() * 1000.0;
    if let Some(live) = LIVE.get() {
        let slot = usize::from(!is_read(step)) * 2 + usize::from(result.is_err());
        live.calls[slot].fetch_add(1, Ordering::Relaxed);
    }
    let mut stats = stats
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    match result {
        Ok(value) => {
            stats.record(step, ms, None);
            Some(value)
        }
        Err(code) => {
            stats.record(step, ms, Some(code));
            None
        }
    }
}

static LIVE: std::sync::OnceLock<Arc<Live>> = std::sync::OnceLock::new();

fn random_below(n: u128) -> u128 {
    Uuid::new_v4().as_u128() % n
}

/// The first `id` of the first list of rows in a page answer, whatever the list is called.
fn first_row_id(value: &Value) -> Option<String> {
    match value {
        Value::Array(rows) => rows
            .first()
            .and_then(|row| row.get("id"))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| rows.iter().find_map(first_row_id)),
        Value::Object(map) => map.values().find_map(first_row_id),
        _ => None,
    }
}

/// One page as the web app opens it: the page RPC plus the shell's two polls.
async fn page_view(session: &Session, stats: &Mutex<Stats>) -> Option<()> {
    let empty = json!({});
    match random_below(4) {
        0 => {
            timed(
                stats,
                "page_my_leads",
                session.rpc("get_lead_workspace_page_v2", empty.clone()),
            )
            .await?;
        }
        1 => {
            timed(
                stats,
                "page_followups",
                session.rpc("get_followup_workspace_filtered_page", empty.clone()),
            )
            .await?;
        }
        2 => {
            // Telecallers have no `appointment.view` in the demo data, so the second list
            // page stands in for the Appointments page.
            timed(
                stats,
                "page_my_leads_p2",
                session.rpc("get_lead_workspace_page_v2", json!({ "target_page": 2 })),
            )
            .await?;
        }
        _ => {
            let list = timed(
                stats,
                "page_lead_list",
                session.rpc(
                    "get_lead_workspace_page_v2",
                    json!({ "target_page_size": 25, "target_include_kpis": false }),
                ),
            )
            .await?;
            if let Some(lead_id) = first_row_id(&list) {
                let body = json!({ "target_lead_id": lead_id });
                timed(
                    stats,
                    "page_lead_detail",
                    session.rpc("get_lead_detail_workspace", body.clone()),
                )
                .await?;
                timed(
                    stats,
                    "page_phone_history",
                    session.rpc("get_lead_phone_history", body),
                )
                .await?;
            }
        }
    }
    timed(
        stats,
        "poll_reminders",
        session.rpc("get_my_followup_reminders", empty.clone()),
    )
    .await?;
    timed(
        stats,
        "poll_call_bar",
        session.rpc("get_active_call_status", empty),
    )
    .await?;
    Some(())
}

/// A valid, random Indian mobile number (starts 9, ten digits).
fn random_phone() -> String {
    let digits: u64 = Uuid::new_v4().as_u128() as u64 % 1_000_000_000;
    format!("9{digits:09}")
}

async fn create_lead(session: &Session, stats: &Mutex<Stats>) -> Option<(String, String)> {
    let phone = random_phone();
    let lead = timed(
        stats,
        "create_lead",
        session.rpc(
            "create_lead",
            json!({
                "target_organization_id": session.organization_id,
                "target_branch_id": session.branch_id,
                "target_team_id": null,
                "lead_source": "Manual",
                "lead_customer_name": format!("Load Test {}", &phone[6..]),
                "lead_phone": phone,
                "lead_source_detail": "crm-load",
            }),
        ),
    )
    .await?;
    Some((lead.as_str()?.to_owned(), phone))
}

async fn intake_flow(session: &Session, stats: &Mutex<Stats>) -> Option<()> {
    let (lead_id, phone) = create_lead(session, stats).await?;
    timed(
        stats,
        "record_contact",
        session.rpc(
            "record_telecaller_lead_contact",
            json!({ "target_lead_id": lead_id, "contact_channel": "CALL" }),
        ),
    )
    .await?;
    let row = timed(stats, "read_lead", session.lead_row(&lead_id)).await?;
    timed(
        stats,
        "resolve_customer",
        session.rpc(
            "resolve_lead_customer",
            json!({
                "target_lead_id": lead_id,
                "expected_lead_updated_at": row.get("updated_at"),
                "resolution": "CREATE_NEW",
                "resolution_reason": "Load test",
                "target_request_id": Uuid::new_v4(),
                "new_customer": { "full_name": format!("Load Test {}", &phone[6..]), "primary_phone": phone },
            }),
        ),
    )
    .await?;
    timed(
        stats,
        "transfer_to_sales",
        session.rpc(
            "transfer_lead_to_sales",
            json!({ "target_lead_id": lead_id, "transfer_reason": "Load test handoff" }),
        ),
    )
    .await?;
    Some(())
}

async fn followup_flow(session: &Session, stats: &Mutex<Stats>) -> Option<()> {
    let (lead_id, _) = create_lead(session, stats).await?;
    let row = timed(stats, "read_lead", session.lead_row(&lead_id)).await?;
    let due = (chrono::Utc::now() + chrono::Duration::days(1)).to_rfc3339();
    let followup = timed(
        stats,
        "create_followup",
        session.rpc(
            "create_followup",
            json!({
                "target_lead_id": lead_id,
                "target_customer_id": null,
                "target_branch_id": row.get("branch_id"),
                "target_team_id": row.get("team_id"),
                "target_assigned_user_id": session.user_id,
                "followup_reason": "Load test callback",
                "followup_due_at": due,
                "followup_priority": "NORMAL",
                "target_request_id": Uuid::new_v4(),
            }),
        ),
    )
    .await?;
    timed(
        stats,
        "complete_followup",
        session.rpc(
            "complete_followup",
            json!({
                "target_followup_id": followup.get("id"),
                "expected_version": followup.get("version"),
                "completion_note": "Load test done",
                "target_request_id": Uuid::new_v4(),
                "followup_outcome": "LOST",
            }),
        ),
    )
    .await?;
    Some(())
}

async fn sign_in(config: &Config, http: &Client, email: &str) -> Result<Session> {
    let response: Value = http
        .post(format!("{}/auth/v1/token?grant_type=password", config.api))
        .header("apikey", &config.anon)
        .json(&json!({ "email": email, "password": config.password }))
        .send()
        .await?
        .error_for_status()
        .with_context(|| format!("sign-in failed for {email}"))?
        .json()
        .await?;
    let token = response["access_token"]
        .as_str()
        .context("no access token")?
        .to_owned();
    let mut session = Session {
        http: http.clone(),
        api: config.api.clone(),
        anon: config.anon.clone(),
        token,
        organization_id: String::new(),
        branch_id: String::new(),
        user_id: String::new(),
    };
    let context = session
        .rpc("get_access_context", json!({}))
        .await
        .map_err(anyhow::Error::msg)?;
    session.organization_id = context["organization_id"]
        .as_str()
        .with_context(|| {
            format!(
                "{email}: no organization (destination {}, reason {})",
                context["destination"], context["reason"]
            )
        })?
        .to_owned();
    session.user_id = context["user_id"].as_str().context("no user")?.to_owned();
    let teams: Value = http
        .get(format!(
            "{}/rest/v1/teams?select=branch_id&limit=1",
            config.api
        ))
        .header("apikey", &config.anon)
        .bearer_auth(&session.token)
        .send()
        .await?
        .json()
        .await?;
    session.branch_id = teams[0]["branch_id"]
        .as_str()
        .with_context(|| format!("{email} has no team"))?
        .to_owned();
    Ok(session)
}

fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let index = ((p / 100.0) * sorted.len() as f64) as usize;
    sorted[index.min(sorted.len() - 1)]
}

fn spawn_user(
    session: Session,
    stats: Arc<Mutex<Stats>>,
    stop: Arc<AtomicBool>,
    think_ms: u64,
    read_share: u64,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        if let Some(live) = LIVE.get() {
            live.users.fetch_add(1, Ordering::Relaxed);
        }
        // Spread first requests over one think time, as people do not click in step.
        if think_ms > 0 {
            let wait = u64::try_from(random_below(u128::from(think_ms))).unwrap_or(0);
            tokio::time::sleep(Duration::from_millis(wait)).await;
        }
        while !stop.load(Ordering::Relaxed) {
            let roll = u64::try_from(random_below(100)).unwrap_or(0);
            let done = if roll < read_share {
                page_view(&session, &stats).await
            } else if random_below(2) == 0 {
                intake_flow(&session, &stats).await
            } else {
                followup_flow(&session, &stats).await
            };
            if done.is_some() {
                stats
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .flows_done += 1;
            }
            if think_ms > 0 {
                let jitter = u64::try_from(random_below(1000)).unwrap_or(0);
                let wait = think_ms / 2 + think_ms * jitter / 1000;
                tokio::time::sleep(Duration::from_millis(wait)).await;
            }
        }
        if let Some(live) = LIVE.get() {
            live.users.fetch_sub(1, Ordering::Relaxed);
        }
    })
}

#[tokio::main]
async fn main() -> Result<()> {
    let config = Config::from_env_and_args()?;
    let live = Arc::new(Live::default());
    let _ = LIVE.set(Arc::clone(&live));
    if let Some(addr) = config.metrics_addr.clone() {
        let live = Arc::clone(&live);
        tokio::spawn(async move {
            if let Err(error) = serve_metrics(addr, live).await {
                eprintln!("crm-load metrics: {error}");
            }
        });
    }
    let peak = config.stages.last().copied().unwrap_or(1);
    let http = Client::builder()
        .timeout(Duration::from_secs(30))
        .pool_max_idle_per_host(peak)
        .build()?;
    let mut sessions = Vec::new();
    for email in &config.emails {
        // A locked or teamless demo account is skipped, not fatal.
        match sign_in(&config, &http, email).await {
            Ok(session) => sessions.push(session),
            Err(error) => eprintln!("crm-load: skipping {error:#}"),
        }
    }
    if sessions.is_empty() {
        bail!("no load user could sign in");
    }
    let mut out = std::io::stdout().lock();
    writeln!(
        out,
        "crm-load: {} sign-ins, {}% page views, think {} ms, {} s per step",
        sessions.len(),
        config.read_share,
        config.think_ms,
        config.step_seconds
    )?;
    writeln!(
        out,
        "{:>6} {:>9} {:>8} {:>8} {:>7} {:>9} {:>8} {:>8} {:>7}",
        "users", "reads/s", "r p50", "r p95", "r err", "writes/s", "w p50", "w p95", "w err"
    )?;
    drop(out);

    let mut handles = Vec::new();
    let mut total_errors = 0;
    let mut last = Stats::default();
    for &users in &config.stages {
        live.stage.store(users as u64, Ordering::Relaxed);
        let stats = Arc::new(Mutex::new(Stats::default()));
        // Each step starts its own users, so its numbers are not mixed with the last step.
        let stop_step = Arc::new(AtomicBool::new(false));
        for index in 0..users {
            let session = sessions[index % sessions.len()].clone();
            handles.push(spawn_user(
                session,
                Arc::clone(&stats),
                Arc::clone(&stop_step),
                config.think_ms,
                config.read_share,
            ));
        }
        let started = Instant::now();
        tokio::time::sleep(Duration::from_secs(config.step_seconds)).await;
        stop_step.store(true, Ordering::Relaxed);
        futures::future::join_all(handles.drain(..)).await;
        let elapsed = started.elapsed().as_secs_f64();
        let stats = std::mem::take(
            &mut *stats
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        );
        let (reads, read_errors, r50, r95) = stats.summary(true);
        let (writes, write_errors, w50, w95) = stats.summary(false);
        total_errors += read_errors + write_errors;
        writeln!(
            std::io::stdout().lock(),
            "{:>6} {:>9.1} {:>8.0} {:>8.0} {:>7} {:>9.1} {:>8.0} {:>8.0} {:>7}",
            users,
            reads as f64 / elapsed,
            r50,
            r95,
            read_errors,
            writes as f64 / elapsed,
            w50,
            w95,
            write_errors
        )?;
        last = stats;
    }
    live.stage.store(0, Ordering::Relaxed);

    let mut out = std::io::stdout().lock();
    writeln!(out, "\nlast step, per call:")?;
    writeln!(
        out,
        "{:<20} {:>7} {:>8} {:>8} {:>8}  errors",
        "step", "calls", "p50 ms", "p95 ms", "max ms"
    )?;
    for (step, (ms, codes)) in &last.steps {
        let mut sorted = ms.clone();
        sorted.sort_by(f64::total_cmp);
        let codes: Vec<String> = codes
            .iter()
            .map(|(code, count)| format!("{code} x{count}"))
            .collect();
        writeln!(
            out,
            "{:<20} {:>7} {:>8.0} {:>8.0} {:>8.0}  {}",
            step,
            sorted.len(),
            percentile(&sorted, 50.0),
            percentile(&sorted, 95.0),
            percentile(&sorted, 100.0),
            codes.join(", ")
        )?;
    }
    if total_errors > 0 {
        std::process::exit(1);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_local_and_private_targets_are_allowed() {
        for ok in [
            "http://127.0.0.1:56081",
            "http://localhost:8080",
            "http://crm-api:8080",
            "http://10.0.0.5:8080",
            "http://192.168.1.20",
            "http://[::1]:8080",
        ] {
            assert!(is_local(ok), "{ok}");
        }
        for refused in [
            "https://crm.example.com",
            "http://8.8.8.8",
            "https://abcd.supabase.co",
            "not a url",
        ] {
            assert!(!is_local(refused), "{refused}");
        }
    }

    #[test]
    fn ramp_must_rise() {
        assert_eq!(parse_stages("10, 25,100").unwrap(), vec![10, 25, 100]);
        assert!(parse_stages("25,10").is_err());
        assert!(parse_stages("ten").is_err());
    }

    #[test]
    fn finds_the_first_row_id_anywhere() {
        let page = json!({ "kpis": { "total": 3 }, "records": [{ "id": "a" }, { "id": "b" }] });
        assert_eq!(first_row_id(&page).as_deref(), Some("a"));
        assert_eq!(first_row_id(&json!({ "records": [] })), None);
    }

    #[test]
    fn page_and_poll_steps_count_as_reads() {
        assert!(is_read("page_my_leads"));
        assert!(is_read("poll_call_bar"));
        assert!(!is_read("create_lead"));
    }

    #[test]
    fn phones_are_valid_indian_mobiles() {
        for _ in 0..100 {
            let phone = random_phone();
            assert_eq!(phone.len(), 10);
            assert!(phone.starts_with('9'));
            assert!(phone.chars().all(|c| c.is_ascii_digit()));
        }
    }
}
