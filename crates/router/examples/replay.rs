//! Deterministic placement evaluation. All times are synthetic fixtures.
//! Only the chosen destination's elapsed time is visible to the next decision.
use truman_router::{Adaptive, History, Observation, Profile, Request, Target, plan_with_history};

struct Job {
    bytes: usize,
    units: u32,
    device: u32,
    server: u32,
}

fn request(job: &Job) -> Request {
    Request {
        bytes: job.bytes,
        placement: "auto".into(),
        policy: Default::default(),
        targets: vec![
            Target {
                name: "device".into(),
                profile: Profile {
                    ms_per_kib: Some(0.5),
                    ms_per_unit: Some(0.25),
                    ..Default::default()
                },
            },
            Target {
                name: "server".into(),
                profile: Profile {
                    base_ms: Some(20.0),
                    ms_per_kib: Some(0.02),
                    ms_per_unit: Some(0.02),
                    upload_mbps: Some(100.0),
                    ..Default::default()
                },
            },
        ],
    }
}

fn replay(name: &str, job_at: impl Fn(u64) -> Job) {
    let mut history = History::default();
    let mut sampled_history = History::default();
    let mut totals = [0u32; 6];
    const CALLS: u64 = 120;
    for index in 0..CALLS {
        let job = job_at(index);
        let now = index * 1000;
        let choose = |enabled, sample_device, observations: &History| {
            plan_with_history(
                request(&job),
                Adaptive {
                    enabled,
                    sample_device,
                    ..Adaptive::default()
                },
                observations,
                now,
                0,
                Some(job.units),
            )
            .unwrap()
            .target
        };
        let elapsed = |target: &str| {
            if target == "device" {
                job.device
            } else {
                job.server
            }
        };
        let static_ms = elapsed(&choose(false, false, &history));
        let target = choose(true, false, &history);
        let sampled_target = choose(true, true, &sampled_history);
        let sampled = elapsed(&sampled_target);
        let actual = elapsed(&target);
        let rule = if job.bytes >= 65536 {
            job.server
        } else {
            job.device
        };
        let best = job.device.min(job.server);
        for (total, ms) in totals
            .iter_mut()
            .zip([job.device, rule, static_ms, actual, sampled, best])
        {
            *total += ms;
        }
        for (observations, target, ms) in [
            (&mut history, target, actual),
            (&mut sampled_history, sampled_target, sampled),
        ] {
            observations.record(Observation {
                target,
                bytes: job.bytes,
                work_units: Some(job.units),
                finished_ms: now + u64::from(ms),
                elapsed_ms: Some(f64::from(ms)),
            });
        }
    }
    print!("{name:22}");
    for total in totals {
        print!(" {:8.2}", f64::from(total) / CALLS as f64);
    }
    println!();
}

fn main() {
    println!("Trace                     local     rule   static adaptive  sampled   oracle");
    replay("matched profiles", |i| match i % 3 {
        0 => Job {
            bytes: 256,
            units: 1,
            device: 1,
            server: 20,
        },
        1 => Job {
            bytes: 131072,
            units: 1,
            device: 80,
            server: 30,
        },
        _ => Job {
            bytes: 256,
            units: 512,
            device: 120,
            server: 32,
        },
    });
    replay("slow device", |_| Job {
        bytes: 256,
        units: 1,
        device: 90,
        server: 25,
    });
    replay("slow network", |_| Job {
        bytes: 131072,
        units: 1,
        device: 40,
        server: 200,
    });
    replay("device recovers", |i| Job {
        bytes: 256,
        units: 1,
        device: if i < 60 { 100 } else { 4 },
        server: 35,
    });
    replay("unseen better server", |_| Job {
        bytes: 256,
        units: 1,
        device: 18,
        server: 3,
    });
    replay("unseen better device", |_| Job {
        bytes: 256,
        units: 512,
        device: 12,
        server: 90,
    });
}
