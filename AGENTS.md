# Truman

- Keep test traffic off live Cloudflare: CI, scripts, warmups, benchmarks and smoke checks included. A private binding or
  a local proxy can still generate billable traffic. Use local workerd, loopback hosts or recorded results, with
  synthetic credentials.
- A live run needs the user's direct request for that run, their approval of the worst-case cost and a numeric ceiling
  enforced in code. Every Worker loader `.load()` bills separately, including identical code and each item in a batch.
- Develop on the T3 box, one worktree per writer. The Mac project Truman · Apple is only for native Apple builds and
  tests, Darwin release binaries and measurements that need Apple hardware. If a host is offline, report the missing
  check and don't substitute another.
- Give the Apple task the exact commit and the SHA-256 of the Linux export. Never regenerate Wasm or SDK archives on the
  Pro.
- On a fresh Linux worktree run `scripts/setup.sh` before `./truman test`.
