//! `provider-event-dispatch` (the per-minute step) and `provider-event-dispatch-now`
//! (started by a webhook with fresh receipt IDs). Port of
//! `trigger/provider-event-dispatch.ts`.
//!
//! Each stored receipt is claimed with a lease, routed to its branch through the saved
//! mappings, and handed to the domain function that owns it. A receipt that can never
//! succeed is failed with a fixed code; anything else is retried with backoff.

use platform::outbound::ObservedSend;
use std::time::Duration;

use futures::future::join_all;
use integrations::lead_forms::{self, CanonicalLead, FieldMappingRule};
use integrations::provider_receipts::{self, InvalidReceipt, retry_delay_seconds};
use jobs::{ClaimedJob, JobCtx, JobError, JobResult};
use platform::config::optional;
use platform::crypto::CryptoError;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::deps::Deps;
use crate::tasks::StepResult;

const PERMANENT_DATABASE_CODES: [&str; 8] = [
    "INVALID_PROVIDER_SOURCE",
    "INVALID_PROVIDER_LEAD_IDENTITY",
    "EXTERNAL_LEAD_ID_REQUIRED",
    "EXTERNAL_LEAD_ID_TOO_LONG",
    "INVALID_WHATSAPP_INBOUND_MESSAGE",
    "INVALID_WHATSAPP_MESSAGE_STATUS",
    "WHATSAPP_PROVIDER_MESSAGE_AMBIGUOUS",
    "WHATSAPP_PROVIDER_MESSAGE_CONFLICT",
];
const META_LEAD_FIELDS: &str =
    "id,created_time,field_data,ad_id,ad_name,campaign_id,campaign_name,form_id,platform";
const MAX_PROVIDER_RESPONSE_BYTES: usize = 512_000;
const MAX_ATTEMPTS: i64 = 8;

/// `ProviderDispatchError` plus the errors the TS let through unclassified, kept
/// apart so `classifiedError` can be applied in one place.
#[derive(Debug)]
enum DispatchError {
    Coded {
        code: String,
        permanent: bool,
        delay: Option<i64>,
    },
    /// A database or RPC error as `CODE: message`.
    Database(String),
}

impl DispatchError {
    fn permanent(code: impl Into<String>) -> Self {
        Self::Coded {
            code: code.into(),
            permanent: true,
            delay: None,
        }
    }

    fn transient(code: impl Into<String>) -> Self {
        Self::Coded {
            code: code.into(),
            permanent: false,
            delay: None,
        }
    }
}

impl From<InvalidReceipt> for DispatchError {
    fn from(error: InvalidReceipt) -> Self {
        Self::permanent(error.0)
    }
}

impl From<JobError> for DispatchError {
    fn from(error: JobError) -> Self {
        match error {
            JobError::Retry(text) | JobError::Permanent(text) => Self::Database(text),
        }
    }
}

impl From<sqlx::Error> for DispatchError {
    fn from(error: sqlx::Error) -> Self {
        JobError::from(error).into()
    }
}

type Dispatched<T> = Result<T, DispatchError>;

/// The SQLSTATE and message of `CODE: message`.
fn split_error(text: &str) -> (&str, &str) {
    text.split_once(": ").unwrap_or(("", text))
}

/// `permanentDatabaseError`: a domain function's message names a payload it refuses.
fn permanent_database_error(text: &str) -> bool {
    let (_, message) = split_error(text);
    PERMANENT_DATABASE_CODES
        .iter()
        .any(|code| message.contains(code))
}

/// `classifiedError`: the stored code, whether it is final, and an optional delay.
fn classify(error: DispatchError) -> (String, bool, Option<i64>) {
    match error {
        DispatchError::Coded {
            code,
            permanent,
            delay,
        } => (code, permanent, delay),
        DispatchError::Database(text) if permanent_database_error(&text) => {
            ("PROVIDER_EVENT_PAYLOAD_REJECTED".into(), true, None)
        }
        DispatchError::Database(_) => ("PROVIDER_EVENT_PROCESSING_RETRY".into(), false, None),
    }
}

fn valid_uuid(value: &str) -> bool {
    Uuid::parse_str(value).is_ok_and(|id| {
        value.len() == 36
            && (1..=8).contains(&id.get_version_num())
            && id.get_variant() == uuid::Variant::RFC4122
    })
}

/// `Number(env ?? fallback)` that must be a safe integer in range.
fn configured(name: &str, fallback: i64, range: std::ops::RangeInclusive<i64>) -> Option<i64> {
    let Some(text) = optional(name) else {
        return Some(fallback);
    };
    let number = integrations::js::finite_number(&text)?;
    (number.fract() == 0.0 && range.contains(&(number as i64))).then_some(number as i64)
}

#[derive(Debug, Clone, Deserialize)]
struct ProviderEvent {
    id: Uuid,
    organization_id: Uuid,
    connected_account_id: Uuid,
    provider_event_id: String,
    event_type: String,
    #[serde(default)]
    payload: Value,
    attempt_count: i64,
}

#[derive(Debug, Clone)]
struct Connection {
    provider_key: String,
    scope_mode: String,
    default_team_id: Option<Uuid>,
}

#[derive(Debug, Clone, Copy)]
struct Mapping {
    branch_id: Uuid,
    team_id: Option<Uuid>,
}

#[derive(Debug, Default, Deserialize)]
struct OAuthCredential {
    #[serde(default)]
    asset_access_tokens: Option<Map<String, Value>>,
    #[serde(default)]
    graph_api_version: Option<String>,
    #[serde(default)]
    page_id: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct WhatsAppCredential {
    #[serde(default)]
    phone_number_id: Option<String>,
}

/// What a dispatched event is completed with.
struct Outcome {
    status: &'static str,
    code: Option<&'static str>,
    patch: Value,
}

impl Outcome {
    fn processed(patch: Value) -> Self {
        Self {
            status: "PROCESSED",
            code: None,
            patch,
        }
    }

    fn unmapped(code: &'static str) -> Self {
        Self {
            status: "UNMAPPED",
            code: Some(code),
            patch: json!({}),
        }
    }
}

struct Dispatcher<'a> {
    ctx: &'a JobCtx,
    deps: &'a Deps,
}

impl Dispatcher<'_> {
    async fn active_connection(&self, event: &ProviderEvent) -> Dispatched<Connection> {
        let mut tx = self.ctx.service_tx().await?;
        let row = sqlx::query(
            "select provider_key, scope_mode::text as scope_mode, default_team_id \
             from public.connected_accounts \
             where id = $1 and organization_id = $2 and status = 'CONNECTED' \
               and deleted_at is null",
        )
        .bind(event.connected_account_id)
        .bind(event.organization_id)
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        let row = row.ok_or_else(|| DispatchError::permanent("CONNECTED_ACCOUNT_NOT_ACTIVE"))?;
        Ok(Connection {
            provider_key: row.try_get("provider_key")?,
            scope_mode: row
                .try_get::<Option<String>, _>("scope_mode")?
                .unwrap_or_default(),
            default_team_id: row.try_get("default_team_id")?,
        })
    }

    async fn connection_for(
        &self,
        event: &ProviderEvent,
        provider_key: &str,
    ) -> Dispatched<Connection> {
        let connection = self.active_connection(event).await?;
        if connection.provider_key != provider_key {
            return Err(DispatchError::permanent(
                "PROVIDER_EVENT_CONNECTION_MISMATCH",
            ));
        }
        Ok(connection)
    }

    async fn credential<T: serde::de::DeserializeOwned>(
        &self,
        event: &ProviderEvent,
    ) -> Dispatched<T> {
        let mut tx = self.ctx.service_tx().await?;
        let payload: Option<Vec<u8>> = sqlx::query_scalar(
            "select encrypted_payload from public.integration_credentials \
             where organization_id = $1 and connected_account_id = $2",
        )
        .bind(event.organization_id)
        .bind(event.connected_account_id)
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        let payload =
            payload.ok_or_else(|| DispatchError::transient("INTEGRATION_CREDENTIAL_MISSING"))?;
        let cipher = self
            .deps
            .cipher
            .as_ref()
            .ok_or_else(|| DispatchError::transient("INTEGRATION_ENCRYPTION_KEY_MISSING"))?;
        cipher.decrypt_json(&payload).map_err(|error| match error {
            CryptoError::UnsupportedVersion => {
                DispatchError::permanent("INTEGRATION_CREDENTIAL_VERSION_UNSUPPORTED")
            }
            _ => DispatchError::transient("INTEGRATION_CREDENTIAL_DECRYPT_FAILED"),
        })
    }

    async fn mapping(
        &self,
        event: &ProviderEvent,
        resource_type: &str,
        resource_id: Option<&str>,
    ) -> Dispatched<Option<Mapping>> {
        let mut tx = self.ctx.service_tx().await?;
        let row = sqlx::query(
            "select branch_id, team_id from public.integration_branch_mappings \
             where organization_id = $1 and connected_account_id = $2 \
               and external_resource_type = $3 \
               and ($4::text is null or external_resource_id = $4) \
               and deleted_at is null \
             limit 1",
        )
        .bind(event.organization_id)
        .bind(event.connected_account_id)
        .bind(resource_type)
        .bind(resource_id)
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        row.map(|row| {
            Ok(Mapping {
                branch_id: row.try_get("branch_id")?,
                team_id: row.try_get("team_id")?,
            })
        })
        .transpose()
    }

    async fn field_mappings(&self, event: &ProviderEvent) -> Dispatched<Vec<FieldMappingRule>> {
        let mut tx = self.ctx.service_tx().await?;
        let rows = sqlx::query(
            "select external_field, canonical_field from public.integration_field_mappings \
             where organization_id = $1 and connected_account_id = $2 limit 100",
        )
        .bind(event.organization_id)
        .bind(event.connected_account_id)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        rows.iter()
            .map(|row| {
                Ok(FieldMappingRule {
                    external_field: row.try_get("external_field")?,
                    canonical_field: row.try_get("canonical_field")?,
                })
            })
            .collect()
    }

    async fn ingest_lead(
        &self,
        event: &ProviderEvent,
        mapping: Mapping,
        connection: &Connection,
        lead: &CanonicalLead,
        external_lead_id: &str,
        raw_payload: Value,
    ) -> Dispatched<Value> {
        let result = self
            .ctx
            .rpc(
                "ingest_provider_lead",
                json!({
                    "target_organization_id": event.organization_id,
                    "target_connection_id": event.connected_account_id,
                    "target_branch_id": mapping.branch_id,
                    "target_team_id": mapping.team_id.or(connection.default_team_id),
                    "target_external_lead_id": external_lead_id,
                    "target_source": lead.source,
                    "target_source_detail": lead.source_detail,
                    "target_campaign": lead.campaign,
                    "target_customer_name": lead.customer_name,
                    "target_phone": lead.phone,
                    "target_normalized_phone": lead.phone,
                    "target_email": lead.email,
                    "target_interested_model": lead.interested_model,
                    "target_raw_payload": raw_payload,
                    "target_request_id": event.id,
                }),
            )
            .await;
        match result {
            Ok(data) => Ok(json!({
                "lead_id": data.get("lead_id").cloned().unwrap_or(Value::Null),
                "duplicate": data.get("duplicate").cloned().unwrap_or(json!(false)),
            })),
            Err(error) => {
                let error = DispatchError::from(error);
                match &error {
                    DispatchError::Database(text) if permanent_database_error(text) => {
                        Err(DispatchError::permanent("PROVIDER_LEAD_REJECTED"))
                    }
                    _ => Err(error),
                }
            }
        }
    }

    async fn meta_lead(&self, event: &ProviderEvent) -> Dispatched<Outcome> {
        let receipt =
            provider_receipts::read_meta_lead_receipt(&event.payload, &event.provider_event_id)?;
        let connection = self.connection_for(event, "meta").await?;
        let Some(mapping) = self
            .mapping(event, "META_PAGE", Some(&receipt.page_id))
            .await?
        else {
            return Ok(Outcome::unmapped("META_PAGE_NOT_MAPPED"));
        };
        let credential: OAuthCredential = self.credential(event).await?;
        let token = credential
            .asset_access_tokens
            .as_ref()
            .and_then(|tokens| tokens.get(&receipt.page_id))
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty())
            .ok_or_else(|| DispatchError::permanent("META_PAGE_RECONNECT_REQUIRED"))?;
        let version = match credential
            .graph_api_version
            .as_deref()
            .map(str::trim)
            .filter(|version| !version.is_empty())
        {
            Some(version) => version.to_owned(),
            None => self
                .deps
                .graph_version()
                .map_err(DispatchError::transient)?
                .to_owned(),
        };
        if !valid_graph_version(&version) {
            return Err(DispatchError::transient("META_GRAPH_API_VERSION_INVALID"));
        }
        let mut url = reqwest::Url::parse(&format!(
            "{}/{version}/",
            self.deps.graph_base_url.trim_end_matches('/')
        ))
        .map_err(|_| DispatchError::transient("META_LEAD_FETCH_RETRY"))?;
        url.path_segments_mut()
            .map_err(|_| DispatchError::transient("META_LEAD_FETCH_RETRY"))?
            .pop_if_empty()
            .push(&receipt.lead_id);
        url.query_pairs_mut()
            .append_pair("fields", META_LEAD_FIELDS);
        let response = self
            .ctx
            .http
            .get(url)
            .bearer_auth(token)
            .timeout(Duration::from_secs(15))
            .send_observed("meta-graph")
            .await
            .map_err(|_| DispatchError::transient("META_LEAD_FETCH_RETRY"))?;
        if !response.status().is_success() {
            return Err(meta_http_failure(&response));
        }
        let provider_payload = read_bounded_json(response, MAX_PROVIDER_RESPONSE_BYTES).await?;
        let rules = self.field_mappings(event).await?;
        let lead = lead_forms::normalize_meta_lead(
            &provider_payload,
            &receipt.lead_id,
            Some("Meta Lead Ads"),
            &rules,
        )
        .map_err(|_| DispatchError::permanent("META_LEAD_MINIMUM_FIELDS_MISSING"))?;
        let patch = self
            .ingest_lead(
                event,
                mapping,
                &connection,
                &lead,
                &receipt.lead_id,
                provider_payload,
            )
            .await?;
        Ok(Outcome::processed(patch))
    }

    async fn google_mapping(
        &self,
        event: &ProviderEvent,
        connection: &Connection,
        form_id: Option<&str>,
        campaign_id: Option<&str>,
    ) -> Dispatched<Option<Mapping>> {
        let ids: Vec<&str> = [form_id, campaign_id]
            .into_iter()
            .flatten()
            .filter(|id| !id.is_empty())
            .collect();
        if !ids.is_empty() {
            let mut tx = self.ctx.service_tx().await?;
            let rows = sqlx::query(
                "select branch_id, team_id, external_resource_type, external_resource_id \
                 from public.integration_branch_mappings \
                 where organization_id = $1 and connected_account_id = $2 \
                   and deleted_at is null \
                   and external_resource_type in ('GOOGLE_ADS_LEAD_FORM', 'GOOGLE_ADS_CAMPAIGN') \
                   and external_resource_id = any($3)",
            )
            .bind(event.organization_id)
            .bind(event.connected_account_id)
            .bind(&ids)
            .fetch_all(&mut *tx)
            .await?;
            tx.commit().await?;
            let pick = |kind: &str, id: Option<&str>| {
                rows.iter().find(|row| {
                    row.try_get::<String, _>("external_resource_type")
                        .ok()
                        .as_deref()
                        == Some(kind)
                        && id.is_some()
                        && row
                            .try_get::<String, _>("external_resource_id")
                            .ok()
                            .as_deref()
                            == id
                })
            };
            if let Some(row) = pick("GOOGLE_ADS_LEAD_FORM", form_id)
                .or_else(|| pick("GOOGLE_ADS_CAMPAIGN", campaign_id))
            {
                return Ok(Some(Mapping {
                    branch_id: row.try_get("branch_id")?,
                    team_id: row.try_get("team_id")?,
                }));
            }
        }
        if connection.scope_mode == "ONE_BRANCH" {
            return self.mapping(event, "CONNECTION_SCOPE", None).await;
        }
        Ok(None)
    }

    async fn google_lead(&self, event: &ProviderEvent) -> Dispatched<Outcome> {
        let (envelope, safe_payload) =
            provider_receipts::read_google_lead_receipt(&event.payload, &event.provider_event_id)?;
        let connection = self.connection_for(event, "google_ads").await?;
        let Some(mapping) = self
            .google_mapping(
                event,
                &connection,
                envelope.form_id.as_deref(),
                envelope.campaign_id.as_deref(),
            )
            .await?
        else {
            return Ok(Outcome::unmapped("GOOGLE_FORM_OR_CAMPAIGN_NOT_MAPPED"));
        };
        let rules = self.field_mappings(event).await?;
        let lead = lead_forms::normalize_google_lead(&envelope, &rules)
            .map_err(|_| DispatchError::permanent("GOOGLE_LEAD_MINIMUM_FIELDS_MISSING"))?;
        let patch = self
            .ingest_lead(
                event,
                mapping,
                &connection,
                &lead,
                &envelope.lead_id,
                Value::Object(safe_payload),
            )
            .await?;
        Ok(Outcome::processed(patch))
    }

    /// The connection and its phone number id (`whatsappContext`).
    async fn whatsapp_number(&self, event: &ProviderEvent) -> Dispatched<String> {
        self.connection_for(event, "whatsapp_cloud").await?;
        let credential: WhatsAppCredential = self.credential(event).await?;
        credential
            .phone_number_id
            .filter(|id| !id.is_empty() && integrations::js::length(id) <= 255)
            .ok_or_else(|| DispatchError::permanent("WHATSAPP_RECONNECT_REQUIRED"))
    }

    async fn whatsapp_inbound(&self, event: &ProviderEvent) -> Dispatched<Outcome> {
        let phone_number_id = self.whatsapp_number(event).await?;
        let message = provider_receipts::read_whatsapp_inbound_receipt(
            &event.payload,
            &phone_number_id,
            &event.provider_event_id,
        )?;
        let Some(mapping) = self
            .mapping(event, "WHATSAPP_PHONE_NUMBER", Some(&phone_number_id))
            .await?
        else {
            return Ok(Outcome::unmapped("WHATSAPP_NUMBER_NOT_MAPPED"));
        };
        let provider_message_id = message
            .event_id
            .strip_prefix("whatsapp-message:")
            .unwrap_or(&message.event_id);
        let result = self
            .ctx
            .rpc(
                "ingest_whatsapp_inbound_message",
                json!({
                    "target_organization_id": event.organization_id,
                    "target_connection_id": event.connected_account_id,
                    "target_branch_id": mapping.branch_id,
                    "target_phone_number_id": phone_number_id,
                    "target_provider_message_id": provider_message_id,
                    "target_sender": message.sender,
                    "target_sender_name": message.sender_name,
                    "target_sent_at": message.sent_at,
                    "target_message_type": message.message_type,
                    "target_body": message.body,
                    "target_provider_payload": message.provider_payload,
                }),
            )
            .await;
        let data = match result {
            Ok(data) => data,
            Err(error) => {
                let error = DispatchError::from(error);
                if let DispatchError::Database(text) = &error {
                    if split_error(text).1.contains("WHATSAPP_NUMBER_NOT_MAPPED") {
                        return Ok(Outcome::unmapped("WHATSAPP_NUMBER_NOT_MAPPED"));
                    }
                    if permanent_database_error(text) {
                        return Err(DispatchError::permanent(
                            "WHATSAPP_INBOUND_MESSAGE_REJECTED",
                        ));
                    }
                }
                return Err(error);
            }
        };
        let field = |key: &str| data.get(key).cloned().unwrap_or(Value::Null);
        Ok(Outcome::processed(json!({
            "conversation_id": field("conversation_id"),
            "message_id": field("message_id"),
            "duplicate": data.get("duplicate").cloned().unwrap_or(json!(false)),
        })))
    }

    /// A Facebook Messenger or Instagram Direct message: the thread and message are saved
    /// through `ingest_meta_inbound_message`. The sender's name is looked up once per
    /// thread with the Page token; Meta may withhold it, and the thread is saved anyway.
    async fn meta_message(&self, event: &ProviderEvent) -> Dispatched<Outcome> {
        let invalid = || DispatchError::permanent("INVALID_META_INBOUND_MESSAGE");
        self.connection_for(event, "meta").await?;
        let text = |value: Option<&Value>| {
            value
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
        };
        let channel = text(event.payload.get("channel")).ok_or_else(invalid)?;
        let (resource_type, thread_prefix, name_fields) = match channel.as_str() {
            "FACEBOOK_MESSENGER" => ("META_PAGE", "fb:", "first_name,last_name"),
            "INSTAGRAM_MESSAGING" => ("INSTAGRAM_ACCOUNT", "ig:", "name,username"),
            _ => return Err(invalid()),
        };
        let account_id = text(event.payload.get("account_id")).ok_or_else(invalid)?;
        let item = event
            .payload
            .get("provider_payload")
            .filter(|item| item.is_object())
            .ok_or_else(invalid)?;
        let sender = text(item.pointer("/sender/id")).ok_or_else(invalid)?;
        let mid = text(item.pointer("/message/mid")).ok_or_else(invalid)?;
        let body = text(item.pointer("/message/text"));
        let attachment = text(item.pointer("/message/attachments/0/type"));
        let message_type = match (&body, &attachment) {
            (Some(_), _) => "text".to_owned(),
            (None, Some(kind)) => kind.chars().take(64).collect(),
            (None, None) => "unsupported".to_owned(),
        };
        let shown_body = body.or_else(|| attachment.map(|kind| format!("[{kind}]")));
        // Meta stamps messages in epoch milliseconds.
        let sent_at = item
            .get("timestamp")
            .and_then(Value::as_i64)
            .and_then(chrono::DateTime::<chrono::Utc>::from_timestamp_millis)
            .filter(|at| *at <= chrono::Utc::now() + chrono::Duration::minutes(10))
            .unwrap_or_else(chrono::Utc::now);
        let Some(mapping) = self
            .mapping(event, resource_type, Some(&account_id))
            .await?
        else {
            return Ok(Outcome::unmapped("META_ACCOUNT_NOT_MAPPED"));
        };
        let sender_name = self
            .meta_sender_name(event, &account_id, &sender, thread_prefix, name_fields)
            .await;
        let result = self
            .ctx
            .rpc(
                "ingest_meta_inbound_message",
                json!({
                    "target_organization_id": event.organization_id,
                    "target_connection_id": event.connected_account_id,
                    "target_branch_id": mapping.branch_id,
                    "target_channel": channel,
                    "target_account_id": account_id,
                    "target_sender_id": sender,
                    "target_sender_name": sender_name,
                    "target_provider_message_id": mid,
                    "target_sent_at": sent_at,
                    "target_message_type": message_type,
                    "target_body": shown_body,
                    "target_provider_payload": item,
                }),
            )
            .await;
        let data = match result {
            Ok(data) => data,
            Err(error) => {
                let error = DispatchError::from(error);
                if let DispatchError::Database(text) = &error {
                    if split_error(text).1.contains("META_ACCOUNT_NOT_MAPPED") {
                        return Ok(Outcome::unmapped("META_ACCOUNT_NOT_MAPPED"));
                    }
                    if permanent_database_error(text) {
                        return Err(DispatchError::permanent("META_INBOUND_MESSAGE_REJECTED"));
                    }
                }
                return Err(error);
            }
        };
        let field = |key: &str| data.get(key).cloned().unwrap_or(Value::Null);
        Ok(Outcome::processed(json!({
            "conversation_id": field("conversation_id"),
            "message_id": field("message_id"),
            "duplicate": data.get("duplicate").cloned().unwrap_or(json!(false)),
        })))
    }

    /// The sender's display name, once per thread. Any failure gives `None`.
    async fn meta_sender_name(
        &self,
        event: &ProviderEvent,
        account_id: &str,
        sender: &str,
        thread_prefix: &str,
        fields: &str,
    ) -> Option<String> {
        let known: Option<String> = async {
            let mut tx = self.ctx.service_tx().await.ok()?;
            let name = sqlx::query_scalar::<_, Option<String>>(
                "select external_contact from public.conversations \
                 where organization_id = $1 and connection_id = $2 and external_thread_id = $3",
            )
            .bind(event.organization_id)
            .bind(event.connected_account_id)
            .bind(format!("{thread_prefix}{sender}"))
            .fetch_optional(&mut *tx)
            .await
            .ok()
            .flatten()
            .flatten();
            let _ = tx.commit().await;
            name
        }
        .await
        .filter(|name| name != "Facebook user" && name != "Instagram user");
        if known.is_some() {
            return None;
        }
        let credential: OAuthCredential = self.credential(event).await.ok()?;
        let tokens = credential.asset_access_tokens.as_ref()?;
        let token = tokens
            .get(account_id)
            .or_else(|| {
                credential
                    .page_id
                    .as_ref()
                    .and_then(|page| tokens.get(page))
            })
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty())?;
        let version = credential
            .graph_api_version
            .as_deref()
            .map(str::trim)
            .filter(|version| valid_graph_version(version))?
            .to_owned();
        let mut url = reqwest::Url::parse(&format!(
            "{}/{version}/",
            self.deps.graph_base_url.trim_end_matches('/')
        ))
        .ok()?;
        url.path_segments_mut().ok()?.pop_if_empty().push(sender);
        url.query_pairs_mut().append_pair("fields", fields);
        let response = self
            .ctx
            .http
            .get(url)
            .bearer_auth(token)
            .timeout(Duration::from_secs(5))
            .send_observed("meta-graph")
            .await
            .ok()?;
        if !response.status().is_success() {
            return None;
        }
        let profile = read_bounded_json(response, 16_000).await.ok()?;
        let part = |key: &str| {
            profile
                .get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
        };
        let name = match (part("name"), part("first_name"), part("last_name")) {
            (Some(name), _, _) => Some(name),
            (None, Some(first), Some(last)) => Some(format!("{first} {last}")),
            (None, Some(first), None) => Some(first),
            _ => part("username").map(|username| format!("@{username}")),
        }?;
        Some(name.chars().take(200).collect())
    }

    /// A Messenger `delivery` / `read` receipt (watermark, plus message ids on delivery) or an
    /// Instagram `read` for one message id: moves the Page's own replies in that thread to
    /// DELIVERED or READ, never backwards.
    async fn meta_status(&self, event: &ProviderEvent) -> Dispatched<Outcome> {
        let invalid = || DispatchError::permanent("INVALID_META_MESSAGE_STATUS");
        self.connection_for(event, "meta").await?;
        let channel = event
            .payload
            .get("channel")
            .and_then(Value::as_str)
            .filter(|channel| matches!(*channel, "FACEBOOK_MESSENGER" | "INSTAGRAM_MESSAGING"))
            .ok_or_else(invalid)?;
        let item = event
            .payload
            .get("provider_payload")
            .filter(|item| item.is_object())
            .ok_or_else(invalid)?;
        let sender = item
            .pointer("/sender/id")
            .and_then(Value::as_str)
            .filter(|id| (3..=40).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit()))
            .ok_or_else(invalid)?;
        let (status, body) = match (item.get("delivery"), item.get("read")) {
            (Some(body), _) => ("DELIVERED", body),
            (None, Some(body)) => ("READ", body),
            (None, None) => return Err(invalid()),
        };
        let mut mids: Vec<String> = body
            .get("mids")
            .and_then(Value::as_array)
            .map(|mids| {
                mids.iter()
                    .filter_map(Value::as_str)
                    .filter(|mid| !mid.is_empty() && mid.len() <= 400)
                    .take(100)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        if let Some(mid) = body
            .get("mid")
            .and_then(Value::as_str)
            .filter(|mid| !mid.is_empty() && mid.len() <= 400)
        {
            mids.push(mid.to_owned());
        }
        // Meta's watermark is epoch milliseconds.
        let watermark = body
            .get("watermark")
            .and_then(Value::as_i64)
            .and_then(chrono::DateTime::<chrono::Utc>::from_timestamp_millis);
        if watermark.is_none() && mids.is_empty() {
            return Err(invalid());
        }
        let data = self
            .ctx
            .rpc(
                "apply_meta_message_status",
                json!({
                    "target_organization_id": event.organization_id,
                    "target_connection_id": event.connected_account_id,
                    "target_channel": channel,
                    "target_sender_id": sender,
                    "target_status": status,
                    "target_provider_message_ids": mids,
                    "target_watermark": watermark,
                }),
            )
            .await
            .map_err(|error| {
                let error = DispatchError::from(error);
                match &error {
                    DispatchError::Database(text) if permanent_database_error(text) => {
                        DispatchError::permanent("META_MESSAGE_STATUS_REJECTED")
                    }
                    _ => error,
                }
            })?;
        Ok(Outcome::processed(json!({
            "status": status,
            "updated": data.get("updated").cloned().unwrap_or(Value::Null),
            "thread_found": data.get("thread_found").cloned().unwrap_or(Value::Null),
        })))
    }

    async fn whatsapp_status(&self, event: &ProviderEvent) -> Dispatched<Outcome> {
        let phone_number_id = self.whatsapp_number(event).await?;
        let status = provider_receipts::read_whatsapp_status_receipt(
            &event.payload,
            &phone_number_id,
            &event.provider_event_id,
        )?;
        let application_message_id = status
            .application_message_id
            .as_deref()
            .filter(|id| valid_uuid(id));
        let data = match self
            .ctx
            .rpc(
                "apply_whatsapp_message_status",
                json!({
                    "target_organization_id": event.organization_id,
                    "target_connection_id": event.connected_account_id,
                    "target_provider_message_id": status.provider_message_id,
                    "target_application_message_id": application_message_id,
                    "target_delivery_status": status.status,
                    "target_occurred_at": status.occurred_at,
                }),
            )
            .await
        {
            Ok(data) => data,
            Err(error) => {
                let error = DispatchError::from(error);
                return Err(match &error {
                    DispatchError::Database(text) if permanent_database_error(text) => {
                        DispatchError::permanent("WHATSAPP_MESSAGE_STATUS_REJECTED")
                    }
                    _ => error,
                });
            }
        };
        if !data.get("matched").is_some_and(super::truthy) {
            return Err(DispatchError::transient(
                "WHATSAPP_OUTBOUND_MESSAGE_NOT_FOUND",
            ));
        }
        Ok(Outcome::processed(json!({
            "message_id": data.get("message_id").cloned().unwrap_or(Value::Null),
            "stale_status_ignored": data.get("updated") == Some(&Value::Bool(false)),
        })))
    }

    async fn dispatch(&self, event: &ProviderEvent) -> Dispatched<Outcome> {
        match event.event_type.as_str() {
            "META_LEADGEN" => self.meta_lead(event).await,
            "GOOGLE_LEAD_FORM" => self.google_lead(event).await,
            "WHATSAPP_INBOUND_MESSAGE" => self.whatsapp_inbound(event).await,
            "WHATSAPP_MESSAGE_STATUS" => self.whatsapp_status(event).await,
            "META_MESSENGER_INBOUND" | "META_INSTAGRAM_INBOUND" => self.meta_message(event).await,
            "META_MESSENGER_STATUS" | "META_INSTAGRAM_STATUS" => self.meta_status(event).await,
            // TeleCMI is not part of the Rust backend (calls run on the built-in voice
            // server). A receipt left over from hosted is closed, not retried forever.
            "TELECMI_CALL_EVENT" => Ok(Outcome::unmapped("TELECMI_NOT_USED")),
            _ => Err(DispatchError::permanent("PROVIDER_EVENT_TYPE_UNSUPPORTED")),
        }
    }

    async fn process(&self, worker_id: &str, event: &ProviderEvent) -> Result<Processed, String> {
        let failure = match self.dispatch(event).await {
            Ok(outcome) => {
                match self
                    .ctx
                    .rpc(
                        "complete_provider_event",
                        json!({
                            "target_event_id": event.id,
                            "target_worker_id": worker_id,
                            "target_status": outcome.status,
                            "target_safe_error_code": outcome.code,
                            "target_payload_patch": outcome.patch,
                        }),
                    )
                    .await
                {
                    Ok(Value::Bool(true)) => return Ok(Processed::Completed),
                    Ok(_) => return Ok(Processed::LeaseLost),
                    // The TS threw inside its try, so this is retried like any error.
                    Err(error) => DispatchError::from(error),
                }
            }
            Err(error) => error,
        };
        let (code, permanent, delay) = classify(failure);
        let delay = delay
            .unwrap_or_else(|| retry_delay_seconds(event.attempt_count, &event.provider_event_id));
        let data = self
            .ctx
            .rpc(
                "retry_provider_event",
                json!({
                    "target_event_id": event.id,
                    "target_worker_id": worker_id,
                    "target_safe_error_code": code,
                    "target_delay_seconds": delay,
                    "target_permanent": permanent,
                }),
            )
            .await
            .map_err(|error| error.to_string())?;
        if data != Value::Bool(true) {
            return Ok(Processed::LeaseLost);
        }
        Ok(if permanent || event.attempt_count >= MAX_ATTEMPTS {
            Processed::Failed
        } else {
            Processed::Retried
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Processed {
    Completed,
    Retried,
    Failed,
    LeaseLost,
}

fn valid_graph_version(version: &str) -> bool {
    let Some(rest) = version.strip_prefix('v') else {
        return false;
    };
    let Some((major, minor)) = rest.split_once('.') else {
        return false;
    };
    [major, minor]
        .iter()
        .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

/// `retryAfterSeconds`: seconds or an HTTP date, clamped to 5 s .. 1 day.
fn retry_after(response: &reqwest::Response) -> Option<i64> {
    let value = response
        .headers()
        .get(reqwest::header::RETRY_AFTER)?
        .to_str()
        .ok()?
        .trim();
    if value.is_empty() {
        return None;
    }
    let seconds = match integrations::js::finite_number(value) {
        Some(number) => number.ceil() as i64,
        None => {
            let at = chrono::DateTime::parse_from_rfc2822(value).ok()?;
            let millis = (at.with_timezone(&chrono::Utc) - chrono::Utc::now()).num_milliseconds();
            (millis as f64 / 1000.0).ceil() as i64
        }
    };
    Some(seconds.clamp(5, 86_400))
}

/// `providerHttpFailure('META', response)`
fn meta_http_failure(response: &reqwest::Response) -> DispatchError {
    let status = response.status().as_u16();
    if [408, 409, 425, 429].contains(&status) || status >= 500 {
        return DispatchError::Coded {
            code: "META_PROVIDER_TEMPORARILY_UNAVAILABLE".into(),
            permanent: false,
            delay: retry_after(response),
        };
    }
    DispatchError::permanent(match status {
        401 | 403 => "META_RECONNECT_REQUIRED",
        404 => "META_RESOURCE_NOT_FOUND",
        _ => "META_PROVIDER_REQUEST_REJECTED",
    })
}

/// `readBoundedJson`: the declared and the streamed size are both capped.
async fn read_bounded_json(
    mut response: reqwest::Response,
    maximum_bytes: usize,
) -> Dispatched<Value> {
    if response
        .content_length()
        .is_some_and(|length| length > maximum_bytes as u64)
    {
        return Err(DispatchError::permanent("PROVIDER_RESPONSE_TOO_LARGE"));
    }
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if body.len() + chunk.len() > maximum_bytes {
                    return Err(DispatchError::permanent("PROVIDER_RESPONSE_TOO_LARGE"));
                }
                body.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(_) => return Err(DispatchError::transient("PROVIDER_RESPONSE_INVALID")),
        }
    }
    serde_json::from_slice(&body).map_err(|_| DispatchError::transient("PROVIDER_RESPONSE_INVALID"))
}

/// `runProviderEventDispatch`: the minute pass claims a batch; a webhook-started run
/// claims exactly the receipts it stored.
pub async fn run(ctx: &JobCtx, deps: &Deps, event_ids: Option<&Value>) -> StepResult {
    let event_ids: Option<Vec<String>> = match event_ids {
        None => None,
        Some(value) => {
            let ids: Option<Vec<String>> = value.as_array().and_then(|ids| {
                ids.iter()
                    .map(|id| id.as_str().filter(|id| valid_uuid(id)).map(str::to_owned))
                    .collect()
            });
            match ids {
                Some(ids) if (1..=100).contains(&ids.len()) => Some(ids),
                _ => return Err("INVALID_PROVIDER_EVENT_IDS".into()),
            }
        }
    };
    let worker_id = format!("crm-worker:{}", Uuid::new_v4());
    let claimed = match &event_ids {
        Some(ids) => {
            ctx.rpc(
                "claim_provider_event_receipts",
                json!({ "target_worker_id": worker_id, "target_event_ids": ids }),
            )
            .await
        }
        None => {
            let batch = configured("PROVIDER_EVENT_BATCH_SIZE", 25, 1..=50)
                .ok_or_else(|| "PROVIDER_EVENT_BATCH_SIZE_INVALID".to_owned())?;
            ctx.rpc(
                "claim_provider_events",
                json!({ "target_worker_id": worker_id, "target_batch_size": batch }),
            )
            .await
        }
    }
    .map_err(|error| error.to_string())?;
    let events: Vec<ProviderEvent> = match claimed {
        Value::Null => Vec::new(),
        value => serde_json::from_value(value).map_err(|error| format!("claim: {error}"))?,
    };
    let concurrency = configured("PROVIDER_EVENT_CONCURRENCY", 5, 1..=10)
        .ok_or_else(|| "PROVIDER_EVENT_CONCURRENCY_INVALID".to_owned())?
        as usize;
    let dispatcher = Dispatcher { ctx, deps };
    let mut outcomes = Vec::with_capacity(events.len());
    for chunk in events.chunks(concurrency) {
        let results = join_all(
            chunk
                .iter()
                .map(|event| dispatcher.process(&worker_id, event)),
        )
        .await;
        for result in results {
            outcomes.push(result?);
        }
    }
    let count = |kind: Processed| outcomes.iter().filter(|outcome| **outcome == kind).count();
    Ok(json!({
        "claimed": events.len(),
        "completed": count(Processed::Completed),
        "retried": count(Processed::Retried),
        "failed": count(Processed::Failed),
        "lease_lost": count(Processed::LeaseLost),
    }))
}

/// `provider-event-dispatch-now`: payload `{ eventIds }`.
pub async fn run_now(ctx: &JobCtx, deps: &Deps, job: &ClaimedJob) -> JobResult {
    let Some(ids) = job.payload.get("eventIds").filter(|ids| ids.is_array()) else {
        return Err(JobError::permanent("INVALID_PROVIDER_EVENT_IDS"));
    };
    run(ctx, deps, Some(ids)).await.map_err(|failure| {
        if failure == "INVALID_PROVIDER_EVENT_IDS" {
            JobError::permanent(failure)
        } else {
            JobError::retry(failure)
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_like_the_ts() {
        assert_eq!(
            classify(DispatchError::Database(
                "P0001: INVALID_PROVIDER_SOURCE for lead".into()
            )),
            ("PROVIDER_EVENT_PAYLOAD_REJECTED".into(), true, None)
        );
        assert_eq!(
            classify(DispatchError::Database("08006: connection reset".into())),
            ("PROVIDER_EVENT_PROCESSING_RETRY".into(), false, None)
        );
        assert_eq!(
            classify(InvalidReceipt("META_LEAD_RECEIPT_INVALID").into()),
            ("META_LEAD_RECEIPT_INVALID".into(), true, None)
        );
    }

    #[test]
    fn checks_versions_and_codes() {
        assert!(valid_graph_version("v21.0"));
        assert!(!valid_graph_version("v21"));
        assert!(!valid_graph_version("21.0"));
        assert!(!valid_graph_version("v21.0a"));
    }
}
