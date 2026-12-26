# Truman Sandbox for Rust

Run a JavaScript calculation over an in-memory set of files from a Rust application. The host selects the input files, grants any callable operations, and decides whether to keep the result. Building and running this crate requires no Node process, JavaScript package installation, or network service.

```rust
use serde_json::json;
use truman_sandbox::{Files, Limits, Sandbox};

fn main() -> anyhow::Result<()> {
    let runtime = Sandbox::new()?;
    let files = Files::from([("counts".into(), b"20 22".to_vec())]);
    let result = runtime.run_with_tools(
        r#"
          const data = read("counts").split(" ").map(Number);
          const total = await call("sum", data);
          write("summary.json", {total});
          console.log(total);
        "#,
        &files,
        Limits::default(),
        &["sum"],
        |name, input| {
            anyhow::ensure!(name == "sum", "unexpected tool");
            let values: Vec<u32> = serde_json::from_value(input)?;
            Ok(json!(values.into_iter().map(u64::from).sum::<u64>()))
        },
    )?;
    assert_eq!(result.output, "42");
    assert!(!files.contains_key("summary.json"));
    let next = runtime.run(
        r#"console.log(JSON.parse(read("summary.json")).total)"#,
        &result.files,
        Limits::default(),
    )?;
    assert_eq!(next.output, "42");
    Ok(())
}
```

## Embedding

- Live `Sandbox::new()` handles share the prepared interpreter. Dropping the last handle releases it. `Sandbox::with_engine(engine)` prepares a separate interpreter on a chosen `truman_engine::Engine`. Cloning either handle reuses its prepared state. Every run gets a fresh Wasmtime store, QuickJS heap, file map and tool grants.
- `run` grants no tools. `run_with_tools` accepts up to 128 explicitly named callbacks through one dispatcher. Names begin with an ASCII letter, then use letters, digits, underscores, dots or hyphens, up to 96 bytes total. Arguments and replies pass through JSON. Rust invokes callbacks serially, including requests issued together by `Promise.all`. Callbacks can borrow application state for the duration of the run.
- The host must authorize operations, validate inputs, restrict data disclosure and bound callback work. A callback error appears to the script as `Tool call failed`. A successful callback can still have effects if the script fails later. Retrying a run can repeat those effects.
- `Outcome` contains the entire staged file tree, printed output and interpreter fuel consumed. An error returns no file tree. Use [Truman Box](../box/README.md) for transactional SQLite persistence, snapshots and conflict handling. Treat script output, file contents and errors as untrusted.
- Each call blocks the calling thread. For an async server, use a bounded blocking executor. Set `limits.cancel = Some(token.clone())` with a `Cancellation::default()` token and call `token.cancel()` to interrupt the running interpreter. The engine's deadline thread parks when the last timed or cancellable store drops. Deadline and cancellation checks surround callbacks. The host must apply them inside any blocking tool, including network I/O.

## Limits and implementation

Defaults are 32 MiB of linear memory, 10 seconds, 1 billion interpreter fuel units, 16 MiB of staged files, 64 KiB of printed output, 32 tool calls and 1 MiB per tool input or reply. The hard file count cap is 1,024 and script source is limited to 1 MiB. The linear memory limit includes the interpreter and its temporary buffers. Leave room for the input map, its staged copy, tool values, engine code and host overhead outside this budget.

The interpreter receives a restricted import set. No filesystem descriptors, environment variables, module loader or sockets are supplied. Time and entropy are available. Wasmtime applies a separate instruction ceiling and interrupts a running guest through epoch checks. The user-visible fuel counter meters the instrumented interpreter. Fuel can differ between adapters on the same script.

## Startup and distribution

Cargo checks the pinned [QuickJS-NG Wasm image](../../boxes/vendor/quickjs/UPSTREAM) against its SHA-256 digest, then precompiles it using the same metering configuration as the runtime. Specifying Cargo's target triple explicitly keeps the build machine's optional CPU features out of the generated code. Build each release on a compatible builder for its target, such as x86-64 Linux or ARM64 macOS. Unsupported compiler targets fail the build.

The executable embeds the resulting module. Opening a sandbox loads the linked code and prepares the clean JavaScript snapshot. It never reads a runtime cache or accepts a caller-supplied native image. Keep build outputs and dependencies inside the trusted build boundary. [Wasmtime's precompilation guide](https://docs.wasmtime.dev/examples-pre-compiling-wasm.html) explains why deserialization requires trusted bytes.

The [guest API](../../boxes/ENGINE.md) is shared with the JavaScript hosts. The build script extracts the same templates directly from the source tree. Use the workspace checkout when depending on this private crate. Include the [QuickJS and loader notices](../../boxes/vendor/quickjs/LICENSE) when redistributing binaries.
