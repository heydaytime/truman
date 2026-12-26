//! Loopback-only test app. Keep the Cloudflare credential in this process.
use axum::{
    Json, Router,
    body::Bytes,
    http::{HeaderMap, StatusCode, header::CONTENT_TYPE},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use std::{env, fs, sync::Arc};
use truman::{Client, Run};

const ADDRESS: &str = "127.0.0.1:8790";

async fn loopback(req: axum::extract::Request, next: Next) -> Response {
    if req.headers().get("host").is_none_or(|v| v != ADDRESS) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut response = next.run(req).await;
    response
        .headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    response.headers_mut().insert("content-security-policy","default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' http://127.0.0.1:8788; frame-ancestors 'none'".parse().unwrap());
    response
}

async fn forward(
    client: Arc<Client>,
    headers: HeaderMap,
    input: Bytes,
) -> Result<Json<Value>, StatusCode> {
    if headers
        .get("origin")
        .is_none_or(|v| v != "http://127.0.0.1:8790")
        || headers
            .get("authorization")
            .is_none_or(|v| v != "Bearer playground")
    {
        return Err(StatusCode::FORBIDDEN);
    }
    let result = tokio::task::spawn_blocking(move || {
        client.run_bytes::<invoices::Report>(&input, "cloudflare")
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let Run { value, .. } = result.map_err(|e| {
        eprintln!("Cloudflare request failed: {e}");
        StatusCode::BAD_GATEWAY
    })?;
    Ok(Json(json!({"ok":value})))
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let manifest = fs::read_to_string("dist/manifest.json")?;
    let task: truman::Manifest = serde_json::from_str(&manifest)?;
    if task.name != "invoices" {
        return Err("build the invoices example first".into());
    }
    let local = env::var("LOCAL_SESSION")?;
    let cloud = env::var("TRUMAN_CLOUD_URL").ok();
    let settings = json!({"session":local,"cloud":cloud.is_some()});
    let mut app = Router::new().route("/settings", get(async move || Json(settings)));
    if let Some(url) = cloud {
        let config = serde_json::from_value(json!({"policy":{"allowed":["cloudflare"]},
            "remotes":[{"name":"cloudflare","url":url,"token":env::var("TRUMAN_TOKEN")?}]}))?;
        let client = Arc::new(Client::new(&manifest, config, invoices::execute)?);
        app = app.route(
            &format!("/v1/run/{}", task.digest),
            post(async move |headers: HeaderMap, body: Bytes| forward(client, headers, body).await),
        );
    }
    for path in [
        "examples/playground/index.html",
        "examples/playground/demo.mjs",
        "web/abi.mjs",
        "web/index.mjs",
        "web/worker.mjs",
        "dist/manifest.json",
        "dist/invoices.wasm",
        "dist/router.wasm",
    ] {
        let content = Bytes::from(fs::read(path)?);
        let mime = match path.rsplit('.').next().unwrap() {
            "html" => "text/html; charset=utf-8",
            "json" => "application/json",
            "wasm" => "application/wasm",
            _ => "text/javascript",
        };
        let route = match path {
            "examples/playground/index.html" => "/".into(),
            "examples/playground/demo.mjs" => "/demo.mjs".into(),
            _ => format!("/{path}"),
        };
        app = app.route(&route, get(async move || ([(CONTENT_TYPE, mime)], content)));
    }
    let listener = tokio::net::TcpListener::bind(ADDRESS).await?;
    eprintln!("Truman playground on http://{ADDRESS}");
    axum::serve(listener, app.layer(middleware::from_fn(loopback))).await?;
    Ok(())
}
