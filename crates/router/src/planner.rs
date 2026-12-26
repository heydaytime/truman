//! Choose one registered implementation and a feasible number of independent lanes.
//! The caller supplies trusted profiles and a snapshot of available resources.
//! Planning is pure. Hosts must reserve resources and enforce execution limits.

use super::{HISTORY_LIMIT, explicit, history::recent_median};
use serde::{Deserialize, Serialize};
use std::{cmp::Ordering, collections::BTreeSet};

pub const MAX_PARALLELISM: u32 = 256;
pub const MAX_CANDIDATES: usize = 128;
const MAX_JS_INTEGER: u64 = (1 << 53) - 1;
const fn one() -> u32 {
    1
}
const fn yes() -> bool {
    true
}
const fn upload_default() -> f64 {
    20.0
}
const fn ttl_default() -> u64 {
    300_000
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Objective {
    #[default]
    Latency,
    Cost,
    PreferLocal,
}

/// Constraints are conjunctive. An explicit pin never relaxes a constraint.
/// Time and cost apply to estimates at admission, not to actual billing.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct Constraints {
    pub local_only: bool,
    #[serde(deserialize_with = "explicit", skip_serializing_if = "Option::is_none")]
    pub allowed_targets: Option<Vec<String>>,
    #[serde(deserialize_with = "explicit", skip_serializing_if = "Option::is_none")]
    pub allowed_implementations: Option<Vec<String>>,
    #[serde(deserialize_with = "explicit", skip_serializing_if = "Option::is_none")]
    pub max_remote_bytes: Option<u64>,
    #[serde(deserialize_with = "explicit", skip_serializing_if = "Option::is_none")]
    pub deadline_ms: Option<f64>,
    #[serde(deserialize_with = "explicit", skip_serializing_if = "Option::is_none")]
    pub max_cost_micros: Option<f64>,
}

/// One approved (target, implementation) pair. Capacity is available now.
/// Each independent lane consumes one slot and all its required resources.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Candidate {
    pub target: String,
    pub implementation: String,
    /// True when the input remains within the application's local trust boundary.
    pub local: bool,
    #[serde(default = "yes")]
    pub available: bool,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(
        default,
        deserialize_with = "explicit",
        skip_serializing_if = "Option::is_none"
    )]
    pub max_input_bytes: Option<u64>,
    #[serde(default = "one")]
    pub slots: u32,
    #[serde(default = "one")]
    pub cpus: u32,
    #[serde(default)]
    pub gpus: u32,
    #[serde(rename = "memoryMiB")]
    pub memory_mib: u32,
    #[serde(rename = "requiredMemoryMiB", default = "one")]
    pub required_memory_mib: u32,
    #[serde(default = "one")]
    pub required_cpus: u32,
    #[serde(default)]
    pub required_gpus: u32,
    #[serde(default = "one")]
    pub max_parallelism: u32,
    #[serde(default)]
    pub warm: bool,
    #[serde(default)]
    pub startup_ms: f64,
    #[serde(default)]
    pub base_ms: f64,
    #[serde(default)]
    pub queue_ms: f64,
    #[serde(default)]
    pub ms_per_unit: f64,
    #[serde(rename = "msPerKiB", default)]
    pub ms_per_kib: f64,
    /// Additional scheduling and aggregation overhead for each extra lane.
    #[serde(default)]
    pub shard_ms: f64,
    #[serde(default = "upload_default")]
    pub upload_mbps: f64,
    /// Currency unit is one millionth of the application's chosen currency.
    #[serde(default)]
    pub cost_micros: f64,
    #[serde(default)]
    pub micros_per_unit: f64,
    #[serde(default)]
    pub micros_per_ms: f64,
}

impl Candidate {
    pub fn new(
        target: impl Into<String>,
        implementation: impl Into<String>,
        local: bool,
        memory_mib: u32,
    ) -> Self {
        Self {
            target: target.into(),
            implementation: implementation.into(),
            local,
            memory_mib,
            available: true,
            capabilities: vec![],
            max_input_bytes: None,
            slots: 1,
            cpus: 1,
            gpus: 0,
            required_memory_mib: 1,
            required_cpus: 1,
            required_gpus: 0,
            max_parallelism: 1,
            warm: false,
            startup_ms: 0.,
            base_ms: 0.,
            queue_ms: 0.,
            ms_per_unit: 0.,
            ms_per_kib: 0.,
            shard_ms: 0.,
            upload_mbps: upload_default(),
            cost_micros: 0.,
            micros_per_unit: 0.,
            micros_per_ms: 0.,
        }
    }

    /// Fixed queue and upload estimate excluded from executor timing samples.
    pub fn overhead_ms(&self, bytes: u64) -> f64 {
        self.queue_ms
            + if self.local {
                0.0
            } else {
                bytes as f64 * 0.008 / self.upload_mbps
            }
    }

    pub fn validate(&self) -> Result<(), String> {
        check_name(&self.target)?;
        check_name(&self.implementation)?;
        check_names(&self.capabilities)?;
        check_lanes(self.max_parallelism)?;
        if self.required_memory_mib == 0 || self.required_cpus == 0 {
            return Err("requiredMemoryMiB and requiredCpus must be positive".into());
        }
        if self.max_input_bytes.is_some_and(|n| n > MAX_JS_INTEGER) {
            return Err("maxInputBytes must be a safe integer".into());
        }
        if !self.upload_mbps.is_finite()
            || self.upload_mbps <= 0.0
            || [
                self.startup_ms,
                self.base_ms,
                self.queue_ms,
                self.ms_per_unit,
                self.ms_per_kib,
                self.shard_ms,
                self.cost_micros,
                self.micros_per_unit,
                self.micros_per_ms,
            ]
            .iter()
            .any(|v| !v.is_finite() || *v < 0.0)
        {
            return Err(format!(
                "invalid timing or cost profile for {}/{}",
                self.target, self.implementation
            ));
        }
        Ok(())
    }

    /// Enforce authorization, data residency and compatibility before scoring.
    fn capacity(&self, req: &PlanRequest) -> Result<u32, String> {
        let policy = &req.policy;
        if policy.local_only && !self.local {
            return Err("local execution required".into());
        }
        if policy
            .allowed_targets
            .as_ref()
            .is_some_and(|set| !set.contains(&self.target))
        {
            return Err("target excluded by policy".into());
        }
        if policy
            .allowed_implementations
            .as_ref()
            .is_some_and(|set| !set.contains(&self.implementation))
        {
            return Err("implementation excluded by policy".into());
        }
        if !self.local && policy.max_remote_bytes.is_some_and(|n| req.bytes > n) {
            return Err("exceeds maxRemoteBytes".into());
        }
        if req.target.as_ref().is_some_and(|name| *name != self.target) {
            return Err("different target pinned".into());
        }
        if req
            .implementation
            .as_ref()
            .is_some_and(|name| *name != self.implementation)
        {
            return Err("different implementation pinned".into());
        }
        if !self.available {
            return Err("unavailable".into());
        }
        if self
            .max_input_bytes
            .is_some_and(|n| req.largest_input_bytes.unwrap_or(req.bytes) > n)
        {
            return Err("exceeds maxInputBytes".into());
        }
        if let Some(name) = req
            .required_capabilities
            .iter()
            .find(|c| !self.capabilities.contains(c))
        {
            return Err(format!("missing capability {name}"));
        }
        let mut lanes = req
            .max_parallelism
            .min(self.max_parallelism)
            .min(req.invocations.unwrap_or(u32::MAX))
            .min(req.work_units);
        for (count, reason) in [
            (self.slots, "no free slots"),
            (self.cpus / self.required_cpus, "insufficient CPUs"),
            (
                self.gpus
                    .checked_div(self.required_gpus)
                    .unwrap_or(u32::MAX),
                "insufficient GPUs",
            ),
            (
                self.memory_mib / self.required_memory_mib,
                "insufficient memory",
            ),
        ] {
            if count == 0 {
                return Err(reason.into());
            }
            lanes = lanes.min(count);
        }
        Ok(lanes)
    }
}

/// One successful measurement. Store executor elapsed time, excluding queue
/// and input transfer. Keep a separate history for each operation and owner.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Measurement {
    pub target: String,
    pub implementation: String,
    pub bytes: u64,
    #[serde(
        default,
        deserialize_with = "explicit",
        skip_serializing_if = "Option::is_none"
    )]
    pub invocations: Option<u32>,
    #[serde(default = "one")]
    pub work_units: u32,
    #[serde(default = "one")]
    pub parallelism: u32,
    #[serde(default)]
    pub warm: bool,
    pub elapsed_ms: f64,
    pub finished_ms: u64,
}

/// Plan metadata. A payload larger than the router ABI is represented by its
/// size. Actual executor input limits are registered on each candidate.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanRequest {
    pub bytes: u64,
    /// A batch invokes a handler once per item. Without this, one invocation per lane.
    #[serde(
        default,
        deserialize_with = "explicit",
        skip_serializing_if = "Option::is_none"
    )]
    pub invocations: Option<u32>,
    #[serde(
        default,
        deserialize_with = "explicit",
        skip_serializing_if = "Option::is_none"
    )]
    pub largest_input_bytes: Option<u64>,
    #[serde(default = "one")]
    pub work_units: u32,
    #[serde(default = "one")]
    pub max_parallelism: u32,
    #[serde(default)]
    pub required_capabilities: Vec<String>,
    #[serde(default)]
    pub policy: Constraints,
    #[serde(
        default,
        deserialize_with = "explicit",
        skip_serializing_if = "Option::is_none"
    )]
    pub target: Option<String>,
    #[serde(
        default,
        deserialize_with = "explicit",
        skip_serializing_if = "Option::is_none"
    )]
    pub implementation: Option<String>,
    #[serde(default)]
    pub objective: Objective,
    pub candidates: Vec<Candidate>,
    #[serde(default)]
    pub history: Vec<Measurement>,
    #[serde(default)]
    pub now_ms: u64,
    #[serde(default = "ttl_default")]
    pub ttl_ms: u64,
}

impl PlanRequest {
    pub fn new(bytes: u64, candidates: Vec<Candidate>) -> Self {
        Self {
            bytes,
            invocations: None,
            largest_input_bytes: None,
            work_units: 1,
            max_parallelism: 1,
            required_capabilities: vec![],
            target: None,
            implementation: None,
            policy: Constraints::default(),
            objective: Objective::default(),
            candidates,
            now_ms: 0,
            ttl_ms: ttl_default(),
            history: vec![],
        }
    }

    fn validate(&self) -> Result<(), String> {
        if self.candidates.is_empty() || self.candidates.len() > MAX_CANDIDATES {
            return Err(format!(
                "register between 1 and {MAX_CANDIDATES} candidates"
            ));
        }
        if self.work_units == 0 {
            return Err("workUnits must be positive".into());
        }
        if self
            .invocations
            .is_some_and(|n| n == 0 || n > self.work_units)
            || self.largest_input_bytes.is_some_and(|size| {
                self.invocations.is_none_or(|n| {
                    size > self.bytes || n == 0 || size < self.bytes.div_ceil(u64::from(n))
                })
            })
        {
            return Err("invalid batch count or largestInputBytes".into());
        }
        check_lanes(self.max_parallelism)?;
        check_names(&self.required_capabilities)?;
        for name in [&self.target, &self.implementation].into_iter().flatten() {
            check_name(name)?;
        }
        let p = &self.policy;
        for list in [&p.allowed_targets, &p.allowed_implementations]
            .into_iter()
            .flatten()
        {
            check_names(list)?;
        }
        if p.deadline_ms.is_some_and(|v| !v.is_finite() || v <= 0.) {
            return Err("deadlineMs must be finite and positive".into());
        }
        if p.max_cost_micros.is_some_and(|v| !v.is_finite() || v < 0.) {
            return Err("maxCostMicros must be finite and nonnegative".into());
        }
        if [
            self.bytes,
            self.now_ms,
            self.ttl_ms,
            p.max_remote_bytes.unwrap_or(0),
        ]
        .into_iter()
        .any(|n| n > MAX_JS_INTEGER)
        {
            return Err("byte counts and timestamps must be safe integers".into());
        }
        if self.history.len() > HISTORY_LIMIT
            || self.history.iter().any(|m| {
                !m.elapsed_ms.is_finite()
                    || m.elapsed_ms < 0.
                    || m.bytes > MAX_JS_INTEGER
                    || m.finished_ms > self.now_ms
                    || m.work_units == 0
                    || m.parallelism == 0
                    || m.parallelism > MAX_PARALLELISM
                    || m.parallelism > m.work_units
                    || m.invocations
                        .is_some_and(|n| n < m.parallelism || n > m.work_units)
                    || check_name(&m.target).is_err()
                    || check_name(&m.implementation).is_err()
            })
        {
            return Err("invalid planner history".into());
        }
        let mut names = BTreeSet::new();
        let mut locations = std::collections::BTreeMap::new();
        for c in &self.candidates {
            c.validate()?;
            if !names.insert((&c.target, &c.implementation)) {
                return Err(format!(
                    "duplicate candidate {}/{}",
                    c.target, c.implementation
                ));
            }
            if locations
                .insert(&c.target, c.local)
                .is_some_and(|local| local != c.local)
            {
                return Err(format!("inconsistent locality for {}", c.target));
            }
        }
        Ok(())
    }

    fn measured(&self, c: &Candidate, lanes: u32) -> Option<f64> {
        let bucket = |n: u64| n.max(1024).next_power_of_two();
        let units = |n: u32| u64::from(n).next_power_of_two();
        recent_median(self.history.iter().rev().filter_map(|m| {
            (m.parallelism == lanes
                && self.invocations == m.invocations
                && m.warm == c.warm
                && m.target == c.target
                && m.implementation == c.implementation
                && self.now_ms - m.finished_ms < self.ttl_ms
                && bucket(self.bytes) == bucket(m.bytes)
                && units(self.work_units) == units(m.work_units))
            .then_some(m.elapsed_ms)
        }))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Rejection {
    pub target: String,
    pub implementation: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionPlan {
    pub target: String,
    pub implementation: String,
    pub local: bool,
    pub parallelism: u32,
    pub estimated_ms: f64,
    pub estimated_cost_micros: f64,
    pub measured: bool,
    pub reason: String,
    /// Ineligible candidates. Feasible alternatives that scored lower are omitted.
    pub rejected: Vec<Rejection>,
}

/// A single admission snapshot. Only latency permits custom ranking.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Choices {
    /// Exactly the same decision as [plan], including all rejections.
    pub selected: ExecutionPlan,
    /// Feasible options in default rank order. [choices] keeps the best
    /// width per implementation. [batch_choices] exposes each feasible width.
    /// The first entry equals `selected`. Alternatives omit the shared rejections.
    pub options: Vec<ExecutionPlan>,
}

fn check_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.len() > 128
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_./:".contains(&b))
    {
        return Err("invalid planner identifier".into());
    }
    Ok(())
}

fn check_names(names: &[String]) -> Result<(), String> {
    let mut unique = BTreeSet::new();
    if names.len() > 128 {
        return Err("too many planner identifiers".into());
    }
    for name in names {
        check_name(name)?;
        if !unique.insert(name) {
            return Err(format!("duplicate planner identifier {name}"));
        }
    }
    Ok(())
}

fn check_lanes(lanes: u32) -> Result<(), String> {
    if !(1..=MAX_PARALLELISM).contains(&lanes) {
        return Err(format!(
            "maxParallelism must be between 1 and {MAX_PARALLELISM}"
        ));
    }
    Ok(())
}

#[derive(Clone, Copy)]
struct Choice<'a> {
    candidate: &'a Candidate,
    lanes: u32,
    elapsed: f64,
    cost: f64,
    measured: bool,
}

impl<'a> Choice<'a> {
    fn estimate(req: &PlanRequest, c: &'a Candidate, lanes: u32) -> Result<Self, String> {
        let width = f64::from(lanes);
        let calls = req.invocations.unwrap_or(lanes);
        let estimate = req.measured(c, lanes);
        let executor = estimate.unwrap_or_else(|| {
            let startup = if c.warm { 0.0 } else { c.startup_ms };
            startup
                + c.base_ms * f64::from(calls.div_ceil(lanes))
                + c.shard_ms * (width - 1.0)
                + c.ms_per_unit * f64::from(req.work_units.div_ceil(lanes))
                + c.ms_per_kib * (req.bytes as f64 / 1024.0 / width)
        });
        let elapsed = c.overhead_ms(req.bytes) + executor;
        let cost = c.cost_micros * f64::from(calls)
            + c.micros_per_ms * executor * width
            + c.micros_per_unit * f64::from(req.work_units);
        if !elapsed.is_finite() || !cost.is_finite() {
            return Err(format!(
                "estimate overflow for {}/{}",
                c.target, c.implementation
            ));
        }
        Ok(Self {
            candidate: c,
            lanes,
            elapsed,
            cost,
            measured: estimate.is_some(),
        })
    }

    fn compare(&self, other: &Self, objective: Objective) -> Ordering {
        let local = other.candidate.local.cmp(&self.candidate.local);
        let cost = self.cost.total_cmp(&other.cost);
        let time = self.elapsed.total_cmp(&other.elapsed);
        match objective {
            Objective::Latency => time.then(cost).then(local),
            Objective::Cost => cost.then(time).then(local),
            Objective::PreferLocal => local.then(time).then(cost),
        }
        .then(self.lanes.cmp(&other.lanes))
        .then(self.candidate.target.cmp(&other.candidate.target))
        .then(
            self.candidate
                .implementation
                .cmp(&other.candidate.implementation),
        )
    }

    fn within_budget(&self, req: &PlanRequest) -> bool {
        let Some(cap) = req.policy.max_cost_micros else {
            return true;
        };
        let c = self.candidate;
        let calls = req.invocations.unwrap_or(self.lanes);
        let fixed =
            c.cost_micros * f64::from(calls) + c.micros_per_unit * f64::from(req.work_units);
        // A fixed fee cannot stand in for a missing time estimate on a metered route.
        self.cost <= cap && (c.micros_per_ms == 0. || self.cost > fixed)
    }

    fn into_plan(self, req: &PlanRequest, reason: &str, rejected: Vec<Rejection>) -> ExecutionPlan {
        let mut reason = reason.to_owned();
        if req.target.is_some() || req.implementation.is_some() {
            reason.push_str(" (pinned)");
        }
        if self.measured {
            reason.push_str(" (measured)");
        }
        ExecutionPlan {
            target: self.candidate.target.clone(),
            implementation: self.candidate.implementation.clone(),
            local: self.candidate.local,
            parallelism: self.lanes,
            estimated_ms: self.elapsed,
            estimated_cost_micros: self.cost,
            measured: self.measured,
            reason,
            rejected,
        }
    }
}

/// Enumerate the feasible lane counts of each approved implementation. A
/// wider split can miss a cost or time budget even when a narrower one fits.
pub fn plan(req: &PlanRequest) -> Result<ExecutionPlan, String> {
    evaluate(req, None, false)
}

/// Return the admissible decisions a latency predictor can rank. Cost and
/// locality objectives expose only the default winner.
pub fn choices(req: &PlanRequest) -> Result<Choices, String> {
    rank(req, false)
}

/// Rank lane counts as well as implementations for a batch of independent
/// invocations. Refuse an oversized set rather than biasing it by truncation.
pub fn batch_choices(req: &PlanRequest) -> Result<Choices, String> {
    if req.invocations.is_none() {
        return Err("ranking batch widths requires invocations".into());
    }
    rank(req, true)
}

fn rank(req: &PlanRequest, widths: bool) -> Result<Choices, String> {
    let mut ranked = Vec::new();
    let selected = evaluate(
        req,
        (req.objective == Objective::Latency).then_some(&mut ranked),
        widths,
    )?;
    ranked.sort_unstable_by(|a, b| a.compare(b, req.objective));
    let mut options = Vec::with_capacity(ranked.len().max(1));
    options.push(selected.clone());
    // Each rejection may contain two full identifiers. Sharing them on the
    // selected plan keeps the Wasm response linear in the number of candidates.
    for choice in ranked.into_iter().skip(1) {
        options.push(choice.into_plan(req, "eligible alternative", vec![]));
    }
    Ok(Choices { selected, options })
}

fn evaluate<'a>(
    req: &'a PlanRequest,
    mut ranked: Option<&mut Vec<Choice<'a>>>,
    widths: bool,
) -> Result<ExecutionPlan, String> {
    req.validate()?;
    let mut rejected = vec![];
    let mut best: Option<Choice<'_>> = None;
    for c in &req.candidates {
        let mut reject = |reason| {
            rejected.push(Rejection {
                target: c.target.clone(),
                implementation: c.implementation.clone(),
                reason,
            })
        };
        let lanes = match c.capacity(req) {
            Ok(n) => n,
            Err(reason) => {
                reject(reason);
                continue;
            }
        };
        let mut fits_cost = false;
        let mut fits_deadline = false;
        let mut feasible: Option<Choice<'_>> = None;
        for n in 1..=lanes {
            let choice = Choice::estimate(req, c, n)?;
            let cost_ok = choice.within_budget(req);
            let time_ok = req.policy.deadline_ms.is_none_or(|v| choice.elapsed <= v);
            fits_cost |= cost_ok;
            fits_deadline |= time_ok;
            if !cost_ok || !time_ok {
                continue;
            }
            if widths && let Some(list) = &mut ranked {
                if list.len() >= MAX_CANDIDATES {
                    return Err(format!(
                        "more than {MAX_CANDIDATES} feasible batch options, reduce maxParallelism or disable rankWidths"
                    ));
                }
                list.push(choice);
            }
            if feasible
                .as_ref()
                .is_none_or(|b| choice.compare(b, req.objective).is_lt())
            {
                feasible = Some(choice);
            }
        }
        if let Some(choice) = feasible {
            if !widths && let Some(list) = &mut ranked {
                list.push(choice);
            }
            if best
                .as_ref()
                .is_none_or(|b| choice.compare(b, req.objective).is_lt())
            {
                best = Some(choice);
            }
        } else {
            reject(
                match (fits_cost, fits_deadline) {
                    (false, false) => "exceeds maxCostMicros and deadlineMs",
                    (false, true) => "exceeds maxCostMicros",
                    (true, false) => "exceeds deadlineMs",
                    (true, true) => "no parallelism meets both maxCostMicros and deadlineMs",
                }
                .into(),
            );
        }
    }
    let Some(best) = best else {
        let causes = rejected
            .iter()
            .map(|r| format!("{}/{} ({})", r.target, r.implementation, r.reason))
            .collect::<Vec<_>>()
            .join(", ");
        return Err(format!("no eligible implementation: {causes}"));
    };
    let reason = match req.objective {
        Objective::Latency => "lowest estimated time",
        Objective::Cost => "lowest estimated cost",
        Objective::PreferLocal if best.candidate.local => "local preferred",
        Objective::PreferLocal => "no eligible local implementation",
    };
    Ok(best.into_plan(req, reason, rejected))
}
