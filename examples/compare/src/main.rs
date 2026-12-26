//! Repeatable comparison on native client hardware, using a scoped bearer on stdin.
use itinerary::{Point, Route, Trip, shortest, work_units};
use serde_json::json;
use std::{env, fs, hint::black_box, io, time::Instant};
use truman::{Client, Run};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let url = env::args().nth(1).ok_or("expected gateway URL")?;
    let manifest = fs::read_to_string("dist/itinerary/manifest.json")?;
    let mut token = String::new();
    io::stdin().read_line(&mut token)?;
    let config = serde_json::from_value(json!({
        "device":{"msPerUnit":0.0000015},
        "remotes":[{"name":"server","token":token.trim(),"url":url,"baseMs":4,"msPerUnit":0.0000018,"uploadMbps":400}]
    }))?;
    let client = Client::new(&manifest, config, itinerary::execute)?;
    for count in [8usize, 14, 16] {
        let units = work_units(count)?;
        let input = Trip {
            points: (0..count as i32)
                .map(|i| Point {
                    x: (i * 67 + 29 * i * i) % 101,
                    y: (i * 31 + 43 * i * i) % 103,
                })
                .collect(),
        };
        let expected = shortest(Trip {
            points: input.points.clone(),
        })?;
        let mut samples = [vec![], vec![], vec![], vec![]];
        let mut sent = [0; 4];
        let modes = ["direct", "device", "server", "auto"];
        for round in 0..24 {
            for j in 0..4 {
                let i = (round + j) % 4;
                let start = Instant::now();
                let value = if i == 0 {
                    shortest(Trip {
                        points: black_box(&input).points.clone(),
                    })?
                } else {
                    let result: Run<Route> = client.run_with_work(&input, modes[i], units)?;
                    if result.decision.target == "server" && round >= 3 {
                        sent[i] += 1;
                    }
                    result.value
                };
                let ms = start.elapsed().as_secs_f64() * 1000.0;
                assert_eq!(expected, value);
                if round >= 3 {
                    samples[i].push(ms);
                }
            }
        }
        for (i, row) in samples.iter_mut().enumerate() {
            row.sort_by(f64::total_cmp);
            println!(
                "{count} {} median={:.4}ms p95={:.4}ms remote={}/21",
                modes[i], row[10], row[19], sent[i]
            );
        }
    }
    Ok(())
}
