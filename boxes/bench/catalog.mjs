// A held-out algorithm choice on a single computer. The label is checked by arithmetic.
import assert from "node:assert/strict";
import { createTruman } from "@truman/box/node";
import { example, handlers } from "../examples/learned-routing.mjs";
import { cli, measure, settings } from "./measure.mjs";

export const heldOutSizes = [2, 10, 20, 40, 80, 128, 200, 320, 512, 768];

export async function runCatalog(options) {
  const config = settings(options, 20);
  assert(!config.relay, "Catalog is a local-only holdout");
  const op = {
    name: "known-clips",
    version: "v1",
    handlers: handlers.map(({ profile, invoke }) => ({
      profile: { ...profile, target: profile.implementation },
      invoke,
    })),
    workUnits: ({ ids }) => ids.length,
    maxRemoteBytes: 0,
    endpoints: [1, config.unseen ? 800 : 768],
    cases: config.unseen ? heldOutSizes : [3, 24, 64, 160, 512, 700],
    fixture(count, round, seed) {
      const { input, verify } = example(count, seed + 37 * round);
      return {
        items: [input],
        verify(values) {
          assert.equal(values.length, 1);
          verify(values[0]);
        },
      };
    },
  };
  if (config.machine) config.machine = () => options.machine("device");
  const host = await createTruman();
  try {
    if (config.experiment) return await config.experiment(host, [op], config);
    return await measure(host, [op], config);
  } finally {
    await host.close();
  }
}

if (import.meta.main) await cli(runCatalog, ["unseen"]);
