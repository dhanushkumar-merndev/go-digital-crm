//! Publishing one post to LinkedIn, X, YouTube or Google Business Profile through each
//! provider's official API, and reading its engagement numbers back.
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
//! - Google Business Profile (v4 localPosts): a STANDARD post on one location; Google
//!   fetches the photo itself from a 15-minute signed URL (`sourceUrl`).
//!
//! Engagement numbers (`*_metrics`) are read per post: LinkedIn `/rest/socialMetadata`,
//! X `/2/tweets/{id}` public metrics, YouTube `videos.list` statistics and Business Profile
//! `localPosts:reportInsights`. A count the provider does not give stays `None`.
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
    /// YouTube Data API (videos.list for statistics).
    pub youtube_api: String,
    /// Google Business Profile v4 (`accounts.locations.localPosts`).
    pub gbp_api: String,
}

impl Default for Endpoints {
    fn default() -> Self {
        Self {
            linkedin_api: "https://api.linkedin.com".into(),
            x_api: "https://api.x.com".into(),
            youtube_upload: "https://www.googleapis.com/upload".into(),
            youtube_api: "https://www.googleapis.com".into(),
            gbp_api: "https://mybusiness.googleapis.com".into(),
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
            youtube_api: read("YOUTUBE_API_BASE_URL", defaults.youtube_api),
            gbp_api: read("GBP_API_BASE_URL", defaults.gbp_api),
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

/// Google Business Profile post summaries are limited to 1,500 characters.
pub const GBP_SUMMARY_MAX: usize = 1500;

/// Creates a STANDARD local post on a Business Profile location; returns the post's
/// resource name (`accounts/{a}/locations/{l}/localPosts/{p}`). `photo_url` must be
/// reachable by Google for a few minutes (a signed GET URL).
pub async fn gbp_local_post(
    http: &Client,
    endpoints: &Endpoints,
    access_token: &str,
    account_name: &str,
    location_name: &str,
    summary: &str,
    photo_url: Option<&str>,
) -> Result<String, Code> {
    if !resource_id(account_name, "accounts/") || !resource_id(location_name, "locations/") {
        return Err("SOCIAL_GBP_LOCATION_NOT_MAPPED".into());
    }
    let summary = summary.trim();
    if summary.is_empty() || summary.chars().count() > GBP_SUMMARY_MAX {
        return Err("SOCIAL_TEXT_TOO_LONG".into());
    }
    let mut body = json!({
        "languageCode": "en",
        "summary": summary,
        "topicType": "STANDARD",
    });
    if let Some(url) = photo_url {
        body["media"] = json!([{ "mediaFormat": "PHOTO", "sourceUrl": url }]);
    }
    let created: Value = send(
        http.post(format!(
            "{}/v4/{account_name}/{location_name}/localPosts",
            endpoints.gbp_api
        ))
        .bearer_auth(access_token)
        .json(&body),
        REQUEST_TIMEOUT,
    )
    .await?
    .json()
    .await
    .map_err(|_| "SOCIAL_PROVIDER_REJECTED".to_owned())?;
    if created.get("state").and_then(Value::as_str) == Some("REJECTED") {
        return Err("SOCIAL_GBP_POST_REJECTED".into());
    }
    created
        .get("name")
        .and_then(Value::as_str)
        .filter(|name| name.starts_with(&format!("{account_name}/{location_name}/localPosts/")))
        .map(str::to_owned)
        .ok_or_else(|| "SOCIAL_PROVIDER_REJECTED".into())
}

/// `accounts/123` style names: the prefix then one path segment of safe characters.
fn resource_id(value: &str, prefix: &str) -> bool {
    value.strip_prefix(prefix).is_some_and(|id| {
        !id.is_empty()
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    })
}

/// Engagement numbers for one published post. `None` means the provider gave no value.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
pub struct Metrics {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub likes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comments: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shares: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub views: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clicks: Option<u64>,
}

impl Metrics {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

/// A count given as a JSON number or a numeric string (YouTube and Google send strings).
pub fn count_at(value: &Value, pointer: &str) -> Option<u64> {
    let found = value.pointer(pointer)?;
    found
        .as_u64()
        .or_else(|| found.as_str().and_then(|text| text.parse().ok()))
}

/// Reading numbers needs a permission some connections lack; that is not a reconnect.
fn metrics_failure(status: StatusCode) -> Code {
    match status.as_u16() {
        401 => "SOCIAL_RECONNECT_REQUIRED",
        403 => "SOCIAL_METRICS_PERMISSION_MISSING",
        404 => "SOCIAL_POST_NOT_FOUND_AT_PROVIDER",
        429 => "SOCIAL_PROVIDER_RATE_LIMITED",
        500..=599 => "SOCIAL_PROVIDER_UNAVAILABLE",
        _ => "SOCIAL_METRICS_NOT_AVAILABLE",
    }
    .into()
}

fn with_query(base: &str, pairs: &[(&str, &str)]) -> Result<reqwest::Url, Code> {
    let mut url =
        reqwest::Url::parse(base).map_err(|_| "SOCIAL_METRICS_NOT_AVAILABLE".to_owned())?;
    url.query_pairs_mut().extend_pairs(pairs);
    Ok(url)
}

async fn read_json(request: reqwest::RequestBuilder) -> Result<Value, Code> {
    let response = request
        .timeout(REQUEST_TIMEOUT)
        .send_observed("social-metrics")
        .await
        .map_err(|_| "SOCIAL_PROVIDER_UNAVAILABLE".to_owned())?;
    if !response.status().is_success() {
        return Err(metrics_failure(response.status()));
    }
    response
        .json()
        .await
        .map_err(|_| "SOCIAL_METRICS_NOT_AVAILABLE".to_owned())
}

/// LinkedIn `/rest/socialMetadata/{urn}`: reactions (every type) and comments. Needs the
/// `r_organization_social_feed` permission on the connection.
pub async fn linkedin_metrics(
    http: &Client,
    endpoints: &Endpoints,
    api_version: &str,
    access_token: &str,
    post_urn: &str,
) -> Result<Metrics, Code> {
    // Rest.li 2.0 wants the URN percent-encoded in the path (urn%3Ali%3Ashare%3A123).
    if !post_urn.starts_with("urn:li:")
        || !post_urn
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b':' || b == b'_' || b == b'-')
    {
        return Err("SOCIAL_METRICS_NOT_AVAILABLE".into());
    }
    let url = format!(
        "{}/rest/socialMetadata/{}",
        endpoints.linkedin_api,
        post_urn.replace(':', "%3A")
    );
    let body = read_json(linkedin_request(http.get(url), access_token, api_version)).await?;
    let likes = body
        .get("reactionSummaries")
        .and_then(Value::as_object)
        .map(|summaries| {
            summaries
                .values()
                .filter_map(|summary| count_at(summary, "/count"))
                .sum()
        });
    Ok(Metrics {
        likes,
        comments: count_at(&body, "/commentSummary/count"),
        ..Metrics::default()
    })
}

/// X `/2/tweets/{id}` public metrics. Reposts and quotes count as shares.
pub async fn x_metrics(
    http: &Client,
    endpoints: &Endpoints,
    access_token: &str,
    post_id: &str,
) -> Result<Metrics, Code> {
    if post_id.is_empty() || !post_id.bytes().all(|b| b.is_ascii_digit()) {
        return Err("SOCIAL_METRICS_NOT_AVAILABLE".into());
    }
    let body = read_json(
        http.get(with_query(
            &format!("{}/2/tweets/{post_id}", endpoints.x_api),
            &[("tweet.fields", "public_metrics")],
        )?)
        .bearer_auth(access_token),
    )
    .await?;
    let metric = |name: &str| count_at(&body, &format!("/data/public_metrics/{name}"));
    let reposts = metric("retweet_count").or_else(|| metric("repost_count"));
    let shares = match (reposts, metric("quote_count")) {
        (None, None) => None,
        (a, b) => Some(a.unwrap_or(0) + b.unwrap_or(0)),
    };
    Ok(Metrics {
        likes: metric("like_count"),
        comments: metric("reply_count"),
        shares,
        views: metric("impression_count"),
        clicks: None,
    })
}

/// YouTube `videos.list?part=statistics`.
pub async fn youtube_metrics(
    http: &Client,
    endpoints: &Endpoints,
    access_token: &str,
    video_id: &str,
) -> Result<Metrics, Code> {
    let body = read_json(
        http.get(with_query(
            &format!("{}/youtube/v3/videos", endpoints.youtube_api),
            &[("part", "statistics"), ("id", video_id)],
        )?)
        .bearer_auth(access_token),
    )
    .await?;
    if body.pointer("/items/0").is_none() {
        return Err("SOCIAL_POST_NOT_FOUND_AT_PROVIDER".into());
    }
    Ok(Metrics {
        likes: count_at(&body, "/items/0/statistics/likeCount"),
        comments: count_at(&body, "/items/0/statistics/commentCount"),
        views: count_at(&body, "/items/0/statistics/viewCount"),
        ..Metrics::default()
    })
}

/// Business Profile `localPosts:reportInsights`: search views and call-to-action clicks
/// since the post went out (Google keeps 18 months).
pub async fn gbp_metrics(
    http: &Client,
    endpoints: &Endpoints,
    access_token: &str,
    post_name: &str,
    published_at: chrono::DateTime<chrono::Utc>,
) -> Result<Metrics, Code> {
    let location = post_name
        .split_once("/localPosts/")
        .map(|(location, _)| location)
        .filter(|location| location.starts_with("accounts/") && location.contains("/locations/"))
        .ok_or_else(|| "SOCIAL_METRICS_NOT_AVAILABLE".to_owned())?;
    let end = chrono::Utc::now();
    let start = published_at.max(end - chrono::Duration::days(540));
    let body = read_json(
        http.post(format!(
            "{}/v4/{location}/localPosts:reportInsights",
            endpoints.gbp_api
        ))
        .bearer_auth(access_token)
        .json(&json!({
            "localPostNames": [post_name],
            "basicRequest": {
                "metricRequests": [
                    { "metric": "LOCAL_POST_VIEWS_SEARCH" },
                    { "metric": "LOCAL_POST_ACTIONS_CALL_TO_ACTION" },
                ],
                "timeRange": {
                    "startTime": start.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
                    "endTime": end.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
                },
            },
        })),
    )
    .await?;
    let mut metrics = Metrics::default();
    for value in body
        .pointer("/localPostMetrics/0/metricValues")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let total = count_at(value, "/totalValue/value");
        match value.get("metric").and_then(Value::as_str) {
            Some("LOCAL_POST_VIEWS_SEARCH") => metrics.views = total,
            Some("LOCAL_POST_ACTIONS_CALL_TO_ACTION") => metrics.clicks = total,
            _ => {}
        }
    }
    Ok(metrics)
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
            youtube_api: base.into(),
            gbp_api: base.into(),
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

#[cfg(test)]
mod metrics_tests {
    use super::*;
    use axum::Router;
    use axum::extract::{Path, Query, State};
    use axum::http::{HeaderMap, StatusCode as Http, Uri};
    use axum::response::IntoResponse;
    use axum::routing::{get, post};
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    type Seen = Arc<Mutex<Vec<String>>>;

    fn denied(headers: &HeaderMap) -> Option<Http> {
        match headers.get("authorization").and_then(|v| v.to_str().ok()) {
            Some("Bearer noscope") => Some(Http::FORBIDDEN),
            Some("Bearer busy") => Some(Http::TOO_MANY_REQUESTS),
            Some(_) => None,
            None => Some(Http::UNAUTHORIZED),
        }
    }

    /// Fakes of the Business Profile, LinkedIn, X and YouTube endpoints this module calls.
    async fn fake() -> (Endpoints, Seen) {
        let seen: Seen = Arc::default();
        let app = Router::new()
            .route(
                "/v4/accounts/{account}/locations/{location}/{rest}",
                post(
                    |State(seen): State<Seen>,
                     Path((account, location, rest)): Path<(String, String, String)>,
                     headers: HeaderMap,
                     body: String| async move {
                        if let Some(code) = denied(&headers) {
                            return code.into_response();
                        }
                        seen.lock().unwrap().push(format!("accounts/{account}/locations/{location}/{rest} {body}"));
                        if rest == "localPosts:reportInsights" {
                            return axum::Json(json!({ "localPostMetrics": [{ "metricValues": [
                                { "metric": "LOCAL_POST_VIEWS_SEARCH", "totalValue": { "value": "321" } },
                                { "metric": "LOCAL_POST_ACTIONS_CALL_TO_ACTION", "totalValue": { "value": "7" } },
                            ]}]}))
                            .into_response();
                        }
                        let state = if body.contains("spam") { "REJECTED" } else { "PROCESSING" };
                        axum::Json(json!({
                            "name": format!("accounts/{account}/locations/{location}/localPosts/55"),
                            "state": state,
                        }))
                        .into_response()
                    },
                ),
            )
            .route(
                "/rest/socialMetadata/{urn}",
                get(|uri: Uri, headers: HeaderMap| async move {
                    if let Some(code) = denied(&headers) {
                        return code.into_response();
                    }
                    assert!(uri.path().contains("urn%3Ali%3Ashare%3A9"), "{uri}");
                    axum::Json(json!({
                        "reactionSummaries": {
                            "LIKE": { "reactionType": "LIKE", "count": 10 },
                            "PRAISE": { "reactionType": "PRAISE", "count": 2 },
                        },
                        "commentSummary": { "count": 4, "topLevelCount": 3 },
                    }))
                    .into_response()
                }),
            )
            .route(
                "/2/tweets/{id}",
                get(|Query(query): Query<HashMap<String, String>>, headers: HeaderMap| async move {
                    if let Some(code) = denied(&headers) {
                        return code.into_response();
                    }
                    assert_eq!(query.get("tweet.fields").map(String::as_str), Some("public_metrics"));
                    axum::Json(json!({ "data": { "id": "1", "public_metrics": {
                        "like_count": 5, "reply_count": 1, "retweet_count": 2,
                        "quote_count": 1, "impression_count": 900,
                    }}}))
                    .into_response()
                }),
            )
            .route(
                "/youtube/v3/videos",
                get(|Query(query): Query<HashMap<String, String>>| async move {
                    if query.get("id").map(String::as_str) == Some("gone") {
                        return axum::Json(json!({ "items": [] }));
                    }
                    axum::Json(json!({ "items": [{ "statistics": {
                        "viewCount": "1500", "likeCount": "40", "commentCount": "6",
                    }}]}))
                }),
            )
            .with_state(seen.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });
        let endpoints = Endpoints {
            linkedin_api: base.clone(),
            x_api: base.clone(),
            youtube_upload: base.clone(),
            youtube_api: base.clone(),
            gbp_api: base,
        };
        (endpoints, seen)
    }

    #[tokio::test]
    async fn gbp_posts_a_standard_post_with_a_photo() {
        let (endpoints, seen) = fake().await;
        let http = Client::new();
        let name = gbp_local_post(
            &http,
            &endpoints,
            "token",
            "accounts/9",
            "locations/1",
            "  New Elevate in stock  ",
            Some("https://bucket.example/photo.jpg?sig=1"),
        )
        .await
        .expect("posted");
        assert_eq!(name, "accounts/9/locations/1/localPosts/55");
        let log = seen.lock().unwrap().clone();
        assert!(
            log[0].starts_with("accounts/9/locations/1/localPosts "),
            "{log:?}"
        );
        assert!(log[0].contains("\"topicType\":\"STANDARD\""));
        assert!(log[0].contains("\"summary\":\"New Elevate in stock\""));
        assert!(log[0].contains("\"mediaFormat\":\"PHOTO\""));

        let rejected = gbp_local_post(
            &http,
            &endpoints,
            "token",
            "accounts/9",
            "locations/1",
            "spam",
            None,
        );
        assert_eq!(rejected.await.unwrap_err(), "SOCIAL_GBP_POST_REJECTED");
        let unmapped = gbp_local_post(
            &http,
            &endpoints,
            "token",
            "accounts/9",
            "../x",
            "hello",
            None,
        );
        assert_eq!(
            unmapped.await.unwrap_err(),
            "SOCIAL_GBP_LOCATION_NOT_MAPPED"
        );
        let long = "a".repeat(GBP_SUMMARY_MAX + 1);
        let too_long = gbp_local_post(
            &http,
            &endpoints,
            "token",
            "accounts/9",
            "locations/1",
            &long,
            None,
        );
        assert_eq!(too_long.await.unwrap_err(), "SOCIAL_TEXT_TOO_LONG");
        let expired = gbp_local_post(
            &http,
            &endpoints,
            "busy",
            "accounts/9",
            "locations/1",
            "hi",
            None,
        );
        assert_eq!(expired.await.unwrap_err(), "SOCIAL_PROVIDER_RATE_LIMITED");
    }

    #[tokio::test]
    async fn reads_engagement_numbers_per_provider() {
        let (endpoints, _) = fake().await;
        let http = Client::new();
        let gbp = gbp_metrics(
            &http,
            &endpoints,
            "token",
            "accounts/9/locations/1/localPosts/55",
            chrono::Utc::now() - chrono::Duration::days(3),
        )
        .await
        .expect("gbp");
        assert_eq!((gbp.views, gbp.clicks), (Some(321), Some(7)));

        let linkedin = linkedin_metrics(&http, &endpoints, "202601", "token", "urn:li:share:9")
            .await
            .expect("linkedin");
        assert_eq!((linkedin.likes, linkedin.comments), (Some(12), Some(4)));
        let no_scope = linkedin_metrics(&http, &endpoints, "202601", "noscope", "urn:li:share:9");
        assert_eq!(
            no_scope.await.unwrap_err(),
            "SOCIAL_METRICS_PERMISSION_MISSING"
        );

        let x = x_metrics(&http, &endpoints, "token", "1").await.expect("x");
        assert_eq!(
            x,
            Metrics {
                likes: Some(5),
                comments: Some(1),
                shares: Some(3),
                views: Some(900),
                clicks: None
            }
        );
        assert!(
            x_metrics(&http, &endpoints, "token", "1/../2")
                .await
                .is_err()
        );

        let youtube = youtube_metrics(&http, &endpoints, "token", "VID1")
            .await
            .expect("yt");
        assert_eq!(
            (youtube.views, youtube.likes, youtube.comments),
            (Some(1500), Some(40), Some(6))
        );
        let gone = youtube_metrics(&http, &endpoints, "token", "gone").await;
        assert_eq!(gone.unwrap_err(), "SOCIAL_POST_NOT_FOUND_AT_PROVIDER");
        assert_eq!(
            serde_json::to_value(Metrics {
                views: Some(2),
                ..Metrics::default()
            })
            .unwrap(),
            json!({ "views": 2 })
        );
    }
}
