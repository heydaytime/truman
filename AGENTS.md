# Truman testing

- Keep test traffic off live Cloudflare. Use local workerd, loopback hosts, or offline
  replay of recorded results. Check the actual destination behind bindings, relays and
  gateways. Use synthetic credentials and disable telemetry. Apply this to CI, agents,
  ad hoc scripts, warmups, benchmarks and smoke checks.
- Building or deploying Cloudflare support does not authorize live tests. Only a direct
  user request for a specific live run can permit an exception. Follow the global
  Cloudflare and paid testing rules. Get the user's approval of the worst-case cost and
  a numeric ceiling first. Enforce one shared budget, operation and concurrency caps,
  and a deadline before running. Stay local if any cost or limit cannot be bounded.
- Count each Worker loader `.load()` separately, including identical code and every
  item inside a batch. Include automatic V8 selections, retries and cleanup. A private
  binding or a local proxy can still generate billable traffic.

## Where work runs

- Read-only inspection elsewhere is fine at a verified matching revision.
  Start development in the pinned Truman project on the T3 box. Keep agents,
  edits (including Swift), worktrees, Git delivery, tests, Android,
  benchmarks, packaging and portable builds there. Use a separate T3 worktree
  for each writer. Never mirror a checkout or move caches between hosts.
- The Mac project Truman · Apple handles only native Apple builds and tests,
  Darwin release binaries and measurements that require Apple hardware.
  Use a linked T3 task for those checks. If a required host is offline, report
  the missing check. Do not substitute another host or skip the check.
- On a fresh Linux worktree run scripts/setup.sh before ./truman test. After
  changing shared tasks, router, mobile bridge or generated interfaces, check
  both mobile targets. For platform-only changes check that platform. Follow
  mobile/README.md and deploy/README.md for Apple and release artifacts.
- Give the Apple task the exact Git commit and the SHA-256 printed by the Linux
  export. Use an isolated worktree at that commit. The Pro can fetch the one
  exported file over its t3-box SSH alias. Require matching commit, catalog hash
  and passing results before declaring the change verified. Worktree handoffs
  exclude ignored artifacts. Never regenerate Wasm or SDK archives on the Pro.
