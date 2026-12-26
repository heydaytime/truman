//! Pure placement planner shared by native clients and browsers. No I/O.
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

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

fn estimate(bytes: usize, t: &Target) -> Result<f64, String> {
    let p = &t.profile;
    let local = t.name == DEVICE;
    let base = p.base_ms.unwrap_or(if local { 0.0 } else { 35.0 });
    let rate = p.ms_per_kib.unwrap_or(if local { 0.15 } else { 0.02 });
    let upload = p.upload_mbps.unwrap_or(20.0);
    let ms = base
        + bytes as f64 / 1024.0 * rate
        + if local {
            0.0
        } else {
            bytes as f64 * 0.008 / upload
        };
    if !ms.is_finite() || !upload.is_finite() || base < 0.0 || rate < 0.0 || upload <= 0.0 {
        return Err(format!("invalid timing profile for {}", t.name));
    }
    Ok(ms)
}

pub fn plan(req: Request) -> Result<Decision, String> {
    if req.bytes > truman_guest::MAX_BYTES {
        return Err("input exceeds 1 MiB".into());
    }
    let budget = req.policy.local_budget_ms.unwrap_or(25.0);
    if !budget.is_finite() || budget < 0.0 {
        return Err("invalid localBudgetMs".into());
    }
    let mut names = BTreeSet::new();
    let mut eligible = Vec::new();
    for target in &req.targets {
        let name = &target.name;
        if name.is_empty()
            || matches!(name.as_str(), "auto" | "preferDevice")
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
            || !names.insert(name)
        {
            return Err(format!("invalid or duplicate target name: {name}"));
        }
        let ms = estimate(req.bytes, target)?;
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
        eligible.push(Decision {
            target: name.clone(),
            estimated_ms: ms,
            reason: String::new(),
        });
    }
    let local = eligible.iter().find(|d| d.target == DEVICE);
    let (chosen, reason) = match req.placement.as_str() {
        "auto" if local.is_some_and(|d| d.estimated_ms <= budget) => (local, "within local budget"),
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
    decision.reason = reason.into();
    Ok(decision)
}

truman_guest::export!(plan);
