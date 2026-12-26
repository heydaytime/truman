#![doc = include_str!("../README.md")]
mod workspace;
use anyhow::Result;
use serde::Serialize;
use serde_json::Value;
use std::path::Path;
pub use truman_sandbox::{Cancellation, Files, Limits, Sandbox};
pub use workspace::{Conflict, FileInfo, Listing, Snapshot, State, Workspace, WorkspaceLimits};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub revision: u64,
    pub output: String,
    pub fuel_used: u64,
}

pub struct TrumanBox {
    pub workspace: Workspace,
    sandbox: Sandbox,
}

impl TrumanBox {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        Ok(Self::new(Workspace::open(path)?, Sandbox::new()?))
    }

    /// Clone a precompiled sandbox across boxes to share engine setup.
    pub fn new(workspace: Workspace, sandbox: Sandbox) -> Self {
        Self { workspace, sandbox }
    }

    pub fn run(&mut self, code: &str, limits: Limits) -> Result<Receipt> {
        self.run_with_tools(code, limits, &[], |_, _| anyhow::bail!("no tools granted"))
    }

    /// A successful script publishes one atomic file revision. No workspace
    /// lock is held during tool calls. External tool side effects cannot roll back.
    pub fn run_with_tools<F>(
        &mut self,
        code: &str,
        mut limits: Limits,
        tools: &[&str],
        call: F,
    ) -> Result<Receipt>
    where
        F: FnMut(&str, Value) -> Result<Value>,
    {
        let state = self.workspace.load()?;
        limits.storage_bytes = limits.storage_bytes.min(self.workspace.limits().max_bytes);
        let outcome = self
            .sandbox
            .run_with_tools(code, &state.files, limits, tools, call)?;
        let revision = self.workspace.commit(state.revision, &outcome.files)?;
        Ok(Receipt {
            revision,
            output: outcome.output,
            fuel_used: outcome.fuel_used,
        })
    }
}
