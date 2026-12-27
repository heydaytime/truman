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
