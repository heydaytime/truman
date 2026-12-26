use std::{env, fs, sync::Arc, time::Duration};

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
use tokio::{net::TcpListener, sync::Semaphore, task::spawn_blocking, time::timeout};
use tower_http::cors::{Any, CorsLayer};
use truman_host::{Executor, MAX_BYTES};

struct Host {
    executor: Executor,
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
        host.executor.run(&input)
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    .map_err(|error| {
        eprintln!("Truman execution failed: {error:#}");
        StatusCode::INTERNAL_SERVER_ERROR
    })?;
    Ok(([(CONTENT_TYPE, "application/json")], output))
}

fn app(wasm: &[u8], token: &str, slots: Arc<Semaphore>) -> Result<Router> {
    ensure!(
        !token.is_empty() && token.bytes().all(|b| b.is_ascii_graphic()),
        "TRUMAN_TOKEN must be nonempty visible ASCII without spaces"
    );
    let digest = format!("{:x}", Sha256::digest(wasm));
    let health = format!(r#"{{"digest":"{digest}"}}"#);
    let host = Arc::new(Host {
        executor: Executor::new(wasm)?,
        authorization: format!("Bearer {token}"),
        slots,
    });
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods([Method::GET, Method::POST])
        .allow_headers([AUTHORIZATION, CONTENT_TYPE]);
    Ok(Router::new()
        .route(
            "/health",
            get(async move || ([(CONTENT_TYPE, "application/json")], health)),
        )
        .route(&format!("/v1/run/{digest}"), post(run))
        .layer(cors)
        .with_state(host))
}

#[tokio::main]
async fn main() -> Result<()> {
    const USAGE: &str = "usage: truman-host <module.wasm> [127.0.0.1:8788]";
    let mut args = env::args().skip(1);
    let path = args.next().context(USAGE)?;
    let address = args.next().unwrap_or_else(|| "127.0.0.1:8788".into());
    ensure!(args.next().is_none(), USAGE);
    let token = env::var("TRUMAN_TOKEN").context("set TRUMAN_TOKEN to a strong random secret")?;
    let wasm = fs::read(&path).with_context(|| format!("reading {path}"))?;
    let parallelism = std::thread::available_parallelism()?.get().min(8);
    let router = app(&wasm, &token, Arc::new(Semaphore::new(parallelism)))?;
    let listener = TcpListener::bind(address).await?;
    eprintln!(
        "Truman listening on http://{} ({parallelism} slots)",
        listener.local_addr()?
    );
    axum::serve(listener, router).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::header::ACCESS_CONTROL_ALLOW_ORIGIN};
    use tower::ServiceExt;

    #[tokio::test]
    async fn authenticate_and_route_exact_digest_with_limits() {
        let wasm = wat::parse_str(include_str!("../tests/echo.wat")).unwrap();
        let slots = Arc::new(Semaphore::new(1));
        assert!(app(&wasm, "", slots.clone()).is_err());
        let router = app(&wasm, "secret", slots.clone()).unwrap();
        let digest = format!("{:x}", Sha256::digest(&wasm));
        let health = router
            .clone()
            .oneshot(Request::get("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(health.status(), StatusCode::OK);
        let body = to_bytes(health.into_body(), 1024).await.unwrap();
        assert_eq!(body, format!(r#"{{"digest":"{digest}"}}"#));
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
