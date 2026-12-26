use truman_host::{Executor, MAX_BYTES};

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
