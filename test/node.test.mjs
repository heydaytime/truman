import assert from "node:assert/strict";
import { test } from "node:test";
import { Truman } from "../dist/index.js";
import { onNode } from "./hosts.mjs";

test("a share is a share of the machine, and changes while a run is going", async () => {
  const host = await onNode({ cores: 1 });
  try {
    const limits = { computeSeconds: 3600, seconds: 3600 };
    const small = await host.truman.create("small", { limits }),
      large = await host.truman.create("large", { limits, share: 3 });
    await Promise.all([small.run("1"), large.run("1")]);
    const ratio = async (during = () => {}) => {
      const runs = [small, large].map((box) => box.run("for (;;);"));
      await new Promise((done) => setTimeout(done, 200));
      await during();
      await new Promise((done) => setTimeout(done, 1500));
      await Promise.all([small.stop(), large.stop()]);
      const [a, b] = await Promise.all(runs);
      return b.computeSeconds / a.computeSeconds;
    };
    const { lanes } = host.truman.host.scheduler,
      time = () => [...lanes.values()].map(({ served, share }) => served * share),
      [a, b] = time();
    await ratio();
    const [c, d] = time(),
      before = (d - b) / (c - a),
      after = await ratio(() => small.update({ share: 30 }));
    assert.ok(before > 2.6 && before < 3.6, String(before));
    assert.ok(after < 0.5, String(after));
  } finally {
    await host.close();
  }
});

test("many busy boxes share a core evenly and a small run gets in quickly", async () => {
  const host = await onNode({ cores: 1 });
  try {
    const busy = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        host.truman.create(`busy ${i}`, { limits: { computeSeconds: 3600, seconds: 3600 } }),
      ),
    );
    const runs = busy.map((box) => box.run("for (;;);"));
    await new Promise((done) => setTimeout(done, 1500));
    const quick = await host.truman.create("quick"),
      start = performance.now();
    assert.equal((await quick.run("console.log(1)")).output, "1");
    const took = performance.now() - start;
    assert.ok(took < 500, `${took} ms`);
    await Promise.all(busy.map((box) => box.stop()));
    await Promise.all(runs);
    const served = [...host.truman.host.scheduler.lanes.values()].slice(0, 6).map((lane) => lane.served);
    assert.ok(Math.max(...served) - Math.min(...served) < 60, served.join(" "));
  } finally {
    await host.close();
  }
});

test("neither past work nor a long wait changes a box's place", async () => {
  const host = await onNode({ cores: 1 });
  try {
    const limits = { computeSeconds: 3600, seconds: 3600 },
      pause = (ms) => new Promise((done) => setTimeout(done, ms));
    const [worked, busy, rested] = await Promise.all(
      ["worked", "busy", "rested"].map((name) => host.truman.create(name, { limits })),
    );
    const alone = worked.run("for (;;);");
    await pause(1500);
    await worked.stop();
    await alone;
    const runs = [busy.run("for (;;);"), rested.run("await new Promise((done) => setTimeout(done, 1200)); for (;;);")];
    await pause(300);
    const start = performance.now();
    await worked.run("for (let i = 0; i < 1e5; i++);");
    assert.ok(performance.now() - start < 500, `${performance.now() - start} ms`);
    await pause(1200);
    const { lanes, turns } = host.truman.host.scheduler,
      { slot } = lanes.values().find(({ thread }) => thread).thread,
      before = turns.total(slot);
    await pause(600);
    const got = turns.total(slot) - before;
    assert.ok(got > 180 && got < 420, `${got} ms`);
    await Promise.all([busy.stop(), rested.stop()]);
    await Promise.all(runs);
  } finally {
    await host.close();
  }
});

test("a run waits for memory", async () => {
  const host = await onNode({ cores: 4, memoryMB: 100 });
  try {
    const boxes = await Promise.all([1, 2].map((i) => host.truman.create(`m${i}`)));
    const slow = boxes[0].run("await new Promise((done) => setTimeout(done, 300))"),
      next = boxes[1].run("1");
    await new Promise((done) => setTimeout(done, 100));
    assert.equal((await boxes[1].usage()).queued, 1);
    await Promise.all([slow, next]);
    await boxes[0].update({ limits: { memoryMB: 200 } });
    await assert.rejects(boxes[0].run("1"), /needs 200 MB/);
  } finally {
    await host.close();
  }
});

test("boxes outlive the process, and a directory has one owner", async () => {
  const host = await onNode();
  try {
    const box = await host.truman.create("kept", { share: 2 });
    await box.run("write('a', 'b')");
    assert.throws(() => new Truman({ dir: host.dir }), /another process/);
    await host.reopen();
    const again = host.truman.box("kept");
    assert.deepEqual(
      [await again.read("a"), (await again.settings()).share, (await host.truman.usage()).total.runs],
      ["b", 2, 1],
    );
    await again.destroy();
    assert.deepEqual([(await host.truman.usage()).boxes, (await host.truman.usage()).total.runs], [0, 1]);
  } finally {
    await host.close();
  }
});

test("a lost thread ends its run and nothing else", async () => {
  const host = await onNode();
  try {
    const [box, other] = await Promise.all(["one", "two"].map((name) => host.truman.create(name)));
    const lost = assert.rejects(
        box.run("write('a', 'b'); await new Promise((done) => setTimeout(done, 5000))"),
        (error) => error.code === "LOST",
      ),
      next = box.run("console.log(read('a'))");
    await new Promise((done) => setTimeout(done, 300));
    await [...host.truman.host.scheduler.threads.values()].find(({ job }) => job).worker.terminate();
    await lost;
    assert.deepEqual(
      [
        (await next).output,
        (await other.run("console.log(2)")).output,
        (await box.usage()).total.lost,
        (await box.history()).at(-1).stopped,
      ],
      ["b", "2", 1, "lost"],
    );
  } finally {
    await host.close();
  }
});
