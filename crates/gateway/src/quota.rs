//! One Redis transaction per authorized attempt, no automatic replay.
use anyhow::{Result, ensure};
use axum::http::StatusCode as Status;
use redis::{
    Client, ConnectionAddr,
    aio::{ConnectionManager, ConnectionManagerConfig},
};
use sha2::{Digest, Sha256};
use std::time::Duration;
use tokio::time::timeout;

// Keep the initial expiry through all later attempts, including denied ones.
// SET with EX creates a bounded counter even if the caller dies immediately.
const CHARGE: &str = r#"
local count = redis.call('GET', KEYS[1])
if not count then
    redis.call('SET', KEYS[1], 1, 'EX', 60)
    return 1
end
if tonumber(count) >= tonumber(ARGV[1]) then return 0 end
return redis.call('INCR', KEYS[1])
"#;

const DEADLINE: Duration = Duration::from_millis(500);

/// Shared fixed windows for gateway replicas. Clone to reuse one multiplexed connection.
#[derive(Clone)]
pub struct SharedQuota(ConnectionManager);

impl SharedQuota {
    /// Construct in a Tokio runtime. First use connects lazily.
    pub fn new(url: &str) -> Result<Self> {
        let client = Client::open(url).map_err(|_| anyhow::anyhow!("invalid Redis URL"))?;
        let valid = match client.get_connection_info().addr() {
            ConnectionAddr::TcpTls {
                insecure: false, ..
            } => true,
            ConnectionAddr::Tcp(host, _) => {
                matches!(host.as_str(), "localhost" | "127.0.0.1" | "::1" | "[::1]")
            }
            _ => false,
        };
        ensure!(valid, "Redis requires verified TLS or loopback TCP");
        let options = ConnectionManagerConfig::new()
            .set_connection_timeout(Some(DEADLINE))
            .set_response_timeout(Some(DEADLINE))
            .set_number_of_retries(0);
        let manager = ConnectionManager::new_lazy_with_config(client, options)
            .map_err(|_| anyhow::anyhow!("failed to initialize Redis client"))?;
        Ok(Self(manager))
    }

    /// Check write access with the same script on a separate, expiring key.
    pub async fn ready(&self) -> bool {
        self.attempt("truman:quota:v1:probe", u32::MAX)
            .await
            .is_ok()
    }

    pub(crate) async fn charge(
        &self,
        aud: &str,
        digest: &str,
        subject: &str,
        limit: u32,
    ) -> Result<(), Status> {
        // Identifiers are printable ASCII, so NUL unambiguously separates these fields.
        let hash = Sha256::digest(format!("{aud}\0{digest}\0{subject}"));
        self.attempt(&format!("truman:quota:v1:{hash:x}"), limit)
            .await
    }

    async fn attempt(&self, key: &str, limit: u32) -> Result<(), Status> {
        let mut connection = self.0.clone();
        let mut eval = redis::cmd("EVAL");
        eval.arg(CHARGE).arg(1).arg(key).arg(limit);
        match timeout(DEADLINE, eval.query_async::<u32>(&mut connection)).await {
            Ok(Ok(0)) => Err(Status::TOO_MANY_REQUESTS),
            Ok(Ok(count)) if count <= limit => Ok(()),
            _ => Err(Status::SERVICE_UNAVAILABLE),
        }
    }
}
