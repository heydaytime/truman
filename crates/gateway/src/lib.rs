//! Customer-scoped, bounded gateway for one operator-approved Truman task.
mod credentials;
mod quota;
pub use credentials::Issuer;
pub use quota::SharedQuota;

use anyhow::{Context, Result, ensure};
use axum::{
    Router,
    body::to_bytes,
    extract::{Request, State},
    http::{
        HeaderValue, Method, StatusCode as Status, Uri,
        header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE},
    },
    response::IntoResponse,
    routing::post,
};
use credentials::Verifier;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{sync::Semaphore, task::spawn_blocking, time::timeout};
use tower_http::{
    cors::{Any, CorsLayer},
    set_header::SetResponseHeaderLayer,
};
use truman_guest::{MAX_BYTES, Reply};

const MAX_SUBJECTS: usize = 10_000;
const WINDOW: Duration = Duration::from_secs(60);

/// A single task destination. Only operator-controlled configuration belongs here.
pub struct Config {
    pub public_key: String,
    pub audience: String,
    pub digest: String,
    pub upstream: String,
    pub token: String,
    pub requests_per_minute: u32,
}

struct Limits {
    window_start: Instant,
    counts: HashMap<String, u32>,
    max: u32,
}

impl Limits {
    fn charge(&mut self, subject: String, now: Instant) -> Result<(), Status> {
        if now.duration_since(self.window_start) >= WINDOW {
            self.counts.clear();
            self.window_start = now;
        }
        if self.counts.len() >= MAX_SUBJECTS && !self.counts.contains_key(&subject) {
            return Err(Status::SERVICE_UNAVAILABLE);
        }
        let count = self.counts.entry(subject).or_default();
        if *count >= self.max {
            return Err(Status::TOO_MANY_REQUESTS);
        }
        *count += 1;
        Ok(())
    }
}

enum Quota {
    Local(Mutex<Limits>),
    Redis {
        backend: SharedQuota,
        audience: String,
        digest: String,
        max: u32,
    },
}

impl Quota {
    async fn charge(&self, subject: String) -> Result<(), Status> {
        match self {
            Self::Local(limits) => limits
                .lock()
                .map_err(|_| Status::INTERNAL_SERVER_ERROR)?
                .charge(subject, Instant::now()),
            Self::Redis {
                backend,
                audience,
                digest,
                max,
            } => backend.charge(audience, digest, &subject, *max).await,
        }
    }
}

struct Gateway {
    verifier: Verifier,
    url: String,
    authorization: String,
    http: ureq::Agent,
    slots: Arc<Semaphore>,
    quota: Quota,
}

fn upstream(raw: &str) -> Result<String> {
    let uri: Uri = raw.parse().context("invalid upstream origin")?;
    let authority = uri.authority().context("missing upstream authority")?;
    ensure!(
        !authority.as_str().contains('@')
            && uri.path() == "/"
            && uri.query().is_none()
            && !raw.contains('#'),
        "expected an origin without credentials, path, fragment or query"
    );
    let scheme = uri.scheme_str().context("missing upstream scheme")?;
    ensure!(
        scheme == "https"
            || (scheme == "http"
                && matches!(authority.host(), "127.0.0.1" | "localhost" | "[::1]")),
        "expected HTTPS or loopback HTTP"
    );
    Ok(format!("{scheme}://{authority}"))
}

/// Mount only POST /v1/run/<digest> and its CORS preflight. Merge routers for distinct digests.
pub fn router(config: Config) -> Result<Router> {
    router_with_quota(config, None)
}

/// Provide a shared backend for a replicated service or None for process-local limits.
pub fn router_with_quota(config: Config, shared: Option<SharedQuota>) -> Result<Router> {
    let verifier = Verifier::new(&config.public_key, &config.audience, &config.digest)?;
    ensure!(
        config.requests_per_minute > 0,
        "expected positive requests_per_minute"
    );
    ensure!(
        !config.token.is_empty() && config.token.bytes().all(|b| b.is_ascii_graphic()),
        "expected a server-only upstream bearer token"
    );
    let route = format!("/v1/run/{}", config.digest);
    let gateway = Gateway {
        verifier,
        url: format!("{}{route}", upstream(&config.upstream)?),
        authorization: format!("Bearer {}", config.token),
        http: ureq::Agent::config_builder()
            .proxy(None)
            .max_redirects(0)
            .http_status_as_error(false)
            .timeout_global(Some(Duration::from_secs(10)))
            .build()
            .into(),
        slots: Arc::new(Semaphore::new(32)),
        quota: match shared {
            Some(backend) => Quota::Redis {
                backend,
                audience: config.audience,
                digest: config.digest,
                max: config.requests_per_minute,
            },
            None => Quota::Local(Mutex::new(Limits {
                window_start: Instant::now(),
                counts: HashMap::new(),
                max: config.requests_per_minute,
            })),
        },
    };
    Ok(Router::new()
        .route(&route, post(execute))
        .layer(
            CorsLayer::new()
                .allow_origin(Any)
                .allow_headers([AUTHORIZATION, CONTENT_TYPE])
                .allow_methods([Method::POST]),
        )
        .layer(SetResponseHeaderLayer::overriding(
            CACHE_CONTROL,
            HeaderValue::from_static("no-store"),
        ))
        .with_state(Arc::new(gateway)))
}

async fn execute(
    State(gateway): State<Arc<Gateway>>,
    req: Request,
) -> Result<impl IntoResponse, Status> {
    let mut credentials = req.headers().get_all(AUTHORIZATION).iter();
    let claims = credentials
        .next()
        .filter(|_| credentials.next().is_none())
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .filter(|v| v.len() <= 4096)
        .and_then(|token| gateway.verifier.verify(token))
        .ok_or(Status::UNAUTHORIZED)?;

    let slot = gateway
        .slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| Status::SERVICE_UNAVAILABLE)?;
    gateway.quota.charge(claims.sub).await?;

    let input = timeout(
        Duration::from_secs(10),
        to_bytes(req.into_body(), MAX_BYTES),
    )
    .await
    .map_err(|_| Status::REQUEST_TIMEOUT)?
    .map_err(|_| Status::PAYLOAD_TOO_LARGE)?;
    let output = spawn_blocking(move || {
        // Keep the permit until upstream I/O ends, even if the client disconnects.
        let _permit = slot;
        if jsonwebtoken::get_current_timestamp() >= claims.exp {
            return Err(Status::UNAUTHORIZED);
        }
        gateway.forward(&input)
    })
    .await
    .map_err(|_| Status::INTERNAL_SERVER_ERROR)??;
    Ok(([(CONTENT_TYPE, "application/json")], output))
}

impl Gateway {
    fn forward(&self, input: &[u8]) -> Result<Vec<u8>, Status> {
        let mut response = self
            .http
            .post(&self.url)
            .header(AUTHORIZATION, &self.authorization)
            .header(CONTENT_TYPE, "application/json")
            .send(input)
            .map_err(|_| Status::BAD_GATEWAY)?;
        match response.status() {
            Status::OK => {}
            status @ (Status::SERVICE_UNAVAILABLE
            | Status::TOO_MANY_REQUESTS
            | Status::PAYLOAD_TOO_LARGE) => return Err(status),
            _ => return Err(Status::BAD_GATEWAY),
        };
        let body = response
            .body_mut()
            .with_config()
            .limit(MAX_BYTES as u64)
            .read_to_vec()
            .map_err(|_| Status::BAD_GATEWAY)?;
        serde_json::from_slice::<Reply<serde_json::Value>>(&body)
            .map_err(|_| Status::BAD_GATEWAY)?;
        Ok(body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reset_limits_on_monotonic_window_boundaries() {
        let now = Instant::now();
        let mut limits = Limits {
            window_start: now,
            counts: HashMap::new(),
            max: 1,
        };
        limits.charge("alice".into(), now).unwrap();
        assert_eq!(
            limits.charge("alice".into(), now + Duration::from_secs(59)),
            Err(Status::TOO_MANY_REQUESTS)
        );
        limits.charge("bob".into(), now).unwrap();
        limits.charge("alice".into(), now + WINDOW).unwrap();
        assert_eq!(limits.counts.len(), 1);
    }

    #[test]
    fn reject_unsafe_upstream_configuration() {
        for url in [
            "",
            "http://example.com",
            "https://user@host",
            "http://localhost.invalid",
            "https://host?query",
            "https://host/path",
            "https://host#fragment",
        ] {
            assert!(upstream(url).is_err(), "{url}");
        }
        assert_eq!(
            upstream("https://cloud.example/").unwrap(),
            "https://cloud.example"
        );
        assert_eq!(upstream("http://[::1]:3000").unwrap(), "http://[::1]:3000");
    }
}
