# Hosting

Truman has the same API on both hosts. Choose by where you want the boxes to live.

|                             | Your own Linux machine           | Cloudflare                   |
| --------------------------- | -------------------------------- | ---------------------------- |
| A box is                    | A SQLite file                    | A Durable Object             |
| Runs happen in              | A pool of threads in one process | The box's own Durable Object |
| Boxes share the machine by  | Fair turns, weighted by `share`  | Cloudflare decides           |
| Longest run                 | 24 hours                         | 15 minutes                   |
| Compute in one run, at most | 1 hour                           | 20 seconds                   |

The [API page](api.md#limits) has every limit.

## Your own Linux machine

```js
import { Truman } from "truman";

const truman = new Truman({
  dir: "./boxes",
  cores: 4,
  memoryMB: 2048,
});

const paid = await truman.create("paid", { share: 4 });
const free = await truman.create("free");
console.log((await paid.settings()).share, (await free.settings()).share);

await truman.close();
```

```text
4 1
```

| Option     | Meaning                                                                                                                                                                                  | Default                      |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `dir`      | The folder that holds every box. One process at a time may use it.                                                                                                                       | Required                     |
| `cores`    | How many runs may compute at the same moment.                                                                                                                                            | Every core                   |
| `memoryMB` | Memory for all the runs going on at once. A run waits until its box's `memoryMB` fits.                                                                                                   | Half of the machine's memory |
| `hosts`    | Sends requests for a host to another address, such as `{ "api.example.com": "http://127.0.0.1:9000" }`. This skips the private address check, and is meant for tests and local services. | None                         |

**Sharing the machine.** When there are more busy boxes than cores, they take turns of about 10 milliseconds. A box with `share: 4` gets four times the compute of a box with `share: 1`. A short run gets in quickly even when every core is busy, and a run that is waiting on the network uses no turn.

**Stopping.** `truman.close()` stops every run and closes the files. If the process dies in the middle of a run, the box and the files it had written are kept, and the run is recorded as `lost`.

**Backing up.** Close Truman and copy the folder.

Node.js prints a warning that SQLite is experimental. Hide it with `node --disable-warning=ExperimentalWarning`.

macOS works too, and is handy for development.

## Cloudflare

This Worker gives each caller a box by name and runs the code it is sent:

```js
import { Truman } from "truman/cloudflare";
export { TrumanObject } from "truman/cloudflare";

export default {
  async fetch(request, env) {
    if (request.headers.get("authorization") !== `Bearer ${env.KEY}`) {
      return new Response("not signed in", { status: 401 });
    }
    const truman = new Truman(env.TRUMAN);
    const name = new URL(request.url).pathname.slice(1);
    const box = await truman.create(name).catch((error) => {
      if (error.code === "EXISTS") return truman.box(name);
      throw error;
    });
    return Response.json(await box.run(await request.text()));
  },
};
```

Its `wrangler.json`:

```json
{
  "name": "boxes",
  "main": "worker.js",
  "compatibility_date": "2026-07-01",
  "durable_objects": { "bindings": [{ "name": "TRUMAN", "class_name": "TrumanObject" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["TrumanObject"] }]
}
```

The binding must be named `TRUMAN`. Set the key and deploy:

```sh
npx wrangler secret put KEY
npx wrangler deploy
```

Then run something:

```sh
curl https://boxes.<your-subdomain>.workers.dev/ada \
  -H "authorization: Bearer <your-key>" \
  -d "write('hello.txt', 'hi'); console.log(list())"
```

Three things differ from Linux:

- `share` is refused, because Cloudflare decides where boxes run.
- `truman.list()` and `truman.usage()` can be about a minute behind. `box.usage()` is always current.
- If Cloudflare ends a run, for example for going over your plan's CPU limit, `run()` throws an error with the code `LOST`. Raise the plan's limit with `limits.cpu_ms` in `wrangler.json`.
