use serde_json::json;
use truman_router::{Request, plan};

fn input(bytes: usize, placement: &str) -> Request {
    serde_json::from_value(json!({
        "bytes":bytes,"placement":placement,
        "targets":[{"name":"device","msPerKiB":2.0},
                   {"name":"home","msPerKiB":0.2,"baseMs":3.0,"uploadMbps":400},
                   {"name":"cloudflare","msPerKiB":0.01,"baseMs":35,"uploadMbps":100}]
    }))
    .unwrap()
}

#[test]
fn workload_changes_the_best_destination() {
    for (size, expected) in [
        (1024, "device"),
        (4000, "device"),
        (100_000, "home"),
        (900_000, "cloudflare"),
    ] {
        let req = input(size, "auto");
        let native = plan(input(size, "auto")).unwrap();
        let envelope: serde_json::Value =
            serde_json::from_slice(&truman_router::execute(&serde_json::to_vec(&req).unwrap()))
                .unwrap();
        assert_eq!(native.target, expected);
        assert_eq!(envelope["ok"]["target"], expected);
    }
}

#[test]
fn pins_preferences_and_hard_rules() {
    for target in ["device", "home", "cloudflare"] {
        assert_eq!(plan(input(9999, target)).unwrap().target, target);
    }
    assert!(plan(input(9999, "typo")).is_err());
    assert_eq!(
        plan(input(900_000, "preferDevice")).unwrap().target,
        "device"
    );
    for mode in ["auto", "preferDevice", "home", "cloudflare", "device"] {
        let mut req = input(900_000, mode);
        req.policy.allowed = Some(vec!["device".to_string()]);
        req.targets[0].profile.available = Some(false);
        assert!(plan(req).is_err());
    }
    let mut req = input(100, "cloudflare");
    req.policy.max_remote_bytes = Some(99);
    assert!(plan(req).is_err());
    let mut req = input(900_000, "auto");
    req.policy.max_remote_bytes = Some(1000);
    assert_eq!(plan(req).unwrap().target, "device");
}

#[test]
fn validate_configuration_before_selection() {
    for bad in ["", "auto", "preferDevice", "device", "home", "../path"] {
        let mut req = input(0, "device");
        req.targets[2].name = bad.into();
        assert!(plan(req).is_err());
    }
    for bad in [0.0, -5.0, f64::NAN] {
        let mut req = input(0, "auto");
        req.targets[1].profile.upload_mbps = Some(bad);
        assert!(plan(req).is_err());
    }
    assert!(plan(input(1_048_577, "auto")).is_err());
    assert!(serde_json::from_str::<truman_router::Policy>(r#"{"allowd":["device"]}"#).is_err());
}

#[test]
fn null_does_not_remove_constraints() {
    for policy in [r#"{"allowed":null}"#, r#"{"maxRemoteBytes":null}"#] {
        assert!(serde_json::from_str::<truman_router::Policy>(policy).is_err());
    }
}

use truman_router::{Adaptive, HISTORY_LIMIT, History, Observation, plan_with_history};

fn sample(target: &str, at: u64, ms: Option<f64>) -> Observation {
    Observation {
        target: target.into(),
        bytes: 800,
        work_units: None,
        finished_ms: at,
        elapsed_ms: ms,
    }
}

#[test]
fn measurements_are_bounded_robust_bucketed_and_expire() {
    let mut history = History::default();
    for at in 0..100 {
        history.record(sample(
            "device",
            at,
            Some(if at == 99 { 1.0 } else { 75.0 }),
        ));
    }
    assert_eq!(history.len(), HISTORY_LIMIT);
    let choose = |size, now, units| {
        plan_with_history(
            input(size, "auto"),
            Adaptive {
                ttl_ms: 100,
                ..Default::default()
            },
            &history,
            now,
            0,
            units,
        )
        .unwrap()
    };
    assert_eq!(choose(1024, 100, None).target, "home");
    assert_eq!(choose(1025, 100, None).target, "device");
    assert_eq!(choose(1024, 200, None).target, "device");
    assert_eq!(choose(1024, 100, Some(1)).target, "device");
    let exact = plan_with_history(
        input(1024, "device"),
        Adaptive::default(),
        &history,
        100,
        0,
        None,
    )
    .unwrap();
    assert_eq!(exact.estimated_ms, 75.0);
    assert!(exact.reason.contains("measured"));
}

#[test]
fn pins_cannot_override_policy_and_cooldown_is_temporary() {
    let mut history = History::default();
    history.record(sample("home", 10, None));
    let choose = |req, now| {
        plan_with_history(
            req,
            Adaptive {
                cooldown_ms: 20,
                ..Default::default()
            },
            &history,
            now,
            0,
            None,
        )
    };
    assert_eq!(
        choose(input(100_000, "auto"), 29).unwrap().target,
        "cloudflare"
    );
    assert_eq!(choose(input(100_000, "auto"), 30).unwrap().target, "home");
    assert_eq!(choose(input(100_000, "home"), 12).unwrap().target, "home");
    let mut blocked = input(100_000, "home");
    blocked.policy.max_remote_bytes = Some(1024);
    assert!(choose(blocked, 12).is_err());
    history.record(sample("home", 11, Some(30.0)));
    assert_eq!(
        plan_with_history(
            input(100_000, "auto"),
            Adaptive::default(),
            &history,
            12,
            0,
            None
        )
        .unwrap()
        .target,
        "home"
    );
}

#[test]
fn work_estimates_and_queue_never_change_network_byte_limits() {
    let mut request = input(800, "auto");
    request.targets[0].profile.ms_per_unit = Some(1.0);
    let decide = |req, backlog, units| {
        plan_with_history(
            req,
            Adaptive::default(),
            &History::default(),
            0,
            backlog,
            Some(units),
        )
    };
    let first = decide(input(1024, "auto"), 0, 1).unwrap();
    assert_eq!(first.target, "device");
    assert_eq!(decide(input(1024, "auto"), 12, 1).unwrap().target, "home");
    assert!(decide(input(100, "auto"), 0, 0).is_err());
    assert_eq!(decide(request, 0, 1000).unwrap().target, "home");
    let mut limited = input(800, "auto");
    limited.policy.max_remote_bytes = Some(799);
    assert_eq!(decide(limited, 100, u32::MAX).unwrap().target, "device");
}

#[test]
fn wasm_wire_format_agrees_with_native_planner() {
    let mut history = History::default();
    for units in [3, 4] {
        let mut s = sample("device", 1, Some(40.0));
        s.work_units = Some(units);
        history.record(s);
    }
    for units in [2, 3, 4, 5, u32::MAX] {
        let native = plan_with_history(
            input(512, "auto"),
            Adaptive::default(),
            &history,
            10,
            1,
            Some(units),
        )
        .unwrap();
        let mut req = serde_json::to_value(input(512, "auto")).unwrap();
        req["workUnits"] = json!(units);
        req["history"] = json!(history);
        req["pendingDevice"] = json!(1);
        req["nowMs"] = json!(10);
        let actual: serde_json::Value =
            serde_json::from_slice(&truman_router::execute(&serde_json::to_vec(&req).unwrap()))
                .unwrap();
        assert_eq!(actual, json!({"ok":native}));
        assert_eq!(
            native.target,
            if units == 3 || units == 4 {
                "home"
            } else {
                "device"
            }
        );
    }
}

#[test]
fn opt_in_sampling_uses_real_eligible_auto_calls_only() {
    let adaptive = Adaptive {
        sample_device: true,
        ..Default::default()
    };
    let mut history = History::default();
    let choose = |req, history: &History, pending| {
        plan_with_history(req, adaptive, history, 5, pending, None).unwrap()
    };
    let req = || input(100_000, "auto");
    assert_eq!(choose(req(), &history, 0).reason, "sampling device");
    assert_eq!(choose(req(), &history, 1).target, "home");
    assert_eq!(
        choose(input(100_000, "cloudflare"), &history, 0).target,
        "cloudflare"
    );
    let mut restricted = req();
    restricted.policy.allowed = Some(vec!["home".into()]);
    assert_eq!(choose(restricted, &history, 0).target, "home");
    let mut sample = sample("device", 0, Some(500.0));
    sample.bytes = 100_000;
    history.record(sample.clone());
    assert_eq!(choose(req(), &history, 0).target, "device");
    history.record(sample);
    assert_eq!(choose(req(), &history, 0).target, "home");
}
