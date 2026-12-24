# Truman

**Boxes for AI agents.** Give an agent somewhere to keep files and run code, without giving it a computer.

A box holds files, runs JavaScript, and reaches only the hosts you allow. There is no container, virtual machine or shell behind it. Each run gets a fresh JavaScript engine inside WebAssembly, and the files live in SQLite, so an idle box is only a file on disk.

```js
import { Truman } from "truman";

const truman = new Truman({ dir: "./boxes" });
const box = await truman.create("ada");

await box.write("sales.csv", "region,amount\nnorth,20\nsouth,22\n");

const result = await box.run(`
  const [, ...rows] = read("sales.csv").trim().split("\\n");
  const total = rows.reduce((sum, row) => sum + Number(row.split(",")[1]), 0);
  write("report.json", { rows: rows.length, total });
  console.log("total is", total);
`);

console.log(result.output);
console.log(await box.read("report.json"));
await truman.close();
```

```text
total is 42
{
  "rows": 2,
  "total": 42
}
```

## Why Truman

- **It starts at once.** There is nothing to boot. A new run restores a ready-made engine instead of starting a machine.
- **It says no by default.** A box has no network until you name the hosts it may reach, and it never sees the keys you attach to its requests.
- **It always ends.** Compute, time, memory, storage and output all have limits. An endless loop stops, and the files it wrote are kept.
- **It talks to agents.** Every box writes its own manual for your prompt, and its errors say what to do next.
- **It remembers.** Files last between runs. You can save a copy of a box, go back to it, or start a hundred new boxes from it.
- **It runs in two places with one API:** on Cloudflare as Durable Objects, or in one Node.js process on your own Linux machine.

## Install

```sh
npm install github:heydaytime/truman
```

Truman needs Node.js 24 or later. It is installed from GitHub; the `truman` package on npm is a different project.

## Give a box to an agent

An agent needs two things: the box's manual in its prompt, and one tool that runs code.

```js
import { Truman } from "truman";

const truman = new Truman({ dir: "./boxes" });
const box = await truman.create("ada");

const system = `You are a data analyst.\n\n${await box.manual()}`;
const tool = {
  name: "run",
  description: "Run JavaScript in your box and see what it prints.",
  input_schema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
};
const onToolCall = async ({ code }) => (await box.run(code)).output;

console.log(await onToolCall({ code: "read('report.csv')" }));
await truman.close();
```

```text
Error: there is no file "report.csv". "/" is empty
  1 | read('report.csv')
  at run.js:1:1
```

That is the whole integration, and it works with any model that can call tools. [Boxes for agents](docs/agents.md) covers the rest.

## Learn more

|                                      |                                                                                  |
| ------------------------------------ | -------------------------------------------------------------------------------- |
| [Boxes for agents](docs/agents.md)   | The prompt, the tool, what code can do inside a box, network access and secrets. |
| [Hosting](docs/hosting.md)           | Running on your own Linux machine or on Cloudflare.                              |
| [API](docs/api.md)                   | Every method, setting, limit and error.                                          |
| [How it works](docs/how-it-works.md) | The engine, how limits are kept, and what the security does and does not cover.  |

## When to use something else

Truman runs JavaScript, and only JavaScript. If your agent needs a shell, Python, npm packages, a browser or a compiler, use a container or a virtual machine.

## Develop

```sh
pnpm install
pnpm check
pnpm test
```

The tests run the same cases on Node.js and on Cloudflare's local runtime. They also run every JavaScript example in these docs, and need no network.

## License

[MIT](LICENSE). The bundled QuickJS engine is also MIT; see [its license](vendor/quickjs/LICENSE).
