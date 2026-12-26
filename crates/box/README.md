# Truman Box for Rust

Give each application owner a private SQLite workspace. Each script runs in a fresh QuickJS instance inside Wasmtime with its own limits. The box stores files across runs. Opening a workspace alone starts no script engine. The library and CLI run without Node or a network service.

```rust
use truman_box::{Limits, Sandbox, TrumanBox, Workspace};
use serde_json::json;

fn main() -> anyhow::Result<()> {
    // Open a private database path instead of ":memory:" for durable storage.
    let workspace = Workspace::open(":memory:")?;
    let runtime = Sandbox::new()?;
    let mut computer = TrumanBox::new(workspace, runtime);
    computer.workspace.write("rows", "20 22")?;
    let receipt = computer.run_with_tools(
        r#"const rows = read("rows").split(" ").map(Number);
           const total = await call("sum", rows);
           write("answer", String(total));
           console.log(total);"#,
        Limits::default(),
        &["sum"],
        |name, input| {
            anyhow::ensure!(name == "sum", "unexpected tool");
            let numbers: Vec<u32> = serde_json::from_value(input)?;
            Ok(json!(numbers.into_iter().map(u64::from).sum::<u64>()))
        },
    )?;
    assert_eq!(receipt.output, "42");
    assert_eq!(receipt.revision, 2);
    assert_eq!(computer.workspace.read("answer")?, b"42");
    Ok(())
}
```

`TrumanBox::open(path)` shares the prepared default sandbox across live handles. The last owner releases it. Each run starts with separate guest memory and globals. `run(code, limits)` grants no tools. Give `run_with_tools` only the names and implementations this run may use. A registered callback can dispatch an [approved task](../router/PLANNER.md). The embedding application owns authorization, destination choice, disclosure checks, credential handling, host-side limits and callback timeouts.

## Persistence

- Each live tree and the set of distinct contents retained across all snapshots have a default quota of 16 MiB each. The default tree limit is 1,024 files with up to 16 snapshots. The catalog may occupy up to 4 MiB. Configure `Workspace::with_limits` consistently across hosts. The sandbox can impose lower limits. Every run loads the current files into host memory. Account for that memory separately from the guest memory ceiling.
- A successful run replaces the live tree in one SQLite transaction and advances the revision once. A guest error or resource limit reached during execution leaves the previous revision intact. A competing commit causes a `Conflict` error. The caller can inspect `error.downcast_ref::<truman_box::Conflict>()`. Re-read the files before making a new decision. Truman never automatically reruns a failed script.
- Tool side effects happen outside SQLite and may survive a failed or conflicting run. Prefer read-only tools and use operation identifiers for side effects. Workspace locks are released before invoking host code.
- `save`, `restore` and `discard` manage named snapshots. `fork` copies a live or saved tree into a destination at revision zero. `destroy` removes the live files and snapshots and records a new generation. Reopening the same path starts empty and invalidates earlier handles. Destruction is a logical deletion. Handle backup retention and secure storage at the application level.
- The [TypeScript workspace](../../boxes/src/workspace/index.ts) shares the SQLite schema and portable `truman.workspace/1` archive format. The archive contains a single tree with canonical base64 data and SHA-256 content digests. Protect its confidentiality and authenticate the source separately. Never accept a database path or raw SQLite database from a guest. Use a private directory for each owner and handle the WAL files with the same care as the database.

## Command line

Build the `truman-box` binary with `cargo build --locked -p truman-box`. Use `truman-box <database-path> <command>`. The parent directory must exist. Every command opens or creates a workspace at the supplied path.

| Command | Input and output |
| --- | --- |
| `run` | JavaScript on stdin, up to 1 MiB. JSON result with `revision`, `output` and `fuelUsed`. No host tools. |
| `write <file>`, `read <file>` | Raw bytes on stdin or stdout |
| `list`, `remove <path>` | List revision and file sizes, or remove a file or directory |
| `snapshot <name>`, `snapshots`, `restore <name>`, `discard <name>` | Manage snapshots |
| `export [name]`, `import <expected-revision>` | Archive JSON via stdout or stdin. The import limit is 32 MiB. Use the revision returned by `list`. |
| `fork <destination-db> [name]` | Copy to a new database |
| `destroy` | Remove files and snapshots and invalidate prior handles |

For application integration, prefer a retained handle. Each CLI `run` starts a fresh process and loads the precompiled interpreter.
