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
