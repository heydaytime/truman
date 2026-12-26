use anyhow::{Context, Result, ensure};
use axum::Router;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    path::Path,
};
use tokio::net::TcpListener;
use truman_gateway::{Config, SharedQuota, router_with_quota};

mod operations;

fn catalog(path: &Path) -> Result<BTreeMap<String, String>> {
    if env::var_os("TRUMAN_RELEASE_PUBLIC_KEY").is_some()
        || path.join("release.sig").try_exists()?
    {
        // Reconstruct from the checked bytes so a later file replacement cannot change routes.
        return Ok(truman_release::verify(path, true)?
            .into_iter()
            .map(|(name, bytes)| (name, format!("{:x}", Sha256::digest(bytes))))
            .collect());
    }
    let data: serde_json::Value = serde_json::from_slice(&fs::read(path.join("catalog.json"))?)?;
    Ok(serde_json::from_value(data["tasks"].clone())?)
}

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
    let tasks = catalog(Path::new(&path))?;
    ensure!(!tasks.is_empty(), "at least one task is required");
    let mut app = Router::new();
    let shared = match env::var("TRUMAN_REDIS_URL") {
        Ok(url) => Some(SharedQuota::new(&url)?),
        Err(env::VarError::NotPresent) => None,
        Err(_) => anyhow::bail!("invalid TRUMAN_REDIS_URL"),
    };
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
        app = app.merge(router_with_quota(
            Config {
                public_key: public_key.clone(),
                audience: audience.clone(),
                digest: digest.clone(),
                upstream: upstream.clone(),
                token: token.clone(),
                requests_per_minute,
            },
            shared.clone(),
        )?);
    }
    let app = operations::mount(app, &upstream, serde_json::json!({"tasks":tasks}), shared);
    let listener = TcpListener::bind(address).await?;
    eprintln!(
        "Truman gateway listening on http://{}",
        listener.local_addr()?
    );
    axum::serve(listener, app)
        .with_graceful_shutdown(truman_service::shutdown())
        .await?;
    Ok(())
}
