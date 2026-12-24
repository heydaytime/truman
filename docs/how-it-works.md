# How it works

```mermaid
flowchart LR
  app["Your app"] -- "box.run(code)" --> truman["Truman"]
  subgraph box["One run"]
    engine["QuickJS<br/>in WebAssembly"]
  end
  truman --> engine
  engine -- "read, write" --> files[("SQLite")]
  engine -- "fetch" --> door["Network rules<br/>and secrets"]
  door --> internet["Allowed hosts"]
```

## A run

1. Truman restores a fresh copy of [QuickJS](https://github.com/quickjs-ng/quickjs), a small JavaScript engine, inside WebAssembly. It was prepared once, so this takes well under a millisecond of setup on a warm thread.
2. The code runs. The engine can touch nothing outside its own memory except a short list of functions that Truman gives it, such as reading a file or sending a request.
3. Each write goes straight to SQLite. If the run is stopped halfway, the writes it had made are kept.
4. The engine is thrown away. Nothing in memory reaches the next run.

## Limits

**Compute.** The engine is modified so that every function call, every loop turn and every large copy spends fuel. When the fuel is gone, the engine stops, whatever the code was doing. That catches an endless loop, a `catch` that swallows errors, and a slow regular expression. Work the host does for the code, such as hashing or compressing, is charged too.

**Time.** Each time the engine checks its fuel it also checks the clock. Time spent waiting for a turn on a busy machine doesn't count.

**Memory.** The engine has its own memory with its own ceiling. Reading a file too big to fit fails with a message that says how to read it in parts.

## Files

Files are kept in 64 KB pieces in SQLite. A copy points to the same contents as the original, so it takes almost no space until something changes.

## Two hosts

**On Linux**, one process runs boxes on a pool of threads. A run holds a core for about 10 milliseconds before it offers its place to the box that has had the least, adjusted for `share`. Each box is its own SQLite file, and one more keeps the list of boxes.

**On Cloudflare**, each box is a Durable Object with its own SQLite storage, and one more keeps the list. Boxes report their totals to it about once a minute.

## Security

Two walls stand between the code and your machine. The code runs in QuickJS, which gives it no access to the host. QuickJS runs in WebAssembly, so a bug in the engine is still confined to the run's own memory.

Truman protects against:

- code that never ends, or takes all the memory, storage or output
- reading or changing another box
- reaching private addresses, including through redirects and, on Linux, through names that resolve to them
- reading the secrets you attached to a host

Know its edges:

- **It is not a virtual machine.** The code shares a process with Truman. If you run code from people you don't trust on your own machine, run Truman as its own user or in a container, as a third wall.
- **An allowed host can receive whatever is in the box.** If an agent reads a page that tells it to send its files somewhere, the network rules decide whether it can. Keep `allow` and `methods` short.
- **On Cloudflare, names are looked up by Cloudflare**, so Truman checks the address in the URL and not the one the name resolves to.
- **Boxes have no users.** Anyone who can call your code can use any box they can name. Sign people in first.

## The engine

`vendor/quickjs/quickjs.wasm` is the published `quickjs-wasi` build with fuel added. The program that adds it is in the repository, and gives the same bytes every time. [UPSTREAM](../vendor/quickjs/UPSTREAM) has the command.
