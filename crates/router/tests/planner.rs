use serde_json::{Value, json};
use truman_router::{
    HISTORY_LIMIT, execute,
    planner::{Candidate, Constraints, MAX_CANDIDATES, Measurement, Objective, PlanRequest, plan},
};

fn wire(payload: Value) -> Value {
    serde_json::from_slice(&execute(&serde_json::to_vec(&payload).unwrap())).unwrap()
}

fn local() -> Candidate {
    Candidate {
        slots: 16,
        cpus: 8,
        max_parallelism: 8,
        required_memory_mib: 64,
        capabilities: vec!["files".into()],
        ms_per_unit: 3.0,
        ..Candidate::new("device", "wasm", true, 512)
    }
}

fn gpu() -> Candidate {
    Candidate {
        slots: 8,
        cpus: 16,
        required_cpus: 2,
        gpus: 2,
        required_gpus: 1,
        max_parallelism: 8,
        capabilities: vec!["files".into(), "tensor:f16".into()],
        startup_ms: 16.0,
        ms_per_unit: 1.0,
        cost_micros: 10.0,
        micros_per_ms: 1.0,
        micros_per_unit: 0.1,
        upload_mbps: 100.0,
        ..Candidate::new("home", "cuda", false, 4096)
    }
}

fn request() -> PlanRequest {
    PlanRequest {
        max_parallelism: 8,
        work_units: 6,
        ..PlanRequest::new(1000, vec![local(), gpu()])
    }
}

#[test]
fn defaults_and_wire_format_keep_plans_and_placements_disjoint() {
    let input = json!({
        "bytes": 64_000_000,
        "candidates": [
            {"target": "browser", "implementation": "quickjs", "local": true, "memoryMiB": 32, "msPerKiB": 0.25}
        ]
    });
    let chosen = wire(json!({"plan":input}));
    assert_eq!(chosen["ok"]["implementation"], "quickjs");
    assert_eq!(chosen["ok"]["estimatedMs"], 15625.0);
    assert_eq!(chosen["ok"]["parallelism"], 1);
    let pure = plan(&serde_json::from_value(input.clone()).unwrap()).unwrap();
    assert_eq!(chosen, json!({"ok": pure}));
    let mut mixed = json!({"bytes": 1, "targets":[{"name":"remote"}]});
    assert_eq!(wire(mixed.clone())["ok"]["target"], "remote");
    mixed["plan"] = input.clone();
    assert!(wire(mixed)["error"].is_string());
    assert!(wire(input)["error"].is_string());
}

#[test]
fn malformed_policy_or_request_cannot_silently_broaden_authority() {
    let valid = json!({"bytes": 0, "candidates": [
        {"target":"home", "implementation":"native", "local":false, "memoryMiB":1}
    ]});
    for policy in [
        json!({"allowedTargets": null}),
        json!({"allowedImplementations": null}),
        json!({"deadlineMs": null}),
        json!({"localOnly": null}),
        json!({"maxRemoteBytes": null}),
        json!({"maxCostMicros": null}),
        json!({"localonly": true}),
        json!({"allowedTarget": ["device"]}),
        json!({"deadlineMs": 0}),
        json!({"maxCostMicros": -1}),
    ] {
        let mut v = valid.clone();
        v["policy"] = policy;
        assert!(wire(json!({"plan": v}))["error"].is_string(), "{v}");
    }
    for name in [
        "policy",
        "workUnits",
        "target",
        "implementation",
        "objective",
        "nowMs",
        "maxParallelism",
        "extra",
    ] {
        let mut v = valid.clone();
        v[name] = Value::Null;
        assert!(wire(json!({"plan":v}))["error"].is_string(), "{name}");
    }
    for name in ["memoryMiB", "target", "local", "implementation"] {
        let mut v = valid.clone();
        v["candidates"][0].as_object_mut().unwrap().remove(name);
        assert!(wire(json!({"plan":v}))["error"].is_string(), "{name}");
    }
    let duplicate = br#"{"plan":{"bytes":0,"candidates":[{"target":"device","implementation":"wasm","local":false,"local":true,"memoryMiB":1}]}}"#;
    let reply: Value = serde_json::from_slice(&execute(duplicate)).unwrap();
    assert!(reply["error"].is_string());
}

#[test]
fn implementation_can_change_without_moving_data() {
    let a = Candidate {
        ms_per_unit: 0.6,
        ..Candidate::new("server", "quickjs", true, 64)
    };
    let b = Candidate {
        startup_ms: 9.0,
        ms_per_unit: 0.1,
        ..Candidate::new("server", "v8", true, 64)
    };
    let mut q = PlanRequest::new(1, vec![a, b]);
    assert_eq!(plan(&q).unwrap().implementation, "quickjs");
    q.work_units = 100;
    assert_eq!(plan(&q).unwrap().implementation, "v8");
    q.work_units = 1;
    q.candidates[1].warm = true;
    assert_eq!(plan(&q).unwrap().implementation, "v8");
    q.candidates[1].queue_ms = 1.;
    assert_eq!(plan(&q).unwrap().implementation, "quickjs");
    q.implementation = Some("v8".to_owned());
    assert!(plan(&q).unwrap().reason.contains("pinned"));
}

#[test]
fn pins_and_scores_are_subordinate_to_every_hard_constraint() {
    let mut q = request();
    q.target = Some("home".into());
    q.implementation = Some("cuda".into());
    q.work_units = 10;
    let p = plan(&q).unwrap();
    assert_eq!(p.parallelism, 2);
    assert_eq!(p.estimated_ms, 21.08);
    assert_eq!(p.estimated_cost_micros, 63.);
    for policy in [
        json!({"allowedTargets":[]}),
        json!({"allowedImplementations":[]}),
        json!({"allowedTargets":["device"]}),
        json!({"allowedImplementations":["wasm"]}),
        json!({"maxRemoteBytes":999}),
        json!({"deadlineMs":21.07}),
        json!({"maxCostMicros":36.99}),
        json!({"localOnly":true}),
    ] {
        q.policy = serde_json::from_value(policy).unwrap();
        assert!(plan(&q).is_err());
        assert!(wire(json!({"plan":q}))["error"].is_string());
    }
    q.policy = Constraints {
        max_remote_bytes: Some(1000),
        ..Default::default()
    };
    assert!(plan(&q).is_ok());
    q.bytes = 0;
    q.policy.local_only = true;
    assert!(plan(&q).unwrap_err().contains("local execution"));
}

#[test]
fn exact_caps_are_checked_and_ineligible_candidates_are_explained() {
    let mut q = request();
    q.required_capabilities.push("tensor:f16".into());
    let chosen = plan(&q).unwrap();
    assert_eq!(chosen.rejected[0].implementation, "wasm");
    assert!(chosen.rejected[0].reason.contains("tensor:f16"));
    q.required_capabilities.clear();
    for (candidate, cause) in [
        (
            Candidate {
                memory_mib: 63,
                ..local()
            },
            "memory",
        ),
        (Candidate { cpus: 0, ..local() }, "CPUs"),
        (
            Candidate {
                required_gpus: 1,
                ..local()
            },
            "GPUs",
        ),
        (
            Candidate {
                slots: 0,
                ..local()
            },
            "slots",
        ),
        (
            Candidate {
                max_input_bytes: Some(999),
                ..local()
            },
            "maxInputBytes",
        ),
        (
            Candidate {
                available: false,
                ..local()
            },
            "unavailable",
        ),
    ] {
        q.candidates[0] = candidate;
        let selected = plan(&q).unwrap();
        assert_eq!(selected.target, "home");
        assert!(selected.rejected[0].reason.contains(cause));
    }
    q.candidates[0] = Candidate {
        max_input_bytes: Some(1000),
        ..local()
    };
    assert_eq!(plan(&q).unwrap().target, "device");
}

#[test]
fn parallelism_respects_each_resource_and_diminishing_returns() {
    let mut q = request();
    q.candidates.truncate(1);
    q.work_units = 24;
    for (c, lanes) in [
        (local(), 8),
        (
            Candidate {
                slots: 3,
                ..local()
            },
            3,
        ),
        (
            Candidate {
                cpus: 5,
                required_cpus: 2,
                ..local()
            },
            2,
        ),
        (
            Candidate {
                memory_mib: 255,
                ..local()
            },
            3,
        ),
        (
            Candidate {
                gpus: 7,
                required_gpus: 2,
                ..local()
            },
            3,
        ),
        (
            Candidate {
                max_parallelism: 4,
                ..local()
            },
            4,
        ),
        (
            Candidate {
                shard_ms: 9.0,
                ..local()
            },
            3,
        ),
    ] {
        q.candidates[0] = c;
        assert_eq!(plan(&q).unwrap().parallelism, lanes);
    }
    q.candidates[0] = local();
    q.work_units = 10;
    assert_eq!(plan(&q).unwrap().parallelism, 5);
    q.max_parallelism = 2;
    assert_eq!(plan(&q).unwrap().parallelism, 2);
    q.work_units = 1;
    assert_eq!(plan(&q).unwrap().parallelism, 1);
}

#[test]
fn cost_deadline_and_local_preference_are_jointly_evaluated() {
    let mut q = request();
    q.work_units = 10;
    q.candidates = vec![gpu()];
    q.objective = Objective::Cost;
    assert_eq!(plan(&q).unwrap().parallelism, 1);
    q.policy.deadline_ms = Some(25.);
    assert_eq!(plan(&q).unwrap().parallelism, 2);
    q.policy.max_cost_micros = Some(60.);
    assert!(plan(&q).unwrap_err().contains("both"));
    q.policy = Constraints::default();
    q.candidates.push(Candidate {
        queue_ms: 30.,
        ..local()
    });
    assert_eq!(plan(&q).unwrap().target, "device");
    q.objective = Objective::Latency;
    assert_eq!(plan(&q).unwrap().target, "home");
    q.objective = Objective::PreferLocal;
    assert_eq!(plan(&q).unwrap().target, "device");
    q.policy.deadline_ms = Some(25.);
    assert_eq!(plan(&q).unwrap().target, "home");
}

#[test]
fn learned_times_respect_implementation_width_warmth_and_transfer() {
    let mut q = request();
    q.candidates = vec![gpu()];
    q.now_ms = 20;
    q.ttl_ms = 11;
    q.candidates[0].queue_ms = 4.;
    let record = Measurement {
        invocations: None,
        target: "home".into(),
        implementation: "cuda".into(),
        work_units: 5,
        bytes: 512,
        parallelism: 1,
        warm: false,
        elapsed_ms: 3.,
        finished_ms: 10,
    };
    q.history = vec![record.clone()];
    assert!(!plan(&q).unwrap().measured);
    q.history.push(record.clone());
    let p = plan(&q).unwrap();
    assert!(p.measured);
    assert_eq!(p.parallelism, 1);
    assert_eq!(p.estimated_ms, 7.08);
    assert_eq!(p.estimated_cost_micros, 13.6);
    for wrong in [
        Measurement {
            target: "elsewhere".into(),
            ..record.clone()
        },
        Measurement {
            implementation: "other".into(),
            ..record.clone()
        },
        Measurement {
            work_units: 4,
            ..record.clone()
        },
        Measurement {
            parallelism: 2,
            ..record.clone()
        },
        Measurement {
            bytes: 1025,
            ..record.clone()
        },
        Measurement {
            warm: true,
            ..record.clone()
        },
        Measurement {
            finished_ms: 9,
            ..record.clone()
        },
    ] {
        q.history[1] = wrong;
        assert!(!plan(&q).unwrap().measured);
    }
    q.history = vec![record; HISTORY_LIMIT + 1];
    assert!(plan(&q).is_err());
    q.history.pop();
    q.history[0].finished_ms = 21;
    assert!(plan(&q).is_err());
}

#[test]
fn extreme_values_are_bounded_on_both_abis() {
    let mut q = request();
    q.work_units = u32::MAX;
    q.bytes = (1u64 << 53) - 1;
    let mut measurement = Measurement {
        invocations: None,
        target: "device".into(),
        implementation: "wasm".into(),
        work_units: q.work_units,
        bytes: q.bytes,
        parallelism: 1,
        warm: false,
        elapsed_ms: 1.,
        finished_ms: 0,
    };
    q.history = vec![measurement.clone(); 2];
    assert!(plan(&q).unwrap().measured);
    assert!(wire(json!({"plan":q}))["ok"]["measured"].as_bool().unwrap());
    q.bytes += 1;
    assert!(plan(&q).is_err());
    q.bytes = 1;
    measurement.elapsed_ms = f64::NAN;
    q.history[0] = measurement;
    assert!(plan(&q).is_err());
    q.history.clear();
    for c in [
        Candidate {
            ms_per_unit: f64::MAX,
            ..local()
        },
        Candidate {
            ms_per_kib: f64::NAN,
            ..local()
        },
        Candidate {
            startup_ms: -1.,
            ..local()
        },
        Candidate {
            queue_ms: f64::INFINITY,
            ..local()
        },
        Candidate {
            max_parallelism: 257,
            ..local()
        },
        Candidate {
            required_cpus: 0,
            ..local()
        },
        Candidate {
            required_memory_mib: 0,
            ..local()
        },
        Candidate {
            micros_per_ms: f64::NEG_INFINITY,
            ..local()
        },
        Candidate {
            upload_mbps: 0.,
            ..local()
        },
    ] {
        q.candidates[0] = c;
        assert!(plan(&q).is_err());
    }
}

#[test]
fn registration_and_ties_are_order_independent() {
    let mut q = request();
    q.candidates = vec![
        local(),
        Candidate {
            implementation: "aaa".into(),
            ..local()
        },
    ];
    let p = plan(&q).unwrap();
    assert_eq!(p.implementation, "aaa");
    q.candidates.reverse();
    assert_eq!(p, plan(&q).unwrap());
    q.candidates[0].local = false;
    assert!(plan(&q).unwrap_err().contains("locality"));
    q.candidates[0] = local();
    assert!(plan(&q).unwrap_err().contains("duplicate"));
    q.candidates = vec![local(); MAX_CANDIDATES + 1];
    assert!(plan(&q).unwrap_err().contains("register"));
}

#[test]
fn batches_account_for_each_invocation_and_the_whole_disclosure() {
    let mut c = Candidate::new("trusted", "wasm", false, 128);
    c.max_input_bytes = Some(100);
    c.max_parallelism = 4;
    c.slots = 4;
    c.cpus = 4;
    c.cost_micros = 10.;
    c.base_ms = 5.;
    let mut request = PlanRequest::new(250, vec![c]);
    request.work_units = 9;
    request.max_parallelism = 4;
    request.invocations = Some(3);
    request.largest_input_bytes = Some(100);
    let selected = plan(&request).unwrap();
    assert_eq!(selected.parallelism, 3);
    assert_eq!(selected.estimated_cost_micros, 30.);
    request.max_parallelism = 1;
    let serial = plan(&request).unwrap();
    assert_eq!(serial.estimated_cost_micros, 30.);
    assert_eq!(serial.estimated_ms, 15.1);
    request.policy.max_remote_bytes = Some(249);
    assert!(plan(&request).unwrap_err().contains("maxRemoteBytes"));
    request.policy.max_remote_bytes = None;
    request.policy.max_cost_micros = Some(29.);
    assert!(plan(&request).is_err());
    request.policy.max_cost_micros = None;
    for malformed in [Some(101), Some(83), Some(251), None] {
        request.largest_input_bytes = malformed;
        assert!(plan(&request).is_err());
    }
    request.invocations = Some(0);
    assert!(plan(&request).is_err());
}
