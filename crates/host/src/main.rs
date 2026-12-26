use anyhow::{Context, Result, ensure};
use std::{env, path::Path, sync::Arc};
use tokio::{net::TcpListener, sync::Semaphore};
use truman_engine::{Executor, MAX_BYTES};
use truman_host::server::{Task, app};

#[tokio::main]
async fn main() -> Result<()> {
    const USAGE: &str = "usage: truman-host <package-directory> [127.0.0.1:8788 | --run <name>]";
    let mut args = env::args().skip(1);
    let path = args.next().context(USAGE)?;
    let address = args.next().unwrap_or_else(|| "127.0.0.1:8788".into());
    let modules = truman_release::verify(Path::new(&path), false)
        .with_context(|| format!("reading {path}"))?;
    if address == "--run" {
        use std::io::Read;
        let name = args.next().context(USAGE)?;
        ensure!(args.next().is_none(), USAGE);
        let wasm = modules
            .get(&name)
            .context("task missing from package, build it first")?;
        let mut bytes = Vec::new();
        std::io::stdin()
            .take(MAX_BYTES as u64 + 1)
            .read_to_end(&mut bytes)?;
        let output = Executor::new(wasm)?.run(&bytes)?;
        println!("{}", std::str::from_utf8(&output)?);
        ensure!(
            serde_json::from_slice::<serde_json::Value>(&output)?
                .get("ok")
                .is_some(),
            "task rejected input"
        );
        return Ok(());
    }
    ensure!(args.next().is_none(), USAGE);
    let token = env::var("TRUMAN_TOKEN").context("set TRUMAN_TOKEN to a strong random secret")?;
    let parallelism = std::thread::available_parallelism()?.get().min(8);
    let router = app(
        modules
            .into_iter()
            .map(|(k, v)| (k, Task::Wasm(v)))
            .collect(),
        &token,
        Arc::new(Semaphore::new(parallelism)),
    )?;
    let listener = TcpListener::bind(address).await?;
    eprintln!(
        "Truman listening on http://{} ({parallelism} slots)",
        listener.local_addr()?
    );
    axum::serve(listener, router)
        .with_graceful_shutdown(truman_service::shutdown())
        .await?;
    Ok(())
}
