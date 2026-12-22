//! Comments & Reviews (owner plan 2026-12-22): brings in YouTube comments and Google reviews
//! every 15 minutes, then works through new comments: the keyword message, positive or
//! negative, a reply by the Manager's rule, and the replies people pressed Send on.
//!
//! The database decides what may be posted: `record_social_comment_ai` answers true only when
//! the rule is automatic and the comment is not negative. A post that failed in a way that may
//! still have gone out is never repeated by itself.
//!
//! `SOCIAL_COMMENTS=off` stops all of it (local stacks hold real connections).

use chrono::{DateTime, Timelike, Utc};
use futures::StreamExt;
use integrations::social_comments::{self as adapter, Model, ReplyBrief};
use jobs::JobCtx;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::deps::{Deps, Failure, stored_code, worker_id};
use crate::tasks::marketing::{MetaCredential, fresh_credential};
use crate::tasks::{StepResult, settle};

/// Pages read for one connection in one pass; a busy channel catches up over a few passes.
const PAGES: usize = 3;

async fn rpc(ctx: &JobCtx, name: &str, args: Value) -> Result<Value, Failure> {
    ctx.rpc(name, args).await.map_err(|error| error.to_string())
}

fn token(credential: &integrations::oauth::Credential) -> Result<&str, Failure> {
    credential
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|token| !token.is_empty())
        .ok_or_else(|| "SOCIAL_RECONNECT_REQUIRED".to_owned())
}

// ------------------------------------------------------------------ reading

#[derive(Deserialize)]
struct Sync {
    connection_id: Uuid,
    organization_id: Uuid,
    provider_key: String,
    since: DateTime<Utc>,
    locations: Vec<Location>,
}

#[derive(Deserialize)]
struct Location {
    account_name: Option<String>,
    location_name: Option<String>,
}

/// Whether the last row of a page (newest first) is still inside the wanted period.
fn wants_more(rows: &[Value], key: &str, since: DateTime<Utc>) -> bool {
    rows.last()
        .and_then(|row| row[key].as_str().or_else(|| row["commented_at"].as_str()))
        .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
        .is_some_and(|at| at >= since)
}

async fn save(ctx: &JobCtx, sync: &Sync, rows: &[Value]) -> Result<i64, Failure> {
    if rows.is_empty() {
        return Ok(0);
    }
    let saved = rpc(
        ctx,
        "ingest_social_comments",
        json!({
            "target_organization_id": sync.organization_id,
            "target_connection_id": sync.connection_id,
            "target_comments": rows,
        }),
    )
    .await?;
    Ok(saved["added"].as_i64().unwrap_or(0))
}

async fn read(ctx: &JobCtx, deps: &Deps, sync: &Sync) -> Result<i64, Failure> {
    use integrations::oauth::Provider;
    let youtube = sync.provider_key == "youtube";
    let provider = if youtube {
        Provider::YouTube
    } else {
        Provider::GoogleBusinessProfile
    };
    let credential = fresh_credential(
        ctx,
        deps,
        provider,
        sync.connection_id,
        sync.organization_id,
    )
    .await?;
    let token = token(&credential)?;
    let mut added = 0;
    if youtube {
        let channel = credential
            .get("external_account_id")
            .and_then(Value::as_str)
            .ok_or_else(|| "SOCIAL_RECONNECT_REQUIRED".to_owned())?;
        let mut page: Option<String> = None;
        for _ in 0..PAGES {
            let (rows, next) =
                adapter::youtube_comments(&ctx.http, &deps.social, token, channel, page.as_deref())
                    .await?;
            added += save(ctx, sync, &rows).await?;
            page = next;
            if page.is_none() || !wants_more(&rows, "commented_at", sync.since) {
                break;
            }
        }
        return Ok(added);
    }
    for location in &sync.locations {
        let (Some(account_name), Some(location_name)) =
            (&location.account_name, &location.location_name)
        else {
            continue;
        };
        let mut page: Option<String> = None;
        for _ in 0..PAGES {
            let (rows, next) = adapter::gbp_reviews(
                &ctx.http,
                &deps.social,
                token,
                account_name,
                location_name,
                page.as_deref(),
            )
            .await?;
            added += save(ctx, sync, &rows).await?;
            page = next;
            if page.is_none() || !wants_more(&rows, "updated_at", sync.since) {
                break;
            }
        }
    }
    Ok(added)
}

async fn read_all(ctx: &JobCtx, deps: &Deps) -> StepResult {
    let due: Vec<Sync> =
        serde_json::from_value(rpc(ctx, "claim_social_comment_syncs", json!({})).await?)
            .map_err(|error| format!("comment syncs: {error}"))?;
    let (mut added, mut failed) = (0, 0);
    for sync in &due {
        let code = match read(ctx, deps, sync).await {
            Ok(count) => {
                added += count;
                Value::Null
            }
            Err(failure) => {
                failed += 1;
                json!(stored_code(&failure, "SOCIAL_COMMENTS_NOT_READ"))
            }
        };
        rpc(
            ctx,
            "finish_social_comment_sync",
            json!({ "target_connection_id": sync.connection_id, "target_error_code": code }),
        )
        .await?;
    }
    Ok(json!({ "connections": due.len(), "added": added, "failed": failed }))
}

// ------------------------------------------------------------------ answering

#[derive(Deserialize)]
struct Dm {
    text: String,
    public_reply: Option<String>,
}

#[derive(Deserialize)]
struct Work {
    id: Uuid,
    organization_id: Uuid,
    connection_id: Uuid,
    platform: String,
    external_id: String,
    is_reply: bool,
    external_post_id: Option<String>,
    post_text: Option<String>,
    permalink: Option<String>,
    author_name: Option<String>,
    body: String,
    rating: Option<i64>,
    stage: String,
    reply_body: Option<String>,
    lease_token: String,
    dealership: Option<String>,
    daily_limit_reached: bool,
    dm: Option<Dm>,
    rules: Value,
}

async fn meta_credential(
    ctx: &JobCtx,
    deps: &Deps,
    item: &Work,
) -> Result<MetaCredential, Failure> {
    deps.credential(
        ctx,
        item.connection_id,
        item.organization_id,
        "SOCIAL_CREDENTIAL_NOT_FOUND",
    )
    .await
}

fn graph(deps: &Deps) -> Result<String, Failure> {
    Ok(deps.graph_url("")?.trim_end_matches('/').to_owned())
}

async fn post_reply(ctx: &JobCtx, deps: &Deps, item: &Work, text: &str) -> Result<String, Failure> {
    use integrations::oauth::Provider;
    match item.platform.as_str() {
        "FACEBOOK" | "INSTAGRAM" => {
            let credential = meta_credential(ctx, deps, item).await?;
            adapter::meta_comment_reply(
                &ctx.http,
                &graph(deps)?,
                &credential.access_token,
                item.platform == "INSTAGRAM",
                &item.external_id,
                text,
            )
            .await
        }
        platform => {
            let youtube = platform == "YOUTUBE";
            let provider = if youtube {
                Provider::YouTube
            } else {
                Provider::GoogleBusinessProfile
            };
            let credential = fresh_credential(
                ctx,
                deps,
                provider,
                item.connection_id,
                item.organization_id,
            )
            .await?;
            let token = token(&credential)?;
            if youtube {
                adapter::youtube_comment_reply(
                    &ctx.http,
                    &deps.social,
                    token,
                    &item.external_id,
                    text,
                )
                .await
            } else {
                adapter::gbp_review_reply(&ctx.http, &deps.social, token, &item.external_id, text)
                    .await
            }
        }
    }
}

/// Posts the reply and records what happened. A rate limit is always safe to try again; an
/// unreachable provider only on Google reviews, where the reply is set, not added.
async fn send(ctx: &JobCtx, deps: &Deps, item: &Work, text: &str) -> Result<bool, Failure> {
    let (id, code, retry) = match post_reply(ctx, deps, item, text).await {
        Ok(id) => (json!(id), Value::Null, false),
        Err(failure) => {
            let code = stored_code(&failure, "SOCIAL_PROVIDER_REJECTED");
            let retry = code == "SOCIAL_PROVIDER_RATE_LIMITED"
                || (code == "SOCIAL_PROVIDER_UNAVAILABLE"
                    && item.platform == "GOOGLE_BUSINESS_PROFILE");
            (Value::Null, json!(code), retry)
        }
    };
    let sent = code.is_null();
    rpc(
        ctx,
        "record_social_comment_reply",
        json!({
            "target_comment_id": item.id, "target_lease_token": item.lease_token,
            "target_external_id": id, "target_error_code": code, "target_retry": retry,
        }),
    )
    .await?;
    Ok(sent)
}

/// The keyword message. `true` when it went out, so the comment needs no AI.
async fn keyword_message(ctx: &JobCtx, deps: &Deps, item: &Work, dm: &Dm) -> Result<bool, Failure> {
    let sent = async {
        let credential = meta_credential(ctx, deps, item).await?;
        let page = credential
            .page_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| "SOCIAL_PAGE_NOT_CONFIGURED".to_owned())?;
        adapter::meta_private_reply(
            &ctx.http,
            &graph(deps)?,
            &credential.access_token,
            page,
            &item.external_id,
            &adapter::dm_text(&dm.text, item.author_name.as_deref()),
        )
        .await
    }
    .await;
    let code = sent
        .as_ref()
        .err()
        .map(|failure| stored_code(failure, "SOCIAL_PROVIDER_REJECTED"));
    let public_reply = dm.public_reply.as_deref().filter(|_| code.is_none());
    rpc(
        ctx,
        "record_social_comment_dm",
        json!({
            "target_comment_id": item.id, "target_lease_token": item.lease_token,
            "target_error_code": code, "target_public_reply": public_reply,
        }),
    )
    .await?;
    if let Some(text) = public_reply {
        send(ctx, deps, item, text).await?;
    }
    Ok(sent.is_ok())
}

/// The dealership's own text model, else the platform's.
async fn reply_model(ctx: &JobCtx, deps: &Deps, organization_id: Uuid) -> Option<Model> {
    let own = async {
        let mut tx = ctx.service_tx().await.ok()?;
        let (id, provider_key, model): (Uuid, String, String) = sqlx::query_as(
            "select id, provider_key, connection_config #>> '{models,text_model}' \
             from public.connected_accounts \
             where organization_id = $1 and provider_key in ('openrouter', 'google_ai') \
               and scope_mode = 'ALL_BRANCHES' and status = 'CONNECTED' and deleted_at is null \
               and connection_config -> 'capabilities' ? 'TEXT_GENERATION' \
               and coalesce(connection_config #>> '{models,text_model}', '') <> '' \
             order by updated_at desc limit 1",
        )
        .bind(organization_id)
        .fetch_optional(&mut *tx)
        .await
        .ok()??;
        tx.commit().await.ok()?;
        let credential: Value = deps
            .credential(ctx, id, organization_id, "AI_CREDENTIAL_NOT_FOUND")
            .await
            .ok()?;
        Some(Model {
            base_url: integrations::ai_provider::base_url(&provider_key),
            api_key: credential["api_key"].as_str()?.to_owned(),
            model,
        })
    };
    own.await.or_else(Model::platform)
}

/// One AI-written reply for one Credit, given back when nothing usable came out.
async fn write(
    ctx: &JobCtx,
    deps: &Deps,
    item: &Work,
    sentiment: &str,
) -> Result<String, &'static str> {
    let model = reply_model(ctx, deps, item.organization_id)
        .await
        .ok_or("AI_NOT_CONFIGURED")?;
    let reservation = ctx
        .rpc(
            "reserve_ai_credits",
            json!({
                "target_organization_id": item.organization_id, "target_amount": 1,
                "target_feature": adapter::CREDIT_FEATURE,
                "target_reference_id": format!("comment:{}:{}", item.id, item.lease_token),
            }),
        )
        .await
        .map_err(|error| {
            let error = error.to_string();
            if error.contains("INSUFFICIENT_CREDITS") {
                "INSUFFICIENT_CREDITS"
            } else if error.contains("AI_FEATURE_DISABLED") {
                "AI_FEATURE_DISABLED"
            } else {
                "AI_FAILED"
            }
        })?;
    let rule = &item.rules[sentiment];
    let reply = adapter::write_reply(
        &ctx.http,
        &model,
        &ReplyBrief {
            platform: &item.platform,
            dealership: item.dealership.as_deref().unwrap_or(""),
            author_name: item.author_name.as_deref(),
            comment: &item.body,
            rating: item.rating,
            post_text: item.post_text.as_deref(),
            sentiment,
            instructions: rule["instructions"].as_str().unwrap_or(""),
            sign_off: rule["sign_off"].as_str(),
        },
    )
    .await
    // Instagram takes shorter comments than the others.
    .filter(|reply| item.platform != "INSTAGRAM" || reply.chars().count() <= 1000);
    let finish = if reply.is_some() {
        "commit_ai_credit_reservation"
    } else {
        "reverse_ai_credit_reservation"
    };
    let _ = ctx
        .rpc(finish, json!({ "target_reservation_id": reservation }))
        .await;
    reply.ok_or("AI_FAILED")
}

async fn read_and_answer(ctx: &JobCtx, deps: &Deps, item: &mut Work) -> Result<(), Failure> {
    // Best effort: an Instagram comment arrives without its post's link and caption.
    if item.platform == "INSTAGRAM"
        && item.permalink.is_none()
        && let Some(media) = &item.external_post_id
        && let Ok(credential) = meta_credential(ctx, deps, item).await
        && let Ok((permalink, caption)) =
            adapter::instagram_post(&ctx.http, &graph(deps)?, &credential.access_token, media).await
    {
        rpc(
            ctx,
            "record_social_comment_post",
            json!({
                "target_comment_id": item.id, "target_permalink": permalink,
                "target_post_text": caption,
            }),
        )
        .await?;
        item.post_text = item.post_text.take().or(caption);
    }
    if let Some(dm) = item.dm.take()
        && keyword_message(ctx, deps, item, &dm).await?
    {
        return Ok(());
    }
    let (sentiment, source) = match adapter::sentiment_from_stars(item.rating) {
        Some(sentiment) => (Some(sentiment), "STARS"),
        // Three stars and no words: nothing more to read.
        None if item.body.trim().is_empty() => (Some("NEUTRAL"), "STARS"),
        None => {
            let read = match Model::platform() {
                Some(model) => adapter::read_sentiment(&ctx.http, &model, &item.body).await,
                None => None,
            };
            (read, "AI")
        }
    };
    let (mut reply, mut error) = (None, None);
    match sentiment {
        None => error = Some("AI_UNAVAILABLE"),
        Some(feeling) if !item.is_reply && item.rules[feeling]["mode"] != "OFF" => {
            if item.daily_limit_reached {
                error = Some("AI_DAILY_LIMIT");
            } else {
                match write(ctx, deps, item, feeling).await {
                    Ok(text) => reply = Some(text),
                    Err(code) => error = Some(code),
                }
            }
        }
        Some(_) => {}
    }
    let send_now = rpc(
        ctx,
        "record_social_comment_ai",
        json!({
            "target_comment_id": item.id, "target_lease_token": item.lease_token,
            "target_sentiment": sentiment, "target_source": source,
            "target_reply": reply, "target_error_code": error,
        }),
    )
    .await?;
    if send_now == json!(true)
        && let Some(reply) = &reply
    {
        send(ctx, deps, item, reply).await?;
    }
    Ok(())
}

async fn answer_all(ctx: &JobCtx, deps: &Deps) -> StepResult {
    let work: Vec<Work> = serde_json::from_value(
        rpc(
            ctx,
            "claim_social_comment_work",
            json!({ "target_worker_id": worker_id("comments"), "target_batch_size": 10 }),
        )
        .await?,
    )
    .map_err(|error| format!("comment work: {error}"))?;
    let total = work.len();
    // Each may wait for the AI, so a few run side by side to stay well inside their lease.
    let failed = futures::stream::iter(work)
        .map(|mut item| async move {
            let outcome = if item.stage == "SEND" {
                let text = item.reply_body.clone().unwrap_or_default();
                send(ctx, deps, &item, &text).await.map(|_| ())
            } else {
                read_and_answer(ctx, deps, &mut item).await
            };
            // Its lease runs out and the claim decides what is safe to do again.
            outcome
                .inspect_err(
                    |error| tracing::warn!(comment = %item.id, %error, "comment step failed"),
                )
                .is_err()
        })
        .buffer_unordered(4)
        .filter(|failed| futures::future::ready(*failed))
        .count()
        .await;
    Ok(json!({ "claimed": total, "failed": failed }))
}

pub async fn dispatch(ctx: &JobCtx, deps: &Deps) -> StepResult {
    if platform::config::optional("SOCIAL_COMMENTS").as_deref() == Some("off") {
        return Ok(json!("off"));
    }
    let read = read_all(ctx, deps).await;
    let answered = answer_all(ctx, deps).await;
    let alerts = if Utc::now().minute() == 12 {
        settle(rpc(ctx, "notify_social_comments_waiting", json!({})).await)
    } else {
        json!("skipped")
    };
    Ok(json!({ "read": settle(read), "answered": settle(answered), "alerts": alerts }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pages_stop_at_the_wanted_period() {
        let since = "2026-12-20T00:00:00Z".parse().unwrap();
        let row = |at: &str| json!({ "commented_at": at });
        assert!(wants_more(
            &[row("2026-12-21T00:00:00Z")],
            "commented_at",
            since
        ));
        assert!(!wants_more(
            &[row("2026-12-19T00:00:00Z")],
            "updated_at",
            since
        ));
        assert!(!wants_more(&[], "commented_at", since));
    }
}
