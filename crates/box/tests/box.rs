use anyhow::Result;
use serde_json::json;
use std::sync::OnceLock;
use tempfile::tempdir;
use truman_box::{Cancellation, Conflict, Limits, Sandbox, TrumanBox, Workspace};

fn sandbox() -> Sandbox {
    static ENGINE: OnceLock<Sandbox> = OnceLock::new();
    ENGINE.get_or_init(|| Sandbox::new().unwrap()).clone()
}

#[test]
fn complete_runs_commit_once_and_failures_keep_prior_files() -> Result<()> {
    let folder = tempdir()?;
    let path = folder.path().join("state.db");
    let mut b = TrumanBox::new(Workspace::open(&path)?, sandbox());
    b.workspace.write("input", "20 22")?;
    let receipt = b.run_with_tools(
        r#"const values = read("input").split(" ").map(Number);
           const total = await call("sum",values);
           write("total", String(total)); write("proof",values);
           globalThis.flag = true; console.log(total);"#,
        Limits::default(),
        &["sum"],
        |name, input| {
            assert_eq!(name, "sum");
            assert_eq!(input, json!([20, 22]));
            Ok(json!(42))
        },
    )?;
    assert_eq!(receipt.revision, 2);
    assert_eq!(receipt.output, "42");
    assert!(receipt.fuel_used > 0);
    drop(b);
    let mut next = TrumanBox::new(Workspace::open(&path)?, sandbox());
    let second = next.run(
        r#"console.log(typeof flag, read("total"))"#,
        Limits::default(),
    )?;
    assert_eq!(second.output, "undefined 42");
    let before = next.workspace.load()?;
    for code in [
        r#"write("total","oops"); throw Error("fail");"#,
        r#"write("total","oops"); await call("sum",[10]);"#,
        r#"write("total","oops"); await fetch("https://example.invalid");"#,
        r#"write("bad", "oops"); for(;;){}"#,
    ] {
        assert!(
            next.run(
                code,
                Limits {
                    fuel: 2_000_000,
                    ..Limits::default()
                }
            )
            .is_err()
        );
        assert_eq!(next.workspace.load()?, before);
    }
    let cancel = Cancellation::default();
    cancel.cancel();
    assert!(
        next.run(
            "remove('input')",
            Limits {
                cancel: Some(cancel),
                ..Default::default()
            }
        )
        .is_err()
    );
    assert_eq!(next.workspace.load()?, before);
    Ok(())
}

#[test]
fn concurrent_writer_cannot_be_overwritten_and_tools_are_not_replayed() -> Result<()> {
    let folder = tempdir()?;
    let path = folder.path().join("state.db");
    let mut b = TrumanBox::new(Workspace::open(&path)?, sandbox());
    let mut other = Workspace::open(&path)?;
    let mut calls = 0;
    let result = b.run_with_tools(
        r#"write("first","working");await call("handoff");write("after","working")"#,
        Limits::default(),
        &["handoff"],
        |_, _| {
            calls += 1;
            other.write("other", "wins")?;
            Ok(json!(null))
        },
    );
    let e = result.unwrap_err();
    assert!(e.is::<Conflict>(), "{e:#}");
    assert_eq!(calls, 1);
    assert_eq!(b.workspace.list()?.revision, 1);
    assert_eq!(b.workspace.read("other")?, b"wins");
    assert!(b.workspace.read("first").is_err());
    assert!(b.workspace.read("after").is_err());
    Ok(())
}
