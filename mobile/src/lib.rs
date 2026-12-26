//! Native binding for the same task and policy engine used by the Rust SDK.
mod logs;

use invoices::{Duplicate, Invoice, Report as InvoiceSummary};
use itinerary::{Point, Route};
use std::sync::Arc;
use truman::Decision;
pub type RouteReport = truman::Run<Route>;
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

#[uniffi::remote(Record)]
pub struct Point {
    pub x: i32,
    pub y: i32,
}

#[uniffi::remote(Record)]
pub struct Route {
    pub order: Vec<u32>,
    pub distance: u32,
}

#[uniffi::remote(Record)]
pub struct RouteReport {
    pub decision: Decision,
    pub value: Route,
}

#[derive(Clone, Copy, PartialEq, uniffi::Enum)]
pub enum TrumanTask {
    Invoices,
    Itinerary,
    Triage,
}

impl From<String> for TrumanError {
    fn from(detail: String) -> Self {
        Self::Execution { detail }
    }
}

/// Each instance owns one task's permissions, connection pool and timing history.
/// Hold it across calls, and run blocking methods off the UI thread.
#[derive(uniffi::Object)]
pub struct TaskClient {
    task: TrumanTask,
    client: truman::Client,
}

#[uniffi::export]
impl TaskClient {
    #[uniffi::constructor(default(config = "{}"))]
    pub fn new(task: TrumanTask, config: String) -> Result<Arc<Self>, TrumanError> {
        let mut config: truman::Config =
            serde_json::from_str(&config).map_err(|e| e.to_string())?;
        let client = match task {
            TrumanTask::Invoices => truman::Client::new(
                include_str!("../../dist/invoices/manifest.json"),
                config,
                invoices::execute,
            ),
            TrumanTask::Itinerary => truman::Client::new(
                include_str!("../../dist/itinerary/manifest.json"),
                config,
                itinerary::execute,
            ),
            TrumanTask::Triage => {
                // Even a caller-supplied pin cannot make raw logs leave the device.
                config.remotes.clear();
                truman::Client::new(
                    include_str!("../../dist/triage/manifest.json"),
                    config,
                    triage::execute,
                )
            }
        }?;
        Ok(Arc::new(Self { task, client }))
    }

    #[uniffi::method(default(placement = "auto"))]
    pub fn find_duplicates(
        &self,
        invoices: Vec<Invoice>,
        placement: String,
    ) -> Result<InvoiceReport, TrumanError> {
        if self.task != TrumanTask::Invoices {
            return Err(TrumanError::Execution {
                detail: "findDuplicates requires the invoices task".into(),
            });
        }
        Ok(self.client.run(&invoices::Batch { invoices }, &placement)?)
    }

    #[uniffi::method(default(placement = "auto"))]
    pub fn shortest_route(
        &self,
        points: Vec<Point>,
        placement: String,
    ) -> Result<RouteReport, TrumanError> {
        if self.task != TrumanTask::Itinerary {
            return Err(TrumanError::Execution {
                detail: "shortestRoute requires the itinerary task".into(),
            });
        }
        let units = itinerary::work_units(points.len())?;
        Ok(self
            .client
            .run_with_work(&itinerary::Trip { points }, &placement, units)?)
    }

    /// Inspect up to 100,000 agent events locally, returning only aggregates.
    pub fn analyze_jsonl(&self, jsonl: String) -> Result<String, TrumanError> {
        if self.task != TrumanTask::Triage {
            return Err(TrumanError::Execution {
                detail: "analyzeJsonl requires the triage task".into(),
            });
        }
        // Check permission and availability before streaming independent local blocks.
        self.client.decide(0, truman::DEVICE)?;
        Ok(logs::analyze(&jsonl)?)
    }

    /// Returns a JSON object with decision and value. Only bundled tasks may execute.
    #[uniffi::method(default(placement = "auto"))]
    pub fn run_json(&self, input: String, placement: String) -> Result<String, TrumanError> {
        if input.len() > truman_guest::MAX_BYTES {
            return Err(TrumanError::Execution {
                detail: "input exceeds 1 MiB".into(),
            });
        }
        match self.task {
            TrumanTask::Invoices => {
                let batch: invoices::Batch =
                    serde_json::from_str(&input).map_err(|e| e.to_string())?;
                serde_json::to_string(&self.find_duplicates(batch.invoices, placement)?)
            }
            TrumanTask::Itinerary => {
                let trip: itinerary::Trip =
                    serde_json::from_str(&input).map_err(|e| e.to_string())?;
                serde_json::to_string(&self.shortest_route(trip.points, placement)?)
            }
            TrumanTask::Triage => {
                let decision = self.client.decide(input.len(), &placement)?;
                let task = serde_json::from_str(&input).map_err(|_| TrumanError::Execution {
                    detail: "expected a triage scan or windows object".into(),
                })?;
                let value = triage::triage(task)?;
                serde_json::to_string(&truman::Run { decision, value })
            }
        }
        .map_err(|e| e.to_string().into())
    }

    #[uniffi::method(default(placement = "auto", work_units = None))]
    pub fn decide(
        &self,
        bytes: u32,
        placement: String,
        work_units: Option<u32>,
    ) -> Result<Decision, TrumanError> {
        Ok(self
            .client
            .decide_with_work(bytes as usize, &placement, work_units)?)
    }

    pub fn diagnostics(&self) -> String {
        serde_json::to_string(&self.client.diagnostics()).expect("serializable timing samples")
    }

    pub fn reset_history(&self) {
        self.client.reset_history();
    }
}
