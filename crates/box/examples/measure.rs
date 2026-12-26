//! Run from the repository root after building dist/invoices.
//! BENCH_N=101 cargo run --locked --release -p truman-box --example measure
//! A warm call reuses compiled code. Every Wasm and QuickJS guest is fresh.
//! Times exclude fixture preparation and assertions. RSS is for the whole
//! process at successive stages, including allocator retention between stages.
use anyhow::{Context, Result, ensure};
use invoices::{Batch, Duplicate, Invoice, Report};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, env, fs, time::Instant};
use truman_box::{Files, Limits, Sandbox, TrumanBox, Workspace};
use truman_engine::{Engine, Executor, Limits as TaskLimits};

fn timed<T>(f: impl FnOnce() -> T) -> (f64, T) {
    let start = Instant::now();
    let value = f();
    (start.elapsed().as_secs_f64() * 1000.0, value)
}

fn stats(mut samples: Vec<f64>) -> Value {
    samples.sort_unstable_by(f64::total_cmp);
    let count = samples.len();
    let rank = |p: usize| samples[(p * count).div_ceil(100) - 1];
    json!({
        "min": samples[0], "median": rank(50), "p95": rank(95), "p99": rank(99),
        "mean": samples.iter().sum::<f64>() / count as f64, "max": samples[count - 1]
    })
}

struct Trials {
    n: usize,
    warmups: usize,
}

impl Trials {
    // Rotate which workload starts each round, including during warmup.
    fn measure(
        &self,
        count: usize,
        mut run: impl FnMut(usize) -> Result<f64>,
    ) -> Result<Vec<Value>> {
        let mut times = vec![Vec::new(); count];
        for (measured, rounds) in [(false, self.warmups), (true, self.n)] {
            for round in 0..rounds {
                for offset in 0..count {
                    let i = (round + offset) % count;
                    let ms = run(i)?;
                    if measured {
                        times[i].push(ms);
                    }
                }
            }
        }
        Ok(times.into_iter().map(stats).collect())
    }
}

struct Case {
    rows: usize,
    input: Vec<u8>,
    expected: Vec<u8>,
}

fn invoices(rows: usize) -> Result<Case> {
    // Every tenth row repeats the first of that group with case and whitespace
    // changes. The second has the same vendor and number but a different price.
    let mut invoices = Vec::new();
    let mut duplicates = Vec::new();
    let mut total_duplicate_cents = 0;
    for i in 0..rows {
        let group = i / 10;
        let position = i % 10;
        let cents = 1000 + group as u64 + u64::from(position == 1);
        let duplicate = position == 9;
        let id = format!("row-{i}");
        let number = if duplicate || position == 1 {
            i - position
        } else {
            i
        };
        if duplicate {
            total_duplicate_cents += cents;
            duplicates.push(Duplicate {
                original: format!("row-{number}"),
                duplicate: id.clone(),
            });
        }
        invoices.push(Invoice {
            id,
            vendor: if duplicate {
                " ACME ".into()
            } else {
                "Acme".into()
            },
            number: if duplicate {
                format!(" {number} ")
            } else {
                number.to_string()
            },
            cents,
        });
    }
    #[derive(Serialize)]
    struct Expected {
        ok: Report,
    }
    Ok(Case {
        rows,
        input: serde_json::to_vec(&Batch { invoices })?,
        expected: serde_json::to_vec(&Expected {
            ok: Report {
                duplicates,
                total_duplicate_cents,
            },
        })?,
    })
}

fn invoice_call(case: &Case, wasm: Option<&Executor>) -> Result<(f64, u64, usize)> {
    let (ms, output, fuel, memory) = if let Some(executor) = wasm {
        let limits = TaskLimits::default();
        let (ms, result) = timed(|| executor.execute(&case.input, &limits));
        let result = result.with_context(|| format!("executing {} invoices", case.rows))?;
        (
            ms,
            result.output,
            result.fuel_used,
            result.linear_memory_bytes,
        )
    } else {
        let (ms, result) = timed(|| invoices::execute(&case.input));
        (ms, result, 0, 0)
    };
    ensure!(
        output == case.expected,
        "wrong {} result for {} invoices",
        if wasm.is_some() { "Wasmtime" } else { "native" },
        case.rows
    );
    Ok((ms, fuel, memory))
}

fn tasks(trials: &Trials, executor: &Executor) -> Result<Vec<Value>> {
    let cases = [10, 1000, 10_000]
        .into_iter()
        .map(invoices)
        .collect::<Result<Vec<_>>>()?;
    let run = |i: usize| invoice_call(&cases[i / 2], (i % 2 == 1).then_some(executor));
    let first = (0..cases.len() * 2).map(run).collect::<Result<Vec<_>>>()?;
    let warm = trials.measure(first.len(), |i| Ok(run(i)?.0))?;
    Ok(cases.iter().enumerate().map(|(i, case)| {
        let native = i * 2;
        let wasm = native + 1;
        json!({
            "rows": case.rows, "inputBytes": case.input.len(), "outputBytes": case.expected.len(),
            "duplicates": case.rows / 10,
            "native": {"firstMs": first[native].0, "warmMs": warm[native]},
            "wasmtime": {"firstMs": first[wasm].0, "warmMs": warm[wasm],
                "fuelUsed": first[wasm].1, "linearMemoryBytes": first[wasm].2}
        })
    }).collect())
}

#[derive(Deserialize)]
struct Fixture {
    name: String,
    code: String,
    files: BTreeMap<String, String>,
    expected: String,
}

fn scripts(trials: &Trials, sandbox: &Sandbox) -> Result<(f64, Vec<Value>)> {
    let fixtures: Vec<Fixture> = serde_json::from_slice(&fs::read("boxes/bench/workloads.json")?)?;
    ensure!(
        fixtures.first().is_some_and(|f| f.name == "tiny"),
        "expected tiny first"
    );
    let files: Vec<Files> = fixtures
        .iter()
        .map(|f| {
            f.files
                .iter()
                .map(|(name, text)| (name.clone(), text.as_bytes().to_owned()))
                .collect()
        })
        .collect();
    let mut fuel = vec![0; fixtures.len()];
    let mut run = |i: usize| -> Result<f64> {
        let f = &fixtures[i];
        let limits = Limits::default();
        let (ms, outcome) = timed(|| {
            sandbox.run_with_tools(&f.code, &files[i], limits, &["double"], |name, v| {
                ensure!(name == "double", "unexpected tool");
                Ok(json!(
                    v.as_i64()
                        .context("expected integer")?
                        .checked_mul(2)
                        .context("overflow")?
                ))
            })
        });
        let result = outcome.with_context(|| format!("running {}", f.name))?;
        ensure!(
            result.output == f.expected,
            "wrong QuickJS result for {}",
            f.name
        );
        fuel[i] = result.fuel_used;
        Ok(ms)
    };
    let first = run(0)?;
    let stats = trials.measure(fixtures.len(), run)?;
    Ok((
        first,
        fixtures
            .iter()
            .enumerate()
            .map(|(i, f)| json!({"name": f.name, "warmMs": stats[i], "fuelUsed": fuel[i]}))
            .collect(),
    ))
}

fn durable(trials: &Trials, sandbox: &Sandbox) -> Result<Value> {
    // Put the WAL beside the checkout to avoid measuring a memory-backed /tmp.
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("counter.sqlite");
    let (open_ms, workspace) = timed(|| Workspace::open(&path));
    let mut computer = TrumanBox::new(workspace?, sandbox.clone());
    computer.workspace.write("counter", "0")?;
    let code =
        r#"const n = Number(read("counter")) + 1; write("counter", String(n)); console.log(n);"#;
    let mut count = 0u64;
    let mut run = |_| -> Result<f64> {
        let limits = Limits::default();
        let (ms, receipt) = timed(|| computer.run(code, limits));
        let receipt = receipt?;
        count += 1;
        ensure!(
            receipt.output == count.to_string() && receipt.revision == count + 1,
            "wrong durable counter"
        );
        Ok(ms)
    };
    let first_ms = run(0)?;
    let warm = trials.measure(1, run)?.pop().unwrap();
    drop(computer);
    let persisted = Workspace::open(&path)?.read("counter")?;
    ensure!(
        persisted == count.to_string().as_bytes(),
        "counter lost on reopen"
    );
    dir.close()?;
    Ok(
        json!({"openMs": open_ms, "firstMs": first_ms, "warmMs": warm,
        "operation": "load, increment in QuickJS, commit (SQLite WAL, synchronous FULL)",
        "serialOpsPerSecond": 1000.0 / warm["mean"].as_f64().unwrap()}),
    )
}

fn rss(field: &str) -> Option<u64> {
    let status = fs::read_to_string("/proc/self/status").ok()?;
    status
        .lines()
        .find_map(|line| line.strip_prefix(field))?
        .split_whitespace()
        .next()?
        .parse()
        .ok()
}

fn main() -> Result<()> {
    let n = match env::var("BENCH_N") {
        Ok(value) => value.parse::<usize>().context("invalid BENCH_N")?,
        Err(env::VarError::NotPresent) => 101,
        Err(err) => return Err(err.into()),
    };
    ensure!(
        (1..=1_000_000).contains(&n),
        "BENCH_N must be in 1..=1000000"
    );
    let trials = Trials {
        n,
        warmups: n.min(5),
    };
    let bytes = fs::read("dist/invoices/invoices.wasm").context("build dist/invoices first")?;
    let digest = format!("{:x}", Sha256::digest(&bytes));
    let manifest: Value = serde_json::from_slice(&fs::read("dist/invoices/manifest.json")?)?;
    ensure!(
        manifest["digest"] == digest,
        "invoice artifact digest mismatch"
    );
    let baseline = rss("VmRSS:");
    let (init, engine) = timed(Engine::new);
    let engine = engine?;
    let (compile, executor) = timed(|| engine.compile(&bytes));
    let executor = executor?;
    let after_compile = rss("VmRSS:");
    let cases = tasks(&trials, &executor)?;
    let after_tasks = rss("VmRSS:");
    let (setup, sandbox) = timed(|| Sandbox::with_engine(engine));
    let sandbox = sandbox?;
    let after_snapshot = rss("VmRSS:");
    let (tiny, fixtures) = scripts(&trials, &sandbox)?;
    let after_scripts = rss("VmRSS:");
    let sqlite = durable(&trials, &sandbox)?;
    let report = json!({
        "samples": n, "warmups": trials.warmups, "os": env::consts::OS, "arch": env::consts::ARCH,
        "debugAssertions": cfg!(debug_assertions), "engineInitMs": init,
        "invoices": {"sha256": digest, "compileAndValidateMs": compile, "cases": cases},
        "quickjs": {"loadAndSnapshotMs": setup, "firstTinyMs": tiny, "cases": fixtures},
        "sqliteBox": sqlite,
        "processRssKiB": {"baseline": baseline, "afterTaskCompile": after_compile,
            "afterTasks": after_tasks, "afterSandboxLoad": after_snapshot,
            "afterScripts": after_scripts, "afterSQLite": rss("VmRSS:"), "peak": rss("VmHWM:")}
    });
    println!("{report}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nearest_rank_includes_the_first_rank_and_all_101_samples() {
        let result = stats((1..=101).rev().map(f64::from).collect());
        assert_eq!(
            result,
            json!({
                "min": 1.0, "median": 51.0, "p95": 96.0, "p99": 100.0, "mean": 51.0, "max": 101.0
            })
        );
        assert_eq!(stats(vec![2.0])["p99"], 2.0);
    }

    #[test]
    fn each_rotating_round_samples_each_case_once_without_warmups() -> Result<()> {
        let mut order = vec![];
        let result = Trials { n: 3, warmups: 1 }.measure(3, |i| {
            order.push(i);
            Ok(if order.len() <= 3 { 500.0 } else { i as f64 })
        })?;
        assert_eq!(order, [0, 1, 2, 0, 1, 2, 1, 2, 0, 2, 0, 1]);
        for (i, values) in result.iter().enumerate() {
            assert_eq!(values["max"], i as f64);
        }
        Ok(())
    }
}
