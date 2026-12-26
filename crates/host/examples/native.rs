//! Trusted alternative for app-owned bounded tasks. Build and deploy the
//! matching dist catalog from the same revision. Native calls have no sandbox.
use anyhow::{Context, Result};
use std::{collections::BTreeMap, env, fs, sync::Arc};
use tokio::{net::TcpListener, sync::Semaphore};
use truman_host::server::{Task, app};

#[tokio::main]
async fn main() -> Result<()> {
    let address = env::args()
        .nth(1)
        .unwrap_or_else(|| "127.0.0.1:8792".into());
    let token = env::var("TRUMAN_TOKEN")?;
    let catalog: serde_json::Value = serde_json::from_slice(&fs::read("dist/catalog.json")?)?;
    let mut tasks = BTreeMap::new();
    let mut register = |name: &str, execute: fn(&[u8]) -> Vec<u8>| -> Result<()> {
        let digest = catalog["tasks"][name]
            .as_str()
            .context("build both demo tasks first")?
            .to_owned();
        tasks.insert(name.to_owned(), Task::Linked { digest, execute });
        Ok(())
    };
    register("itinerary", itinerary::execute)?;
    register("invoices", invoices::execute)?;
    let router = app(tasks, &token, Arc::new(Semaphore::new(8)))?;
    let listener = TcpListener::bind(address).await?;
    eprintln!(
        "Trusted native example listening on http://{}",
        listener.local_addr()?
    );
    axum::serve(listener, router).await?;
    Ok(())
}
