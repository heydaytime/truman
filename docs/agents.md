# Boxes for agents

A box is made to be used by a language model. This page covers what to put in the prompt, what code can do inside, and how to let a box reach the internet safely.

## The manual

`box.manual()` returns a short text that tells the agent what its box can do. It reflects that box's own settings, so an agent without network access is never told about `fetch`. Put it in the system prompt.

```js
import { Truman } from "truman";

const truman = new Truman({ dir: "./boxes" });
const box = await truman.create("ada", { network: { allow: ["api.example.com"] } });

console.log(await box.manual());
await truman.close();
```

```text
You have a box. Run JavaScript in it with the run tool. It is not Linux and not Node: there is no shell, Python, npm, packages or require.
Files are saved between runs; variables are not. Print what you need to see with console.log.

read(path, {from, lines})      text of a file, or some lines from line `from`; {bytes: true} for a Uint8Array
write(path, data)              save text or bytes; folders are made for you; {append: true} adds to the end
edit(path, old, new)           replace text that occurs exactly once; {all: true} for every place
remove(path)                   delete a file or folder
list(folder)                   [{name, size}]; folder names end in "/"
find(glob)                     paths, such as find("src/**/*.js")
grep(regex, path)              [{path, line, text}]; path is a file, folder or glob
await compress(data, format)   bytes; format is "gzip", "deflate" (zlib) or "deflate-raw" (zip)
await decompress(data, format) bytes
computeLeft()                  seconds of compute this run may still use
await fetch(url, options)      the standard fetch

Standard JavaScript works, with top-level await, and so do setTimeout, URL, URLSearchParams, TextEncoder, TextDecoder, atob, btoa, structuredClone, crypto.subtle (digest, importKey, sign, verify, encrypt, decrypt), Intl dates and numbers with time zones, and import of your own files: import { x } from "./src/a.js". A file you change after importing it is loaded fresh in the next run.
There is no DOM, Buffer, WebAssembly, streams or Blob. Clocks do not measure compute; computeLeft() does.
fetch reaches api.example.com (GET, HEAD), up to 1000 requests a run. A run may use 10 s of compute and 64 MB of memory; read at most 21.3 MB at once.
Do as much as you can in one run.
```

## The tool

Give the agent one tool that takes `code` and returns `result.output`. The output holds everything the code printed. If the run failed, it ends with the error, so you don't need to handle failures separately.

If the code prints nothing, the value of its last expression is shown, as in a console.

```js
import { Truman } from "truman";

const truman = new Truman({ dir: "./boxes" });
const box = await truman.create("ada");
const show = async (code) => console.log(`${(await box.run(code)).output}\n`);

await show("[1, 2, 3].map((n) => n * 2)");
await show("const total = 5;\nconsole.log('adding');\ntotal.push(1);");
await show("require('fs')");
await truman.close();
```

```text
[2, 4, 6]

adding
TypeError: not a function
  3 | total.push(1);
  at run.js:3:7

ReferenceError: require is not defined
  1 | require('fs')
  at run.js:1:1
This is not Node and there are no packages. Your own files can be imported. Use read(), write(), edit(), list(), find(), grep(), remove() and fetch().
```

Long output keeps its beginning and its end, with a note in the middle saying how much was left out. The limit is `outputChars`.

## Between runs

Files last between runs. Variables don't: each run starts a new engine. Agents handle this well because the manual says so, and it means a bad run can never leave a box in a broken state.

Code can be split into files and imported.

```js
import { Truman } from "truman";

const truman = new Truman({ dir: "./boxes" });
const box = await truman.create("ada");

await box.run(`write("lib/tax.js", "export const withTax = (price) => price * 1.2;")`);
const { output } = await box.run(`
  import { withTax } from "./lib/tax.js";
  console.log(withTax(50));
`);

console.log(output);
await truman.close();
```

```text
60
```

## Network access

A box has no network until you give it one. `allow` lists the hosts it may reach:

| Rule                | Reaches                                                      |
| ------------------- | ------------------------------------------------------------ |
| `"api.example.com"` | That host only                                               |
| `"*.example.com"`   | Every host under `example.com`, but not `example.com` itself |
| `"*"`               | Any public host                                              |

`methods` lists what it may send. The default is `GET` and `HEAD`, so a box can read but not change anything until you add more.

Private and local addresses are refused whatever the rules say. So are ports other than 80 and 443. Redirects are followed only to hosts the box may reach.

## Secrets

Put an API key in `secrets`, not in the prompt. Truman adds the header to HTTPS requests for that host after they leave the box. The code never sees the key, and the manual tells the agent that its requests are already signed in.

```js
import { Truman } from "truman";

const truman = new Truman({ dir: "./boxes" });
const box = await truman.create("ada", {
  network: { allow: ["api.example.com"], methods: ["GET", "POST"] },
  secrets: { "api.example.com": { Authorization: "Bearer my-key" } },
});

console.log((await box.settings()).secrets);
await truman.close();
```

```text
{ 'api.example.com': [ 'authorization' ] }
```

Reading the settings back gives the header names and never the values. If a response contains an exact copy of the secret, it is replaced with asterisks. A host that returns the secret in another form, such as reversed or encoded, could still reveal it, so attach a secret only to a host you trust with it.

## Copies

A copy is a named picture of all the files in a box. Copies share their contents with the box, so making one is cheap.

Use them to undo an agent's work, or to prepare one box and start many from it.

```js
import { Truman } from "truman";

const truman = new Truman({ dir: "./boxes" });
const template = await truman.create("template");
await template.write("notes.md", "# Notes\n");
await template.save("ready");

const box = await truman.create("ada", { from: { box: "template", copy: "ready" } });
await box.save("before");
await box.run("remove('notes.md')");
await box.restore("before");

console.log(await box.read("notes.md"));
await truman.close();
```

```text
# Notes
```

## Watching what it does

`box.history()` returns past runs with their code, output, errors and every request they made. `box.usage()` returns totals and an hour-by-hour record. See the [API](api.md#history).
