//! Independent Rust work with a shared memory budget and explicit parallelism.
use truman::{
    dispatch::{Dispatcher, Options},
    planner::{Candidate, Constraints},
};

fn main() -> Result<(), String> {
    let mut sum = Dispatcher::new(Constraints {
        local_only: true,
        ..Default::default()
    });
    let cpus = std::thread::available_parallelism()
        .map_err(|e| e.to_string())?
        .get()
        .min(4) as u32;
    sum.register(
        Candidate {
            slots: cpus,
            cpus,
            max_parallelism: cpus,
            required_memory_mib: 8,
            ms_per_unit: 1.,
            ..Candidate::new("device", "native", true, 24)
        },
        |bytes, ctx| {
            let rows: Vec<Vec<u32>> = serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
            let subtotals = ctx.parallel_map(&rows, |row| {
                Ok(row.iter().copied().map(u64::from).sum::<u64>())
            })?;
            Ok(subtotals.into_iter().sum::<u64>())
        },
    )?;
    let rows = [[12, 2], [3, 7], [10, 8]];
    let result = sum.run(
        &rows,
        Options {
            work_units: rows.len() as u32,
            max_parallelism: cpus,
            ..Default::default()
        },
    )?;
    assert_eq!(result.value, 42);
    println!(
        "{} via {} on {} using {} lane(s)",
        result.value, result.plan.implementation, result.plan.target, result.plan.parallelism
    );
    Ok(())
}
