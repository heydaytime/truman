use anyhow::{Context, Result, ensure};
use axum::{Router, http::header::CONTENT_TYPE, routing::get};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    path::Path,
};
use tokio::net::TcpListener;
use truman_gateway::{Config, router};

fn required(key: &str) -> Result<String> {
    env::var(key).with_context(|| format!("set {key}"))
}

#[tokio::main]
async fn main() -> Result<()> {
    const USAGE: &str = "usage: truman-gateway <package-directory> [127.0.0.1:8789]";
    let mut args = env::args().skip(1);
    let path = args.next().context(USAGE)?;
    let address = args.next().unwrap_or_else(|| "127.0.0.1:8789".into());
    ensure!(args.next().is_none(), USAGE);
    let catalog: serde_json::Value =
        serde_json::from_slice(&fs::read(Path::new(&path).join("catalog.json"))?)?;
    let tasks: BTreeMap<String, String> = serde_json::from_value(catalog["tasks"].clone())?;
    ensure!(!tasks.is_empty(), "at least one task is required");
    let health = serde_json::json!({"tasks":tasks}).to_string();
    let mut app = Router::new().route(
        "/health",
        get(async move || ([(CONTENT_TYPE, "application/json")], health)),
    );
    let public_key = required("TRUMAN_PUBLIC_KEY")?;
    let audience = required("TRUMAN_AUDIENCE")?;
    let upstream = required("TRUMAN_UPSTREAM")?;
    let token = required("TRUMAN_TOKEN")?;
    let requests_per_minute = required("TRUMAN_RPM")?
        .parse()
        .context("invalid TRUMAN_RPM")?;
    let mut digests = BTreeSet::new();
    for digest in tasks.values() {
        ensure!(digests.insert(digest), "duplicate task digest");
        app = app.merge(router(Config {
            public_key: public_key.clone(),
            audience: audience.clone(),
            digest: digest.clone(),
            upstream: upstream.clone(),
            token: token.clone(),
            requests_per_minute,
        })?);
    }
    let listener = TcpListener::bind(address).await?;
    eprintln!(
        "Truman gateway listening on http://{}",
        listener.local_addr()?
    );
    axum::serve(listener, app).await?;
    Ok(())
}
