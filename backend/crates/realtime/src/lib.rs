//! `/realtime/v1/websocket`: private broadcast channels, the only Realtime feature the
//! CRM uses.
//!
//! Database triggers call `realtime.send(...)`, which is a `NOTIFY crm_realtime` (see
//! `db/platform/90_realtime.sql`), delivered only when the writing transaction commits.
//! Each crm-api copy LISTENs once and hands events to the sockets that joined the topic.
//! A join runs `realtime.can_join(topic)` as the joining user, the same organisation rule
//! the hosted `realtime.messages` policy applied.

pub mod protocol;

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use axum::Router;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use db::{Db, DbRole, RequestContext};
use futures::{SinkExt, StreamExt};
use gateway::ApiKeys;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use sqlx::postgres::PgListener;
use tokio::sync::broadcast;

use protocol::{Frame, Vsn};

pub const NOTIFY_CHANNEL: &str = "crm_realtime";
const TOPIC_PREFIX: &str = "realtime:";
const MAX_CHANNELS_PER_SOCKET: usize = 100;
const MAX_FRAME_BYTES: usize = 64 * 1024;
/// realtime-js sends a heartbeat every 25 s; three missed ones close the socket.
const IDLE_TIMEOUT: Duration = Duration::from_secs(90);

/// One broadcast from `realtime.send`.
#[derive(Debug, Deserialize)]
pub struct Event {
    pub topic: String,
    pub event: String,
    #[serde(default = "default_true")]
    pub private: bool,
    pub payload: Value,
}

fn default_true() -> bool {
    true
}

#[derive(Clone)]
pub struct Hub {
    sender: broadcast::Sender<Arc<Event>>,
    sockets: Arc<AtomicUsize>,
}

impl Default for Hub {
    fn default() -> Self {
        Self::new()
    }
}

impl Hub {
    pub fn new() -> Self {
        let (sender, _) = broadcast::channel(4096);
        Self {
            sender,
            sockets: Arc::new(AtomicUsize::new(0)),
        }
    }

    pub fn open_sockets(&self) -> usize {
        self.sockets.load(Ordering::Relaxed)
    }

    pub fn publish(&self, event: Event) {
        let _ = self.sender.send(Arc::new(event));
    }

    /// LISTENs on `crm_realtime` for the life of the process. sqlx reconnects inside
    /// `recv`; events sent while disconnected are lost, which clients tolerate (they
    /// refetch on rejoin, and these events only say "refetch").
    pub fn spawn_listener(&self, pool: PgPool) -> tokio::task::JoinHandle<()> {
        let hub = self.clone();
        tokio::spawn(async move {
            loop {
                let mut listener = match PgListener::connect_with(&pool).await {
                    Ok(listener) => listener,
                    Err(error) => {
                        tracing::warn!(%error, "realtime listener connect failed");
                        tokio::time::sleep(Duration::from_secs(2)).await;
                        continue;
                    }
                };
                if let Err(error) = listener.listen(NOTIFY_CHANNEL).await {
                    tracing::warn!(%error, "realtime LISTEN failed");
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    continue;
                }
                tracing::info!("realtime listener ready");
                loop {
                    match listener.recv().await {
                        Ok(notification) => {
                            match serde_json::from_str::<Event>(notification.payload()) {
                                Ok(event) => hub.publish(event),
                                Err(error) => tracing::warn!(%error, "bad realtime payload"),
                            }
                        }
                        Err(error) => {
                            tracing::warn!(%error, "realtime listener error");
                            tokio::time::sleep(Duration::from_secs(1)).await;
                        }
                    }
                }
            }
        })
    }
}

#[derive(Clone)]
pub struct RealtimeState {
    pub db: Db,
    pub keys: ApiKeys,
    pub hub: Hub,
}

pub fn router(state: RealtimeState) -> Router {
    Router::new()
        .route("/websocket", get(upgrade))
        .with_state(state)
}

#[derive(Deserialize)]
struct SocketQuery {
    apikey: Option<String>,
    vsn: Option<String>,
}

async fn upgrade(
    State(state): State<RealtimeState>,
    Query(query): Query<SocketQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    let Some(apikey) = query.apikey.filter(|key| !key.is_empty()) else {
        return (StatusCode::UNAUTHORIZED, "apikey required").into_response();
    };
    if state.keys.context_for(&apikey, now_unix()).is_err() {
        return (StatusCode::UNAUTHORIZED, "invalid apikey").into_response();
    }
    let vsn = Vsn::from_query(query.vsn.as_deref());
    ws.max_message_size(MAX_FRAME_BYTES)
        .on_upgrade(move |socket| async move { run_socket(state, socket, apikey, vsn).await })
}

fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |duration| duration.as_secs() as i64)
}

struct Joined {
    join_ref: Option<String>,
    inner_topic: String,
    expires_at: Option<i64>,
    subject: Option<String>,
}

fn claim_i64(ctx: &RequestContext, name: &str) -> Option<i64> {
    serde_json::from_str::<Value>(&ctx.claims)
        .ok()?
        .get(name)?
        .as_i64()
}

fn claim_str(ctx: &RequestContext, name: &str) -> Option<String> {
    serde_json::from_str::<Value>(&ctx.claims)
        .ok()?
        .get(name)?
        .as_str()
        .map(str::to_owned)
}

struct Session {
    state: RealtimeState,
    apikey: String,
    vsn: Vsn,
    channels: HashMap<String, Joined>,
}

impl Session {
    async fn may_join(&self, ctx: &RequestContext, inner_topic: &str) -> Result<bool, String> {
        match ctx.role {
            DbRole::ServiceRole => Ok(true),
            DbRole::Anon => Ok(false),
            DbRole::Authenticated => {
                let mut tx = self
                    .state
                    .db
                    .begin_as(ctx, false, true)
                    .await
                    .map_err(|error| error.to_string())?;
                let allowed: Option<bool> = sqlx::query_scalar("select realtime.can_join($1)")
                    .bind(inner_topic)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(|error| error.to_string())?;
                let _ = tx.rollback().await;
                Ok(allowed.unwrap_or(false))
            }
        }
    }

    async fn handle(&mut self, frame: Frame) -> Vec<Frame> {
        match (frame.topic.as_str(), frame.event.as_str()) {
            ("phoenix", "heartbeat") => vec![frame.reply(true, json!({}))],
            (_, "phx_join") => vec![self.join(&frame).await],
            (_, "phx_leave") => {
                self.channels.remove(&frame.topic);
                vec![frame.reply(true, json!({}))]
            }
            (_, "access_token") => self.refresh_token(&frame),
            _ if frame.reference.is_some() => {
                vec![frame.reply(false, json!({ "reason": "unsupported event" }))]
            }
            _ => Vec::new(),
        }
    }

    async fn join(&mut self, frame: &Frame) -> Frame {
        let refuse = |reason: &str| frame.reply(false, json!({ "reason": reason }));
        let Some(inner_topic) = frame.topic.strip_prefix(TOPIC_PREFIX) else {
            return refuse("invalid topic");
        };
        let private = frame
            .payload
            .pointer("/config/private")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !private {
            return refuse("Only private channels are supported");
        }
        if self.channels.len() >= MAX_CHANNELS_PER_SOCKET
            && !self.channels.contains_key(&frame.topic)
        {
            return refuse("Too many channels");
        }
        let token = frame
            .payload
            .get("access_token")
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty())
            .unwrap_or(&self.apikey)
            .to_owned();
        let ctx = match self.state.keys.context_for(&token, now_unix()) {
            Ok(ctx) => ctx,
            Err(error) => return refuse(&error.message),
        };
        match self.may_join(&ctx, inner_topic).await {
            Ok(true) => {}
            Ok(false) => {
                return refuse(
                    "Unauthorized: You do not have permissions to read from this Channel topic",
                );
            }
            Err(error) => {
                tracing::warn!(%error, topic = inner_topic, "realtime join check failed");
                return refuse("Unable to verify channel access");
            }
        }
        self.channels.insert(
            frame.topic.clone(),
            Joined {
                join_ref: frame.join_ref.clone(),
                inner_topic: inner_topic.to_owned(),
                expires_at: claim_i64(&ctx, "exp"),
                subject: claim_str(&ctx, "sub"),
            },
        );
        frame.reply(true, json!({}))
    }

    /// `access_token` pushes keep a channel alive past the token's original expiry.
    fn refresh_token(&mut self, frame: &Frame) -> Vec<Frame> {
        let Some(joined) = self.channels.get_mut(&frame.topic) else {
            return Vec::new();
        };
        let token = frame
            .payload
            .get("access_token")
            .and_then(Value::as_str)
            .unwrap_or("");
        match self.state.keys.context_for(token, now_unix()) {
            Ok(ctx) if claim_str(&ctx, "sub") == joined.subject => {
                joined.expires_at = claim_i64(&ctx, "exp");
                Vec::new()
            }
            _ => self
                .close_channel(&frame.topic, "Invalid access token")
                .unwrap_or_default(),
        }
    }

    fn close_channel(&mut self, topic: &str, message: &str) -> Option<Vec<Frame>> {
        let joined = self.channels.remove(topic)?;
        Some(vec![
            Frame {
                join_ref: joined.join_ref.clone(),
                reference: None,
                topic: topic.to_owned(),
                event: "system".into(),
                payload: json!({
                    "status": "error", "extension": "system",
                    "message": message, "channel": joined.inner_topic
                }),
            },
            Frame {
                join_ref: joined.join_ref,
                reference: None,
                topic: topic.to_owned(),
                event: "phx_close".into(),
                payload: json!({}),
            },
        ])
    }

    fn expire(&mut self) -> Vec<Frame> {
        let now = now_unix();
        let expired: Vec<String> = self
            .channels
            .iter()
            .filter(|(_, joined)| joined.expires_at.is_some_and(|exp| exp <= now))
            .map(|(topic, _)| topic.clone())
            .collect();
        expired
            .iter()
            .filter_map(|topic| self.close_channel(topic, "Token has expired"))
            .flatten()
            .collect()
    }

    fn deliveries(&self, event: &Event) -> Vec<Frame> {
        if !event.private {
            return Vec::new();
        }
        self.channels
            .iter()
            .filter(|(_, joined)| joined.inner_topic == event.topic)
            .map(|(topic, joined)| Frame {
                join_ref: joined.join_ref.clone(),
                reference: None,
                topic: topic.clone(),
                event: "broadcast".into(),
                payload: json!({ "type": "broadcast", "event": event.event, "payload": event.payload }),
            })
            .collect()
    }
}

async fn run_socket(state: RealtimeState, socket: WebSocket, apikey: String, vsn: Vsn) {
    let sockets = state.hub.sockets.clone();
    sockets.fetch_add(1, Ordering::Relaxed);
    let mut events = state.hub.sender.subscribe();
    let (mut sink, mut stream) = socket.split();
    let mut session = Session {
        state,
        apikey,
        vsn,
        channels: HashMap::new(),
    };
    let mut last_seen = Instant::now();
    let mut ticker = tokio::time::interval(Duration::from_secs(15));

    loop {
        let outgoing: Vec<Frame> = tokio::select! {
            incoming = stream.next() => match incoming {
                Some(Ok(Message::Text(text))) => {
                    last_seen = Instant::now();
                    match Frame::decode(text.as_str(), session.vsn) {
                        Some(frame) => session.handle(frame).await,
                        None => Vec::new(),
                    }
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Binary(_))) => {
                    last_seen = Instant::now();
                    Vec::new()
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
            },
            event = events.recv() => match event {
                Ok(event) => session.deliveries(&event),
                Err(broadcast::error::RecvError::Lagged(missed)) => {
                    tracing::warn!(missed, "realtime socket lagged");
                    Vec::new()
                }
                Err(broadcast::error::RecvError::Closed) => break,
            },
            _ = ticker.tick() => {
                if last_seen.elapsed() > IDLE_TIMEOUT {
                    break;
                }
                session.expire()
            }
        };
        let mut failed = false;
        for frame in outgoing {
            if sink
                .send(Message::Text(frame.encode(session.vsn).into()))
                .await
                .is_err()
            {
                failed = true;
                break;
            }
        }
        if failed {
            break;
        }
    }
    let _ = sink.close().await;
    sockets.fetch_sub(1, Ordering::Relaxed);
}
