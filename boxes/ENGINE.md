# Truman script engines

A script runs beside its workspace. The application chooses which files it sees and which named operations it can call. For work that needs another machine, grant a tool that sends a validated input to an approved task. This lets a script keep the source files local and ask a server to process just the selected values.

## One run in Node

```js
import { createTruman } from "@truman/box/node";

const truman = await createTruman({ workers: 1 });
try {
  const sandbox = truman.sandbox({
    policy: { localOnly: true },
    tools: {
      sum: {
        local: true,
        description: "Sum a list of numbers",
        invoke(numbers) {
          if (!Array.isArray(numbers) || !numbers.every(Number.isFinite)) {
            throw new Error("Expected numbers");
          }
          return numbers.reduce((a, b) => a + b, 0);
        },
      },
    },
  });
  const input = new Map([["counts", new TextEncoder().encode("20 22")]]);
  const result = await sandbox.evaluate(`
    const counts = read("counts").split(" ").map(Number);
    const total = await call("sum", counts);
    write("summary.json", {total});
    console.log(total);
  `, {}, input);
  console.log(result.output); // "42"
  console.log(new TextDecoder().decode(result.files.get("summary.json"))); // {"total":42}
} finally {
  await truman.close();
}
```

`Sandbox.evaluate` returns a staged file tree. A [Box with a workspace](WORKSPACE.md) commits changes as one revision on success. A failed run discards file changes. Side effects already performed by external tools can survive any error, cancellation or competing commit. A new invocation starts with fresh globals. Persist application state in files. For a Rust embedder, see [truman-sandbox](../crates/sandbox/README.md).

## Script API

Supply a strict JavaScript async function body up to 1 MiB in UTF-8. It can use standard ECMAScript objects, promises, top-level `await`, and early `return`. Print a result with `console.log` or write a file. The function's return value is discarded. Portable scripts should avoid platform-specific Web APIs, package imports, timers and Node globals.

| Global | Behavior |
| --- | --- |
| `read(path, options?)` | Reads UTF-8 text. `{from: 2, lines: 3}` selects three lines starting at one-based line 2, split on LF. `{bytes: true}` returns a new `Uint8Array` of the whole file. |
| `write(path, value, options?)` | Replaces a file with a UTF-8 string, JSON-serialized value, `ArrayBuffer`, or the bytes in an array view. `{append: true}` appends bytes. |
| `edit(path, old, replacement, options?)` | Replaces one unique literal match. Absent or ambiguous matches throw. `{all: true}` replaces all non-overlapping matches. |
| `list(folder?)` | Returns recursively sorted `{path, size}` entries under a folder or the whole tree. Sizes are bytes. |
| `remove(path)` | Deletes one existing file. |
| `find(glob?)` | Returns sorted paths. `*` and `?` match within one path component, `**` crosses folders, and `**/*.txt` also includes root files. |
| `grep(pattern, path?)` | Searches lines by literal substring or regular expression under one file, folder or the entire workspace. Returns `{path, line, text}` entries with one-based line numbers. |
| `console.log(...args)` | Prints values separated by spaces. `info`, `warn`, `debug` and `error` share the same captured output. Calls are separated by LF. |
| `TextEncoder`, `TextDecoder` | UTF-8 encode/decode for complete buffers. `new TextDecoder("utf-8", {fatal: true})` rejects invalid bytes. The portable subset has no streaming decoder. |
| `await call(name, input?)` | Invokes a granted tool with a JSON value. Omitted input becomes `null`. Await every call. Do not depend on parallel dispatch or completion order. |
| `await fetch(url, options?)` | Requires the `fetch` tool. Sends `{url, method, headers}` with GET or HEAD and no body. The result has `url`, `ok`, `status`, `headers.get/has` and async `text()`, `json()` and `arrayBuffer()`. |

Use canonical relative paths up to 1,024 UTF-8 bytes. Folder names are implicit. A path cannot be both a file and a folder. Empty components, dot components, drive-letter prefixes, backslashes, ASCII control characters and unpaired surrogates are rejected.

The [Node HTTPS tool](HTTP.md) handles bounded UTF-8 documents such as CSV and JSON. The fetch helper's `arrayBuffer()` encodes the decoded text. To preserve binary bytes, pass them through a workspace file. For a PDF, an application may grant a specialized tool such as `await call("pdfText", {documentId})` that verifies access and returns extracted text. PDF parsing belongs to that application tool. A permitted tool can disclose any values the script sends to it. Validate every request and keep credentials on the host.

## Execution and limits

| Adapter | Boundary and cancellation |
| --- | --- |
| Node and browser | A worker runs metered QuickJS-NG in Wasm. The pool can terminate the worker on cancellation and replace it for later jobs. A warm worker reuses a compiled module and a clean image. |
| Rust | Wasmtime runs the same image. Linear memory, instruction fuel and epoch interrupts supplement QuickJS limits. Synchronous Rust callbacks must bound their own work. |
| Regular Cloudflare Worker | QuickJS runs in the current Worker. Instrumented fuel still bounds interpreter work. The platform's CPU limit and clock behavior affect deadlines. No separate thread is available here to terminate a script. |
| Cloudflare Dynamic Worker | A fresh V8 worker uses the shared guest API. The loader is configured with no outbound binding and platform CPU and subrequest limits. It has no Truman fuel counter or per-script QuickJS heap limit. |

Default QuickJS budgets are 32 MiB of interpreter memory, 10 seconds, 1 billion fuel units, 64 KiB of printed output, 16 MiB of file contents, 1,024 files, 32 calls and 1 MiB per serialized tool input or reply. A workspace can change file budgets. An explicit memory or fuel limit in the TypeScript Box or Sandbox requires a metered engine. A deadline can end the caller's wait before an external operation stops. Tools must honor their own deadlines and cancellation signals.

The memory setting limits the QuickJS allocator. Rust additionally caps the underlying Wasm memory. Leave space for worker overhead, the compiled module, file copies, Wasm buffers and host values. In QuickJS the combined pending tool inputs are bounded by the memory setting. The JavaScript bridge limits concurrent replies according to that setting and the per-tool payload budget. Rust dispatches callbacks sequentially.

The [meter](vendor/quickjs/UPSTREAM) charges one unit per interpreter Wasm function entry and loop iteration, plus one per complete 32 bytes of a bulk memory operation. Fuel covers interpreter work including the guest library. It does not measure CPU time or the cost of host callbacks. Different adapters can report different counts for the same source. Clocks and random sampling are available and runs are not deterministic.

The [shared guest library](src/runtime/guest.ts) provides convenience checks inside the script realm. Treat that realm as untrusted. Enforce grants, quotas and final file validation in the host. Low-level users of `@truman/box/quickjs` must supply the trusted metered module, isolate synchronous work from the application event loop, authorize callback requests and validate results. Prefer the Box or Sandbox API for ordinary use.
