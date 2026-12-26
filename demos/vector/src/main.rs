//! One local operation, two trusted implementations, deterministic results.
mod gpu;
#[cfg(test)]
mod tests;
mod trace;

use serde_json::{Value, json};
use std::{cmp::Reverse, collections::BinaryHeap, env, process::ExitCode, thread};
use truman::{
    dispatch::{Dispatcher, Execution, Options},
    planner::{Candidate, Constraints},
};

const DIM: usize = 64;
type Hit = (usize, i32);
type Rankings = Vec<Vec<Hit>>;

fn top(hits: impl IntoIterator<Item = Hit>, k: usize) -> Vec<Hit> {
    // The worst retained match is first. A smaller row id wins a tie.
    let mut kept = BinaryHeap::with_capacity(k + 1);
    for (row, score) in hits {
        let hit = Reverse((score, Reverse(row)));
        if kept.len() < k {
            kept.push(hit);
        } else if hit < kept.peek().copied().unwrap() {
            *kept.peek_mut().unwrap() = hit;
        }
    }
    kept.into_sorted_vec()
        .into_iter()
        .map(|Reverse((score, Reverse(row)))| (row, score))
        .collect()
}

fn dot(row: &[u8; DIM], query: &[u8; DIM]) -> i32 {
    row.iter()
        .zip(query)
        .map(|(&a, &b)| i32::from(a as i8) * i32::from(b as i8))
        .sum()
}

fn cpu(rows: &[u8], queries: &[u8], k: usize, ctx: &Execution<'_>) -> Result<Rankings, String> {
    let n = rows.len() / DIM;
    let width = n.div_ceil(ctx.plan.parallelism as usize);
    let shards: Vec<_> = rows.chunks(width * DIM).enumerate().collect();
    let partial = ctx.parallel_map(&shards, |&(shard, chunk)| {
        Ok(queries
            .as_chunks::<DIM>()
            .0
            .iter()
            .map(|query| {
                let scores = chunk
                    .as_chunks::<DIM>()
                    .0
                    .iter()
                    .enumerate()
                    .map(|(id, row)| (shard * width + id, dot(row, query)));
                top(scores, k)
            })
            .collect::<Rankings>())
    })?;
    // A row outside its own shard's top k cannot enter the global top k.
    Ok((0..queries.len() / DIM)
        .map(|q| top(partial.iter().flat_map(|shard| shard[q].iter().copied()), k))
        .collect())
}

fn sample(state: &mut u32) -> u32 {
    *state ^= *state << 13;
    *state ^= *state >> 17;
    *state ^= *state << 5;
    *state
}

fn generated(state: &mut u32, count: usize) -> Vec<u8> {
    (0..count * DIM).map(|_| sample(state) as u8).collect()
}

fn vectors(rows: usize, queries: usize) -> (Vec<u8>, Vec<u8>) {
    let mut state = 0x125a_9423u32;
    let mut data = generated(&mut state, rows);
    let mut batch = generated(&mut state, queries);
    batch[..DIM].fill(127);
    data[..(rows.min(2) * DIM)].fill(127); // exact tie at the top of query 0
    if rows >= 3 {
        data[2 * DIM..3 * DIM].fill(128); // signed -128
    }
    (data, batch)
}

fn registered<'a>(
    rows: &'a [u8],
    batch: usize,
    k: usize,
    gpu: Option<(&gpu::Gpu, &'a gpu::Index<'a>)>,
) -> Result<(Dispatcher<'a, Rankings>, Vec<Candidate>), String> {
    let n = rows.len() / DIM;
    let cpus = thread::available_parallelism()
        .map_err(|e| e.to_string())?
        .get()
        .min(32)
        .min(n) as u32;
    let mut dispatch = Dispatcher::new(Constraints {
        local_only: true,
        ..Default::default()
    });
    // These are illustrative placement inputs, not measured performance.
    let processor = Candidate {
        slots: cpus,
        cpus,
        max_parallelism: cpus,
        ms_per_unit: 0.00005,
        shard_ms: 0.03,
        ..Candidate::new("device", "cpu", true, 256)
    };
    dispatch.register(processor.clone(), move |input, ctx| {
        cpu(rows, input, k, ctx)
    })?;
    let mut profiles = vec![processor];
    if let Some((gpu, index)) = gpu {
        let profile = Candidate {
            gpus: 1,
            required_gpus: 1,
            required_memory_mib: gpu::required(n, batch, k).div_ceil(1 << 20) as u32,
            startup_ms: 130.,
            ms_per_unit: 0.000001,
            ..Candidate::new("opencl", "gpu", true, gpu.memory_mib)
        };
        dispatch.register(profile.clone(), move |input, _| {
            index
                .search(input)
                .map_err(|e| format!("OpenCL execution: {e}"))
        })?;
        profiles.push(profile);
    }
    Ok((dispatch, profiles))
}

fn repetitions(default: usize) -> Result<usize, String> {
    let repeat = env::var("BENCH_N")
        .unwrap_or_else(|_| default.to_string())
        .parse()
        .map_err(|_| "invalid BENCH_N")?;
    if !(1..=1001).contains(&repeat) {
        return Err("BENCH_N must be 1–1001".into());
    }
    Ok(repeat)
}

fn search(
    mode: &str,
    rows: &[u8],
    queries: &[u8],
    k: usize,
    gpu: Result<gpu::Gpu, String>,
) -> Result<Value, String> {
    if matches!(mode, "gpu" | "verify" | "measure")
        && let Err(reason) = &gpu
    {
        return Err(format!("GPU required: {reason}"));
    }
    let n = rows.len() / DIM;
    let batch = queries.len() / DIM;
    let work = n * batch;
    let available = gpu.as_ref().ok();
    let index = available.map(|g| gpu::Index::new(g, rows, batch, k));
    let (dispatch, profiles) = registered(rows, batch, k, available.zip(index.as_ref()))?;
    let cpus = profiles[0].max_parallelism;
    let run = |pin: &str| {
        dispatch.run_bytes(
            queries,
            Options {
                implementation: (pin != "auto").then(|| pin.into()),
                work_units: work as u32,
                max_parallelism: cpus,
                ..Default::default()
            },
        )
    };
    let selected = run(if matches!(mode, "verify" | "measure") {
        "gpu"
    } else {
        mode
    })?;
    let mut report = json!({
        "rows": n, "queries": batch, "dimensions": DIM, "k": k,
        "gpu": gpu.as_ref().ok().map(|g| &g.name), "gpuUnavailable": gpu.as_ref().err(),
        "plan": selected.plan, "elapsedMs": selected.elapsed_ms, "rankings": selected.value
    });
    if matches!(mode, "verify" | "measure") {
        let reference = run("cpu")?;
        if let Some(q) = selected
            .value
            .iter()
            .zip(&reference.value)
            .position(|(a, b)| a != b)
        {
            return Err(format!(
                "rankings differ at query {q}: GPU {:?}, CPU {:?}",
                selected.value[q], reference.value[q]
            ));
        }
        if selected.value.len() != reference.value.len() {
            return Err("different query counts".into());
        }
        report["verified"] = json!(true);
        report["cpuPlan"] = json!(reference.plan);
        report["cpuElapsedMs"] = json!(reference.elapsed_ms);
    }
    if mode == "measure" {
        let repeat = repetitions(101)?;
        let mut active = profiles[1].clone();
        active.warm = true;
        dispatch.refresh(active)?;
        let mut trials = [Vec::new(), Vec::new()];
        for round in 0..repeat + 4 {
            for lane in [round % 2, 1 - round % 2] {
                let result = run(["cpu", "gpu"][lane])?;
                if result.value != selected.value {
                    return Err("inconsistent repeated query".into());
                }
                if round >= 4 {
                    trials[lane].push(result.elapsed_ms);
                }
            }
        }
        let automatic = run("auto")?;
        if automatic.value != selected.value {
            return Err("automatic result mismatch".into());
        }
        report["automatic"] = json!(automatic.plan);
        report["warmCpuMs"] = json!(trials[0]);
        report["warmGpuMs"] = json!(trials[1]);
    }
    Ok(report)
}

fn execute(args: &[String]) -> Result<Value, String> {
    let mode = args.first().map_or("auto", String::as_str);
    if mode == "trace" {
        return trace::run(&args[1..]);
    }
    if args.len() > 4 || !matches!(mode, "cpu" | "gpu" | "auto" | "verify" | "measure") {
        return Err(
            "usage: truman-vector [auto|cpu|gpu|verify|measure] [rows] [queries] [k] | trace --out FILE".into(),
        );
    }
    let number = |i: usize, default: usize, max: usize| {
        let value = args
            .get(i)
            .map_or(Some(default), |s| s.parse::<usize>().ok());
        value
            .filter(|v| (1..=max).contains(v))
            .ok_or_else(|| format!("argument {i} must be an integer in 1..={max}"))
    };
    let n = number(1, 16_384, 1 << 20)?;
    let batch = number(2, 8, 256)?;
    let k = number(3, n.min(5), n.min(64))?;
    if n * batch > 1 << 24 {
        return Err("rows * queries must not exceed 16777216".into());
    }
    let gpu = if mode == "cpu" {
        Err("not probed in CPU mode".into())
    } else {
        gpu::discover(n, batch, k)
    };
    let (rows, queries) = vectors(n, batch);
    search(mode, &rows, &queries, k, gpu)
}

fn main() -> ExitCode {
    match execute(&env::args().skip(1).collect::<Vec<_>>()) {
        Ok(result) => {
            println!("{result}");
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}
