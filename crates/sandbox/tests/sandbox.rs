use anyhow::{Result, bail};
use serde_json::json;
use std::sync::OnceLock;
use truman_sandbox::{Cancellation, Files, Limits, Sandbox};

fn sandbox() -> &'static Sandbox {
    static INSTANCE: OnceLock<Sandbox> = OnceLock::new();
    INSTANCE.get_or_init(|| Sandbox::new().expect("metered script engine"))
}

fn fail(code: &str, limits: Limits) -> String {
    format!(
        "{:#}",
        sandbox().run(code, &Files::new(), limits).unwrap_err()
    )
}

#[test]
fn offline_computation_and_reopening() -> Result<()> {
    let mut files = Files::new();
    files.insert(
        "inputs/1".into(),
        b"area,count\nnorth,20\nsouth,22".to_vec(),
    );
    files.insert("inputs/2".into(), vec![0, 255, 41]);
    let result = sandbox().run(
        r#"
          const rows = read("inputs/1",{from:2}).split("\n").map(line => line.split(","));
          console.log(rows.reduce((sum, row) => sum + Number(row[1]), 0));
          write("table.json",{rows});
          const data = read("inputs/2",{bytes:true});
          data[2]++;
          write("new",data);
          write("empty",new Uint8Array());
          write("note","hé");
          write("note","🚞",{append:true});
          edit("note","hé","hello");
          globalThis.flag = 17;
        "#,
        &files,
        Limits::default(),
    )?;
    assert_eq!(result.output, "42");
    assert!(result.fuel_used > 0 && result.fuel_used < Limits::default().fuel);
    assert_eq!(result.files["new"], vec![0, 255, 42]);
    assert_eq!(result.files["inputs/2"], vec![0, 255, 41]);
    assert_eq!(result.files["note"], "hello🚞".as_bytes());
    assert!(result.files["empty"].is_empty());
    assert_eq!(files.len(), 2);
    let next = sandbox().run(
        r#"console.log(typeof flag, read("note"),read("empty").length)"#,
        &result.files,
        Limits::default(),
    )?;
    assert_eq!(next.output, "undefined hello🚞 0");
    assert!(
        sandbox()
            .run(
                r#"write("inputs/2","oops"); throw Error("rollback")"#,
                &files,
                Limits::default()
            )
            .is_err()
    );
    assert_eq!(files["inputs/2"], vec![0, 255, 41]);
    Ok(())
}

#[test]
fn tool_calls_are_explicit_and_only_receive_json() -> Result<()> {
    let mut seen = vec![];
    let result = sandbox().run_with_tools(
        r#"
        const [a,b] = await Promise.all([call("add", {a:19,b:1}),call("add",{a:10,b:12})]);
        console.log(a+b);
        const response = await fetch("https://test.invalid");
        console.log(response.ok, (await response.json()).k);
        try { await call("failed") } catch (e) { console.log(e.message) }
    "#,
        &Files::new(),
        Limits::default(),
        &["add", "fetch", "failed"],
        |name, input| {
            seen.push(name.to_owned());
            match name {
                "add" => Ok(json!(
                    input["a"].as_u64().unwrap() + input["b"].as_u64().unwrap()
                )),
                "fetch" => {
                    assert_eq!(
                        input,
                        json!({"url":"https://test.invalid","method":"GET","headers":{}})
                    );
                    Ok(json!({"status":200,"body":"{\"k\":42}"}))
                }
                _ => bail!("host credentials"),
            }
        },
    )?;
    assert_eq!(seen, ["add", "add", "fetch", "failed"]);
    assert_eq!(result.output, "42\ntrue 42\nTool call failed");
    assert!(
        fail(r#"await fetch("https://test.invalid")"#, Limits::default()).contains("not granted")
    );
    Ok(())
}

#[test]
fn quotas_timers_rejections_and_fresh_instances() -> Result<()> {
    for code in [
        "for(;;){}",
        "for(;;) await Promise.resolve()",
        "while(true){try{while(true){}}catch{}}",
    ] {
        let error = fail(
            code,
            Limits {
                fuel: 1_000_000,
                ..Limits::default()
            },
        );
        assert!(error.contains("fuel"), "{error}");
    }
    let over = fail(
        "new Uint8Array(16*1024*1024)",
        Limits {
            memory_mib: 4,
            ..Limits::default()
        },
    );
    assert!(over.contains("memory") || over.contains("grow"), "{over}");
    let late = fail(
        "for(;;){}",
        Limits {
            timeout_ms: 5,
            fuel: 4_000_000_000,
            ..Limits::default()
        },
    );
    assert!(late.contains("timed out"), "{late}");
    let cancel = Cancellation::default();
    cancel.cancel();
    assert!(
        fail(
            "console.log(1)",
            Limits {
                cancel: Some(cancel),
                ..Limits::default()
            }
        )
        .contains("cancelled")
    );
    assert!(fail("Promise.reject('oops')", Limits::default()).contains("unhandled"));
    assert!(fail("await new Promise(()=>{})", Limits::default()).contains("unresolved"));
    assert!(
        fail(
            "console.log('💡')",
            Limits {
                output_bytes: 3,
                ..Limits::default()
            }
        )
        .contains("Output limit")
    );
    assert!(
        fail(
            "write('a','💡')",
            Limits {
                storage_bytes: 3,
                ..Limits::default()
            }
        )
        .contains("Storage limit")
    );
    assert!(fail("write('../alias','x')", Limits::default()).contains("canonical"));
    assert!(fail("throw Error('oops')", Limits::default()).contains("oops"));
    let result = sandbox().run(
        "console.log(typeof process,typeof require,typeof WebAssembly)",
        &Files::new(),
        Limits::default(),
    )?;
    assert_eq!(result.output, "undefined undefined undefined");
    Ok(())
}

#[test]
fn concurrent_runtimes_share_no_state() {
    std::thread::scope(|scope| {
        for n in 1..=4 {
            scope.spawn(move || {
                let result = sandbox()
                    .run_with_tools(
                        "globalThis.n=await call('n'); write('n',n); console.log(read('n'))",
                        &Files::new(),
                        Limits::default(),
                        &["n"],
                        |_, _| Ok(json!(n)),
                    )
                    .unwrap();
                assert_eq!(result.output, n.to_string());
            });
        }
    });
}

#[test]
fn strict_async_body_utf8_and_fresh_randomness() -> Result<()> {
    let code = r#"
        console.log(this === undefined);
        console.log(new TextDecoder().decode(new TextEncoder().encode("a\uDFFFb")));
        try { new TextDecoder("utf-8", {fatal:true}).decode(Uint8Array.of(255)) }
        catch (error) { console.log(error.message) }
        const numbers = Array.from({length: 129}, () => Math.random());
        if (!numbers.every(n => n >= 0 && n < 1)) throw Error("invalid random data");
        write("sample",numbers);
        return;
        throw Error("unreachable");
    "#;
    let first = sandbox().run(code, &Files::new(), Limits::default())?;
    let second = sandbox().run(code, &Files::new(), Limits::default())?;
    assert_eq!(first.output, "true\na�b\nInvalid UTF-8");
    assert_ne!(first.files["sample"], second.files["sample"]);
    Ok(())
}

#[test]
fn host_validates_file_shape_count_and_grants() {
    let files: Files = (0..truman_sandbox::MAX_FILES)
        .map(|i| (i.to_string(), Vec::new()))
        .collect();
    let too_many = sandbox()
        .run("write('more','')", &files, Limits::default())
        .unwrap_err();
    assert!(
        format!("{too_many:#}").contains("file count limit"),
        "{too_many:#}"
    );
    let mut invalid = files;
    invalid.insert("extra".into(), Vec::new());
    assert!(
        sandbox()
            .run("return;", &invalid, Limits::default())
            .is_err()
    );
    let collision = fail(
        "String.prototype.startsWith=()=>false; write('a','');write('a/child','');",
        Limits::default(),
    );
    assert!(collision.contains("directory"), "{collision}");
    assert!(
        sandbox()
            .run_with_tools(
                "return;",
                &Files::new(),
                Limits::default(),
                &["bad/permission"],
                |_, _| unreachable!()
            )
            .is_err()
    );
    assert!(
        sandbox()
            .run(
                &"a".repeat(1024 * 1024 + 1),
                &Files::new(),
                Limits::default()
            )
            .is_err()
    );
}

#[test]
fn tool_limits_and_failure_before_dispatch() {
    for code in [
        "call('action')",
        "call('action'); throw Error('stop')",
        "await call('action', Infinity)",
        "await call('action','long')",
    ] {
        let result = sandbox().run_with_tools(
            code,
            &Files::new(),
            Limits {
                max_tool_bytes: 4,
                ..Limits::default()
            },
            &["action"],
            |_, _| panic!("call must not reach host"),
        );
        assert!(result.is_err(), "unexpected success for {code}");
    }
    let oversized = sandbox()
        .run_with_tools(
            "await call('action')",
            &Files::new(),
            Limits {
                max_tool_bytes: 4,
                ..Limits::default()
            },
            &["action"],
            |_, _| Ok(json!("long")),
        )
        .unwrap_err();
    assert!(format!("{oversized:#}").contains("payload limit"));
    let mut calls = 0;
    let result = sandbox()
        .run_with_tools(
            "await call('action');await call('action')",
            &Files::new(),
            Limits {
                max_calls: 1,
                ..Limits::default()
            },
            &["action"],
            |_, _| {
                calls += 1;
                Ok(json!(true))
            },
        )
        .unwrap_err();
    assert_eq!(calls, 1);
    assert!(format!("{result:#}").contains("call limit"));
}

#[test]
fn cancellation_interrupts_a_running_guest() -> Result<()> {
    let cancel = Cancellation::default();
    let limits = Limits {
        cancel: Some(cancel.clone()),
        fuel: u64::MAX,
        timeout_ms: 5000,
        ..Limits::default()
    };
    let mut started = false;
    std::thread::scope(|scope| {
        let error = sandbox()
            .run_with_tools(
                "await call('start'); for (;;) {}",
                &Files::new(),
                limits,
                &["start"],
                |_, _| {
                    started = true;
                    let signal = cancel.clone();
                    scope.spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(20));
                        signal.cancel();
                    });
                    Ok(json!(null))
                },
            )
            .unwrap_err();
        assert!(started);
        assert!(format!("{error:#}").contains("cancelled"), "{error:#}");
    });
    let result = sandbox().run("console.log(42)", &Files::new(), Limits::default())?;
    assert_eq!(result.output, "42");
    Ok(())
}

#[test]
fn source_requires_a_nonempty_javascript_body() -> Result<()> {
    for code in ["", " ", "\r\n\t", "\u{feff} \u{a0}"] {
        let error = fail(code, Limits::default());
        assert!(error.contains("non-empty JavaScript"), "{error}");
    }
    let success = sandbox().run("return;", &Files::new(), Limits::default())?;
    assert_eq!(success.output, "");
    Ok(())
}
