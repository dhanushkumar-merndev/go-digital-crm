//! The sockets: one per linked number, ported from `services/whatsapp-gateway/src/gateway.ts`.
//!
//! Safe to run several copies of crm-whatsapp. A number belongs to the copy holding its
//! 45-second database lease (`acquire`, renewed by a heartbeat every 10 s); every state
//! change and key write goes through `personal_whatsapp_gateway`, which refuses a copy
//! that lost the lease or holds an old generation. When a copy stops, the lease runs out
//! and the next restore pass of another copy picks the number up with its keys.
//!
//! Each number has two ordered work lanes (control and ingest) sharing one bound of 100
//! queued items, as in the Node gateway: a number that falls that far behind is closed and
//! reopened from the database rather than buffering without limit.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use futures::FutureExt;
use futures::future::{BoxFuture, Shared};
use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};
use uuid::Uuid;
use whatsapp_rust::prelude::*;
use whatsapp_rust::wacore::store::device::DevicePropsOverride;
use whatsapp_rust::wacore::store::traits::{Backend, ProtocolStore};
use whatsapp_rust::wacore::types::presence::ReceiptType;
use whatsapp_rust::waproto::whatsapp as wa;

use crate::crypto::{KeyCipher, has_capacity, rss_bytes};
use crate::db::{GatewayDb, Identity};
use crate::normalize::{Candidate, normalize, phone_from_user, phone_of};
use crate::store::{KeyWriter, PgStore};

pub const CAPACITY: &str = "PERSONAL_WHATSAPP_CAPACITY";
pub const DISCONNECTED: &str = "PERSONAL_WHATSAPP_DISCONNECTED";
const QUEUE_LIMIT: usize = 100;
const MAX_FAILURES: u32 = 6;
const HEARTBEAT: Duration = Duration::from_secs(10);
const DEFAULT_OFFLINE_MS: i64 = 10 * 60_000;

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub struct Config {
    pub cipher: KeyCipher,
    pub max_sessions: usize,
    pub memory_mb: u64,
    /// An owner with no CRM presence for this long may be paused for someone online.
    pub offline_ms: i64,
}

impl Config {
    pub fn new(cipher: KeyCipher, max_sessions: usize, memory_mb: u64) -> Self {
        Self {
            cipher,
            max_sessions,
            memory_mb,
            offline_ms: DEFAULT_OFFLINE_MS,
        }
    }
}

enum Work {
    Heartbeat,
    Ended,
    Event(Arc<Event>),
}

#[derive(Clone, Copy)]
enum Lane {
    Control,
    Ingest,
}

pub struct Session {
    identity: Identity,
    linked_at_ms: i64,
    store: Arc<PgStore>,
    client: Mutex<Option<Arc<Client>>>,
    open: AtomicBool,
    stopped: AtomicBool,
    failures: AtomicU32,
    queued: AtomicUsize,
    control: mpsc::UnboundedSender<Work>,
    ingest: mpsc::UnboundedSender<Work>,
    stop_tx: watch::Sender<bool>,
    gateway: Weak<Gateway>,
}

impl Session {
    fn client(&self) -> Option<Arc<Client>> {
        self.client
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn enqueue(self: &Arc<Self>, lane: Lane, work: Work) {
        if self.stopped.load(Ordering::Acquire) {
            return;
        }
        if self.queued.fetch_add(1, Ordering::AcqRel) + 1 > QUEUE_LIMIT {
            self.queued.fetch_sub(1, Ordering::AcqRel);
            tracing::warn!("personal whatsapp queue full; closing the number");
            self.stop_soon();
            return;
        }
        let sender = match lane {
            Lane::Control => &self.control,
            Lane::Ingest => &self.ingest,
        };
        if sender.send(work).is_err() {
            self.queued.fetch_sub(1, Ordering::AcqRel);
        }
    }

    fn stop_soon(self: &Arc<Self>) {
        if let Some(gateway) = self.gateway.upgrade() {
            let session = self.clone();
            tokio::spawn(async move { gateway.stop(&session, false, "release").await });
        }
    }

    /// Called by the library for every event; only routes it to a lane.
    fn dispatch(self: &Arc<Self>, event: Arc<Event>) {
        let lane = match &*event {
            // Tracked outside the queue so a waiting send sees reconnects at once.
            Event::Connected(_) => {
                self.open.store(true, Ordering::Release);
                Lane::Control
            }
            Event::Disconnected(_) => {
                self.open.store(false, Ordering::Release);
                Lane::Control
            }
            Event::LoggedOut(_)
            | Event::StreamReplaced(_)
            | Event::TemporaryBan(_)
            | Event::ConnectFailure(_)
            | Event::PairingQrCode(_)
            | Event::Receipt(_) => Lane::Control,
            Event::Messages(_) | Event::HistorySync(_) => Lane::Ingest,
            _ => return,
        };
        self.enqueue(lane, Work::Event(event));
    }
}

/// Key writes for one number, fenced by its lease.
struct LeasedWriter {
    db: GatewayDb,
    identity: Identity,
    worker: Uuid,
}

#[whatsapp_rust::async_trait]
impl KeyWriter for LeasedWriter {
    async fn write(&self, batch: serde_json::Map<String, Value>) -> Result<(), String> {
        self.db
            .gateway_op(
                self.identity,
                self.worker,
                "keys_set",
                &Value::Object(batch),
            )
            .await
            .map(|_| ())
    }
}

type Pending = Shared<BoxFuture<'static, Result<(), String>>>;

pub struct Gateway {
    db: GatewayDb,
    config: Config,
    worker: Uuid,
    sessions: Mutex<HashMap<Uuid, Arc<Session>>>,
    starting: Mutex<HashMap<Uuid, Pending>>,
    seen: Mutex<HashMap<Uuid, i64>>,
    closing: AtomicBool,
    /// For `/metrics`: sessions WhatsApp ended (logged out or replaced, banned, dropped
    /// connections) and messages whose send did not succeed.
    logged_out: AtomicU64,
    banned: AtomicU64,
    dropped: AtomicU64,
    send_failures: AtomicU64,
}

/// Counters behind the `crm_whatsapp_*_total` metrics.
pub struct GatewayCounters {
    pub logged_out: u64,
    pub banned: u64,
    pub dropped: u64,
    pub send_failures: u64,
}

impl Gateway {
    pub fn new(db: GatewayDb, config: Config) -> Arc<Self> {
        Arc::new(Self {
            db,
            config,
            worker: Uuid::new_v4(),
            sessions: Mutex::new(HashMap::new()),
            starting: Mutex::new(HashMap::new()),
            seen: Mutex::new(HashMap::new()),
            closing: AtomicBool::new(false),
            logged_out: AtomicU64::new(0),
            banned: AtomicU64::new(0),
            dropped: AtomicU64::new(0),
            send_failures: AtomicU64::new(0),
        })
    }

    pub fn counters(&self) -> GatewayCounters {
        GatewayCounters {
            logged_out: self.logged_out.load(Ordering::Relaxed),
            banned: self.banned.load(Ordering::Relaxed),
            dropped: self.dropped.load(Ordering::Relaxed),
            send_failures: self.send_failures.load(Ordering::Relaxed),
        }
    }

    pub fn db(&self) -> &GatewayDb {
        &self.db
    }

    /// This copy's lease owner ID.
    pub fn worker(&self) -> Uuid {
        self.worker
    }

    /// Whether this copy has a live socket for the number.
    pub fn holds(&self, connection_id: Uuid) -> bool {
        self.session(connection_id)
            .is_some_and(|s| !s.stopped.load(Ordering::Acquire))
    }

    pub fn session_count(&self) -> usize {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len()
    }

    fn session(&self, connection_id: Uuid) -> Option<Arc<Session>> {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&connection_id)
            .cloned()
    }

    pub fn mark_seen(&self, connection_id: Uuid, seen_at_ms: i64) {
        self.seen
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(connection_id, seen_at_ms);
    }

    pub fn is_online(&self, connection_id: Uuid) -> bool {
        let seen = self.seen.lock().unwrap_or_else(|e| e.into_inner());
        seen.get(&connection_id)
            .is_some_and(|at| now_ms() - at < self.config.offline_ms)
    }

    /// The live socket whose owner has been away longest, if any owner is away.
    fn longest_away(&self, except: Uuid) -> Option<Arc<Session>> {
        let sessions: Vec<Arc<Session>> = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .cloned()
            .collect();
        let seen = self.seen.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let now = now_ms();
        pick_longest_away(
            sessions
                .iter()
                .filter(|s| !s.stopped.load(Ordering::Acquire))
                .map(|s| {
                    let id = s.identity.connection_id;
                    (id, seen.get(&id).copied())
                }),
            except,
            now,
            self.config.offline_ms,
        )
        .and_then(|id| {
            sessions
                .into_iter()
                .find(|s| s.identity.connection_id == id)
        })
    }

    pub async fn connect(self: &Arc<Self>, identity: Identity, online: bool) -> Result<(), String> {
        if online {
            self.mark_seen(identity.connection_id, now_ms());
        }
        if self.closing.load(Ordering::Acquire) {
            return Err("GATEWAY_SHUTTING_DOWN".into());
        }
        if let Some(existing) = self.session(identity.connection_id) {
            if existing.identity.generation == identity.generation {
                return Ok(());
            }
            self.stop(&existing, false, "release").await;
        }
        let pending = self
            .starting
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&identity.connection_id)
            .cloned();
        if let Some(pending) = pending {
            return pending.await;
        }
        let count = self.session_count()
            + self
                .starting
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .len();
        if !has_capacity(
            count,
            self.config.max_sessions,
            rss_bytes(),
            self.config.memory_mb,
        ) {
            // Full: an online owner takes the socket of whoever has been away longest.
            // That owner keeps their link and reconnects when back.
            let away = if self.is_online(identity.connection_id) {
                self.longest_away(identity.connection_id)
            } else {
                None
            };
            let Some(away) = away else {
                return Err(CAPACITY.into());
            };
            self.stop(&away, false, "idle").await;
        }
        let gateway = self.clone();
        let start: Pending = async move { gateway.start(identity).await }
            .boxed()
            .shared();
        self.starting
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(identity.connection_id, start.clone());
        let result = start.await;
        self.starting
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&identity.connection_id);
        result
    }

    async fn start(self: Arc<Self>, identity: Identity) -> Result<(), String> {
        let row = self
            .db
            .gateway_op(identity, self.worker, "acquire", &json!({}))
            .await?;
        let linked_at = row
            .get("linked_at")
            .and_then(Value::as_str)
            .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok());
        let linked_at_ms = linked_at.map_or_else(now_ms, |t| t.timestamp_millis());
        let release = |gateway: Arc<Self>| async move {
            let _ = gateway
                .db
                .gateway_op(identity, gateway.worker, "release", &json!({}))
                .await;
        };
        let rows = match self.db.key_rows(identity.connection_id).await {
            Ok(rows) => rows,
            Err(error) => {
                release(self.clone()).await;
                return Err(error);
            }
        };
        let writer = Arc::new(LeasedWriter {
            db: self.db.clone(),
            identity,
            worker: self.worker,
        });
        let store = match PgStore::load(
            &identity.connection_id.to_string(),
            self.config.cipher.clone(),
            writer,
            rows,
        ) {
            Ok(store) => Arc::new(store),
            Err(error) => {
                release(self.clone()).await;
                return Err(error.into());
            }
        };
        if linked_at.is_some() && !store.has_device().await {
            // Linked before, but not by this gateway (the Node gateway's keys, or keys
            // lost): it cannot resume, and pairing again would show a QR code nobody is
            // looking at. Logged out disables it, clears the old keys and asks the owner
            // to link again from the CRM.
            self.db
                .gateway_op(identity, self.worker, "logged_out", &json!({}))
                .await?;
            let _ = self
                .db
                .gateway_op(identity, self.worker, "release", &json!({}))
                .await;
            return Err("PERSONAL_WHATSAPP_LOGGED_OUT".into());
        }
        if let Err(error) = store.drop_stale().await {
            tracing::warn!(%error, "could not remove keys left by the Node gateway");
        }

        let (control_tx, control_rx) = mpsc::unbounded_channel();
        let (ingest_tx, ingest_rx) = mpsc::unbounded_channel();
        let (stop_tx, stop_rx) = watch::channel(false);
        let session = Arc::new(Session {
            identity,
            linked_at_ms,
            store,
            client: Mutex::new(None),
            open: AtomicBool::new(false),
            stopped: AtomicBool::new(false),
            failures: AtomicU32::new(0),
            queued: AtomicUsize::new(0),
            control: control_tx,
            ingest: ingest_tx,
            stop_tx,
            gateway: Arc::downgrade(&self),
        });
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(identity.connection_id, session.clone());

        tokio::spawn(
            self.clone()
                .lane(session.clone(), control_rx, stop_rx.clone()),
        );
        tokio::spawn(
            self.clone()
                .lane(session.clone(), ingest_rx, stop_rx.clone()),
        );
        {
            let session = session.clone();
            let mut stop_rx = stop_rx;
            tokio::spawn(async move {
                let mut tick = tokio::time::interval(HEARTBEAT);
                tick.tick().await;
                loop {
                    tokio::select! {
                        _ = tick.tick() => session.enqueue(Lane::Control, Work::Heartbeat),
                        _ = stop_rx.changed() => break,
                    }
                }
            });
        }
        if let Err(error) = self.open(&session).await {
            self.stop(&session, false, "release").await;
            return Err(error);
        }
        Ok(())
    }

    /// Builds and starts the WhatsApp client. It reconnects by itself after a network
    /// blip; the control lane counts the failures and gives up after six.
    async fn open(self: &Arc<Self>, session: &Arc<Session>) -> Result<(), String> {
        let weak = Arc::downgrade(session);
        let backend: Arc<dyn Backend> = session.store.clone();
        let bot = Bot::builder()
            .with_backend_arc(backend)
            .with_device_props(DevicePropsOverride::new().with_os("Go Digital CRM"))
            .on_event(move |event, _client| {
                let weak = weak.clone();
                async move {
                    if let Some(session) = weak.upgrade() {
                        session.dispatch(event);
                    }
                }
            })
            .build()
            .await
            .map_err(|_| "PERSONAL_WHATSAPP_START_FAILED".to_owned())?;
        *session.client.lock().unwrap_or_else(|e| e.into_inner()) = Some(bot.client());
        let handle = bot.spawn();
        let watcher = session.clone();
        tokio::spawn(async move {
            handle.await;
            // The client ended on its own (a fatal stream error). Give an event that
            // explains it (logged out, replaced) time to be handled first.
            tokio::time::sleep(Duration::from_secs(2)).await;
            if !watcher.stopped.load(Ordering::Acquire) {
                watcher.enqueue(Lane::Control, Work::Ended);
            }
        });
        Ok(())
    }

    async fn lane(
        self: Arc<Self>,
        session: Arc<Session>,
        mut rx: mpsc::UnboundedReceiver<Work>,
        mut stop_rx: watch::Receiver<bool>,
    ) {
        loop {
            let work = tokio::select! {
                work = rx.recv() => match work { Some(work) => work, None => break },
                _ = stop_rx.changed() => break,
            };
            if session.stopped.load(Ordering::Acquire) {
                break;
            }
            let result = self.handle(&session, work).await;
            session.queued.fetch_sub(1, Ordering::AcqRel);
            if let Err(error) = result {
                tracing::warn!(%error, "personal whatsapp number closed");
                self.stop(&session, false, "release").await;
                break;
            }
        }
    }

    async fn op(&self, session: &Session, operation: &str, data: Value) -> Result<Value, String> {
        self.db
            .gateway_op(session.identity, self.worker, operation, &data)
            .await
    }

    async fn handle(self: &Arc<Self>, session: &Arc<Session>, work: Work) -> Result<(), String> {
        let event = match work {
            Work::Heartbeat => return self.op(session, "heartbeat", json!({})).await.map(|_| ()),
            Work::Ended => {
                self.op(session, "error", json!({})).await?;
                self.stop(session, false, "release").await;
                return Ok(());
            }
            Work::Event(event) => event,
        };
        match &*event {
            Event::PairingQrCode(qr) => {
                self.op(session, "qr", json!({ "qr": qr.code })).await?;
            }
            Event::Connected(_) => {
                let client = session.client().ok_or(DISCONNECTED)?;
                let device = client.persistence_manager().get_device_snapshot();
                let number = device
                    .pn
                    .as_ref()
                    .and_then(phone_of)
                    .ok_or("PERSONAL_ACCOUNT_INVALID")?;
                let _ = client.persistence_manager().flush().await;
                self.op(
                    session,
                    "connected",
                    json!({
                        "masked_phone": masked(&number),
                        "account_hash": self.config.cipher.account_hash(&number),
                    }),
                )
                .await?;
                session.failures.store(0, Ordering::Release);
            }
            Event::LoggedOut(_) | Event::StreamReplaced(_) => {
                self.logged_out.fetch_add(1, Ordering::Relaxed);
                self.op(session, "logged_out", json!({})).await?;
                self.stop(session, false, "release").await;
            }
            Event::TemporaryBan(_) => {
                self.banned.fetch_add(1, Ordering::Relaxed);
                self.op(session, "error", json!({})).await?;
                self.stop(session, false, "release").await;
            }
            Event::Disconnected(d) if d.reason.is_clean_shutdown() => {}
            Event::Disconnected(_) | Event::ConnectFailure(_) => {
                self.dropped.fetch_add(1, Ordering::Relaxed);
                if session.failures.fetch_add(1, Ordering::AcqRel) + 1 > MAX_FAILURES {
                    self.op(session, "error", json!({})).await?;
                    self.stop(session, false, "release").await;
                } else {
                    self.op(session, "reconnecting", json!({})).await?;
                }
            }
            Event::Receipt(receipt) => {
                if let Some(status) = receipt_status(&receipt.r#type) {
                    for id in &receipt.message_ids {
                        self.db
                            .receipt(session.identity.connection_id, id, status)
                            .await?;
                    }
                }
            }
            Event::Messages(batch) => {
                let skip = batch.messages.len().saturating_sub(100);
                for inbound in batch.messages.iter().skip(skip) {
                    if session.stopped.load(Ordering::Acquire) {
                        return Ok(());
                    }
                    let source = &inbound.info.source;
                    if source.is_group {
                        continue;
                    }
                    let alt = if source.is_from_me {
                        &source.recipient_alt
                    } else {
                        &source.sender_alt
                    };
                    let phone = match phone_of(&source.chat) {
                        Some(phone) => Some(phone),
                        None if source.chat.is_lid() => match alt.as_ref().and_then(phone_of) {
                            Some(phone) => Some(phone),
                            None => lid_phone(&session.store, &source.chat).await,
                        },
                        None => None,
                    };
                    let candidate = Candidate {
                        phone,
                        id: &inbound.info.id,
                        from_me: source.is_from_me,
                        sent_at_ms: inbound.info.timestamp.timestamp_millis(),
                        content: Some(&inbound.message),
                    };
                    self.ingest(session, candidate, false).await?;
                }
            }
            Event::HistorySync(lazy) => {
                let Some(history) = lazy.get() else {
                    return Ok(());
                };
                let messages: Vec<&wa::WebMessageInfo> = history
                    .conversations
                    .iter()
                    .flat_map(|c| c.messages.iter().filter_map(|m| m.message.as_option()))
                    .collect();
                let skip = messages.len().saturating_sub(100);
                for message in messages.into_iter().skip(skip) {
                    if session.stopped.load(Ordering::Acquire) {
                        return Ok(());
                    }
                    let Some(key) = message.key.as_option() else {
                        continue;
                    };
                    let Some(jid) = key
                        .remote_jid
                        .as_deref()
                        .and_then(|j| j.parse::<Jid>().ok())
                    else {
                        continue;
                    };
                    let phone = match phone_of(&jid) {
                        Some(phone) => Some(phone),
                        None if jid.is_lid() => lid_phone(&session.store, &jid).await,
                        None => None,
                    };
                    let seconds = message.message_timestamp.unwrap_or_default();
                    let candidate = Candidate {
                        phone,
                        id: key.id.as_deref().unwrap_or_default(),
                        from_me: key.from_me.unwrap_or(false),
                        sent_at_ms: i64::try_from(seconds)
                            .unwrap_or(i64::MAX / 2000)
                            .saturating_mul(1000),
                        content: message.message.as_option(),
                    };
                    self.ingest(session, candidate, true).await?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    async fn ingest(
        &self,
        session: &Session,
        candidate: Candidate<'_>,
        history: bool,
    ) -> Result<(), String> {
        let Some(inbound) = normalize(candidate, session.linked_at_ms, history, now_ms()) else {
            return Ok(());
        };
        let data =
            serde_json::to_value(&inbound).map_err(|_| "GATEWAY_REQUEST_FAILED".to_owned())?;
        self.db.ingest(session.identity, self.worker, &data).await
    }

    /// A transient reconnect must not turn a reply into a failure. Waits for the socket
    /// before claiming the message: nothing is sent yet, so waiting never duplicates.
    async fn open_session(
        &self,
        identity: Identity,
        wait: Duration,
    ) -> Result<(Arc<Session>, Arc<Client>), String> {
        let deadline = tokio::time::Instant::now() + wait;
        loop {
            let session = self
                .session(identity.connection_id)
                .filter(|s| {
                    !s.stopped.load(Ordering::Acquire)
                        && s.identity.generation == identity.generation
                })
                .ok_or(DISCONNECTED)?;
            if session.open.load(Ordering::Acquire)
                && let Some(client) = session.client()
            {
                return Ok((session, client));
            }
            if tokio::time::Instant::now() >= deadline {
                return Err(DISCONNECTED.into());
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }

    pub async fn send(&self, identity: Identity, message_id: Uuid) -> Result<Value, String> {
        let (_session, client) = self.open_session(identity, Duration::from_secs(10)).await?;
        let provider_id = client.generate_message_id();
        let claim = self
            .db
            .send_claim(identity, self.worker, message_id, &provider_id)
            .await?;
        let phone = claim
            .get("phone")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let body = claim
            .get("body")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let sent = client
            .send_message_with_options(
                Jid::pn(phone),
                wa::Message::text(body),
                SendOptions::default().with_message_id(provider_id),
            )
            .await;
        let status = if sent.is_ok() {
            "SENT"
        } else {
            self.send_failures.fetch_add(1, Ordering::Relaxed);
            "UNKNOWN"
        };
        self.db
            .send_result(identity.connection_id, message_id, status)
            .await?;
        Ok(json!({ "message_id": message_id, "status": status }))
    }

    pub async fn sync(&self, identity: Identity, conversation_id: Uuid) -> Result<Value, String> {
        let session = self
            .session(identity.connection_id)
            .filter(|s| {
                !s.stopped.load(Ordering::Acquire) && s.identity.generation == identity.generation
            })
            .ok_or(DISCONNECTED)?;
        let client = session.client().ok_or(DISCONNECTED)?;
        self.op(&session, "heartbeat", json!({})).await?;
        let anchor = self
            .db
            .sync_anchor(identity, self.worker, conversation_id)
            .await?;
        let phone = anchor
            .get("phone")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let id = anchor
            .get("provider_message_id")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let from_me = anchor
            .get("from_me")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let timestamp_ms = anchor
            .get("timestamp_ms")
            .and_then(Value::as_i64)
            .unwrap_or_default();
        client
            .fetch_message_history(&Jid::pn(phone), id, from_me, timestamp_ms, 100)
            .await
            .map_err(|_| "GATEWAY_REQUEST_FAILED".to_owned())?;
        Ok(json!({ "requested": true }))
    }

    pub async fn disconnect(&self, connection_id: Uuid) {
        if let Some(session) = self.session(connection_id) {
            self.stop(&session, true, "release").await;
        }
    }

    pub async fn stop(&self, session: &Arc<Session>, logout: bool, final_state: &str) {
        if session.stopped.swap(true, Ordering::AcqRel) {
            return;
        }
        let _ = session.stop_tx.send(true);
        let client = session
            .client
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(client) = client {
            // Write what the client still holds in memory while the lease is ours.
            let _ =
                tokio::time::timeout(Duration::from_secs(5), client.flush_pending_signal_state())
                    .await;
            let _ =
                tokio::time::timeout(Duration::from_secs(5), client.persistence_manager().flush())
                    .await;
            if logout {
                // Locally revoked even when WhatsApp is unreachable.
                let _ = tokio::time::timeout(Duration::from_secs(10), client.logout()).await;
            } else {
                let _ = tokio::time::timeout(Duration::from_secs(5), client.disconnect()).await;
            }
        }
        // The lease may already be gone.
        let _ = self.op(session, final_state, json!({})).await;
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if sessions
            .get(&session.identity.connection_id)
            .is_some_and(|current| Arc::ptr_eq(current, session))
        {
            sessions.remove(&session.identity.connection_id);
        }
    }

    pub async fn shutdown(&self) {
        self.closing.store(true, Ordering::Release);
        let pending: Vec<Pending> = self
            .starting
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .cloned()
            .collect();
        futures::future::join_all(pending).await;
        let sessions: Vec<Arc<Session>> = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .cloned()
            .collect();
        futures::future::join_all(sessions.iter().map(|s| self.stop(s, false, "release"))).await;
    }
}

/// `*******` and the last four digits, the only part of the number the CRM shows.
pub fn masked(number: &str) -> String {
    let tail: String = number
        .chars()
        .rev()
        .take(4)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    format!("*******{tail}")
}

fn receipt_status(kind: &ReceiptType) -> Option<&'static str> {
    match kind {
        ReceiptType::Read | ReceiptType::Played => Some("READ"),
        ReceiptType::Delivered => Some("DELIVERED"),
        ReceiptType::Sent => Some("SENT"),
        _ => None,
    }
}

/// A LID's phone number from the mapping this number already stored, never a lookup.
async fn lid_phone(store: &PgStore, jid: &Jid) -> Option<String> {
    let entry = store.get_lid_mapping(jid.user_base()).await.ok()??;
    phone_from_user(&entry.phone_number)
}

/// Among live sockets other than `except`, the owner seen longest ago who is not online.
pub fn pick_longest_away(
    sessions: impl Iterator<Item = (Uuid, Option<i64>)>,
    except: Uuid,
    now: i64,
    offline_ms: i64,
) -> Option<Uuid> {
    sessions
        .filter(|(id, seen)| *id != except && !seen.is_some_and(|at| now - at < offline_ms))
        .min_by_key(|(_, seen)| seen.unwrap_or(0))
        .map(|(id, _)| id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masked_keeps_the_last_four_digits() {
        assert_eq!(masked("919876543210"), "*******3210");
    }

    #[test]
    fn online_owner_takes_the_longest_away_socket() {
        let (a, b, c, me) = (
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
        );
        let now = 100 * 60_000;
        let offline = 10 * 60_000;
        let sessions = vec![
            (a, Some(now - 60_000)),      // online: never taken
            (b, Some(now - 30 * 60_000)), // away 30 min
            (c, None),                    // never seen: away longest
            (me, None),
        ];
        assert_eq!(
            pick_longest_away(sessions.clone().into_iter(), me, now, offline),
            Some(c)
        );
        let only_online = vec![(a, Some(now - 1000)), (me, None)];
        assert_eq!(
            pick_longest_away(only_online.into_iter(), me, now, offline),
            None
        );
    }

    #[test]
    fn receipts_map_to_crm_statuses() {
        assert_eq!(receipt_status(&ReceiptType::Read), Some("READ"));
        assert_eq!(receipt_status(&ReceiptType::Delivered), Some("DELIVERED"));
        assert_eq!(receipt_status(&ReceiptType::ReadSelf), None);
    }
}
