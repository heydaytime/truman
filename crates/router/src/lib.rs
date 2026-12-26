//! Pure placement planner shared by native clients and browsers. No I/O.
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

mod history;
pub mod planner;
pub use history::{Adaptive, HISTORY_LIMIT, History, Observation};

pub const DEVICE: &str = "device";

// A malformed constraint must never silently broaden permission to send data.
fn explicit<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Policy {
    #[serde(
        default,
        deserialize_with = "explicit",
        skip_serializing_if = "Option::is_none"
    )]
    pub allowed: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "explicit",
        skip_serializing_if = "Option::is_none"
    )]
    pub max_remote_bytes: Option<usize>,
    #[serde(
        default,
        deserialize_with = "explicit",
        skip_serializing_if = "Option::is_none"
    )]
    pub local_budget_ms: Option<f64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Profile {
    #[serde(
        default,
        deserialize_with = "explicit",
        skip_serializing_if = "Option::is_none"
    )]
    pub available: Option<bool>,
    pub base_ms: Option<f64>,
    #[serde(rename = "msPerKiB")]
    pub ms_per_kib: Option<f64>,
    pub upload_mbps: Option<f64>,
    pub ms_per_unit: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Target {
    pub name: String,
    #[serde(flatten)]
    pub profile: Profile,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub bytes: usize,
    #[serde(default = "automatic")]
    pub placement: String,
    #[serde(default)]
    pub policy: Policy,
    pub targets: Vec<Target>,
}

fn automatic() -> String {
    "auto".into()
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Decision {
    pub target: String,
    pub estimated_ms: f64,
    pub reason: String,
}

fn estimate(bytes: usize, work_units: Option<u32>, t: &Target) -> Result<f64, String> {
    let p = &t.profile;
    let local = t.name == DEVICE;
    let base = p.base_ms.unwrap_or(if local { 0.0 } else { 35.0 });
    let rate = p.ms_per_kib.unwrap_or(if local { 0.15 } else { 0.02 });
    let upload = p.upload_mbps.unwrap_or(20.0);
    let unit_rate = p.ms_per_unit.unwrap_or(0.0);
    let ms = base
        + f64::from(work_units.unwrap_or(0)) * unit_rate
        + bytes as f64 / 1024.0 * rate
        + if local {
            0.0
        } else {
            bytes as f64 * 0.008 / upload
        };
    if !ms.is_finite()
        || !upload.is_finite()
        || base < 0.0
        || rate < 0.0
        || unit_rate < 0.0
        || upload <= 0.0
    {
        return Err(format!("invalid timing profile for {}", t.name));
    }
    Ok(ms)
}

pub fn plan(req: Request) -> Result<Decision, String> {
    plan_with_history(req, Adaptive::default(), &History::default(), 0, 0, None)
}

/// Time is monotonic milliseconds since client creation. Only the browser's
/// serialized device worker has a backlog; native callers pass zero.
pub fn plan_with_history(
    req: Request,
    adaptive: Adaptive,
    history: &History,
    now_ms: u64,
    pending_device: u32,
    work_units: Option<u32>,
) -> Result<Decision, String> {
    history.check()?;
    if work_units == Some(0) {
        return Err("workUnits must be positive".into());
    }
    if req.bytes > truman_guest::MAX_BYTES {
        return Err("input exceeds 1 MiB".into());
    }
    let budget = req.policy.local_budget_ms.unwrap_or(25.0);
    if !budget.is_finite() || budget < 0.0 {
        return Err("invalid localBudgetMs".into());
    }
    let mut names = BTreeSet::new();
    let mut eligible = Vec::new();
    let mut sample_device = false;
    for target in &req.targets {
        let name = &target.name;
        if name.is_empty()
            || name.len() > 128
            || matches!(name.as_str(), "auto" | "preferDevice")
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
            || !names.insert(name)
        {
            return Err(format!("invalid or duplicate target name: {name}"));
        }
        let mut ms = estimate(req.bytes, work_units, target)?;
        if target.profile.available == Some(false)
            || req
                .policy
                .allowed
                .as_ref()
                .is_some_and(|a| !a.contains(name))
            || (name != DEVICE
                && req
                    .policy
                    .max_remote_bytes
                    .is_some_and(|max| req.bytes > max))
        {
            continue;
        }
        let mut reason = String::new();
        if adaptive.enabled {
            if name != DEVICE
                && matches!(req.placement.as_str(), "auto" | "preferDevice")
                && history.cooling(name, now_ms, adaptive.cooldown_ms)
            {
                continue;
            }
            if let Some(measured) =
                history.measured(name, req.bytes, work_units, now_ms, adaptive.ttl_ms)
            {
                ms = measured;
                reason.push_str(" (measured)");
            } else if name == DEVICE && pending_device == 0 {
                sample_device = adaptive.sample_device && adaptive.ttl_ms > 0;
            }
            if name == DEVICE && pending_device > 0 {
                ms *= 1.0 + f64::from(pending_device);
                if !ms.is_finite() {
                    return Err("invalid queue estimate".into());
                }
                reason.push_str(" (queued)");
            }
        }
        eligible.push(Decision {
            target: name.clone(),
            estimated_ms: ms,
            reason,
        });
    }
    let local = eligible.iter().find(|d| d.target == DEVICE);
    let (chosen, reason) = match req.placement.as_str() {
        "auto" if local.is_some_and(|d| d.estimated_ms <= budget) => (local, "within local budget"),
        "auto" if sample_device => (local, "sampling device"),
        "preferDevice" if local.is_some() => (local, "device preferred"),
        "auto" | "preferDevice" => (
            eligible.iter().min_by(|a, b| {
                a.estimated_ms
                    .total_cmp(&b.estimated_ms)
                    .then_with(|| (a.target != DEVICE).cmp(&(b.target != DEVICE)))
            }),
            "lowest estimated time",
        ),
        pin => (
            eligible.iter().find(|d| d.target == pin),
            "explicit placement",
        ),
    };
    let mut decision = chosen
        .ok_or_else(|| format!("no eligible target for {}", req.placement))?
        .clone();
    decision.reason.insert_str(0, reason);
    Ok(decision)
}

// The original stateless JSON request is also a valid empty-history call.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Invocation {
    #[serde(default)]
    adaptive: Adaptive,
    #[serde(default)]
    history: History,
    #[serde(default)]
    now_ms: u64,
    #[serde(default)]
    pending_device: u32,
    work_units: Option<u32>,
    #[serde(flatten)]
    request: Request,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PlanEnvelope {
    plan: planner::PlanRequest,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ChoicesEnvelope {
    choices: planner::PlanRequest,
    #[serde(default, rename = "rankWidths")]
    rank_widths: bool,
}

#[derive(Deserialize)]
#[serde(
    untagged,
    expecting = "expected a placement request, {plan: {...}} or {choices: {...}} with strict fields"
)]
enum Call {
    Route(Invocation),
    Plan(Box<PlanEnvelope>),
    Choices(Box<ChoicesEnvelope>),
}

#[derive(Serialize)]
#[serde(untagged)]
enum Selection {
    Route(Decision),
    Plan(planner::ExecutionPlan),
    Choices(planner::Choices),
}

fn route(call: Call) -> Result<Selection, String> {
    let call = match call {
        Call::Route(call) => call,
        Call::Plan(envelope) => return planner::plan(&envelope.plan).map(Selection::Plan),
        Call::Choices(envelope) => {
            if envelope.rank_widths {
                return planner::batch_choices(&envelope.choices).map(Selection::Choices);
            }
            return planner::choices(&envelope.choices).map(Selection::Choices);
        }
    };
    plan_with_history(
        call.request,
        call.adaptive,
        &call.history,
        call.now_ms,
        call.pending_device,
        call.work_units,
    )
    .map(Selection::Route)
}

truman_guest::export!(route);
