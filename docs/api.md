# API

```js
import { Truman, TrumanError } from "truman";

const truman = new Truman({ dir: "./boxes" });

try {
  await truman.box("nobody").run("1");
} catch (error) {
  console.log(error instanceof TrumanError, error.code);
}
await truman.close();
```

```text
true NOT_FOUND
```

On Cloudflare, import from `truman/cloudflare` and make it with `new Truman(env.TRUMAN)`. Everything else is the same. [Hosting](hosting.md) covers both. The package includes TypeScript types.

## Truman

| Method                   | Returns                                                       |
| ------------------------ | ------------------------------------------------------------- |
| `create(name, options?)` | A new box. Fails with `EXISTS` if the name is taken.          |
| `box(name)`              | The box with that name, without checking that it exists.      |
| `list()`                 | Every box, with its settings and totals.                      |
| `usage()`                | Totals for all boxes together: ever, this month, and by hour. |
| `close()`                | Stops every run and closes the files. Linux only.             |

A name has 1 to 200 characters. `create` takes any of the [settings](#settings), and `from`, which fills the new box with files: `from: "other"` takes another box as it is now, and `from: { box: "other", copy: "ready" }` takes one of its copies.

## Box

| Method                 | Does                                                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `run(code)`            | Runs JavaScript and returns the [result](#results). Runs of one box go one at a time, in order.                       |
| `stop()`               | Stops the current run and drops the ones waiting.                                                                     |
| `manual()`             | Returns the text to put in an agent's prompt.                                                                         |
| `read(path, options?)` | Returns a file's text. `{ from, lines }` reads some lines, counting from 1. `{ bytes: true }` returns a `Uint8Array`. |
| `write(path, data)`    | Saves text or a `Uint8Array`, and makes any folders it needs.                                                         |
| `remove(path)`         | Deletes a file or a folder.                                                                                           |
| `list(folder?)`        | Returns `{ name, size }` for each entry. Folder names end in `/`.                                                     |
| `save(copy)`           | Saves all the files as a named copy, replacing a copy with the same name.                                             |
| `restore(copy)`        | Puts the files back as they were in a copy.                                                                           |
| `discard(copy)`        | Deletes a copy.                                                                                                       |
| `copies()`             | Lists the copies, with their file counts and sizes.                                                                   |
| `settings()`           | Returns the settings. Secrets show their header names only.                                                           |
| `update(changes)`      | Changes the settings you name and leaves the rest.                                                                    |
| `usage()`              | Returns [what the box has used](#usage).                                                                              |
| `history(options?)`    | Returns [past runs](#history), newest first.                                                                          |
| `destroy()`            | Stops the box and deletes everything in it.                                                                           |

## Results

`run` returns a result even when the code fails. It throws only when the run could not happen, such as when the box is over its budget.

| Field            | Meaning                                                                                 |
| ---------------- | --------------------------------------------------------------------------------------- |
| `id`             | The run's number in the box's history.                                                  |
| `ok`             | Whether the code finished without an error.                                             |
| `output`         | What it printed, and then the error if there was one. This is what an agent should see. |
| `error`          | The error alone, or `null`.                                                             |
| `stopped`        | Why Truman ended it: `compute`, `time`, `memory`, `stopped`, or `null`.                 |
| `computeSeconds` | Compute used.                                                                           |
| `seconds`        | Time from start to finish.                                                              |
| `requests`       | How many network requests it made.                                                      |

```js
import { Truman } from "truman";

const truman = new Truman({ dir: "./boxes" });
const box = await truman.create("ada", { limits: { computeSeconds: 0.5 } });

const { ok, stopped, output } = await box.run("console.log('starting'); while (true) {}");
console.log({ ok, stopped, output });
await truman.close();
```

```text
{
  ok: false,
  stopped: 'compute',
  output: 'starting\nStopped: this run used its 0.5 seconds of compute.'
}
```

## Settings

Pass these to `create` or `update`.

| Setting   | Meaning                                                                                                         | Default          |
| --------- | --------------------------------------------------------------------------------------------------------------- | ---------------- |
| `network` | `{ allow, methods }`, or `null` for none. See [network access](agents.md#network-access).                       | `null`           |
| `secrets` | Headers to add for a host: `{ "api.example.com": { Authorization: "..." } }`. See [secrets](agents.md#secrets). | `{}`             |
| `limits`  | What one run may use, and how much the box may store.                                                           | [Below](#limits) |
| `budget`  | What the box may use in a calendar month (UTC): `computeSeconds`, `runs` and `requests`.                        | No budget        |
| `share`   | The box's weight when boxes compete for the machine, above 0 and up to 1000. Linux only.                        | `1`              |

In an update, `null` puts `network`, `secrets`, `limits` or `budget` back to its default. `secrets: { "api.example.com": null }` removes one host's secrets.

## Limits

| Limit            | Meaning                           | Default | Most on Linux | Most on Cloudflare |
| ---------------- | --------------------------------- | ------- | ------------- | ------------------ |
| `computeSeconds` | Compute in one run                | 10      | 3600          | 20                 |
| `seconds`        | Time one run may take             | 120     | 86400         | 900                |
| `memoryMB`       | Memory for one run, at least 8    | 64      | 900           | 64                 |
| `storageMB`      | Files in the box, copies included | 1024    | 1048576       | 9216               |
| `outputChars`    | Characters of output kept         | 20000   | 1000000       | 1000000            |

A compute second is a fixed amount of work, close to a second on a current processor. It is counted by the engine and not by a clock, so the same code costs the same everywhere.

These are fixed:

|                          |                                        |
| ------------------------ | -------------------------------------- |
| Requests in one run      | 1000, with 4 at a time                 |
| One request              | 10 MB sent, 16 MB received, 60 seconds |
| Redirects                | 5                                      |
| Runs waiting for one box | 100                                    |

## Usage

`box.usage()` returns:

| Field                                  | Meaning                                                             |
| -------------------------------------- | ------------------------------------------------------------------- |
| `total`, `month`                       | Counters since the box was made, and for this calendar month (UTC). |
| `hours`                                | The same counters for each hour in the last 32 days that had a run. |
| `storageMB`, `storageLimitMB`, `files` | What is stored.                                                     |
| `budget`                               | The box's monthly budget.                                           |
| `running`, `queued`                    | Whether a run is going on, and how many wait.                       |
| `lastActive`                           | When it last ran.                                                   |

The counters are `runs`, `failures`, `stoppedCompute`, `stoppedTime`, `stoppedMemory`, `stoppedByUser`, `lost`, `computeSeconds`, `seconds`, `requests`, `bytesIn` and `bytesOut`.

## History

A box keeps its last 500 runs. Each has its result, the time it started (`at`), its `code`, whether it is still `running`, and its `requests` with their method, URL, status and size.

`history({ limit, before })` returns `limit` runs, 50 unless you say otherwise, that are older than the run numbered `before`.

```js
import { Truman } from "truman";

const truman = new Truman({ dir: "./boxes" });
const box = await truman.create("ada");
await box.run("console.log('hello')");

const [{ id, code, output, requests }] = await box.history({ limit: 1 });
console.log({ id, code, output, requests });
await truman.close();
```

```text
{ id: 1, code: "console.log('hello')", output: 'hello', requests: [] }
```

## Errors

Truman throws a `TrumanError` with a `code`:

| Code        | Meaning                                                     |
| ----------- | ----------------------------------------------------------- |
| `NOT_FOUND` | There is no such box.                                       |
| `EXISTS`    | There is already a box with that name.                      |
| `INVALID`   | A setting or an argument is wrong. The message says which.  |
| `FILE`      | A file or copy is missing, or the box is full.              |
| `BUDGET`    | The box has used its budget for this month.                 |
| `BUSY`      | Too many runs are waiting for this box.                     |
| `CLOSED`    | The run was stopped before it started, or Truman is closed. |
| `LOST`      | The host failed during the run.                             |
