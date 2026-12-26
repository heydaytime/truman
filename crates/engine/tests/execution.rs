use truman_engine::{Executor, MAX_BYTES};

fn module(wat: &str) -> anyhow::Result<Executor> {
    Executor::new(&wat::parse_str(wat).unwrap())
}

fn with_body(body: &str) -> Executor {
    module(&format!(
        r#"(module
        (memory (export "memory") 1)
        (func (export "truman_alloc") (param i32) (result i32) i32.const 0)
        (func (export "truman_run") (param i32 i32) (result i64) {body}))"#
    ))
    .unwrap()
}

#[test]
fn calls_have_fresh_memory_and_preserve_raw_bytes() {
    let executor = module(include_str!("echo.wat")).unwrap();
    for payload in [r#"{ "ok" : null }"#, r#"{"error":"invalid input"}"#] {
        assert_eq!(
            executor.run(payload.as_bytes()).unwrap(),
            payload.as_bytes()
        );
    }
}

#[test]
fn reject_invalid_modules_at_load_time() {
    assert!(Executor::new(b"bad wasm").is_err());
    assert!(
        module(r#"(module (import "host" "read" (func)))"#)
            .err()
            .unwrap()
            .to_string()
            .contains("cannot import")
    );
    assert!(module("(module)").is_err());
    let huge = include_str!("echo.wat").replace("17)", "513)");
    assert!(module(&huge).is_err());
    let wrong_type = include_str!("echo.wat").replace("(param i32)", "(param i64)");
    assert!(module(&wrong_type).is_err());
}

#[test]
fn enforce_memory_fuel_and_output_bounds() {
    for (body, expected) in [
        (
            "i32.const 512 memory.grow drop i64.const 0",
            "growing memory",
        ),
        ("(loop br 0) unreachable", "fuel"),
        ("i64.const 0x00000001ffffffff", "outside guest memory"),
        ("i64.const 0x0010000100000000", "output exceeds 1 MiB"),
    ] {
        let error = with_body(body).run(b"{}").unwrap_err();
        assert!(format!("{error:#}").contains(expected), "{error:#}");
    }
}

#[test]
fn enforce_input_limit_and_guest_response_shape() {
    let executor = module(include_str!("echo.wat")).unwrap();
    let mut payload = br#"{"ok":1}"#.to_vec();
    payload.resize(MAX_BYTES, b' ');
    assert_eq!(executor.run(&payload).unwrap().len(), MAX_BYTES);
    payload.push(b' ');
    assert!(executor.run(&payload).is_err());
    for invalid in [
        "{}",
        "not JSON",
        r#"{"ok":1,"error":"oops"}"#,
        r#"{"error":false}"#,
        r#"{"ok":1,"ok":2}"#,
    ] {
        assert!(executor.run(invalid.as_bytes()).is_err());
    }
}

#[test]
fn individual_limits_and_cancellation_do_not_leak() {
    use std::time::Instant;
    use truman_engine::{Cancellation, Engine, Limits};
    let engine = Engine::new().unwrap();
    let task = engine
        .compile(&wat::parse_str(include_str!("echo.wat")).unwrap())
        .unwrap();
    let data = br#"{"ok":2}"#;
    let cancel = Cancellation::default();
    cancel.cancel();
    for limits in [
        Limits {
            memory_bytes: 1,
            ..Default::default()
        },
        Limits {
            fuel: 1,
            ..Default::default()
        },
        Limits {
            fuel: u64::MAX,
            ..Default::default()
        },
        Limits {
            deadline: Some(Instant::now()),
            ..Default::default()
        },
        Limits {
            cancel: Some(cancel),
            ..Default::default()
        },
    ] {
        assert!(task.execute(data, &limits).is_err());
    }
    let out = task.execute(data, &Limits::default()).unwrap();
    assert!(out.fuel_used > 0);
    assert_eq!(out.output, data);
    assert!(out.linear_memory_bytes >= 65536);
}

#[test]
fn deadline_stops_running_code() {
    use std::time::{Duration, Instant};
    let task = with_body("(loop br 0) unreachable");
    let limits = truman_engine::Limits {
        deadline: Some(Instant::now() + Duration::from_millis(5)),
        ..Default::default()
    };
    let err = task.execute(b"{}", &limits).unwrap_err();
    assert!(format!("{err:#}").contains("deadline"), "{err:#}");
}

#[test]
fn parking_and_rearming_preserves_deadlines_and_cancellation() {
    use std::{
        thread,
        time::{Duration, Instant},
    };
    use truman_engine::{Cancellation, Limits};

    let task = with_body("(loop br 0) unreachable");
    for _ in 0..3 {
        let cancel = Cancellation::default();
        thread::scope(|scope| {
            let pending = scope.spawn(|| {
                task.execute(
                    b"{}",
                    &Limits {
                        cancel: Some(cancel.clone()),
                        ..Limits::default()
                    },
                )
                .unwrap_err()
            });
            let error = task
                .execute(
                    b"{}",
                    &Limits {
                        deadline: Some(Instant::now() + Duration::from_millis(5)),
                        ..Limits::default()
                    },
                )
                .unwrap_err();
            cancel.cancel();
            let cancelled = pending.join().unwrap();
            assert!(format!("{error:#}").contains("deadline"), "{error:#}");
            assert!(
                format!("{cancelled:#}").contains("cancelled"),
                "{cancelled:#}"
            );
        });
        thread::sleep(Duration::from_millis(5));
    }
}
