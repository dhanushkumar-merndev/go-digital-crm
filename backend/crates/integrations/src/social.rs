//! Publishing one post to LinkedIn, X or YouTube through each provider's official API.
//!
//! - LinkedIn (Posts API, organization page): an image is registered with
//!   `/rest/images?action=initializeUpload`, its bytes PUT to the returned URL, and the post
//!   created with `/rest/posts`; the post URN comes back in `x-restli-id`.
//! - X (API v2): an image goes to `/2/media/upload` (`media_category=tweet_image`, at most
//!   5 MB), then `/2/tweets` with its id.
//! - YouTube (Data API v3): `videos.insert` as a resumable upload. The metadata POST returns
//!   an upload URL and the video is streamed to it from object storage, never held whole in
//!   memory.
//!
//! Media is read from a short-lived signed URL the worker mints. Every failure is a safe
//! code; provider messages are never returned.

use platform::outbound::ObservedSend;
use std::time::Duration;

use futures::TryStreamExt;
use platform::config::optional;
use reqwest::{Client, Response, StatusCode};
use serde_json::{Value, json};

use crate::oauth::linkedin_request;

pub type Code = String;

/// X accepts post images up to 5 MB.
const X_IMAGE_MAX: u64 = 5 * 1024 * 1024;
/// Images are read whole (LinkedIn and X take them in one request).
const IMAGE_MAX: u64 = 20 * 1024 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const VIDEO_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// YouTube category "Autos & Vehicles".
const YOUTUBE_CATEGORY: &str = "2";

#[derive(Debug, Clone)]
pub struct Endpoints {
    pub linkedin_api: String,
    pub x_api: String,
    pub youtube_upload: String,
}

impl Default for Endpoints {
    fn default() -> Self {
        Self {
            linkedin_api: "https://api.linkedin.com".into(),
            x_api: "https://api.x.com".into(),
            youtube_upload: "https://www.googleapis.com/upload".into(),
        }
    }
}

impl Endpoints {
    /// The same overrides as the OAuth client, so tests and stress runs use the fakes.
    pub fn from_env() -> Self {
        let defaults = Self::default();
        let read = |name: &str, fallback: String| {
            optional(name)
                .map(|value| value.trim().trim_end_matches('/').to_owned())
                .unwrap_or(fallback)
        };
        Self {
            linkedin_api: read("LINKEDIN_API_BASE_URL", defaults.linkedin_api),
            x_api: read("X_API_BASE_URL", defaults.x_api),
            youtube_upload: read("YOUTUBE_UPLOAD_BASE_URL", defaults.youtube_upload),
        }
    }
}

/// A file in object storage: a signed GET URL plus what `object_files` says about it.
#[derive(Debug, Clone)]
pub struct Media {
    pub url: String,
    pub mime: String,
    pub size: Option<u64>,
}

/// 401/403 need a reconnect, 429 waits, 5xx is the provider's fault, the rest is refused.
fn failure(status: StatusCode) -> Code {
    match status.as_u16() {
        401 | 403 => "SOCIAL_RECONNECT_REQUIRED",
        429 => "SOCIAL_PROVIDER_RATE_LIMITED",
        500..=599 => "SOCIAL_PROVIDER_UNAVAILABLE",
        _ => "SOCIAL_PROVIDER_REJECTED",
    }
    .into()
}

async fn send(request: reqwest::RequestBuilder, timeout: Duration) -> Result<Response, Code> {
    let response = request
        .timeout(timeout)
        .send_observed("meta-social")
        .await
        .map_err(|_| "SOCIAL_PROVIDER_UNAVAILABLE".to_owned())?;
    if response.status().is_success() {
        Ok(response)
    } else {
        Err(failure(response.status()))
    }
}

async fn fetch_media(http: &Client, media: &Media) -> Result<Response, Code> {
    let response = http
        .get(&media.url)
        .timeout(VIDEO_TIMEOUT)
        .send_observed("meta-social")
        .await
        .map_err(|_| "SOCIAL_MEDIA_NOT_FOUND".to_owned())?;
    if response.status().is_success() {
        Ok(response)
    } else {
        Err("SOCIAL_MEDIA_NOT_FOUND".into())
    }
}

async fn image_bytes(http: &Client, media: &Media, max: u64) -> Result<Vec<u8>, Code> {
    if !media.mime.starts_with("image/") {
        return Err("SOCIAL_IMAGE_REQUIRED".into());
    }
    if media.size.is_some_and(|size| size > max) {
        return Err("SOCIAL_MEDIA_TOO_LARGE".into());
    }
    let bytes = fetch_media(http, media)
        .await?
        .bytes()
        .await
        .map_err(|_| "SOCIAL_MEDIA_NOT_FOUND".to_owned())?;
    if bytes.len() as u64 > max {
        return Err("SOCIAL_MEDIA_TOO_LARGE".into());
    }
    Ok(bytes.to_vec())
}

/// Posts to a LinkedIn organization page; returns the post URN.
pub async fn linkedin_post(
    http: &Client,
    endpoints: &Endpoints,
    api_version: &str,
    access_token: &str,
    author_urn: &str,
    text: &str,
    media: Option<&Media>,
) -> Result<String, Code> {
    let api = &endpoints.linkedin_api;
    let mut body = json!({
        "author": author_urn,
        "commentary": text,
        "visibility": "PUBLIC",
        "distribution": {
            "feedDistribution": "MAIN_FEED",
            "targetEntities": [],
            "thirdPartyDistributionChannels": [],
        },
        "lifecycleState": "PUBLISHED",
        "isReshareDisabledByAuthor": false,
    });
    if let Some(media) = media {
        let bytes = image_bytes(http, media, IMAGE_MAX).await?;
        let init: Value = send(
            linkedin_request(
                http.post(format!("{api}/rest/images?action=initializeUpload")),
                access_token,
                api_version,
            )
            .json(&json!({ "initializeUploadRequest": { "owner": author_urn } })),
            REQUEST_TIMEOUT,
        )
        .await?
        .json()
        .await
        .map_err(|_| "SOCIAL_PROVIDER_REJECTED".to_owned())?;
        let upload_url = init.pointer("/value/uploadUrl").and_then(Value::as_str);
        let image = init.pointer("/value/image").and_then(Value::as_str);
        let (Some(upload_url), Some(image)) = (upload_url, image) else {
            return Err("SOCIAL_PROVIDER_REJECTED".into());
        };
        send(
            http.put(upload_url)
                .bearer_auth(access_token)
                .header("content-type", &media.mime)
                .body(bytes),
            REQUEST_TIMEOUT,
        )
        .await?;
        body["content"] = json!({ "media": { "id": image } });
    }
    let response = send(
        linkedin_request(
            http.post(format!("{api}/rest/posts")),
            access_token,
            api_version,
        )
        .json(&body),
        REQUEST_TIMEOUT,
    )
    .await?;
    response
        .headers()
        .get("x-restli-id")
        .and_then(|value| value.to_str().ok())
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| "SOCIAL_PROVIDER_REJECTED".into())
}

/// Posts to X as the connected account; returns the post id.
pub async fn x_post(
    http: &Client,
    endpoints: &Endpoints,
    access_token: &str,
    text: &str,
    media: Option<&Media>,
) -> Result<String, Code> {
    let api = &endpoints.x_api;
    let mut body = json!({ "text": text });
    if let Some(media) = media {
        let bytes = image_bytes(http, media, X_IMAGE_MAX).await?;
        let part = reqwest::multipart::Part::bytes(bytes)
            .file_name("image")
            .mime_str(&media.mime)
            .map_err(|_| "SOCIAL_IMAGE_REQUIRED".to_owned())?;
        let form = reqwest::multipart::Form::new()
            .text("media_category", "tweet_image")
            .text("media_type", media.mime.clone())
            .part("media", part);
        let uploaded: Value = send(
            http.post(format!("{api}/2/media/upload"))
                .bearer_auth(access_token)
                .multipart(form),
            REQUEST_TIMEOUT,
        )
        .await?
        .json()
        .await
        .map_err(|_| "SOCIAL_PROVIDER_REJECTED".to_owned())?;
        let id = uploaded
            .pointer("/data/id")
            .and_then(Value::as_str)
            .ok_or_else(|| "SOCIAL_PROVIDER_REJECTED".to_owned())?;
        body["media"] = json!({ "media_ids": [id] });
    }
    let created: Value = send(
        http.post(format!("{api}/2/tweets"))
            .bearer_auth(access_token)
            .json(&body),
        REQUEST_TIMEOUT,
    )
    .await?
    .json()
    .await
    .map_err(|_| "SOCIAL_PROVIDER_REJECTED".to_owned())?;
    created
        .pointer("/data/id")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| "SOCIAL_PROVIDER_REJECTED".into())
}

/// YouTube refuses `<` and `>` in titles and descriptions.
fn youtube_text(value: &str, max_chars: usize) -> String {
    value
        .chars()
        .filter(|c| *c != '<' && *c != '>')
        .take(max_chars)
        .collect::<String>()
        .trim()
        .to_owned()
}

/// Title (first line, at most 100 characters) and description (the whole post).
pub fn youtube_title_and_description(content: &str) -> (String, String) {
    let first = content
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("Video");
    let title = youtube_text(first, 100);
    (
        if title.is_empty() {
            "Video".into()
        } else {
            title
        },
        youtube_text(content, 5000),
    )
}

/// Uploads a public video to the connected channel; returns the video id.
pub async fn youtube_upload(
    http: &Client,
    endpoints: &Endpoints,
    access_token: &str,
    content: &str,
    media: &Media,
) -> Result<String, Code> {
    if !media.mime.starts_with("video/") {
        return Err("SOCIAL_VIDEO_REQUIRED".into());
    }
    let (title, description) = youtube_title_and_description(content);
    let mut start = http
        .post(format!(
            "{}/youtube/v3/videos?uploadType=resumable&part=snippet,status",
            endpoints.youtube_upload
        ))
        .bearer_auth(access_token)
        .header("X-Upload-Content-Type", &media.mime)
        .json(&json!({
            "snippet": {
                "title": title,
                "description": description,
                "categoryId": YOUTUBE_CATEGORY,
            },
            "status": { "privacyStatus": "public", "selfDeclaredMadeForKids": false },
        }));
    if let Some(size) = media.size {
        start = start.header("X-Upload-Content-Length", size);
    }
    let session = send(start, REQUEST_TIMEOUT).await?;
    let upload_url = session
        .headers()
        .get("location")
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| "SOCIAL_PROVIDER_REJECTED".to_owned())?
        .to_owned();
    let source = fetch_media(http, media).await?;
    let length = media.size.or(source.content_length());
    let stream = source.bytes_stream().map_err(std::io::Error::other);
    let mut put = http
        .put(upload_url)
        .bearer_auth(access_token)
        .header("content-type", &media.mime)
        .body(reqwest::Body::wrap_stream(stream));
    if let Some(length) = length {
        put = put.header("content-length", length);
    }
    let video: Value = send(put, VIDEO_TIMEOUT)
        .await?
        .json()
        .await
        .map_err(|_| "SOCIAL_PROVIDER_REJECTED".to_owned())?;
    video
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| "SOCIAL_PROVIDER_REJECTED".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::Router;
    use axum::body::Bytes;
    use axum::extract::State;
    use axum::http::{HeaderMap, StatusCode as Http};
    use axum::response::IntoResponse;
    use axum::routing::{get, post, put};
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Default)]
    struct Seen(Arc<Mutex<Vec<String>>>);

    impl Seen {
        fn push(&self, value: String) {
            self.0.lock().expect("lock").push(value);
        }
        fn all(&self) -> Vec<String> {
            self.0.lock().expect("lock").clone()
        }
    }

    /// One fake for all three providers and the media bucket. Bearer "expired" gets 401,
    /// bearer "busy" gets 429.
    async fn fake() -> (String, Seen) {
        fn gate(headers: &HeaderMap) -> Option<Http> {
            match headers.get("authorization").and_then(|v| v.to_str().ok()) {
                Some("Bearer expired") => Some(Http::UNAUTHORIZED),
                Some("Bearer busy") => Some(Http::TOO_MANY_REQUESTS),
                Some(_) => None,
                None => Some(Http::UNAUTHORIZED),
            }
        }
        let seen = Seen::default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let base = format!("http://{}", listener.local_addr().expect("addr"));
        let upload_base = base.clone();
        let yt_base = base.clone();
        let app = Router::new()
            .route(
                "/media/image.png",
                get(|| async { vec![0x89u8, b'P', b'N', b'G'] }),
            )
            .route("/media/video.mp4", get(|| async { vec![7u8; 4096] }))
            .route(
                "/rest/images",
                post(
                    move |State(seen): State<Seen>, headers: HeaderMap, body: String| {
                        let upload_base = upload_base.clone();
                        async move {
                            if let Some(code) = gate(&headers) {
                                return code.into_response();
                            }
                            seen.push(format!(
                                "init version={:?} {body}",
                                headers.get("linkedin-version")
                            ));
                            axum::Json(json!({ "value": {
                                "uploadUrl": format!("{upload_base}/upload/li"),
                                "image": "urn:li:image:C1",
                            }}))
                            .into_response()
                        }
                    },
                ),
            )
            .route(
                "/upload/li",
                put(|State(seen): State<Seen>, body: Bytes| async move {
                    seen.push(format!("li-bytes {}", body.len()));
                    Http::CREATED
                }),
            )
            .route(
                "/rest/posts",
                post(
                    |State(seen): State<Seen>, headers: HeaderMap, body: String| async move {
                        if let Some(code) = gate(&headers) {
                            return code.into_response();
                        }
                        seen.push(format!("post {body}"));
                        (Http::CREATED, [("x-restli-id", "urn:li:share:99")]).into_response()
                    },
                ),
            )
            .route(
                "/2/media/upload",
                post(
                    |State(seen): State<Seen>, headers: HeaderMap, body: Bytes| async move {
                        if let Some(code) = gate(&headers) {
                            return code.into_response();
                        }
                        let text = String::from_utf8_lossy(&body);
                        seen.push(format!(
                            "x-media tweet_image={}",
                            text.contains("tweet_image")
                        ));
                        axum::Json(json!({ "data": { "id": "M1" } })).into_response()
                    },
                ),
            )
            .route(
                "/2/tweets",
                post(
                    |State(seen): State<Seen>, headers: HeaderMap, body: String| async move {
                        if let Some(code) = gate(&headers) {
                            return code.into_response();
                        }
                        if body.contains("reject me") {
                            return (Http::BAD_REQUEST, "duplicate").into_response();
                        }
                        seen.push(format!("tweet {body}"));
                        (
                            Http::CREATED,
                            axum::Json(json!({ "data": { "id": "T1", "text": "x" } })),
                        )
                            .into_response()
                    },
                ),
            )
            .route(
                "/youtube/v3/videos",
                post(
                    move |State(seen): State<Seen>, headers: HeaderMap, body: String| {
                        let base = yt_base.clone();
                        async move {
                            if let Some(code) = gate(&headers) {
                                return code.into_response();
                            }
                            seen.push(format!(
                                "yt-start type={:?} {body}",
                                headers.get("x-upload-content-type")
                            ));
                            (Http::OK, [("location", format!("{base}/yt-session"))]).into_response()
                        }
                    },
                ),
            )
            .route(
                "/yt-session",
                put(|State(seen): State<Seen>, body: Bytes| async move {
                    seen.push(format!("yt-bytes {}", body.len()));
                    axum::Json(json!({ "id": "VID1" }))
                }),
            )
            .with_state(seen.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.ok() });
        (base, seen)
    }

    fn endpoints(base: &str) -> Endpoints {
        Endpoints {
            linkedin_api: base.into(),
            x_api: base.into(),
            youtube_upload: base.into(),
        }
    }

    fn image(base: &str) -> Media {
        Media {
            url: format!("{base}/media/image.png"),
            mime: "image/png".into(),
            size: Some(4),
        }
    }

    #[tokio::test]
    async fn linkedin_posts_an_image_to_the_page() {
        let (base, seen) = fake().await;
        let http = Client::new();
        let id = linkedin_post(
            &http,
            &endpoints(&base),
            "202611",
            "token",
            "urn:li:organization:5",
            "New Nexon in stock",
            Some(&image(&base)),
        )
        .await
        .expect("posted");
        assert_eq!(id, "urn:li:share:99");
        let log = seen.all();
        assert!(
            log[0].starts_with("init version=Some(\"202611\")"),
            "{log:?}"
        );
        assert!(log[0].contains("urn:li:organization:5"));
        assert_eq!(log[1], "li-bytes 4");
        assert!(log[2].contains("\"urn:li:image:C1\"") && log[2].contains("MAIN_FEED"));
        let expired = linkedin_post(
            &http,
            &endpoints(&base),
            "202611",
            "expired",
            "urn:li:organization:5",
            "x",
            None,
        )
        .await;
        assert_eq!(expired.unwrap_err(), "SOCIAL_RECONNECT_REQUIRED");
    }

    #[tokio::test]
    async fn x_uploads_then_posts_and_maps_failures() {
        let (base, seen) = fake().await;
        let http = Client::new();
        let id = x_post(
            &http,
            &endpoints(&base),
            "token",
            "Test drive today",
            Some(&image(&base)),
        )
        .await
        .expect("posted");
        assert_eq!(id, "T1");
        let log = seen.all();
        assert_eq!(log[0], "x-media tweet_image=true");
        assert!(log[1].contains("\"media_ids\":[\"M1\"]"), "{log:?}");
        let busy = x_post(&http, &endpoints(&base), "busy", "hello", None).await;
        assert_eq!(busy.unwrap_err(), "SOCIAL_PROVIDER_RATE_LIMITED");
        let rejected = x_post(&http, &endpoints(&base), "token", "reject me", None).await;
        assert_eq!(rejected.unwrap_err(), "SOCIAL_PROVIDER_REJECTED");
        let big = Media {
            size: Some(6 * 1024 * 1024),
            ..image(&base)
        };
        let too_big = x_post(&http, &endpoints(&base), "token", "hi", Some(&big)).await;
        assert_eq!(too_big.unwrap_err(), "SOCIAL_MEDIA_TOO_LARGE");
    }

    #[tokio::test]
    async fn youtube_streams_a_resumable_upload() {
        let (base, seen) = fake().await;
        let http = Client::new();
        let video = Media {
            url: format!("{base}/media/video.mp4"),
            mime: "video/mp4".into(),
            size: Some(4096),
        };
        let id = youtube_upload(
            &http,
            &endpoints(&base),
            "token",
            "Nexon EV walkaround <4K>\nVisit our showroom.",
            &video,
        )
        .await
        .expect("uploaded");
        assert_eq!(id, "VID1");
        let log = seen.all();
        assert!(log[0].contains("type=Some(\"video/mp4\")"), "{log:?}");
        assert!(log[0].contains("\"title\":\"Nexon EV walkaround 4K\""));
        assert!(log[0].contains("\"categoryId\":\"2\""));
        assert_eq!(log[1], "yt-bytes 4096");
        let not_video = youtube_upload(&http, &endpoints(&base), "token", "x", &image(&base)).await;
        assert_eq!(not_video.unwrap_err(), "SOCIAL_VIDEO_REQUIRED");
    }

    #[test]
    fn youtube_titles_are_the_first_line() {
        let (title, description) = youtube_title_and_description("\n  Hello <b>\nmore");
        assert_eq!(title, "Hello b");
        assert_eq!(description, "Hello b\nmore");
        assert_eq!(youtube_title_and_description("   ").0, "Video");
    }
}
