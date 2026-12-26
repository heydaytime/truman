//! In-process inference for the portable `truman.compact/1` latency model.
//! Only a [Selection] produced by the dispatcher can be ranked. The dispatcher
//! rechecks the selected index against current constraints and capacity.
//!
//! Load once, then reuse the immutable predictor for each dispatch. The
//! predictor estimates latency and uncertainty from the numeric profiles,
//! workload and optional sensor reports. It does not update the model.
//!
//! ```no_run
//! use truman::{compact::CompactPredictor, dispatch::{Dispatcher, Options}};
//! # fn example(dispatcher: &Dispatcher<'_, ()>, input: &[u8]) -> Result<(), String> {
//! let model = CompactPredictor::load("model.json")?;
//! let result = dispatcher.run_bytes_with_selector(input, Options::default(), |routes| {
//!     Ok(model.rank(routes, Default::default())?.index)
//! })?;
//! # Ok(()) }
//! ```

use crate::dispatch::Selection;
use serde::{Deserialize, Serialize};
use std::{fs::File, io::Read, path::Path};

const LIMIT: usize = 256 * 1024;
const FIELDS: usize = 43;
const HIDDEN: usize = 64;

/// Independent items in the input. A prediction hint cannot relax admission,
/// which always checks the entire native payload.
#[derive(Clone, Copy, Debug)]
pub struct Batch {
    pub invocations: u32,
    pub largest_input_bytes: u64,
}

/// Optional host readings. Busy fractions range from zero to one. Rates
/// correspond to the Box SDK's integer loop and memory-copy probes.
#[derive(Clone, Copy, Debug, Default)]
pub struct MachineSnapshot {
    pub cpu_busy: Option<f64>,
    pub gpu_busy: Option<f64>,
    pub gpu_free_mib: Option<f64>,
    pub free_mib: Option<f64>,
    pub cpus: Option<u32>,
    pub cpu_units_per_ms: Option<f64>,
    pub memory_mib_per_ms: Option<f64>,
    pub age_ms: f64,
}

pub type MachineLookup<'a> = dyn Fn(&str) -> Option<MachineSnapshot> + 'a;

/// Without a batch hint, native execution uses one invocation per reserved
/// lane and the full input size. Sensor lookups should use cached reports.
#[derive(Default)]
pub struct Features<'a> {
    pub batch: Option<Batch>,
    pub machine: Option<&'a MachineLookup<'a>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Prediction {
    /// Estimated typical latency in milliseconds.
    pub ms: f64,
    /// One-sided margin in milliseconds.
    pub uncertainty: f64,
    /// Temperature-scaled probability within this set of eligible routes.
    pub probability_fastest: f64,
}

#[derive(Debug, Serialize)]
pub struct Ranking {
    /// Smallest predicted latency, breaking ties in planner order.
    pub index: usize,
    /// In the same order as [Selection::options].
    pub predictions: Vec<Prediction>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Dense {
    weights: Vec<f64>,
    bias: Vec<f64>,
}

impl Dense {
    fn apply<const N: usize>(&self, input: &[f64]) -> [f64; N] {
        std::array::from_fn(|i| {
            let offset = i * input.len();
            let mut value = self.bias[i];
            for (w, x) in self.weights[offset..offset + input.len()].iter().zip(input) {
                value += w * x;
            }
            if N == HIDDEN {
                value / (1.0 + (-value).exp())
            } else {
                value
            }
        })
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Model {
    format: String,
    center: Vec<f64>,
    spread: Vec<f64>,
    layers: [Dense; 3],
    temperature: f64,
    radius_scale: f64,
}

/// A validated, immutable 43 → 64 → 64 → 2 network. Share it across requests.
pub struct CompactPredictor(Model);

impl CompactPredictor {
    /// Read at most 256 KiB of model data plus one byte to detect oversized files.
    pub fn load(path: impl AsRef<Path>) -> Result<Self, String> {
        let mut bytes = Vec::new();
        File::open(path)
            .and_then(|f| f.take((LIMIT + 1) as u64).read_to_end(&mut bytes))
            .map_err(|e| format!("reading compact model: {e}"))?;
        Self::from_json(&bytes)
    }

    pub fn from_json(data: &[u8]) -> Result<Self, String> {
        if data.len() > LIMIT {
            return Err("compact model exceeds 256 KiB".into());
        }
        let model: Model =
            serde_json::from_slice(data).map_err(|e| format!("invalid compact model: {e}"))?;
        if model.format != "truman.compact/1" {
            return Err("expected a Truman compact model v1".into());
        }
        let valid =
            |xs: &[f64], n| xs.len() == n && xs.iter().all(|x| x.is_finite() && x.abs() <= 1e6);
        if !valid(&model.center, FIELDS)
            || !valid(&model.spread, FIELDS)
            || model.spread.iter().any(|s| *s < 0.25)
            || ![model.temperature, model.radius_scale]
                .iter()
                .all(|x| (0.009..=10.).contains(x))
        {
            return Err("invalid compact normalization or calibration".into());
        }
        for (layer, (width, size)) in
            model
                .layers
                .iter()
                .zip([(FIELDS, HIDDEN), (HIDDEN, HIDDEN), (HIDDEN, 2)])
        {
            if !valid(&layer.bias, size) || !valid(&layer.weights, size * width) {
                return Err("invalid compact layer dimensions or weights".into());
            }
        }
        Ok(Self(model))
    }

    /// Return the ranking's index from [crate::dispatch::Dispatcher::run_with_selector]
    /// to use the recommendation.
    pub fn rank(&self, offered: &Selection<'_>, features: Features<'_>) -> Result<Ranking, String> {
        let m = &self.0;
        let mut predictions = Vec::with_capacity(offered.options.len());
        let mut best = f64::NEG_INFINITY;
        let mut index = 0;
        let mut fastest = f64::INFINITY;
        for i in 0..offered.options.len() {
            let row = numeric(offered, i, &features)?;
            let x: [f64; FIELDS] =
                std::array::from_fn(|j| ((row[j] - m.center[j]) / m.spread[j]).clamp(-6., 6.));
            let a = m.layers[0].apply::<HIDDEN>(&x);
            let b = m.layers[1].apply::<HIDDEN>(&a);
            let [adjustment, raw] = m.layers[2].apply(&b);
            let mu = row[3] + adjustment.clamp(-16., 16.);
            let ms = mu.exp().clamp(0.001, 86_400_000.);
            let radius = raw.min(3.).exp().ln_1p().clamp(0.025, 3.) * m.radius_scale;
            let score = -mu / m.temperature;
            if ms < fastest {
                fastest = ms;
                index = i;
            }
            best = best.max(score);
            predictions.push(Prediction {
                ms,
                uncertainty: ms * radius.exp_m1(),
                probability_fastest: score,
            });
        }
        let mut total = 0.;
        for p in &mut predictions {
            p.probability_fastest = (p.probability_fastest - best).exp();
            total += p.probability_fastest;
        }
        for p in &mut predictions {
            p.probability_fastest /= total;
        }
        Ok(Ranking { index, predictions })
    }
}

// Field order, presence bits and units match learning.neural.encode.
fn numeric(c: &Selection<'_>, i: usize, features: &Features<'_>) -> Result<[f64; FIELDS], String> {
    let r = c.resources[i];
    let width = c.options[i].parallelism;
    let Batch {
        invocations,
        largest_input_bytes,
    } = features.batch.unwrap_or(Batch {
        invocations: width,
        largest_input_bytes: c.bytes,
    });
    if !(width..=4096).contains(&invocations)
        || invocations > c.work_units
        || largest_input_bytes > c.bytes
        || largest_input_bytes < c.bytes.div_ceil(u64::from(invocations))
    {
        return Err("invalid compact batch count, lane width or largest input".into());
    }
    let bytes = c.bytes as f64;
    let calls = f64::from(invocations);
    let lanes = f64::from(width);
    let waves = f64::from(invocations.div_ceil(width));
    let per_lane = f64::from(c.work_units.div_ceil(width));
    let base = r.base_ms * waves;
    let startup = if r.warm { 0. } else { r.startup_ms };
    let compute = r.ms_per_unit * per_lane;
    let copy = r.ms_per_kib * bytes / 1024. / lanes;
    let shard = r.shard_ms * (lanes - 1.);
    let upload = if r.local {
        0.
    } else {
        bytes * 0.008 / r.upload_mbps
    };
    let executor = base + startup + compute + copy + shard;
    let prior = r.queue_ms + upload + if executor > 0. { executor } else { 1. };
    let mut row = [0.; FIELDS];
    row[0] = f64::from(r.local);
    row[1] = f64::from(r.warm);
    row[2] = f64::from(executor > 0.);
    row[3] = prior.clamp(0.001, 86_400_000.).ln();
    let amounts = [
        bytes,
        f64::from(c.work_units),
        calls,
        largest_input_bytes as f64,
        bytes / calls,
        f64::from(c.work_units) / calls,
        lanes,
        per_lane,
        waves,
        f64::from(r.slots),
        f64::from(r.cpus),
        f64::from(r.gpus),
        f64::from(r.memory_mib),
        f64::from(r.required_cpus),
        f64::from(r.required_gpus),
        f64::from(r.required_memory_mib),
    ];
    row[4..20].copy_from_slice(&amounts.map(f64::ln_1p));
    let costs = [base, startup, r.queue_ms, compute, copy, shard, upload];
    row[20..27].copy_from_slice(&costs.map(|x| (100. * x).ln_1p()));
    if let Some(s) = features.machine.and_then(|read| read(&r.target)) {
        if s.cpus == Some(0) {
            return Err("invalid machine CPU count".into());
        }
        let sensors = [
            s.cpu_busy,
            s.gpu_busy,
            s.gpu_free_mib,
            s.free_mib,
            s.cpus.map(f64::from),
            s.cpu_units_per_ms,
            s.memory_mib_per_ms,
            Some(s.age_ms),
        ];
        for (j, value) in sensors.into_iter().enumerate() {
            if let Some(v) = value {
                if !v.is_finite() || v < 0. || (j < 2 && v > 1.) {
                    return Err("invalid machine sensor reading".into());
                }
                row[27 + 2 * j] = 1.;
                row[28 + 2 * j] = if j < 2 { v } else { v.ln_1p() };
            }
        }
    }
    if !prior.is_finite() || row.iter().any(|v| !v.is_finite()) {
        return Err("compact feature overflow".into());
    }
    Ok(row)
}
