//! Exact shortest round trip on a grid. Stop zero is the depot.
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Point {
    pub x: i32,
    pub y: i32,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Trip {
    pub points: Vec<Point>,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Route {
    pub order: Vec<u32>,
    pub distance: u32,
}

fn cost(a: Point, b: Point) -> u32 {
    a.x.abs_diff(b.x) + a.y.abs_diff(b.y)
}

pub fn shortest(trip: Trip) -> Result<Route, String> {
    let p = trip.points;
    if !(2..=16).contains(&p.len())
        || p.iter()
            .any(|q| q.x.unsigned_abs() > 1_000_000 || q.y.unsigned_abs() > 1_000_000)
    {
        return Err("expected 2 to 16 points with coordinates between -1000000 and 1000000".into());
    }
    // Held–Karp. Each entry is the cheapest tour from the depot through
    // exactly the given subset ending at j. The depot needs no bit.
    let n = p.len() - 1;
    let full = (1usize << n) - 1;
    let mut dp = vec![u32::MAX; (full + 1) * n];
    let mut parent = vec![0u8; dp.len()];
    for mask in 1..=full {
        let mut ends = mask;
        while ends != 0 {
            let j = ends.trailing_zeros() as usize;
            ends &= ends - 1;
            let prev = mask ^ (1 << j);
            let idx = mask * n + j;
            if prev == 0 {
                dp[idx] = cost(p[0], p[j + 1]);
                continue;
            }
            let mut bits = prev;
            while bits != 0 {
                let k = bits.trailing_zeros() as usize;
                bits &= bits - 1;
                let value = dp[prev * n + k] + cost(p[k + 1], p[j + 1]);
                if value < dp[idx] {
                    dp[idx] = value;
                    parent[idx] = k as u8;
                }
            }
        }
    }
    let (distance, mut end) = (0..n)
        .map(|j| (dp[full * n + j] + cost(p[j + 1], p[0]), j))
        .min()
        .unwrap();
    let mut order = vec![0; n + 2];
    let mut mask = full;
    for i in (1..=n).rev() {
        order[i] = (end + 1) as u32;
        let next = parent[mask * n + end] as usize;
        mask ^= 1 << end;
        end = next;
    }
    Ok(Route { order, distance })
}

truman_guest::export!(shortest);

/// Upper bound proportional to the dynamic program's transition count.
pub fn work_units(point_count: usize) -> Result<u32, String> {
    if !(2..=16).contains(&point_count) {
        return Err("expected 2 to 16 points".into());
    }
    let n = point_count as u32 - 1;
    Ok((n * n) << n)
}
