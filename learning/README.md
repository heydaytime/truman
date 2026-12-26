# Learning where to run a job

Truman can practice on examples you approve, make a prediction before each job, and learn from what actually happened. This is an **opt-in experiment** in the resource planner. Existing tasks still use their current Rust policy. The [interactive results](../eval/routing/REPORT.html) explain why.

Imagine checking a few clip IDs against a list. You could scan it for each ID. Or you could build a lookup table once and reuse it for every ID in this request. Scanning can win for three lookups. Building the table can win for 700. A second computer might be faster at either job, but it has to receive the request first.

In the [working example](../boxes/examples/learned-routing.mjs), both methods live on the same device. The app gives Truman the number of IDs as a hint. Truman tries four generated inputs on each method, checks all eight answers, and starts making predictions. In shadow mode the regular planner still chooses. A fresh task then reopens the saved profile and lets the model choose on new inputs. Everything stays local. The example removes its temporary database on exit.

## Where the information comes from

| Question | Source |
| --- | --- |
| What kind of work is this? | The app assigns an opaque operation, version and source. Change the version when the code, work units or relevant data layout changes. |
| How big is it? | The SDK counts JSON bytes, independent invocations and largest item. The app can supply `workUnits`, for example the number of vector comparisons. It defaults to one per invocation. |
| What can run it? | The app registers equivalent handlers. Rust filters by locality, permission, availability, capabilities, pins, slots, CPU, GPU, memory, bytes, estimated cost and remaining deadline. |
| How busy is each machine? | `resources()` reports live capacity and queue estimates. Optional sensors add throughput, load and free memory. A sensor can inform timing but cannot grant capacity. |
| How fast was it? | A successful invocation supplies one elapsed time. A timeout, cancellation or failure supplies a status, never a fast training label. |
| Would the other machine have won? | Usually unknown. Only a deliberately repeated, safe benchmark can supply both timings. Even those runs happen at slightly different times. |

The predictor sees a structured description of each eligible option. It receives no input values, source code, file names, secrets, handler functions, rejected targets or output bodies. Rust checks capability lists before scoring and keeps them out of the model input. Names, sizes and timing can still reveal activity. Use opaque names. The trusted application owns handlers and the work estimator. It must check semantic correctness before returning success if a handler can give a well-formed but wrong answer.

Two jobs with the same description can take different times. A script can stop at its first match or examine every entry. Give Truman a cheap work estimate if that distinction is known. It does not read the job to divine an algorithm, invent a GPU kernel or discover machines on your network.

## Connect a task

The [Box SDK](../boxes/README.md#place-a-task) supplies `host` and registered `handlers`. The following example uses the experimental weights in this checkout. Use an app-private directory for the SQLite file and a trusted path for the model.

```js
import { readFile } from "node:fs/promises";
import {
  Calibration, CompactPredictor, LearnedRouter, NodeMachine, OnlineRegression, RoutingDatabase,
  summarizeRouting,
} from "@truman/box/node";

const machine = new NodeMachine();
machine.calibrate();
const model = new CompactPredictor(JSON.parse(await readFile("eval/routing/distilled.json", "utf8")));
const store = new RoutingDatabase("target/local-routes.sqlite", { maxRecords: 1000 });
const predictor = new OnlineRegression({
  prior: { model, version: "distilled-53" },
  profiles: store, scope: "clip-catalog",
});
const router = new LearnedRouter({ mode: "shadow", predictor, onRecord: store.record });
const task = host.task(handlers, {
  policy: { localOnly: true, deadlineMs: 2000 },
  workUnits: ({ ids }) => ids.length,
  routing: {
    operation: "known-clips", version: "v1", source: "studio",
    policy: router, rankWidths: true,
    machine: target => target === "device" ? machine.snapshot() : undefined,
  },
});

try {
  const result = await task.run({ ids: [1, 4, 27] });
  await router.flush();
  const summary = summarizeRouting(store.recent(1000));
  const [event] = store.recent(1);
  // event.selection.index is the executed option. The proposed index is in ranking.recommended.
  // A sole eligible option or a calibration probe needs no ranking.
} finally {
  try { await router.flush(); } finally { store.close(); }
}
```

`summarizeRouting` works on any iterable of observed records. It separates practice calls, jobs and unsuccessful attempts. Shadow agreement and disagreement require a real comparison. If Rust’s first choice or every alternative lacks support or is cooling down, the call counts as `shadow.unavailable`. For live routing, `live.compared` counts supported comparisons and `live.overrides` counts times a recommendation changed the choice. Randomized exploration is counted separately. These counts alone give no estimate of time saved.

The summary scores the original prediction for the executed path after subtracting calibration and selection time. Unsupported estimates, failures and unranked calls supply no forecast label. Empty means are `null`. Filter records first for a single operation, version or machine.

Use `new OnlineRegression()` to learn from scratch. It uses discounted linear regression on log time, with size, work, lane count, waves, upload, queue and sensor features. A route with fewer than three successes has no independent fit. Until the model can score Rust’s first healthy choice, that choice remains the recommendation. Once it has support, the router compares it with other supported choices. That keeps the model from overruling an unfamiliar default just because another route ran first. It gives no guarantee that every route will be tried. With a pretrained model, every option starts with an estimate. The regression learns a local correction, shrinking uncertain corrections toward the original prediction. The default half-life is 32 newer successes. After eight samples, three consecutive large errors in the same direction reset the fit. Predictions expose reset counts.

`new CompactPredictor(weights)` alone is a fixed 7,106-parameter model, with no Python dependency. In Node, `new ProjectPredictor(weights)` also recognizes the machine, operation, version, target and implementation. Both accept JSON from the [trainer](NEURAL.md). With a saved checkpoint, the PyTorch worker learns an online correction using the last hidden layer. Its underlying network stays fixed.

### Start empty and train as jobs finish

The [streaming worker](NEURAL.md#train-during-use) can instead learn all the neural weights from scratch. It uses the same interface as the other predictors. This example has no initial checkpoint. It trains in memory on the last 192 successful executions, scheduling a new fit every 48. Use one worker per private scope and keep it open across tasks in that scope.

```js
import { LearnedRouter, NeuralPredictor } from "@truman/box/node";

const predictor = await NeuralPredictor.open({
  python: trustedPython, cwd: trumanCheckout, device: "cuda",
  stream: { size: "tiny", every: 48, window: 192, epochs: 200 },
});
const router = new LearnedRouter({ predictor, mode: "shadow" });
try {
  const task = host.task(handlers, {
    workUnits,
    routing: { source: "studio", operation: "known-clips", version: "v1", policy: router },
  });
  for (const input of requests) await task.run(input);
  await router.flush();
  console.log(predictor.training());
} finally {
  await predictor.close();
}
```

In shadow mode the regular planner makes every choice. With explicit live selection, it still recommends the first healthy option until the fitted window includes three successes for that option. The worker publishes a complete model between requests, with no partially trained weights. A busy trainer keeps the most recent pending window. Earlier pending windows can be skipped. `flush()` waits for this work. The fitter can run at the same time as the jobs, so its compute is real even when wall time overlaps. Closing the worker forgets the rolling model. To preserve evidence use the separate, opt-in database and export below.

### Three modes

- **Shadow** is the default when a `LearnedRouter` is installed. It keeps the ordinary choice, queues the comparison and trains on the real result. It dispatches no duplicate job. The queue preserves the order of decisions and completions. It holds at most 1,024 pending events and surfaces errors through `flush()`. A synchronous predictor can still occupy the JavaScript thread.
- **Live** uses the minimum predicted time plus `risk` times the error margin. The default risk is zero. A failed or timed-out path cools down for 30 seconds when another eligible path is available. One job is dispatched once, even if the selected handler fails. Metrics, logging and model errors are visible. A `RoutingObservationError` means the handler may already have produced side effects. Do not retry it automatically.
- **Explore** may choose a plausible competitor instead of the model's favorite. It requires explicit permission, an overlap in predicted intervals, a predicted penalty limit and cumulative attempt, byte and estimated-cost budgets. The penalty is an estimate. The policy checks hard eligibility again immediately before dispatch. The experiment spends its budgets before admission so a race cannot overspend them. The budgets cover randomized attempts in that router instance. They do not cap ordinary work.

```js
import { evaluateExploration } from "@truman/box/node";

const records = [];
const scoring = { expectedJobs: 500, capMs: 10 };
const experimental = new LearnedRouter({
  predictor,
  onRecord: record => { records.push(record); },
  mode: "explore",
  exploration: {
    allow: c => c.operation === "known-clips" && c.version === "v1",
    probability: 0.05, maxPenaltyMs: 2,
    maxAttempts: 10, maxRemoteBytes: 0, maxCostMicros: 0,
  },
});
```

`selection.ranking.probabilities` gives the probability of actually selecting each action, including the effect of exploration. `prediction.probabilityFastest` estimates the chance that a route would win if all options succeeded in a paired run. These answer different questions. A 5% exploration rate says nothing about prediction accuracy. On a normal job only the chosen option gets feedback. No policy can learn about a permanently untried alternative from its own results.

For latency objectives the default choice set has one width per implementation. `rankWidths: true` also lets the predictor compare all permitted worker counts for a batch. It refuses sets over 128 choices. Cost and prefer-local objectives expose just the original winner. Changes to eligibility or the chosen width while inference is pending can reject a call before any effect. The model cannot override a pin, change the payload or redirect a failed request.

### What can we tell from a job that ran only once?

If Rust always builds an index, the log cannot show whether a scan would have saved time. Random assignment can answer a narrower question. On the machines, queues and job descriptions we encountered, how much faster would the model’s recommendation have been than Rust’s first choice on the **current job**?

Choose a scoring limit and number of calls in advance. Run the router above serially with fresh uniform draws independent of the workload. Count attempts independently, including failures, timeouts and cancellations. After all 500 attempts and `await experimental.flush()`, use `evaluateExploration(records, scoring)`. Never filter by outcome or derive `expectedJobs` from the log.

- `savedMsPerJob` is positive for a saving. It scores elapsed time less selection and calibration, capped here at 10 ms. Every unsuccessful job costs the full limit. Agreements contribute zero. `interval95Ms` gives a range for the average expected saving on the visited states. A range spanning zero leaves the winner unclear.
- `unsupported` counts disagreements where either choice had zero chance of running. The interval includes the entire possible difference for each. The point estimate is `null` if any disagreement lacked coverage, if a disputed side never ran, or if a rare draw put the estimate outside the interval. A small attempt budget can easily leave gaps.
- A rejection before dispatch or a history reset can leave no record. A count mismatch fails the check. Counts cannot detect a duplicate or older job replacing a missing record. Use a fresh `onRecord` list, never a rolling query, the reduced training export or a run that lost events. The checker trusts the assignment probabilities and the experiment design.

**How the range works.** Normalize capped costs to [0, 1]. Let `a` and `b` be the two pre-draw forecasts, `p` and `q` their actual assignment probabilities, `y` the observed cost and `I` the indicator of a choice. Each supported disagreement contributes `a − b + I(rust)(y − a)/p − I(model)(y − b)/q`. With honest probabilities the expected residuals correct the forecasts.

For the lower bound, express the contrast as Rust cost plus one minus model cost, less one. For each fixed `λ = 2⁻ʲ`, `j = 0…31`, clip the two nonnegative forecasts to `A = min(a, 0.9p/λ)` and `B = min(1 − b, 0.9q/λ)`. The residual `r = I(rust)(y − A)/p + I(model)(1 − y − B)/q` makes `1 + λr` at least 0.1. Its conditional expectation is at most `exp(λ E[r | past, current options])`. Multiplying these factors divided by their exponential bounds gives a nonnegative supermartingale starting at one. For each slope, sum `A + B − 1 + log(1 + λr)/λ` and subtract `log(64/0.05)/λ`. Take the largest lower bound and swap choices for the upper bound. The penalty covers both signs and all 32 slopes for this comparison. Add the worst-case uncertainty of unsupported rows, divide by all ordinary attempts and restore milliseconds.

This combines [doubly robust evaluation](https://arxiv.org/abs/1103.4601) with a direct betting bound inspired by [off-policy confidence sequences](https://proceedings.mlr.press/v139/karampatziakis21a.html) and [inference for adaptive policies](https://arxiv.org/abs/2210.10768). A fixed seed can check arithmetic in a simulation. Choosing a cap, subset or winning model after seeing outcomes invalidates the coverage claim. Use [whole-session tests](../eval/routing/README.md) to measure startup and changes to future queues, worker warmth and learning.

### When paying to start a local worker can help

If a local worker is expensive to start, a model trying to minimize each individual latency can choose a server forever. For reusable workers that explicitly report `warm: false`, the optional `reuse: { windowMs: 120000, maxPenaltyMs: 150 }` setting asks the predictor a second question. How long would these same options take with the local workers already warm? Only a copy of the metadata changes. A second prediction never starts a worker or sends a job.

For each successful ordinary job the policy compares the best predicted warm time on an unchosen path with the smaller of the observed execution time and the predicted immediate winner. It credits the positive difference once per implementation, across all possible worker counts. Credit expires after the configured window from the first saving. It is consumed when the route is selected for reuse, and cleared when the route executes. A worker must be healthy and predicted faster once warm. Both its estimated delay and its risk-adjusted delay over the immediate choice must fit the credit and the penalty cap. Neither is a guarantee. The ordinary deadline, cost and locality constraints still apply.

The policy records its immediate choice, hypothetical warm estimates and available credit in `ranking.reuse`. Live selections made for reuse skip exploration and report `reason: "reuse"`. The original cold forecast remains the one scored when the job finishes. The heuristic only makes sense when the worker will remain usable across similar calls. The job stream could end just after paying for startup. [Serverless in the Wild](https://www.usenix.org/conference/atc20/presentation/shahrad) describes how much real invocation rates vary. The trade-off also appears in [online rent-or-buy algorithms](https://proceedings.mlr.press/v202/shin23c.html). Their competitive guarantees do not apply here.

### How the router learns when its estimates are too narrow

Set `adaptiveIntervals: true` on a learned router to track timing surprises. The router compares the **executed** option's original range with the observed time after subtracting selection and calibration. A miss widens the next range for that source, operation, version and execution path. A hit trims the extra margin. An unchosen recommendation, an unranked pin, a practice call or a failure supplies no interval label.

The correction adds 0.08 to the log radius after a miss and subtracts 0.02 after a hit. At 80% coverage the two changes balance on average. It cannot narrow the base interval or multiply the upper bound by more than ten. Up to 512 entries stay in this router's memory for a day of inactivity. With zero risk this leaves the predicted winner alone. Positive risk and exploration can use the wider bounds. The separate probability of winning is unchanged.

This is a bounded heuristic inspired by [adaptive conformal inference](https://papers.neurips.cc/paper_files/paper/2021/hash/0d441de75945e5acbc865406fc9a2559-Abstract.html) and [online quantile updates](https://proceedings.mlr.press/v235/angelopoulos24a.html). Selection, changing conditions, finite history and clipping all matter. It offers no guarantee that the next job will fall in the interval.

### Practice without replaying a real job

```js
const calibration = new Calibration({
  fixtures: () => [
    { input: { ids: [1, 2] }, verify: x => Array.isArray(x) && x.length === 2 && x[0] === false && x[1] === true },
  ],
  maxCalls: 4, maxRemoteBytes: 0, maxCostMicros: 0, timeoutMs: 2000, ttlMs: 300000,
});
```

Pass this as `routing.calibration` with the [example's](../boxes/examples/learned-routing.mjs) clip handlers to calibrate on first use and after expiry. Or await `calibration.ensure(task)` in advance. The fixture function receives no real input. Each example can specify a particular target or implementation. The verifier must return literal `true` before the observation counts as a success. Practice is for repeatable, side-effect-free work only.

Concurrent callers share a pass. If the last interested on-demand caller cancels, the pass stops. An explicit `ensure` keeps it running. A failed pass stays failed until expiry or an explicit `clear(task)`. The limits default to eight calls, no remote input bytes, no estimated spend and five seconds. A report lists attempted samples and exhausted limits. The task's own constraints still apply. Metered routes without a positive estimated time charge do not qualify under a price cap, even with a separate fixed fee. The mechanism does not silently send a user's job to another location.

### What persists and who shares it

- Without a store, regression fits stay in memory. `RoutingDatabase` keeps up to 512 profiles and, only when wired to `onRecord`, a bounded history of metadata. An idle fit expires after 24 hours by default. Reusing a database and scope shares the fit between projects with identical operation, version, source and route identifiers, decay and prior version. Use a separate file for a separate trust boundary. `recent()` and `clear()` act on the whole file.
- `task.resetHistory()` clears the Rust planner's in-memory timing evidence for that task. It does not erase a learned model, a saved database or the calibration cache. Stop submitting work and await `flush()` before closing a store. Close a `NeuralPredictor` separately.
- `NodeMachine.calibrate()` runs an integer loop and memory copies. `snapshot()` reads capacity and estimates CPU load from successive readings. `sampleNvidia(index)` explicitly requests an NVIDIA reading. `MachineReports` accepts trusted remote readings with their age including transit time. Neither class polls a network. Stale readings are discarded. The supplied training traces have no varying NVIDIA load sensor, so those feature weights are zero.

### Train a new network from ordinary decisions

The online correction is available immediately. To train all layers separately, a Node app can export a reviewed slice of its own records after flushing its router and before closing the store.

```js
import { writeRoutingSession } from "@truman/box/node";

await router.flush();
const records = store.recent(1000).filter(({context: c}) =>
  c.source === "studio" && c.operation === "known-clips" && c.version === "v1"
);
await writeRoutingSession("target/clips-morning.jsonl", "clips-morning", records);
```

The exporter writes a private file in the same directory, then creates a hard link at the requested name. This requires a filesystem that supports hard links. A failed write cannot publish a partial session or overwrite an existing one. The export omits practice, timestamps, scores and recommendations. It records the allowed menu and the one executed outcome, including failures. It subtracts time spent choosing and waiting for calibration. A log can still reveal activity through identifiers, sizes and machine readings. Use a new session name and disjoint records for each export. The exporter cannot detect duplicate jobs under a new name. Each call includes only one source. Nothing leaves the machine.

The [trainer](NEURAL.md#train-and-compare) accepts these files through `--observed`. No paired data is required to fit a neural latency model. Only successful executions supply labels. Without an independently timed validation set there is no calibrated chance of winning. If every log entry chose the same algorithm, the new model has no measurements of the alternative. We tested exactly this case in the [saved history study](../eval/routing/README.md#learning-from-saved-decisions).

### Why this design

[TypeSafe's description of Jev](https://typesafe.ai/blog/introducing-system-one-models-and-jev) and its [typed SDK](https://github.com/typesafe-ai/typesafe-sdk-python/blob/main/src/typesafe_sdk/_schemas/models.py) suggest a useful interface. Give the model the legal alternatives and ask for structured probabilities. Truman uses measured times and local models. It makes no Jev calls and does not reproduce TypeSafe's proprietary training method.

[Decima](https://arxiv.org/abs/1810.01963) and its [action masks](https://github.com/hongzimao/decima-sim/blob/master/actor_agent.py) illustrate learning to schedule over feasible actions. [Ray's hybrid scheduling policy](https://github.com/ray-project/ray/blob/master/src/ray/raylet/scheduling/policy/hybrid_scheduling_policy.cc) is a useful implementation comparison for resource checks. [StarPU](https://onlinelibrary.wiley.com/doi/abs/10.1002/cpe.1631) treats CPU and GPU execution as a scheduling problem with data movement costs. Here a small Rust planner owns admissibility and rechecks it after inference.

[Ernest](https://www.usenix.org/conference/nsdi16/technical-sessions/presentation/venkataraman) and [Lotaru](https://arxiv.org/abs/2205.11181) motivated small representative experiments and machine-specific measurements. [Discounted regression](https://arxiv.org/abs/1909.09146) motivates downweighting old observations. The bounded inverse-gap sampling rule takes inspiration from [SquareCB](https://proceedings.mlr.press/v119/foster20a.html). Its theoretical guarantees do not carry over to this heuristic.

[Logged bandit evaluation](https://arxiv.org/abs/1003.5956) needs action coverage. A deterministic log alone cannot tell us how often a different route would have won. The [experiment](../eval/routing/README.md) separates paired diagnosis from matched live trials and counts startup, practice and decisions. The current evidence is synthetic. None of it measures traffic from your projects.
