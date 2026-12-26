// Check the historical comparison without importing the experiment into the SDK.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { gunzipSync } from "node:zlib";

const revision = "125643e3659435ca0b903f96375d54badfa98199";
const git = (...args) => execFileSync("git", args, { maxBuffer: 64 << 20 });
const paths = git("ls-tree", "-r", "--name-only", revision, "eval/routing")
  .toString().split("\n").filter(p => /\/live-.*\.jsonl\.gz$/.test(p));
const sessions = new Set();
let timed = 0, catalog = 0, pins = 0, pinErrors = 0, errors = 0, practice = 0;
for (const path of paths) {
  const data = gunzipSync(git("show", revision + ":" + path));
  for (const line of data.toString().trimEnd().split("\n")) {
    const r = JSON.parse(line);
    assert(!sessions.has(r.session));
    sessions.add(r.session);
    const failures = r.failures + r.timeouts + r.wrong + r.violations;
    const n = r.verified + failures - r.calibrationCalls;
    assert.equal(n, r.trialMs.length);
    timed += n;
    practice += r.calibrationCalls;
    errors += failures;
    if (r.suite === "catalog") {
      assert.equal(r.sentBytes, 0);
      catalog += n;
    } else if (r.policy === "local") {
      assert.equal(r.calibrationCalls, 0);
      assert.equal(r.sentBytes, 0);
      pins += n;
      pinErrors += failures;
    }
  }
}
console.log({ revision, files: paths.length, sessions: sessions.size, timed, practice,
  catalog, pins, pinErrors, errors });
