//! Native binding for the same task and policy engine used by the Rust SDK.
use invoices::{Duplicate, Invoice, Report as InvoiceSummary};
use truman::Decision;
pub type InvoiceReport = truman::Run<InvoiceSummary>;

uniffi::setup_scaffolding!();

#[uniffi::remote(Record)]
pub struct Invoice {
    pub id: String,
    pub vendor: String,
    pub number: String,
    pub cents: u64,
}

#[uniffi::remote(Record)]
pub struct Duplicate {
    pub original: String,
    pub duplicate: String,
}

#[uniffi::remote(Record)]
pub struct InvoiceSummary {
    pub duplicates: Vec<Duplicate>,
    pub total_duplicate_cents: u64,
}

#[uniffi::remote(Record)]
pub struct Decision {
    pub target: String,
    pub estimated_ms: f64,
    pub reason: String,
}

#[uniffi::remote(Record)]
pub struct InvoiceReport {
    pub decision: Decision,
    pub value: InvoiceSummary,
}

#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum TrumanError {
    #[error("{detail}")]
    Execution { detail: String },
}

/// Synchronous. Invoke off the UI thread. Config is the Rust client's JSON configuration.
/// With the default config no remote endpoint is registered.
#[uniffi::export(default(config = "{}", placement = "auto"))]
pub fn find_duplicates(
    invoices: Vec<Invoice>,
    config: String,
    placement: String,
) -> Result<InvoiceReport, TrumanError> {
    let config = serde_json::from_str(&config).map_err(|error| TrumanError::Execution {
        detail: error.to_string(),
    })?;
    truman::Client::new(
        include_str!("../../dist/manifest.json"),
        config,
        invoices::execute,
    )
    .and_then(|client| client.run(&invoices::Batch { invoices }, &placement))
    .map_err(|detail| TrumanError::Execution { detail })
}
