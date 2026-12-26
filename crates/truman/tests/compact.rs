use serde_json::{Value, json};
use truman::{
    compact::{Batch, CompactPredictor, Features, MachineSnapshot},
    dispatch::{Dispatcher, Options},
    planner::{Candidate, Constraints},
};

// Binary fractions give every runtime exactly the same synthetic network.
fn fixture() -> Value {
    let values = |n: usize, k: usize| {
        (0..n)
            .map(|i| (((i * 31 + k * 7) % 97) as f64 - 48.) / 256.)
            .collect::<Vec<_>>()
    };
    let layer = |n: usize, m: usize, k: usize| {
        json!({
            "weights": values(n*m,k), "bias": values(m,k+1),
        })
    };
    let spread: Vec<_> = (0..43).map(|i| 1. + f64::from(i % 6) / 4.).collect();
    json!({
        "format":"truman.compact/1", "center":values(43,1), "spread":spread,
        "layers":[layer(43,64,2),layer(64,64,4),layer(64,2,6)],
        "temperature":0.75,"radiusScale":1.125
    })
}

fn load(model: &Value) -> Result<CompactPredictor, String> {
    CompactPredictor::from_json(&serde_json::to_vec(model).unwrap())
}

fn report(target: &str) -> Option<MachineSnapshot> {
    match target {
        "device" => Some(MachineSnapshot {
            age_ms: 42.,
            cpus: Some(12),
            cpu_busy: Some(0.125),
            gpu_busy: Some(0.875),
            gpu_free_mib: Some(3000.),
            free_mib: Some(510.),
            cpu_units_per_ms: Some(312.),
            memory_mib_per_ms: Some(175.),
        }),
        "home" => None,
        "unpriced" => Some(MachineSnapshot {
            cpu_busy: Some(0.),
            ..Default::default()
        }),
        _ => panic!("unregistered target"),
    }
}

#[test]
fn synthetic_network_matches_typescript_and_pytorch() {
    let model = load(&fixture()).unwrap();
    let mut d = Dispatcher::new(Constraints::default());
    let cpu = Candidate {
        slots: 3,
        cpus: 6,
        max_parallelism: 3,
        required_cpus: 2,
        required_memory_mib: 7,
        startup_ms: 7.,
        base_ms: 0.3,
        queue_ms: 0.22,
        ms_per_unit: 0.032,
        ms_per_kib: 0.45,
        shard_ms: 0.028,
        warm: true,
        ..Candidate::new("device", "native", true, 128)
    };
    let gpu = Candidate {
        gpus: 1,
        required_gpus: 1,
        cpus: 2,
        required_memory_mib: 512,
        startup_ms: 1.2,
        base_ms: 0.017,
        queue_ms: 0.05,
        ms_per_unit: 0.009,
        ms_per_kib: 0.2,
        upload_mbps: 128.,
        ..Candidate::new("home", "native", false, 3072)
    };
    let mut unpriced = Candidate::new("unpriced", "native", true, 32);
    for profile in [cpu, gpu, unpriced.clone()] {
        d.register(profile, |_, ctx| Ok(ctx.plan.target.clone()))
            .unwrap();
    }
    let opts = Options {
        work_units: 319,
        max_parallelism: 5,
        ..Default::default()
    };
    let hints = || Features {
        batch: Some(Batch {
            invocations: 9,
            largest_input_bytes: 337,
        }),
        machine: Some(&report),
    };
    let out = d
        .run_bytes_with_selector(&[7; 2097], opts.clone(), |s| {
            let ranking = model.rank(s, hints())?;
            assert_eq!(ranking.predictions.len(), 3);
            for (plan, p) in s.options.iter().zip(ranking.predictions) {
                // Box CompactPredictor (f64) and learning.compact.reference (f32).
                let (js, torch) = match plan.target.as_str() {
                    "device" => {
                        assert_eq!(plan.parallelism, 3);
                        (
                            [7.079943052518375, 10.232723637873084, 0.09637691758142837],
                            [7.0799431800842285, 10.232723236083984, 0.0963769182562828],
                        )
                    }
                    "home" => (
                        [6.409315748879875, 8.134520022979949, 0.11005180293473693],
                        [6.409316062927246, 8.134520530700684, 0.11005181074142456],
                    ),
                    "unpriced" => (
                        [1.4565321737721382, 1.857403860869135, 0.7935712794838348],
                        [1.4565322399139404, 1.8574039936065674, 0.7935712933540344],
                    ),
                    _ => unreachable!(),
                };
                for (i, v) in [p.ms, p.uncertainty, p.probability_fastest]
                    .into_iter()
                    .enumerate()
                {
                    assert!((v - js[i]).abs() < 1e-11);
                    assert!((v - torch[i]).abs() < 2e-6);
                }
            }
            Ok(ranking.index)
        })
        .unwrap();
    assert_eq!(out.value, "unpriced");
    unpriced.available = false;
    d.refresh(unpriced).unwrap();
    let out = d
        .run_bytes_with_selector(&[7; 2097], opts, |s| {
            assert_eq!(s.options.len(), 2);
            assert_eq!(s.options[0].target, "device");
            Ok(model.rank(s, hints())?.index)
        })
        .unwrap();
    assert_eq!(out.value, "home");
}

#[test]
fn invalid_models_and_oversized_documents_are_rejected() {
    assert!(CompactPredictor::from_json(&vec![b' '; 256 * 1024 + 1]).is_err());
    assert!(CompactPredictor::from_json(br#"{"temperature":1e999}"#).is_err());
    for (path, value) in [
        ("/format", json!("another.model")),
        ("/center", json!([])),
        ("/spread/0", json!(0.249)),
        ("/layers/0/weights/0", json!(-1000001.)),
        ("/layers/1/bias", json!([0.])),
        ("/layers/2/weights", json!([0.])),
        ("/layers", json!([])),
        ("/temperature", json!(0.)),
        ("/radiusScale", json!(10.01)),
    ] {
        let mut data = fixture();
        *data.pointer_mut(path).unwrap() = value;
        assert!(load(&data).is_err(), "{path}");
    }
}

#[test]
fn hints_cannot_bypass_admission_and_invalid_readings_do_not_dispatch() {
    let model = load(&fixture()).unwrap();
    let mut d = Dispatcher::new(Constraints {
        max_remote_bytes: Some(4),
        ..Default::default()
    });
    d.register(
        Candidate::new("home", "native", false, 32),
        |_, _| unreachable!(),
    )
    .unwrap();
    d.register(Candidate::new("device", "native", true, 32), |_, _| Ok(()))
        .unwrap();
    let opts = Options {
        work_units: 8,
        ..Default::default()
    };
    let batch = Batch {
        invocations: 2,
        largest_input_bytes: 4,
    };
    d.run_bytes_with_selector(&[1; 8], opts.clone(), |s| {
        assert_eq!(s.resources.len(), 1);
        assert_eq!(s.resources[0].target, "device");
        let ranked = model.rank(
            s,
            Features {
                batch: Some(batch),
                machine: None,
            },
        )?;
        assert_eq!(ranked.predictions[0].probability_fastest, 1.);
        Ok(ranked.index)
    })
    .unwrap();
    for bad in [
        MachineSnapshot {
            cpu_busy: Some(1.1),
            ..Default::default()
        },
        MachineSnapshot {
            gpu_busy: Some(f64::NAN),
            ..Default::default()
        },
        MachineSnapshot {
            free_mib: Some(-1.),
            ..Default::default()
        },
        MachineSnapshot {
            age_ms: f64::INFINITY,
            ..Default::default()
        },
        MachineSnapshot {
            cpus: Some(0),
            ..Default::default()
        },
    ] {
        let failed = d.run_bytes_with_selector(&[1; 8], opts.clone(), |s| {
            Ok(model
                .rank(
                    s,
                    Features {
                        batch: Some(batch),
                        machine: Some(&|_| Some(bad)),
                    },
                )?
                .index)
        });
        assert!(failed.unwrap_err().contains("machine"));
    }
    for bad in [
        Batch {
            invocations: 0,
            ..batch
        },
        Batch {
            invocations: 9,
            ..batch
        },
        Batch {
            largest_input_bytes: 3,
            ..batch
        },
        Batch {
            largest_input_bytes: 9,
            ..batch
        },
    ] {
        let failed = d.run_bytes_with_selector(&[1; 8], opts.clone(), |s| {
            Ok(model
                .rank(
                    s,
                    Features {
                        batch: Some(bad),
                        machine: None,
                    },
                )?
                .index)
        });
        assert!(failed.unwrap_err().contains("invalid compact batch"));
    }
    assert_eq!(d.diagnostics().len(), 1);
}
