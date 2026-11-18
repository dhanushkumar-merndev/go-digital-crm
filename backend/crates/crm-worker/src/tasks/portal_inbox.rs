//! `portal-inbox-sync` and the per-minute `portal_inbox` step. Port of
//! `trigger/portal-inbox-sync.ts`.
//!
//! Reads Justdial / CarWale / CarDekho / IndiaMART lead emails from the dealership's
//! mailbox and creates leads through `ingest_provider_lead`, the same function the
//! portal webhooks use. The mailbox is opened read-only (EXAMINE) and bodies are read
//! with `BODY.PEEK[]`, so polling never marks an email as read or changes the inbox.

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use async_imap::{Client, Session};
use chrono::{DateTime, Utc};
use futures::TryStreamExt;
use integrations::portal_email::{
    PORTAL_INBOX_PROVIDER_KEYS, ParseResult, PortalEmailRule, parse_portal_email_leads,
    portal_email_html_to_text, portal_lead_source, sender_domain_of, sender_matches,
};
use jobs::{ClaimedJob, JobCtx, JobError, JobResult};
use mail_parser::{MessageParser, PartType};
use serde_json::{Value, json};
use sqlx::Row;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use tokio_rustls::rustls::pki_types::ServerName;
use tokio_rustls::rustls::{self, ClientConfig, RootCertStore};
use uuid::Uuid;

use crate::deps::Deps;
use crate::tasks::{StepResult, truthy};

/// One run handles at most this many emails; the next run continues after them.
const MAX_MESSAGES_PER_RUN: usize = 200;
/// Lead emails are small; anything larger is an attachment-heavy email, not a lead.
const MAX_MESSAGE_BYTES: u32 = 2 * 1024 * 1024;
const FIRST_RUN_LOOKBACK: chrono::Duration = chrono::Duration::hours(24);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const GREETING_TIMEOUT: Duration = Duration::from_secs(15);
const SOCKET_TIMEOUT: Duration = Duration::from_secs(60);

/// `InboxSyncError`: a stable stored code, whether polling must stop, and (for the
/// log only) what actually went wrong. Provider text can echo the mailbox address, so
/// only the code is ever stored.
#[derive(Debug)]
struct SyncError {
    code: &'static str,
    stop_polling: bool,
    detail: Option<String>,
}

impl SyncError {
    fn retry(code: &'static str) -> Self {
        Self {
            code,
            stop_polling: false,
            detail: None,
        }
    }

    fn stop(code: &'static str) -> Self {
        Self {
            code,
            stop_polling: true,
            ..Self::retry(code)
        }
    }

    fn failed(detail: impl fmt::Display) -> Self {
        Self {
            detail: Some(detail.to_string()),
            ..Self::retry("PORTAL_INBOX_SYNC_FAILED")
        }
    }
}

impl From<sqlx::Error> for SyncError {
    fn from(error: sqlx::Error) -> Self {
        Self::failed(error)
    }
}

impl From<JobError> for SyncError {
    fn from(error: JobError) -> Self {
        match error {
            JobError::Retry(text) | JobError::Permanent(text) => Self::failed(text),
        }
    }
}

/// `classifyImapError` for the IMAP side: a refused login stops polling, a network
/// failure is `IMAP_UNREACHABLE`, the rest is the generic code.
fn imap_error(error: async_imap::error::Error) -> SyncError {
    match error {
        async_imap::error::Error::Io(io) => network_error(&io),
        other => SyncError::failed(format!("imap: {}", imap_error_kind(&other))),
    }
}

/// The variant name only: a NO or BAD response quotes the server, which can name the
/// mailbox.
fn imap_error_kind(error: &async_imap::error::Error) -> &'static str {
    use async_imap::error::Error;
    match error {
        Error::Io(_) => "io",
        Error::Bad(_) => "bad",
        Error::No(_) => "no",
        Error::ConnectionLost => "connection lost",
        Error::Parse(_) => "parse",
        Error::Validate(_) => "validate",
        Error::Append => "append",
        _ => "other",
    }
}

fn network_error(error: &std::io::Error) -> SyncError {
    use std::io::ErrorKind;
    let unreachable = matches!(
        error.kind(),
        ErrorKind::NotFound
            | ErrorKind::ConnectionRefused
            | ErrorKind::TimedOut
            | ErrorKind::ConnectionReset
            | ErrorKind::HostUnreachable
            | ErrorKind::NetworkUnreachable
    ) || error.to_string().contains("failed to lookup address");
    if unreachable {
        SyncError {
            detail: Some(format!("{:?}", error.kind())),
            ..SyncError::retry("IMAP_UNREACHABLE")
        }
    } else {
        SyncError::failed(format!("io: {:?}", error.kind()))
    }
}

/// `safeIngestCode`: the function's message when it is a stable code.
fn safe_ingest_code(error: &JobError) -> String {
    let text = match error {
        JobError::Retry(text) | JobError::Permanent(text) => text,
    };
    let message = text
        .split_once(": ")
        .map_or(text.as_str(), |(_, message)| message);
    let bytes = message.as_bytes();
    let valid = (3..=64).contains(&bytes.len())
        && bytes[0].is_ascii_uppercase()
        && bytes[1..]
            .iter()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || *byte == b'_');
    if valid {
        message.to_owned()
    } else {
        "INGEST_FAILED".to_owned()
    }
}

/// `value.slice(0, maximum)` in UTF-16 units.
fn js_slice(value: &str, maximum: usize) -> String {
    let mut units = 0;
    value
        .chars()
        .take_while(|character| {
            units += character.len_utf16();
            units <= maximum
        })
        .collect()
}

/// `Date.toISOString()`.
fn iso(at: DateTime<Utc>) -> String {
    at.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Mode {
    Test,
    Poll,
}

#[derive(Debug, Clone)]
struct Payload {
    connection_id: Uuid,
    organization_id: Uuid,
    mode: Mode,
}

impl Payload {
    fn parse(value: &Value) -> Option<Self> {
        let id = |key: &str| {
            value
                .get(key)
                .and_then(Value::as_str)
                .and_then(|text| Uuid::parse_str(text).ok())
        };
        Some(Self {
            connection_id: id("connectionId")?,
            organization_id: id("organizationId")?,
            mode: if value.get("mode").and_then(Value::as_str) == Some("test") {
                Mode::Test
            } else {
                Mode::Poll
            },
        })
    }
}

struct Connection {
    id: Uuid,
    organization_id: Uuid,
    provider_key: String,
    default_team_id: Option<Uuid>,
    mailbox_source_connection_id: Option<String>,
    sender_domains: Vec<String>,
    parse_rules: Vec<PortalEmailRule>,
}

struct MailboxCredential {
    host: String,
    port: u16,
    username: String,
    password: String,
}

/// Redacted: the password must never reach a log line.
impl fmt::Debug for MailboxCredential {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("MailboxCredential")
            .field("port", &self.port)
            .finish_non_exhaustive()
    }
}

struct SyncState {
    uid_validity: Option<i64>,
    last_uid: Option<i64>,
    last_success_at: Option<DateTime<Utc>>,
    messages_seen: i64,
    leads_created: i64,
}

struct Candidate {
    uid: u32,
    message_id: String,
    from: String,
    subject: String,
    received_at: Option<DateTime<Utc>>,
    size: u32,
}

/// A log row for `portal_inbox_messages`.
struct LogRow<'a> {
    candidate: &'a Candidate,
    status: &'static str,
    failure_code: Option<String>,
    lead_id: Option<Uuid>,
    extracted: Option<Value>,
}

trait ImapStream: AsyncRead + AsyncWrite + Unpin + Send + fmt::Debug {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send + fmt::Debug> ImapStream for T {}

type ImapSession = Session<Box<dyn ImapStream>>;

async fn timed<T, E>(
    limit: Duration,
    operation: impl Future<Output = Result<T, E>>,
    map: impl FnOnce(E) -> SyncError,
) -> Result<T, SyncError> {
    match tokio::time::timeout(limit, operation).await {
        Ok(result) => result.map_err(map),
        Err(_) => Err(SyncError::failed("imap: socket timeout")),
    }
}

fn tls_connector() -> TlsConnector {
    let roots = RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    let config = ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap_or_else(|error| panic!("rustls protocol versions: {error}"))
    .with_root_certificates(roots)
    .with_no_client_auth();
    TlsConnector::from(Arc::new(config))
}

async fn tls(
    stream: TcpStream,
    host: &str,
) -> Result<tokio_rustls::client::TlsStream<TcpStream>, SyncError> {
    let name = ServerName::try_from(host.to_owned())
        .map_err(|_| SyncError::failed("imap: invalid host name"))?;
    timed(
        CONNECT_TIMEOUT,
        tls_connector().connect(name, stream),
        |error| network_error(&error),
    )
    .await
}

/// Reads the server greeting, which must be untagged OK or PREAUTH.
async fn greeting<T>(client: &mut Client<T>) -> Result<(), SyncError>
where
    T: AsyncRead + AsyncWrite + Unpin + Send + fmt::Debug,
{
    match tokio::time::timeout(GREETING_TIMEOUT, client.read_response()).await {
        Ok(Some(Ok(_))) => Ok(()),
        Ok(Some(Err(error))) => Err(network_error(&error)),
        Ok(None) => Err(SyncError::failed("imap: closed before greeting")),
        Err(_) => Err(SyncError::failed("imap: greeting timeout")),
    }
}

/// Like ImapFlow: TLS from the start on 993, otherwise STARTTLS when the server takes
/// it. A server that refuses STARTTLS is used as is, as ImapFlow did.
async fn open(credential: &MailboxCredential) -> Result<ImapSession, SyncError> {
    let address = (credential.host.as_str(), credential.port);
    let tcp = match tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(address)).await {
        Ok(Ok(stream)) => stream,
        Ok(Err(error)) => return Err(network_error(&error)),
        Err(_) => {
            return Err(SyncError {
                detail: Some("connect timeout".into()),
                ..SyncError::retry("IMAP_UNREACHABLE")
            });
        }
    };
    let client: Client<Box<dyn ImapStream>> = if credential.port == 993 {
        let stream: Box<dyn ImapStream> = Box::new(tls(tcp, &credential.host).await?);
        let mut client = Client::new(stream);
        greeting(&mut client).await?;
        client
    } else {
        let mut plain = Client::new(tcp);
        greeting(&mut plain).await?;
        let upgraded = tokio::time::timeout(
            SOCKET_TIMEOUT,
            plain.run_command_and_check_ok("STARTTLS", None),
        )
        .await
        .map_err(|_| SyncError::failed("imap: socket timeout"))?;
        // Nothing is read past the tagged reply, so no plaintext byte is left buffered
        // when the socket is handed to TLS or rewrapped.
        let socket = plain.into_inner();
        match upgraded {
            Ok(()) => Client::new(Box::new(tls(socket, &credential.host).await?)),
            Err(async_imap::error::Error::Bad(_) | async_imap::error::Error::No(_)) => {
                Client::new(Box::new(socket))
            }
            Err(error) => return Err(imap_error(error)),
        }
    };
    let login = tokio::time::timeout(
        SOCKET_TIMEOUT,
        client.login(&credential.username, &credential.password),
    )
    .await
    .map_err(|_| SyncError::failed("imap: socket timeout"))?;
    match login {
        Ok(session) => Ok(session),
        // A NO to LOGIN is a refused password: retrying risks a mailbox lock.
        Err((async_imap::error::Error::No(_), _)) => Err(SyncError::stop("IMAP_AUTH_FAILED")),
        Err((error, _)) => Err(imap_error(error)),
    }
}

async fn load_connection(ctx: &JobCtx, payload: &Payload) -> Result<Option<Connection>, SyncError> {
    let mut tx = ctx.service_tx().await?;
    let row = sqlx::query(
        "select id, organization_id, provider_key::text as provider_key, connection_config, \
                default_team_id \
           from public.connected_accounts \
          where id = $1 and organization_id = $2 and deleted_at is null",
    )
    .bind(payload.connection_id)
    .bind(payload.organization_id)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    let Some(row) = row else { return Ok(None) };
    let provider_key: String = row.try_get("provider_key")?;
    let config: Option<Value> = row.try_get("connection_config")?;
    let config = config.unwrap_or_else(|| json!({}));
    if config.get("ingest_mode").and_then(Value::as_str) != Some("EMAIL_INBOX")
        || !PORTAL_INBOX_PROVIDER_KEYS.contains(&provider_key.as_str())
    {
        return Ok(None);
    }
    let sender_domains = config
        .get("sender_domains")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    // A malformed rule list is treated as no rules: the admin has to save them again.
    let parse_rules = config
        .get("parse_rules")
        .cloned()
        .and_then(|rules| serde_json::from_value(rules).ok())
        .unwrap_or_default();
    Ok(Some(Connection {
        id: row.try_get("id")?,
        organization_id: row.try_get("organization_id")?,
        provider_key,
        default_team_id: row.try_get("default_team_id")?,
        mailbox_source_connection_id: config
            .get("mailbox_source_connection_id")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .map(str::to_owned),
        sender_domains,
        parse_rules,
    }))
}

/// A shared inbox reads its source connection's credential, so rotating the app
/// password once fixes every portal that reads the same mailbox.
async fn load_credential(
    ctx: &JobCtx,
    deps: &Deps,
    connection: &Connection,
) -> Result<MailboxCredential, SyncError> {
    let credential_id = match &connection.mailbox_source_connection_id {
        None => connection.id,
        Some(source) => {
            let source = Uuid::parse_str(source)
                .map_err(|_| SyncError::stop("MAILBOX_SOURCE_DISCONNECTED"))?;
            let mut tx = ctx.service_tx().await?;
            // Unlike the TS, a failed lookup is retried: only a missing or changed
            // source stops polling.
            let usable: bool = sqlx::query_scalar(
                "select exists (select 1 from public.connected_accounts \
                                 where id = $1 and organization_id = $2 \
                                   and deleted_at is null \
                                   and connection_config ->> 'ingest_mode' = 'EMAIL_INBOX')",
            )
            .bind(source)
            .bind(connection.organization_id)
            .fetch_one(&mut *tx)
            .await?;
            tx.commit().await?;
            if !usable {
                return Err(SyncError::stop("MAILBOX_SOURCE_DISCONNECTED"));
            }
            source
        }
    };
    let value: Value = deps
        .credential(
            ctx,
            credential_id,
            connection.organization_id,
            "MAILBOX_CREDENTIAL_MISSING",
        )
        .await
        .map_err(|failure| {
            if failure == "MAILBOX_CREDENTIAL_MISSING" {
                SyncError::stop("MAILBOX_CREDENTIAL_MISSING")
            } else {
                SyncError::failed(failure)
            }
        })?;
    let text = |key: &str| {
        value
            .get(key)
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .map(str::to_owned)
    };
    let (Some(host), Some(username), Some(password)) = (
        text("imap_host"),
        text("imap_username"),
        text("imap_password"),
    ) else {
        return Err(SyncError::stop("MAILBOX_CREDENTIAL_MISSING"));
    };
    let port = value
        .get("imap_port")
        .and_then(|port| port.as_u64().or_else(|| port.as_str()?.trim().parse().ok()))
        .and_then(|port| u16::try_from(port).ok())
        .unwrap_or(993);
    Ok(MailboxCredential {
        host: host.trim().to_owned(),
        port,
        username,
        password,
    })
}

/// The chosen Telecaller team decides the branch. Without one, the webhook routing
/// applies: first mapped branch, else the organization's first active branch.
/// `ingest_provider_lead` still rejects a branch outside the scope.
async fn resolve_branch(ctx: &JobCtx, connection: &Connection) -> Result<Uuid, SyncError> {
    let mut tx = ctx.service_tx().await?;
    let mut branch: Option<Uuid> = None;
    if let Some(team) = connection.default_team_id {
        branch = sqlx::query_scalar::<_, Option<Uuid>>(
            "select branch_id from public.teams where id = $1 and organization_id = $2",
        )
        .bind(team)
        .bind(connection.organization_id)
        .fetch_optional(&mut *tx)
        .await?
        .flatten();
    }
    if branch.is_none() {
        branch = sqlx::query_scalar(
            "select branch_id from public.integration_branch_mappings \
              where organization_id = $1 and connected_account_id = $2 and deleted_at is null \
              order by created_at, branch_id limit 1",
        )
        .bind(connection.organization_id)
        .bind(connection.id)
        .fetch_optional(&mut *tx)
        .await?;
    }
    if branch.is_none() {
        branch = sqlx::query_scalar(
            "select id from public.branches \
              where organization_id = $1 and active and deleted_at is null \
              order by created_at limit 1",
        )
        .bind(connection.organization_id)
        .fetch_optional(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    branch.ok_or_else(|| SyncError::stop("NO_BRANCH_AVAILABLE"))
}

async fn load_state(ctx: &JobCtx, connection_id: Uuid) -> Result<SyncState, SyncError> {
    let mut tx = ctx.service_tx().await?;
    let row = sqlx::query(
        "select uid_validity, last_uid, last_success_at, messages_seen, leads_created \
           from public.portal_inbox_sync_state where connection_id = $1",
    )
    .bind(connection_id)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    let row = row.ok_or_else(|| SyncError::stop("PORTAL_INBOX_NOT_CONFIGURED"))?;
    Ok(SyncState {
        uid_validity: row.try_get("uid_validity")?,
        last_uid: row.try_get("last_uid")?,
        last_success_at: row.try_get("last_success_at")?,
        messages_seen: row.try_get("messages_seen")?,
        leads_created: row.try_get("leads_created")?,
    })
}

/// An IMAP quoted string. Control characters are dropped so a saved domain can never
/// end the command line.
fn quoted(value: &str) -> String {
    let mut out = String::from("\"");
    for character in value.chars().filter(|character| !character.is_control()) {
        if matches!(character, '"' | '\\') {
            out.push('\\');
        }
        out.push(character);
    }
    out.push('"');
    out
}

/// `SINCE <day> HEADER FROM a` (or an OR chain over every domain) plus the UID range.
/// `HEADER FROM` is the standard substring match ImapFlow's `FROM` relied on; some
/// servers (GreenMail) treat plain `FROM` as an exact address. `sender_matches` then
/// keeps only the exact domain or a subdomain.
fn search_query(since: DateTime<Utc>, domains: &[String], uid_from: Option<i64>) -> String {
    let mut from = domains
        .iter()
        .map(|domain| format!("HEADER FROM {}", quoted(domain)));
    let first = from.next().unwrap_or_else(|| "ALL".into());
    let from = from.fold(first, |left, right| format!("OR ({left}) ({right})"));
    let mut query = format!("SINCE {} {from}", since.format("%d-%b-%Y"));
    if let Some(start) = uid_from {
        query.push_str(&format!(" UID {start}:*"));
    }
    query
}

/// The decoded Subject: the envelope carries the raw header, encoded words included.
fn decode_subject(raw: &[u8]) -> String {
    let mut header = b"Subject: ".to_vec();
    header.extend_from_slice(raw);
    header.extend_from_slice(b"\r\n\r\n");
    MessageParser::default()
        .parse_headers(&header)
        .and_then(|message| message.subject().map(str::to_owned))
        .unwrap_or_else(|| String::from_utf8_lossy(raw).trim().to_owned())
}

fn lossy(value: Option<&[u8]>) -> String {
    value.map_or_else(String::new, |bytes| {
        String::from_utf8_lossy(bytes).trim().to_owned()
    })
}

fn candidate(fetch: &async_imap::types::Fetch, uid_validity: Option<u32>) -> Option<Candidate> {
    let uid = fetch.uid?;
    let envelope = fetch.envelope();
    let message_id = lossy(envelope.and_then(|envelope| envelope.message_id.as_deref()));
    // An empty Message-ID would break the log's unique key, so it falls back too.
    let message_id = if message_id.is_empty() {
        format!(
            "uid:{}:{uid}",
            uid_validity.map_or_else(|| "NaN".to_owned(), |validity| validity.to_string())
        )
    } else {
        message_id
    };
    let from = envelope
        .and_then(|envelope| envelope.from.as_ref())
        .and_then(|addresses| addresses.first())
        .map(|address| {
            let mailbox = lossy(address.mailbox.as_deref());
            let host = lossy(address.host.as_deref());
            if mailbox.is_empty() || host.is_empty() {
                String::new()
            } else {
                format!("{mailbox}@{host}")
            }
        })
        .unwrap_or_default();
    let subject = envelope
        .and_then(|envelope| envelope.subject.as_deref())
        .map(decode_subject)
        .unwrap_or_default();
    Some(Candidate {
        uid,
        message_id: js_slice(&message_id, 500),
        from,
        subject: js_slice(&subject, 300),
        received_at: fetch.internal_date().map(|at| at.with_timezone(&Utc)),
        size: fetch.size.unwrap_or(0),
    })
}

/// `mail.html ? htmlToText(mail.html) : mail.text`: only a real HTML part counts as
/// HTML, because mail-parser offers a text body as converted HTML too.
fn message_text(source: &[u8]) -> String {
    let Some(message) = MessageParser::default().parse(source) else {
        return String::new();
    };
    let parts = |ids: &[u32], html: bool| -> Vec<String> {
        ids.iter()
            .filter_map(|id| message.parts.get(*id as usize))
            .filter_map(|part| match (&part.body, html) {
                (PartType::Html(text), true) | (PartType::Text(text), false) => {
                    Some(text.to_string())
                }
                _ => None,
            })
            .collect()
    };
    let html = parts(&message.html_body, true);
    if !html.is_empty() {
        return portal_email_html_to_text(&html.join("\n"));
    }
    let text = parts(&message.text_body, false);
    if !text.is_empty() {
        return text.join("\n");
    }
    message
        .body_text(0)
        .map(|text| text.into_owned())
        .unwrap_or_default()
}

async fn log_message(
    ctx: &JobCtx,
    connection: &Connection,
    row: LogRow<'_>,
) -> Result<(), SyncError> {
    let candidate = row.candidate;
    let mut tx = ctx.service_tx().await?;
    sqlx::query(
        "insert into public.portal_inbox_messages \
           (organization_id, connection_id, message_id, received_at, from_address, subject, \
            status, failure_code, lead_id, extracted) \
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) \
         on conflict (connection_id, message_id) do nothing",
    )
    .bind(connection.organization_id)
    .bind(connection.id)
    .bind(&candidate.message_id)
    .bind(candidate.received_at)
    .bind(candidate.from.to_lowercase())
    .bind((!candidate.subject.is_empty()).then_some(candidate.subject.as_str()))
    .bind(row.status)
    .bind(row.failure_code)
    .bind(row.lead_id)
    .bind(row.extracted)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

fn missing_code(record: &ParseResult) -> String {
    format!("MISSING_{}", record.missing.join("_AND_").to_uppercase())
}

struct Outcome {
    processed: i64,
    leads_created: i64,
    truncated: bool,
    uid_validity: Option<i64>,
    last_uid: Option<i64>,
}

/// One message through the parser and `ingest_provider_lead`; returns leads created.
async fn ingest_message(
    ctx: &JobCtx,
    connection: &Connection,
    branch_id: Uuid,
    source: &str,
    candidate: &Candidate,
    body: &str,
) -> Result<i64, SyncError> {
    // The subject is offered as its own line so a "Subject" keyword works. A digest
    // yields one record per customer, and each becomes its own lead.
    let records = parse_portal_email_leads(
        &format!("Subject: {}\n{body}", candidate.subject),
        &connection.parse_rules,
    );
    let usable: Vec<(usize, &ParseResult)> = records
        .iter()
        .enumerate()
        .filter(|(_, record)| record.ok)
        .collect();
    if usable.is_empty() {
        let first = records.first();
        log_message(
            ctx,
            connection,
            LogRow {
                candidate,
                status: "PARSE_FAILED",
                failure_code: Some(first.map_or_else(|| "MISSING_".into(), missing_code)),
                lead_id: None,
                extracted: first.map(|record| Value::Object(record.fields.clone())),
            },
        )
        .await?;
        return Ok(0);
    }
    let received_at = candidate.received_at.map(iso);
    let mut created = 0;
    let mut results: Vec<Value> = Vec::new();
    let mut failure_code: Option<String> = None;
    let mut transient = false;
    for (position, record) in &usable {
        let mut detail = vec![format!("{source} email")];
        if !candidate.subject.is_empty() {
            detail.push(js_slice(&candidate.subject, 150));
        }
        if let Some(location) = record.field("location").filter(|text| !text.is_empty()) {
            detail.push(format!("Location: {location}"));
        }
        // The first record keeps the plain message key, so emails ingested before
        // digests were split still deduplicate against it.
        let suffix = if *position == 0 {
            String::new()
        } else {
            format!("#{}", position + 1)
        };
        let external_id = format!("email:{}{suffix}", candidate.message_id);
        let args = json!({
            "target_organization_id": connection.organization_id,
            "target_connection_id": connection.id,
            "target_branch_id": branch_id,
            "target_team_id": connection.default_team_id,
            "target_external_lead_id": js_slice(&external_id, 255),
            "target_source": source,
            "target_source_detail": js_slice(&detail.join(" · "), 500),
            "target_campaign": record
                .field("campaign")
                .map_or_else(|| format!("{source} email"), str::to_owned),
            "target_customer_name": record.field("customer_name"),
            "target_phone": record.field("phone"),
            "target_normalized_phone": record.field("phone"),
            "target_email": record.field("email"),
            "target_interested_model": record.field("interested_model"),
            "target_raw_payload": {
                "channel": "EMAIL_INBOX",
                "message_id": candidate.message_id,
                "record": position + 1,
                "received_at": received_at,
                "from_domain": sender_domain_of(&candidate.from),
                "extracted": record.fields,
            },
            "target_request_id": Uuid::new_v4(),
        });
        match ctx.rpc("ingest_provider_lead", args).await {
            Ok(result) => {
                if !result.get("duplicate").is_some_and(truthy) {
                    created += 1;
                }
                results.push(result);
            }
            Err(error) => {
                let code = safe_ingest_code(&error);
                transient |= code == "INGEST_FAILED";
                failure_code.get_or_insert(code);
            }
        }
    }
    // Fix over the TS: a failure with no stable code (a dropped connection, a
    // timeout) used to be logged FAILED, so the email was never read again and the
    // lead was lost. The run is retried instead; the log and the external lead ID keep
    // the retry from creating anything twice, including
    // the digest records that did go through.
    if transient {
        return Err(SyncError::failed(
            "ingest_provider_lead failed without a code",
        ));
    }
    let status = if results.is_empty() {
        "FAILED"
    } else if results
        .iter()
        .all(|result| result.get("duplicate").is_some_and(truthy))
    {
        "DUPLICATE"
    } else {
        "INGESTED"
    };
    let extracted = if usable.len() == 1 {
        Value::Object(usable[0].1.fields.clone())
    } else {
        json!({ "leads": usable.iter().map(|(_, record)| &record.fields).collect::<Vec<_>>() })
    };
    log_message(
        ctx,
        connection,
        LogRow {
            candidate,
            status,
            failure_code,
            lead_id: results
                .first()
                .and_then(|result| result.get("lead_id"))
                .and_then(Value::as_str)
                .and_then(|id| Uuid::parse_str(id).ok()),
            extracted: Some(extracted),
        },
    )
    .await?;
    Ok(created)
}

async fn fetch_all(
    session: &mut ImapSession,
    set: &str,
    query: &str,
) -> Result<Vec<async_imap::types::Fetch>, SyncError> {
    timed(
        SOCKET_TIMEOUT,
        async {
            session
                .uid_fetch(set, query)
                .await?
                .try_collect::<Vec<_>>()
                .await
        },
        imap_error,
    )
    .await
}

async fn read_mailbox(
    ctx: &JobCtx,
    session: &mut ImapSession,
    connection: &Connection,
    branch_id: Uuid,
    state: &SyncState,
    mode: Mode,
) -> Result<Outcome, SyncError> {
    let source = portal_lead_source(&connection.provider_key).unwrap_or("Other");
    let mailbox = timed(SOCKET_TIMEOUT, session.examine("INBOX"), imap_error).await?;
    // The test run reads the mailbox like a poll, and ingest_provider_lead accepts only
    // a CONNECTED connection. Marking it connected once the mailbox opens, not after
    // the run, keeps the first emails from failing.
    if mode == Mode::Test {
        let mut tx = ctx.service_tx().await?;
        sqlx::query(
            "update public.connected_accounts set status = 'CONNECTED' \
              where id = $1 and organization_id = $2",
        )
        .bind(connection.id)
        .bind(connection.organization_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
    }
    let uid_validity = mailbox.uid_validity;
    let cursor_valid = uid_validity.is_some()
        && state.uid_validity == uid_validity.map(i64::from)
        && state.last_uid.is_some();
    let mut last_uid = if cursor_valid { state.last_uid } else { None };
    // IMAP SINCE has day granularity, so the window starts a day early and the UID
    // cursor / message-id log drop what was already handled.
    let since = state
        .last_success_at
        .unwrap_or_else(|| Utc::now() - FIRST_RUN_LOOKBACK)
        - chrono::Duration::hours(24);
    let query = search_query(
        since,
        &connection.sender_domains,
        last_uid.map(|uid| uid + 1),
    );
    let found = timed(SOCKET_TIMEOUT, session.uid_search(&query), imap_error).await?;
    let mut uids: Vec<u32> = found
        .into_iter()
        .filter(|uid| last_uid.is_none_or(|last| i64::from(*uid) > last))
        .collect();
    uids.sort_unstable();
    let truncated = uids.len() > MAX_MESSAGES_PER_RUN;
    uids.truncate(MAX_MESSAGES_PER_RUN);

    let mut candidates: Vec<Candidate> = Vec::new();
    if !uids.is_empty() {
        let set = uids
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join(",");
        let headers = fetch_all(session, &set, "(UID ENVELOPE INTERNALDATE RFC822.SIZE)").await?;
        candidates = headers
            .iter()
            .filter_map(|fetch| candidate(fetch, uid_validity))
            .collect();
        candidates.sort_by_key(|candidate| candidate.uid);
    }

    let seen: std::collections::HashSet<String> = if candidates.is_empty() {
        std::collections::HashSet::new()
    } else {
        let ids: Vec<&str> = candidates
            .iter()
            .map(|candidate| candidate.message_id.as_str())
            .collect();
        let mut tx = ctx.service_tx().await?;
        let rows: Vec<String> = sqlx::query_scalar(
            "select message_id from public.portal_inbox_messages \
              where connection_id = $1 and message_id = any($2)",
        )
        .bind(connection.id)
        .bind(&ids)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        rows.into_iter().collect()
    };

    let mut processed = 0;
    let mut leads_created = 0;
    for candidate in &candidates {
        last_uid = Some(last_uid.unwrap_or(0).max(i64::from(candidate.uid)));
        // IMAP FROM is a substring match; only the exact domain (or a subdomain) is a
        // portal email.
        if seen.contains(&candidate.message_id)
            || !sender_matches(&candidate.from, &connection.sender_domains)
        {
            continue;
        }
        processed += 1;
        let failed = |code: &str| LogRow {
            candidate,
            status: "FAILED",
            failure_code: Some(code.to_owned()),
            lead_id: None,
            extracted: None,
        };
        if candidate.size > MAX_MESSAGE_BYTES {
            log_message(ctx, connection, failed("MESSAGE_TOO_LARGE")).await?;
            continue;
        }
        let fetched = fetch_all(session, &candidate.uid.to_string(), "BODY.PEEK[]").await?;
        let Some(raw) = fetched.iter().find_map(|fetch| fetch.body()) else {
            log_message(ctx, connection, failed("MESSAGE_UNAVAILABLE")).await?;
            continue;
        };
        let body = message_text(raw);
        leads_created +=
            ingest_message(ctx, connection, branch_id, source, candidate, &body).await?;
    }
    Ok(Outcome {
        processed,
        leads_created,
        truncated,
        uid_validity: uid_validity.map(i64::from),
        last_uid,
    })
}

async fn sync(ctx: &JobCtx, deps: &Deps, payload: &Payload) -> Result<Value, SyncError> {
    let Some(connection) = load_connection(ctx, payload).await? else {
        return Ok(json!({ "skipped": "NOT_AN_EMAIL_INBOX_CONNECTION" }));
    };
    if connection.sender_domains.is_empty() || connection.parse_rules.is_empty() {
        return Err(SyncError::stop("PORTAL_INBOX_RULES_MISSING"));
    }
    let credential = load_credential(ctx, deps, &connection).await?;
    let branch_id = resolve_branch(ctx, &connection).await?;
    let state = load_state(ctx, connection.id).await?;

    let mut session = open(&credential).await?;
    let outcome = read_mailbox(
        ctx,
        &mut session,
        &connection,
        branch_id,
        &state,
        payload.mode,
    )
    .await;
    // Logout is best effort, as `logout().catch(() => close())`.
    let _ = tokio::time::timeout(Duration::from_secs(10), session.logout()).await;
    let outcome = outcome?;

    let now = Utc::now();
    let mut tx = ctx.service_tx().await?;
    sqlx::query(
        "update public.portal_inbox_sync_state \
            set uid_validity = $2, last_uid = $3, last_polled_at = $4, last_success_at = $4, \
                last_error_code = null, consecutive_failures = 0, \
                messages_seen = $5, leads_created = $6, \
                next_poll_at = case when $7 then $4 else next_poll_at end, \
                updated_at = $4 \
          where connection_id = $1",
    )
    .bind(connection.id)
    .bind(outcome.uid_validity)
    .bind(outcome.last_uid)
    .bind(now)
    .bind(state.messages_seen + outcome.processed)
    .bind(state.leads_created + outcome.leads_created)
    // A backlog beyond one run's cap is picked up on the next minute pass.
    .bind(outcome.truncated)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    // Not checked in the TS either: the run already succeeded.
    if let Err(error) = mark_synced(ctx, &connection, now, payload.mode).await {
        tracing::warn!(connection = %connection.id, ?error, "portal inbox: last_sync_at not saved");
    }
    Ok(json!({
        "processed": outcome.processed,
        "leadsCreated": outcome.leads_created,
        "truncated": outcome.truncated,
    }))
}

async fn mark_synced(
    ctx: &JobCtx,
    connection: &Connection,
    now: DateTime<Utc>,
    mode: Mode,
) -> Result<(), SyncError> {
    let mut tx = ctx.service_tx().await?;
    sqlx::query(
        "update public.connected_accounts \
            set last_sync_at = $3, last_error_code = null, \
                status = case when $4 then 'CONNECTED' else status end, \
                last_tested_at = case when $4 then $3 else last_tested_at end \
          where id = $1 and organization_id = $2",
    )
    .bind(connection.id)
    .bind(connection.organization_id)
    .bind(now)
    .bind(mode == Mode::Test)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// `recordFailure`. The counter is incremented in SQL rather than read and written
/// back, so two runs failing at once both count.
async fn record_failure(
    ctx: &JobCtx,
    payload: &Payload,
    failure: &SyncError,
) -> Result<(), SyncError> {
    let mut tx = ctx.service_tx().await?;
    sqlx::query(
        "update public.portal_inbox_sync_state \
            set last_polled_at = now(), last_error_code = $2, \
                consecutive_failures = consecutive_failures + 1, updated_at = now() \
          where connection_id = $1",
    )
    .bind(payload.connection_id)
    .bind(failure.code)
    .execute(&mut *tx)
    .await?;
    // A wrong password or a removed shared mailbox will not fix itself: stop polling
    // (claims need CONNECTED) until the admin replaces the credential.
    sqlx::query(
        "update public.connected_accounts \
            set last_error_code = $3, \
                status = case when $4 then 'ERROR' else status end, \
                last_tested_at = case when $5 then now() else last_tested_at end \
          where id = $1 and organization_id = $2",
    )
    .bind(payload.connection_id)
    .bind(payload.organization_id)
    .bind(failure.code)
    .bind(failure.stop_polling || payload.mode == Mode::Test)
    .bind(payload.mode == Mode::Test)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// The `portal-inbox-sync` task.
pub async fn run(ctx: &JobCtx, deps: &Deps, job: &ClaimedJob) -> JobResult {
    let payload = Payload::parse(&job.payload)
        .ok_or_else(|| JobError::permanent("PORTAL_INBOX_PAYLOAD_INVALID"))?;
    match sync(ctx, deps, &payload).await {
        Ok(result) => Ok(result),
        Err(failure) => {
            tracing::warn!(
                connection = %payload.connection_id,
                code = failure.code,
                detail = failure.detail.as_deref().unwrap_or(""),
                "portal inbox sync failed"
            );
            if let Err(error) = record_failure(ctx, &payload, &failure).await {
                tracing::warn!(?error, "portal inbox: failure not recorded");
            }
            // Retrying an IMAP login with a known-bad password only risks the
            // provider locking the mailbox.
            if failure.stop_polling {
                Ok(json!({ "failed": failure.code }))
            } else {
                Err(JobError::Retry(failure.code.to_owned()))
            }
        }
    }
}

/// One step of the per-minute pass: start a run for every inbox whose interval is due.
pub async fn due(ctx: &JobCtx) -> StepResult {
    let spec = jobs::spec::find("portal-inbox-sync")
        .ok_or_else(|| "PORTAL_INBOX_SYNC_SPEC_MISSING".to_owned())?;
    let data = ctx
        .rpc("claim_due_portal_inboxes", json!({ "target_limit": 20 }))
        .await
        .map_err(|error| error.to_string())?;
    let rows = data.as_array().cloned().unwrap_or_default();
    let queue = jobs::Queue::new(ctx.db.clone());
    for row in &rows {
        let text = |key: &str| match row.get(key) {
            Some(Value::String(text)) => text.clone(),
            Some(other) => other.to_string(),
            None => String::new(),
        };
        let payload = json!({
            "connectionId": row.get("connection_id"),
            "organizationId": row.get("organization_id"),
            "mode": "poll",
        });
        let key = format!(
            "portal-inbox:{}:{}",
            text("connection_id"),
            text("claimed_at")
        );
        queue
            .enqueue(spec, &payload, Some(&key), None)
            .await
            .map_err(|error| error.to_string())?;
    }
    Ok(json!({ "claimed": rows.len() }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_queries() {
        let since = DateTime::parse_from_rfc3339("2026-11-13T10:00:00Z")
            .map(|at| at.with_timezone(&Utc))
            .unwrap_or_default();
        assert_eq!(
            search_query(since, &["justdial.com".into()], None),
            "SINCE 13-Nov-2026 HEADER FROM \"justdial.com\""
        );
        assert_eq!(
            search_query(since, &["a.com".into(), "b\"\r\n.com".into()], Some(7)),
            "SINCE 13-Nov-2026 OR (HEADER FROM \"a.com\") (HEADER FROM \"b\\\".com\") UID 7:*"
        );
    }

    #[test]
    fn subjects_and_codes() {
        assert_eq!(decode_subject(b"=?UTF-8?B?TmV3IGxlYWQ=?="), "New lead");
        assert_eq!(decode_subject(b"Plain lead"), "Plain lead");
        assert_eq!(
            safe_ingest_code(&JobError::Retry("P0001: LEAD_SOURCE_INACTIVE".into())),
            "LEAD_SOURCE_INACTIVE"
        );
        assert_eq!(
            safe_ingest_code(&JobError::Retry("23505: duplicate key value".into())),
            "INGEST_FAILED"
        );
        assert_eq!(js_slice("ab😀c", 3), "ab");
        assert_eq!(iso(since_epoch()), "1970-01-01T00:00:00.000Z");
    }

    fn since_epoch() -> DateTime<Utc> {
        DateTime::<Utc>::UNIX_EPOCH
    }

    #[test]
    fn text_part_wins_only_without_html() {
        let plain = b"Subject: x\r\nContent-Type: text/plain\r\n\r\nName: Ravi\r\n";
        assert_eq!(message_text(plain).trim(), "Name: Ravi");
        let html = b"Subject: x\r\nContent-Type: text/html\r\n\r\n<p>Name: <b>Ravi</b></p>\r\n";
        let text = message_text(html);
        // Same shape as the TS: inline tags become spaces, collapsed later per line.
        assert_eq!(text, " Name:  Ravi \n\r\n");
    }
}
