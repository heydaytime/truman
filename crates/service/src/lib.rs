/// Stop accepting work before draining admitted calls.
pub async fn shutdown() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate()).expect("register SIGTERM handler");
        tokio::select! {
            result=tokio::signal::ctrl_c()=>result.expect("register SIGINT handler"),
            _=term.recv()=>(),
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c()
        .await
        .expect("register Ctrl-C handler");
}
