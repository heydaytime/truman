import assert from "node:assert/strict";
import test from "node:test";
import { openLocalPlayground } from "../local-playground.mjs";

test("reject cloud-enabled or unverified playgrounds before navigation", async () => {
  for (const [status, body] of [[200, { cloud: true }], [200, {}], [302, { cloud: false }]]) {
    const page = {
      request: {
        async get(url, options) {
          assert.equal(url, "http://127.0.0.1:8790/settings");
          assert.equal(options.maxRedirects, 0);
          return { status: () => status, json: async () => body };
        },
      },
      goto: () => assert.fail("must stop before loading the demo"),
    };
    await assert.rejects(openLocalPlayground(page), /without TRUMAN_CLOUD_URL/);
  }
});

test("block the cloud gateway and credential route before loading even a local demo", async () => {
  const blocked = [];
  const page = {
    request: { get: async () => ({ status: () => 200, json: async () => ({ cloud: false }) }) },
    async route(pattern, handler) {
      await handler({ abort: () => blocked.push(pattern) });
    },
    async goto(origin) {
      assert.deepEqual(blocked, [origin + "/access/cloudflare/**", origin + "/v1/**"]);
      return true;
    },
  };
  await openLocalPlayground(page);
  assert.equal(blocked.length, 2);
});
