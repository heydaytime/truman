//! Only counts cross the boundary between the scanner and the shift detector.
use triage::{Counts, Report, Task, triage};

const MAX_BYTES: usize = 32 * 1024 * 1024;
const BLOCK_SIZE: usize = 100;
const MAX_RUNS: u32 = 100_000;

pub fn analyze(jsonl: &str) -> Result<String, String> {
    if jsonl.len() > MAX_BYTES {
        return Err("agent log exceeds 32 MiB".into());
    }
    let mut totals = Counts::default();
    let mut windows = Vec::new();
    let mut lines = jsonl.split_inclusive('\n').peekable();
    while lines.peek().is_some() {
        if totals.runs == MAX_RUNS {
            return Err("agent log exceeds 100,000 events".into());
        }
        let block = lines.by_ref().take(BLOCK_SIZE).collect();
        let Report::Counts(counts) = triage(Task::Scan(block))
            .map_err(|error| format!("block {}: {error}", windows.len() + 1))?
        else {
            unreachable!("scan returns counts");
        };
        windows.push([counts.runs, counts.failures]);
        totals.runs += counts.runs;
        totals.failures += counts.failures;
        totals.tokens += counts.tokens;
        totals.failed_tokens += counts.failed_tokens;
    }
    if windows.is_empty() {
        return Err("empty agent log".into());
    }
    let Report::Analysis { shift } = triage(Task::Windows(windows.clone()))? else {
        unreachable!("windows returns an analysis");
    };
    Ok(serde_json::json!({"windows": windows, "totals": totals, "shift": shift}).to_string())
}
