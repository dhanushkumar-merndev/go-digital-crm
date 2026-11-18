//! `personal-whatsapp-availability`, `-sync`, `-disconnect` and `-link-start`: a
//! Telecaller or Sales Consultant links their own WhatsApp number through the gateway.
//! The database functions decide what is allowed; the gateway holds the socket.

use axum::http::{Method, StatusCode};
use axum::response::Response;
use integrations::personal_whatsapp::{self as gateway, PersonalGateway, personal_error};
use platform::envelope::RequestId;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::kit::{self, fail, ok};
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register("personal-whatsapp-availability", kit::handler(availability));
    registry.register("personal-whatsapp-sync", kit::handler(sync));
    registry.register("personal-whatsapp-disconnect", kit::handler(disconnect));
    registry.register("personal-whatsapp-link-start", kit::handler(link_start));
}

/// Every failure here is an error code, as the TS threw `new Error(code)`.
type Coded<T> = Result<T, String>;

fn code(text: &str) -> String {
    text.to_owned()
}

fn use_post(request: &FnRequest) -> Option<Response> {
    (request.method != Method::POST).then(|| {
        fail(
            "METHOD_NOT_ALLOWED",
            "Use POST.",
            StatusCode::METHOD_NOT_ALLOWED,
            &request.request_id,
        )
    })
}

struct Actor {
    user_id: Uuid,
    organization_id: String,
}

/// `personalWhatsAppActor`: a signed-in Telecaller or Sales Consultant at the CRM.
async fn actor(state: &FnState, request: &FnRequest) -> Coded<Actor> {
    let user = kit::auth_user(state, request)
        .await
        .ok_or_else(|| code("UNAUTHENTICATED"))?;
    let context = kit::access_context(state, request)
        .await
        .filter(|context| kit::text(context, "destination") == Some("CRM"))
        .filter(|context| {
            matches!(
                kit::text(context, "role_key"),
                Some("telecaller" | "sales-consultant")
            )
        })
        .ok_or_else(|| code("PERSONAL_WHATSAPP_ROLE_REQUIRED"))?;
    Ok(Actor {
        user_id: user.id,
        organization_id: kit::text(&context, "organization_id")
            .unwrap_or_default()
            .to_owned(),
    })
}

/// `await request.json()`: a body that is not JSON threw a SyntaxError.
fn body(request: &FnRequest) -> Coded<Value> {
    kit::json_body(&request.body).ok_or_else(|| code(gateway::REQUEST_FAILED))
}

fn client() -> Coded<PersonalGateway> {
    PersonalGateway::from_env().map_err(code)
}

/// `checkPersonalGateway`.
async fn check_gateway() -> Coded<()> {
    match PersonalGateway::from_env() {
        Ok(client) if client.healthy().await => Ok(()),
        _ => Err(code(gateway::UNAVAILABLE)),
    }
}

async fn caller_rpc(state: &FnState, request: &FnRequest, name: &str, args: Value) -> Coded<Value> {
    kit::rpc(state, request, name, args)
        .await
        .map_err(|error| error.message)
}

/// `{ ...data, extra }`: a non-object result spreads to nothing.
fn spread(data: &Value, extra: Value) -> Value {
    let mut object: Map<String, Value> = data.as_object().cloned().unwrap_or_default();
    if let Value::Object(extra) = extra {
        object.extend(extra);
    }
    Value::Object(object)
}

fn conflict(error: &str, message: &str, request_id: &RequestId) -> Response {
    fail(
        personal_error(error),
        message,
        StatusCode::CONFLICT,
        request_id,
    )
}

// ------------------------------------------------------------------ availability

async fn availability(state: FnState, request: FnRequest) -> Response {
    if let Some(response) = use_post(&request) {
        return response;
    }
    let attempt = async {
        actor(&state, &request).await?;
        let (status, health) = tokio::join!(
            caller_rpc(
                &state,
                &request,
                "get_personal_whatsapp_status",
                json!({ "target_conversation_id": null }),
            ),
            check_gateway(),
        );
        health?;
        status
    };
    match attempt.await {
        Ok(status) => ok(
            json!({ "available": true, "status": status }),
            StatusCode::OK,
            &request.request_id,
        ),
        Err(_) => fail(
            gateway::UNAVAILABLE,
            "WhatsApp is unavailable. Try again shortly.",
            StatusCode::SERVICE_UNAVAILABLE,
            &request.request_id,
        ),
    }
}

// ------------------------------------------------------------------ sync

async fn sync(state: FnState, request: FnRequest) -> Response {
    if let Some(response) = use_post(&request) {
        return response;
    }
    let attempt = async {
        actor(&state, &request).await?;
        let input = body(&request)?;
        let conversation_id = input
            .get("conversation_id")
            .and_then(Value::as_str)
            .ok_or_else(|| code("PERSONAL_WHATSAPP_INVALID_MESSAGE"))?;
        let data = caller_rpc(
            &state,
            &request,
            "personal_whatsapp_sync_authorize",
            json!({ "target_conversation_id": conversation_id }),
        )
        .await?;
        client()?
            .call(Method::POST, "/v1/history", &data, gateway::DEFAULT_TIMEOUT)
            .await
    };
    match attempt.await {
        Ok(result) => ok(result, StatusCode::ACCEPTED, &request.request_id),
        Err(error) => conflict(
            &error,
            "Unable to request text history sync.",
            &request.request_id,
        ),
    }
}

// ------------------------------------------------------------------ disconnect

async fn disconnect(state: FnState, request: FnRequest) -> Response {
    if let Some(response) = use_post(&request) {
        return response;
    }
    let attempt = async {
        actor(&state, &request).await?;
        let input = body(&request)?;
        // A zod failure threw a ZodError, which `personalError` did not recognise.
        let connection_id = input
            .get("connection_id")
            .and_then(Value::as_str)
            .filter(|id| crate::check::is_uuid(id))
            .ok_or_else(|| code(gateway::REQUEST_FAILED))?
            .to_owned();
        // Revocation is committed before the network call; a dead gateway cannot
        // preserve access.
        caller_rpc(
            &state,
            &request,
            "personal_whatsapp_disconnect",
            json!({ "target_connection_id": connection_id }),
        )
        .await?;
        // The heartbeat fences the old generation, so a failed call changes nothing.
        if let Ok(client) = client() {
            let _ = client
                .call(
                    Method::DELETE,
                    &format!("/v1/sessions/{connection_id}"),
                    &json!({}),
                    gateway::DEFAULT_TIMEOUT,
                )
                .await;
        }
        Ok::<_, String>(())
    };
    match attempt.await {
        Ok(()) => ok(
            json!({ "disconnected": true }),
            StatusCode::OK,
            &request.request_id,
        ),
        Err(error) => conflict(
            &error,
            "Unable to disconnect personal WhatsApp.",
            &request.request_id,
        ),
    }
}

// ------------------------------------------------------------------ link-start

enum Linked {
    Started(Value),
    Pending(Value),
    Capacity,
}

async fn link_start(state: FnState, request: FnRequest) -> Response {
    if let Some(response) = use_post(&request) {
        return response;
    }
    let attempt = async {
        let actor = actor(&state, &request).await?;
        let input = body(&request)?;
        if input.get("consent_version").and_then(Value::as_str) != Some("pilot-v1") {
            return Err(code("PERSONAL_WHATSAPP_CONSENT_REQUIRED"));
        }
        let configured = |name: &str| std::env::var(name).is_ok_and(|value| !value.is_empty());
        if !configured("PERSONAL_WHATSAPP_GATEWAY_URL")
            || !configured("PERSONAL_WHATSAPP_SIGNING_SECRET")
        {
            return Err(code(gateway::NOT_CONFIGURED));
        }
        check_gateway().await?;
        let data = kit::service_rpc(
            &state,
            "personal_whatsapp_link_authorize",
            json!({ "target_actor": actor.user_id, "target_org": actor.organization_id }),
        )
        .await
        .map_err(|error| error.message)?;
        // Linking or resuming is someone at the CRM right now: online.
        let sent = client()?
            .call(
                Method::POST,
                "/v1/sessions",
                &spread(&data, json!({ "online": true })),
                gateway::DEFAULT_TIMEOUT,
            )
            .await;
        Ok(match sent {
            Ok(_) => Linked::Started(data),
            Err(error) if error == "PERSONAL_WHATSAPP_CAPACITY" => {
                // Every socket belongs to someone online. A new link is cancelled and an
                // existing one waits as BUSY; either way the user tries again later.
                let _ = kit::service_rpc(
                    &state,
                    "personal_whatsapp_capacity_wait",
                    json!({
                        "target_connection_id": data.get("connection_id"),
                        "target_generation": data.get("generation"),
                    }),
                )
                .await;
                Linked::Capacity
            }
            Err(_) => Linked::Pending(data),
        })
    };
    let request_id = &request.request_id;
    match attempt.await {
        Ok(Linked::Started(data)) => ok(
            spread(&data, json!({ "status": "CONNECTING" })),
            StatusCode::ACCEPTED,
            request_id,
        ),
        Ok(Linked::Pending(data)) => ok(
            spread(
                &data,
                json!({ "status": "CONNECTING", "gateway_pending": true }),
            ),
            StatusCode::ACCEPTED,
            request_id,
        ),
        Ok(Linked::Capacity) => fail(
            "PERSONAL_WHATSAPP_CAPACITY",
            "WhatsApp server is busy. Try again in a few minutes.",
            StatusCode::SERVICE_UNAVAILABLE,
            request_id,
        ),
        Err(error) => conflict(&error, "Unable to link personal WhatsApp.", request_id),
    }
}
