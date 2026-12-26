//! Paired local timings for the routing lab, using the demo's dispatcher and executors.
use super::{Candidate, DIM, Dispatcher, Options, Rankings, generated, gpu, registered, sample};
use serde_json::{Value, json};
use std::{
    env,
    fs::File,
    io::{BufWriter, Write},
    path::Path,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use truman::{compact::Batch, planner::ExecutionPlan};
mod live;

const K: usize = 5;
const CALIBRATION: &[(usize, usize)] = &[(512, 1), (131072, 64)];
const TRIAL: &[(usize, usize)] = &[
    (1024, 1),
    (16384, 8),
    (65536, 8),
    (16384, 64),
    (262144, 16),
    (262144, 64),
];

#[derive(Clone, Copy, Debug, PartialEq)]
struct Schedule {
    rows: usize,
    queries: usize,
    gpu_first: [bool; 2],
}

fn schedule(shapes: &[(usize, usize)], n: usize, seed: &mut u32) -> Vec<Schedule> {
    let mut cases: Vec<_> = shapes
        .iter()
        .map(|&(rows, queries)| Schedule {
            rows,
            queries,
            gpu_first: [sample(seed) & 1 == 0, sample(seed) & 1 == 0],
        })
        .collect();
    let mut order = Vec::with_capacity(cases.len() * n);
    for _ in 0..n {
        for i in (1..cases.len()).rev() {
            cases.swap(i, sample(seed) as usize % (i + 1));
        }
        order.extend_from_slice(&cases);
        for case in &mut cases {
            case.gpu_first = case.gpu_first.map(|first| !first);
        }
    }
    order
}

fn routes<'a>(
    rows: &'a [u8],
    queries: usize,
    gpu: &gpu::Gpu,
    index: &'a gpu::Index<'a>,
    slots: Option<u32>,
) -> Result<(Dispatcher<'a, Rankings>, Vec<Candidate>), String> {
    let (dispatch, mut profiles) = registered(rows, queries, K, Some((gpu, index)))?;
    if let Some(slots) = slots {
        profiles[0].slots = slots;
        dispatch.refresh(profiles[0].clone())?;
    }
    Ok((dispatch, profiles))
}

fn request(rows: usize, input: &[u8], cpu: &Candidate) -> Options {
    Options {
        work_units: (input.len() / DIM * rows) as u32,
        max_parallelism: cpu.max_parallelism,
        ..Default::default()
    }
}

fn shape(options: &[ExecutionPlan], bytes: u64) -> Result<Batch, String> {
    let cpu = options
        .iter()
        .find(|p| p.implementation == "cpu")
        .ok_or("missing CPU option")?;
    Ok(Batch {
        invocations: cpu.parallelism,
        largest_input_bytes: bytes,
    })
}

fn pair(
    dispatch: &Dispatcher<'_, Rankings>,
    profiles: &[Candidate],
    input: &[u8],
    rows: usize,
    gpu_first: bool,
    source: &str,
) -> Result<(Value, Vec<Value>, Rankings), String> {
    let batch = input.len() / DIM;
    let request = request(rows, input, &profiles[0]);
    let choices = dispatch.preview_choices(input.len() as u64, request.clone())?;
    if choices.options.len() != 2 || choices.options.iter().any(|p| p.measured) {
        return Err("expected two eligible routes without history".into());
    }
    let mut options = Vec::new();
    for plan in &choices.options {
        let profile = profiles
            .iter()
            .find(|p| p.target == plan.target && p.implementation == plan.implementation)
            .ok_or("missing candidate profile")?;
        let mut option = json!(plan);
        option["resources"] = json!(profile);
        options.push(option);
    }
    let calls = shape(&choices.options, input.len() as u64)?;
    let context = json!({
        "operation": "vector", "version": format!("i8-{DIM}-k{K}-v1"), "source": source,
        "bytes": input.len(), "largestInputBytes": calls.largest_input_bytes, "invocations": calls.invocations,
        "workUnits": request.work_units, "options": options,
    });
    let mut measurements = Vec::new();
    let mut reference = None;
    for i in [usize::from(gpu_first), usize::from(!gpu_first)] {
        let out = dispatch.run_bytes(
            input,
            Options {
                implementation: Some(profiles[i].implementation.clone()),
                ..request.clone()
            },
        )?;
        dispatch.reset_history();
        let actual = out.plan;
        if !choices.options.iter().any(|p| {
            p.target == actual.target
                && p.implementation == actual.implementation
                && p.parallelism == actual.parallelism
        }) || actual.implementation != profiles[i].implementation
            || actual.measured
        {
            return Err("pinned route did not match the pre-execution choices".into());
        }
        if out.value.len() != batch || out.value.iter().any(|r| r.len() != K) {
            return Err("incorrect ranking dimensions".into());
        }
        if let Some(expected) = &reference {
            if expected != &out.value {
                return Err("CPU and GPU rankings differ".into());
            }
        } else {
            reference = Some(out.value);
        }
        measurements.push(json!({
            "target": actual.target, "implementation": actual.implementation,
            "parallelism": actual.parallelism, "elapsedMs": out.elapsed_ms,
            "status": "ok", "sentBytes": 0,
        }));
    }
    Ok((context, measurements, reference.ok_or("missing reference")?))
}

fn identifier(key: &str, default: String) -> Result<String, String> {
    let value = env::var(key).unwrap_or(default);
    if !(1..=128).contains(&value.len())
        || !value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
    {
        return Err(format!("invalid {key}"));
    }
    Ok(value)
}

pub fn run(args: &[String]) -> Result<Value, String> {
    if !matches!(args.len(), 2 | 4) || args[0] != "--out" || args[1].is_empty() {
        return Err(
            "usage: truman-vector trace --out FILE [--model FILE | --strategy auto|cpu|gpu]".into(),
        );
    }
    let mut live = live::Experiment::parse(&args[2..])?;
    let path = Path::new(&args[1]);
    let n = super::repetitions(8)?;
    let cpu_slots = env::var("BENCH_CPU_SLOTS")
        .ok()
        .map(|value| value.parse::<u32>())
        .transpose()
        .map_err(|_| "invalid BENCH_CPU_SLOTS")?;
    if let Some(slots) = cpu_slots {
        let max = std::thread::available_parallelism()
            .map_err(|e| e.to_string())?
            .get()
            .min(32);
        if !(1..=max as u32).contains(&slots) {
            return Err(format!("BENCH_CPU_SLOTS must be 1–{max}"));
        }
    }
    let seed: u32 = env::var("BENCH_SEED")
        .unwrap_or_else(|_| "1".into())
        .parse()
        .map_err(|_| "invalid BENCH_SEED")?;
    let mut order = (seed ^ 0x125a_9423).max(1);
    let mut fixture = (seed ^ 0xe543_49ca).max(1);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?;
    let session = identifier(
        "BENCH_SESSION",
        format!("vector-{}-{}", now.as_nanos(), std::process::id()),
    )?;
    let source = identifier(
        "BENCH_SOURCE",
        format!("{}.{}", env::consts::OS, env::consts::ARCH),
    )?;
    let gpu = gpu::discover(262144, 64, K).map_err(|e| format!("GPU required: {e}"))?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let file = File::create_new(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut writer = BufWriter::new(file);
    let start = Instant::now();
    let mut seq = 0;
    let calibration = n.min(4);
    let session_rows = 2 * (calibration * CALIBRATION.len() + n * TRIAL.len());
    for (phase, shapes, rounds) in [
        ("calibration", CALIBRATION, calibration),
        ("trial", TRIAL, n),
    ] {
        for case in schedule(shapes, rounds, &mut order) {
            if start.elapsed() > Duration::from_secs(600) {
                return Err("vector sweep exceeded ten minutes".into());
            }
            let rows = generated(&mut fixture, case.rows);
            let index = gpu::Index::new(&gpu, &rows, case.queries, K);
            let (dispatch, mut profiles) = routes(&rows, case.queries, &gpu, &index, cpu_slots)?;
            for (temperature, condition) in ["cold-index", "warm-index"].into_iter().enumerate() {
                if temperature == 1 {
                    profiles[1].warm = true;
                    dispatch.refresh(profiles[1].clone())?;
                }
                let queries = generated(&mut fixture, case.queries);
                let mut selected = None;
                if phase == "trial"
                    && let Some(test) = &mut live
                {
                    selected =
                        Some(test.run(&rows, &queries, &gpu, cpu_slots, temperature == 1)?);
                }
                let (context, measurements, reference) = pair(
                    &dispatch,
                    &profiles,
                    &queries,
                    case.rows,
                    case.gpu_first[temperature],
                    &source,
                )?;
                let condition = cpu_slots
                    .map_or_else(|| condition.to_owned(), |s| format!("{condition}.slots{s}"));
                let mut row = json!({
                    "schema": 1, "session": session, "sessionRows": session_rows, "seq": seq, "phase": phase,
                    "condition": condition, "context": context, "measurements": measurements,
                });
                if let Some(result) = selected {
                    if result.rankings != reference {
                        return Err("live result differs from checked CPU and GPU rankings".into());
                    }
                    if let Some(ranking) = result.ranking {
                        let plan = &context["options"][ranking.index];
                        for key in ["target", "implementation", "parallelism"] {
                            if plan[key] != result.measurement[key] {
                                return Err("live plan differs from the eligible option".into());
                            }
                        }
                        row["ranking"] = json!(ranking);
                    }
                    row["auto"] = result.measurement;
                }
                writeln!(writer, "{row}").map_err(|e| e.to_string())?;
                seq += 1;
            }
        }
    }
    writer.flush().map_err(|e| e.to_string())?;
    Ok(json!({
        "gpu": gpu.name, "source": source, "session": session, "n": n, "seed": seed, "cpuSlotLimit": cpu_slots,
        "live": live.as_ref().map(|test| test.summary()),
        "verified": true, "calibrationPairs": 2 * calibration * CALIBRATION.len(),
        "trialPairs": 2 * n * TRIAL.len(), "elapsedMs": start.elapsed().as_secs_f64() * 1000.0,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_shape_and_temperature_balances_the_starting_executor() {
        let order = schedule(TRIAL, 10, &mut 99);
        assert_eq!(order, schedule(TRIAL, 10, &mut 99));
        assert_ne!(order, schedule(TRIAL, 10, &mut 98));
        for &(rows, queries) in TRIAL {
            let cases: Vec<_> = order
                .iter()
                .filter(|c| c.rows == rows && c.queries == queries)
                .collect();
            assert_eq!(cases.len(), 10);
            for temperature in 0..2 {
                assert_eq!(cases.iter().filter(|c| c.gpu_first[temperature]).count(), 5);
            }
        }
    }

    #[test]
    fn pins_match_plans_without_history_and_disagreement_is_fatal() {
        // Each CPU shard receives the entire two-query buffer.
        let input = generated(&mut 11, 2);
        let profiles = [
            Candidate {
                cpus: 4,
                slots: 4,
                max_parallelism: 4,
                ms_per_unit: 0.1,
                ..Candidate::new("device", "cpu", true, 64)
            },
            Candidate::new("other", "gpu", true, 64),
        ];
        for mismatch in [false, true] {
            let mut d = Dispatcher::new(Default::default());
            for profile in &profiles {
                let score = i32::from(mismatch && profile.implementation == "gpu");
                d.register(profile.clone(), move |_, _| {
                    Ok(vec![vec![(0, score); K]; 2])
                })
                .unwrap();
            }
            for first in [false, true] {
                let result = pair(&d, &profiles, &input, 100, first, "test");
                assert!(d.diagnostics().is_empty());
                if mismatch {
                    assert_eq!(result.unwrap_err(), "CPU and GPU rankings differ");
                    continue;
                }
                let (context, measurements, _) = result.unwrap();
                let cpu_first = usize::from(first);
                assert_eq!(measurements[cpu_first]["implementation"], "cpu");
                assert_eq!(measurements[cpu_first]["parallelism"], 4);
                assert_eq!(measurements[1 - cpu_first]["parallelism"], 1);
                assert_eq!(context["invocations"], 4);
                assert_eq!(context["largestInputBytes"], input.len());
                assert_eq!(context["workUnits"], 200);
                assert_eq!(context["bytes"], input.len());
                assert!(
                    context["options"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .all(|p| p["measured"] == false)
                );
            }
        }
    }
}
