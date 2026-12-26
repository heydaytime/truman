use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use axum::{
    Router,
    body::to_bytes,
    extract::{Request, State},
    http::{
        Method, StatusCode,
        header::{AUTHORIZATION, CONTENT_TYPE},
    },
    response::IntoResponse,
    routing::{get, post},
};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::{sync::Semaphore, task::spawn_blocking, time::timeout};
use tower_http::cors::{Any, CorsLayer};
use truman_engine::{Engine, Executor, MAX_BYTES};

/// The operator explicitly links native tasks. Remote callers can supply only JSON.
pub enum Task {
    Wasm(Vec<u8>),
    Linked {
        digest: String,
        execute: fn(&[u8]) -> Vec<u8>,
    },
}

enum Backend {
    Wasm(Executor),
    Linked(fn(&[u8]) -> Vec<u8>),
}

struct Host {
    executor: Backend,
    authorization: String,
    slots: Arc<Semaphore>,
}

async fn run(
    State(host): State<Arc<Host>>,
    request: Request,
) -> Result<impl IntoResponse, StatusCode> {
    let authorized = request
        .headers()
        .get(AUTHORIZATION)
        .is_some_and(|v| v.as_bytes().ct_eq(host.authorization.as_bytes()).into());
    if !authorized {
        return Err(StatusCode::UNAUTHORIZED);
    }

    // Bound both buffered inputs and CPU work, even if a caller disconnects mid-call.
    let permit = host
        .slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let input = timeout(
        Duration::from_secs(10),
        to_bytes(request.into_body(), MAX_BYTES),
    )
    .await
    .map_err(|_| StatusCode::REQUEST_TIMEOUT)?
    .map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;
    let output = spawn_blocking(move || {
        let _permit = permit;
        match &host.executor {
            Backend::Wasm(executor) => executor.run(&input),
            Backend::Linked(execute) => {
                let body = execute(&input);
                ensure!(body.len() <= MAX_BYTES, "native response exceeds 1 MiB");
                Ok(body)
            }
        }
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    .map_err(|error| {
        eprintln!("Truman execution failed: {error:#}");
        StatusCode::INTERNAL_SERVER_ERROR
    })?;
    Ok(([(CONTENT_TYPE, "application/json")], output))
}

pub fn app(modules: BTreeMap<String, Task>, token: &str, slots: Arc<Semaphore>) -> Result<Router> {
    ensure!(
        !token.is_empty() && token.bytes().all(|b| b.is_ascii_graphic()),
        "TRUMAN_TOKEN must be nonempty visible ASCII without spaces"
    );
    ensure!(!modules.is_empty(), "at least one task is required");
    let mut router = Router::new();
    let engine = Engine::new()?;
    let mut seen = BTreeSet::new();
    let mut tasks = BTreeMap::new();
    for (name, task) in modules {
        let (digest, executor) = match task {
            Task::Wasm(wasm) => (
                format!("{:x}", Sha256::digest(&wasm)),
                Backend::Wasm(
                    engine
                        .compile(&wasm)
                        .with_context(|| format!("loading {name}"))?,
                ),
            ),
            Task::Linked { digest, execute } => {
                ensure!(
                    digest.len() == 64
                        && digest.bytes().all(|b| matches!(b,b'a'..=b'f'|b'0'..=b'9')),
                    "invalid digest for {name}"
                );
                (digest, Backend::Linked(execute))
            }
        };
        ensure!(seen.insert(digest.clone()), "duplicate task digest");
        let host = Arc::new(Host {
            executor,
            authorization: format!("Bearer {token}"),
            slots: slots.clone(),
        });
        router = router.route(&format!("/v1/run/{digest}"), post(run).with_state(host));
        tasks.insert(name, digest);
    }
    let health = serde_json::json!({"tasks":tasks}).to_string();
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods([Method::GET, Method::POST])
        .allow_headers([AUTHORIZATION, CONTENT_TYPE]);
    Ok(router
        .route(
            "/health",
            get(async move || ([(CONTENT_TYPE, "application/json")], health)),
        )
        .layer(cors))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::header::ACCESS_CONTROL_ALLOW_ORIGIN};
    use tower::ServiceExt;

    #[tokio::test]
    async fn authenticate_and_route_exact_digest_with_limits() {
        let wasm = wat::parse_str(include_str!("../../engine/tests/echo.wat")).unwrap();
        let slots = Arc::new(Semaphore::new(1));
        let tasks = || BTreeMap::from([("echo".into(), Task::Wasm(wasm.clone()))]);
        assert!(app(tasks(), "", slots.clone()).is_err());
        let router = app(tasks(), "secret", slots.clone()).unwrap();
        let digest = format!("{:x}", Sha256::digest(&wasm));
        let health = router
            .clone()
            .oneshot(Request::get("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(health.status(), StatusCode::OK);
        let body = to_bytes(health.into_body(), 1024).await.unwrap();
        assert_eq!(body, format!(r#"{{"tasks":{{"echo":"{digest}"}}}}"#));
        let route = format!("/v1/run/{digest}");
        let preflight = Request::builder()
            .method(Method::OPTIONS)
            .uri(&route)
            .header("origin", "https://example.org")
            .header("access-control-request-method", "POST")
            .header(
                "access-control-request-headers",
                "authorization,content-type",
            )
            .body(Body::empty())
            .unwrap();
        let response = router.clone().oneshot(preflight).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[ACCESS_CONTROL_ALLOW_ORIGIN], "*");
        let call = async |path: &str, token: &str, body: Body| {
            let request = Request::post(path)
                .header(AUTHORIZATION, token)
                .body(body)
                .unwrap();
            router.clone().oneshot(request).await.unwrap()
        };
        let auth = "Bearer secret";
        assert_eq!(
            call("/v1/run/wrong", auth, Body::empty()).await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            call(&route, "Bearer other!", Body::empty()).await.status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            call(&route, auth, Body::from(vec![0; MAX_BYTES + 1]))
                .await
                .status(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
        let permit = slots.try_acquire().unwrap();
        assert_eq!(
            call(&route, auth, Body::empty()).await.status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        drop(permit);
        let payload = r#"{"ok":"hello"}"#;
        let response = call(&route, auth, Body::from(payload)).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(to_bytes(response.into_body(), 128).await.unwrap(), payload);
    }
}
