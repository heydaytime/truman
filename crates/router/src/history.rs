//! Client-local, bounded observations. No input, output, URL or token is stored.
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;

pub const HISTORY_LIMIT: usize = 64;

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Adaptive {
    pub enabled: bool,
    pub sample_device: bool,
    pub ttl_ms: u64,
    pub cooldown_ms: u64,
}

impl Default for Adaptive {
    fn default() -> Self {
        Self {
            enabled: true,
            sample_device: false,
            ttl_ms: 300_000,
            cooldown_ms: 30_000,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Observation {
    pub target: String,
    pub bytes: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work_units: Option<u32>,
    pub finished_ms: u64,
    /// None marks a transient transport failure. Application errors are never recorded.
    pub elapsed_ms: Option<f64>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(transparent)]
pub struct History(VecDeque<Observation>);

fn bucket(bytes: usize) -> u32 {
    bytes.max(1024).next_power_of_two().ilog2()
}

impl History {
    pub fn len(&self) -> usize {
        self.0.len()
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn observations(&self) -> impl Iterator<Item = &Observation> {
        self.0.iter()
    }

    pub fn record(&mut self, sample: Observation) {
        self.0.push_back(sample);
        while self.0.len() > HISTORY_LIMIT {
            self.0.pop_front();
        }
    }

    pub(crate) fn check(&self) -> Result<(), String> {
        if self.len() > HISTORY_LIMIT
            || self.0.iter().any(|s| {
                s.bytes > truman_guest::MAX_BYTES
                    || s.elapsed_ms.is_some_and(|ms| !ms.is_finite() || ms < 0.0)
            })
        {
            return Err("invalid routing history".into());
        }
        Ok(())
    }

    pub(crate) fn cooling(&self, name: &str, now_ms: u64, cooldown_ms: u64) -> bool {
        self.0
            .iter()
            .rev()
            .find(|s| s.target == name && s.finished_ms <= now_ms)
            .is_some_and(|s| s.elapsed_ms.is_none() && now_ms - s.finished_ms < cooldown_ms)
    }

    pub(crate) fn measured(
        &self,
        name: &str,
        bytes: usize,
        work_units: Option<u32>,
        now_ms: u64,
        ttl_ms: u64,
    ) -> Option<f64> {
        let work_bucket = |units: u32| u32::BITS - units.saturating_sub(1).leading_zeros();
        // The median limits the effect of one slow initialization or network spike.
        recent_median(
            self.0
                .iter()
                .rev()
                .filter(|s| {
                    s.target == name
                        && bucket(s.bytes) == bucket(bytes)
                        && s.work_units.map(work_bucket) == work_units.map(work_bucket)
                        && s.finished_ms <= now_ms
                        && now_ms - s.finished_ms < ttl_ms
                })
                .filter_map(|s| s.elapsed_ms),
        )
    }
}

pub(crate) fn recent_median(times: impl Iterator<Item = f64>) -> Option<f64> {
    let mut times: Vec<_> = times.take(5).collect();
    if times.len() < 2 {
        return None;
    }
    times.sort_by(f64::total_cmp);
    let mid = times.len() / 2;
    if times.len().is_multiple_of(2) {
        Some(times[mid] * 0.5 + times[mid - 1] * 0.5)
    } else {
        Some(times[mid])
    }
}
