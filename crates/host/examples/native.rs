//! Trusted alternative for app-owned bounded tasks. Build and deploy the
//! matching dist catalog from the same revision. Native calls have no sandbox.
use anyhow::Result;
use sha2::Digest;
use std::{collections::BTreeMap, env, path::Path, sync::Arc};
use tokio::{net::TcpListener, sync::Semaphore};
use truman_host::server::{Task, app};

#[tokio::main]
async fn main() -> Result<()> {
    let address = env::args()
        .nth(1)
        .unwrap_or_else(|| "127.0.0.1:8792".into());
    let token = env::var("TRUMAN_TOKEN")?;
    let catalog = truman_release::verify(Path::new("dist"), false)?;
    let mut tasks = BTreeMap::new();
    let mut register = |name: &str, execute: fn(&[u8]) -> Vec<u8>| -> Result<()> {
        let module = catalog
            .get(name)
            .ok_or_else(|| anyhow::anyhow!("build all demo tasks first"))?;
        let digest = format!("{:x}", sha2::Sha256::digest(module));
        tasks.insert(name.to_owned(), Task::Linked { digest, execute });
        Ok(())
    };
    register("itinerary", itinerary::execute)?;
    register("invoices", invoices::execute)?;
    register("triage", triage::execute)?;
    let router = app(tasks, &token, Arc::new(Semaphore::new(8)))?;
    let listener = TcpListener::bind(address).await?;
    eprintln!(
        "Trusted native example listening on http://{}",
        listener.local_addr()?
    );
    axum::serve(listener, router)
        .with_graceful_shutdown(truman_service::shutdown())
        .await?;
    Ok(())
}
