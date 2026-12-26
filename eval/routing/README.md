# Does learned placement help?

[Explore the results offline](REPORT.html) · [How Truman learns](../../learning/README.md) · [Model design and papers](../../learning/NEURAL.md)

The practical question is whether a project finishes sooner after including the time spent learning and making decisions. A correct answer from a slow route still costs time. The model can learn a useful crossover without beating a cheap, fixed policy. The planner remains in charge by default.

## Decision

**Keep learned routing opt-in.** In the primary new-size comparison, always staying local took 4.71 ms per job. Rust starting without fitted profiles took 6.93 ms. The first portable network with online updates and worker-count selection took 7.00 ms. The second, trained on every worker count and updated the same way, took 8.27 ms. Its paired 95% interval translates to 67.8% to 83.0% **more** wall time than always staying local. There were no wrong answers, policy violations, failures or timeouts in the 69,120 timed calls. No learned policy passed the promotion rule.

The second network picked a server for 4,994 of 5,760 jobs, including 1,435 times on Studio’s loopback connection. Rust did so for 1,554. Ranking took the network 0.235 ms per job on average, far smaller than the wall-time gap. With the optional worker reuse rule the same model used a server 2,330 times and took 7.26 ms. That saved 12.2% relative to the same model without reuse (95% interval 6.7% to 17.0%). Adding the rule to the first model instead increased time by 7.2% on this mix (interval from a 0.1% saving to a 15.3% increase).

On familiar sizes the picture changed. The updating width model took 9.26 ms, saving 14.9% against Rust from scratch (95% interval 11.6% to 18.0%). Adding reuse brought it down to 8.32 ms. The first model with reuse took 8.18 ms and always staying local took 6.68 ms. One machine or workload can give a very different answer. For example, on familiar Pi batches the server pin averaged 18.06 ms and the local pin 38.67 ms. These measurements do not justify changing every task to a local pin either.

In a fresh follow-up we gave each operation **one verified local example**. That reduced server decisions for the updating width model from 4,668 to 1,443 out of 5,760. Time fell from 7.85 to 6.86 ms per job, including all 140 practice calls. The 12.7% saving had a paired 95% interval from 7.2% to 18.5%. The effect varied. The first model saved 7.6% (4.0% to 11.4%) while Rust took 7.48 ms with practice and 7.30 ms without it. Always staying local took 4.65 ms. Warmth and the first timing change together here, so we cannot attribute the saving to either alone.

The best learned policy in a later fleet test combined learned identifiers, online timing corrections and one local example. On 74,880 new live jobs across 13 policies, `projectLocal` took 6.357 ms, saving 13.7% against bare Rust at 7.367 ms (95% interval 7.0% to 19.7%). It saved 8.9% against the numeric model with the same practice at 6.975 ms (0.9% to 16.1%). It still took **32.6% longer** than the local pin at 4.795 ms (24.7% to 42.1%). Practice moved the updating project model from 4,585 server calls to 766, saving 23.6% versus no practice (18.5% to 28.5%). On fixed models, teaching from the ensemble reduced 8.146 ms to 7.657 ms. The interval for that saving ranged from −0.1% to 11.7%.

The clearest success was a narrower question. A network trained solely on 960 saved Rust choices learned when to scan a list and when to build an index. On 480 paired tests its decisions came within 5% of fastest 478 times. [The saved history experiment](#learning-from-saved-decisions) compares this result with simple curves, different histories and real dispatch. [Training during use](#training-during-use) measures learning while the application runs, including jobs that finished before a fit could help.

One reason this test is hard to win is the amount of room to improve. Imagine choosing the best simple policy after seeing the times for each of the 12 machine and workload pairs. In the project test that would take 4.551 ms per job, saving 5.1% over always staying local. The same exercise on the familiar-size test would save 16.7%. A 10% improvement on the project mix would require better choices **within** those groups or another improvement to execution. This comparison describes the tested controls. It puts no ceiling on what an individual job could save.

## What was measured

Across 19 live comparisons we timed **1,203,360 jobs** and ran 168,480 practice calls. These counts include repetitions across policies. The 6,125 session records contain zero wrong answers and zero policy violations. All 2,169 failures and timeouts occurred in the deliberate fault study. The totals exclude paired training traces, native vector comparisons, isolated inference timings and compatibility checks. No learned policy met the promotion rule below.

- **Matched live runs** answer the product question. Each policy actually runs one choice per job in its own session. The session clock includes setup, model loading, calibration, warmup, generating and fingerprinting the trial fixtures, verification, logging needed by the benchmark and closing the client. The experiment excludes test server provisioning, preflight checkpoint hashing and writing the final file. We compare total milliseconds divided by the same number of jobs. One batch is one job.
- **Paired replay** diagnoses model quality. The harness captures the legal options and machine readings before the outcomes. It then times each eligible route on a safe, generated input and checks the result. Replay can look up what a different choice cost. It excludes the cost of choosing and cannot reproduce changes to future queues, histories or warmth. Even a perfect hindsight score benefits from lucky timing noise.
- **Isolated prediction** answers how quickly a resident router scores waiting jobs. **Native vector dispatch** answers a different question, whether to run the actual work on CPU or GPU. Both have separate clocks.
- All fixtures are synthetic and repeatable. No project traffic, private job bodies, customer files or third-party prediction services were used. The evidence contains opaque task and hardware identifiers, sizes, timing, selected routes, policy settings and resource readings. Treat similar data from an app as private.

### Before using a result

For each live experiment, [audit.py](../../learning/audit.py) checks the declared grid, complete paired blocks, distinct sessions, seeds and workload fingerprints, policy configurations, counts, durations and byte accounting. A workload fingerprint covers operation, version, shape, ordered round, seed, condition and invocation count. Each policy sees identical deterministic fixtures within its block. The order of policies is shuffled from a separate seed. Clients, task history and online models restart for each policy. A local test server is shared across policies in a block. Remote campaigns share a temporary server across the blocks of a source and suite. Driver caches, the operating system and the network are shared throughout.

**Promotion rule.** Require all of the following on the declared mix.

1. At least five complete blocks per machine and suite, with a recorded configuration for every compared policy.
2. The lower end of a 95% paired interval for total wall-time savings is at least 10% against the fastest simple policy. The lower end must also be nonnegative against independently picking the fastest simple policy per machine and suite in hindsight. That is one pooled comparison. A particular machine and suite can still lose wall time.
3. The observed 95th percentile of active trial time rises by at most 5%, both overall and in every machine and suite, against the respective fastest simple policy.
4. Zero failures, timeouts, wrong answers or policy violations in the contender and its controls. An incorrect answer or route mismatch aborts the harness. A partial run cannot pass the declared grid.
5. A model trained during the session must have evidence that it compared supported options and changed at least one choice. This prevents crediting a worker that never influenced a job.

Each of 10,000 draws resamples whole blocks with replacement within each machine and suite. Keep all policy times in a block together and reselect both sets of simple winners in each draw. Savings are `1 − total(candidate) / total(reference)`. The percentile interval uses seed 1. Positive is faster. Pooling uses the actual trial mix, so larger or slower suites matter more. The report also shows fixed comparisons against uncalibrated Rust and individual changes to the models. Those secondary comparisons never relax the promotion rule.

Five blocks are few. Intervals assume reasonably independent blocks and can miss temporal drift. They cover one contrast at a time and are not corrected for searching many possible winners. The tail checks use observations without an inferential guarantee. The test hosts and workloads were deliberately chosen. Even a passing result would apply only to the tested mix.

## Machines and jobs

The sender was an Apple M5 Max Studio, a Linux PC with a GeForce RTX 3060 Ti, a Ryzen 7600 server or a Raspberry Pi 5. The JavaScript runs used Node 25.2.1 on Studio and 24.24 on Linux. Studio used a same-host loopback server. The other three used separate private SSH loopback tunnels to temporary authenticated servers on Studio. These include both HTTP and tunnel overhead. The signed Wasm catalog and the QuickJS Box server use separate endpoints. Cloudflare was an additional Studio-only sample over HTTPS, using the authenticated pilot and checking the catalog digest first.

| Suite | Work and verifier |
| --- | --- |
| `single` | Solve a shortest tour in local worker Wasm or server Wasmtime. Generated points have a known optimum. Check the permutation, distance and optimum. |
| `batch` | Solve independent tours. Compare up to four local and eight server workers. Both pins get the widest feasible route. |
| `lab` | Run QuickJS arithmetic, memory copies, input transfers and missing-frame checks, each checked independently. New-size runs add a prime sieve checked by trial division. |
| `stress` | Warm, forced cold, competing CPU work, added remote delay, injected remote timeout, injected remote error, advertised outage and recovery. A forced pin rejected before calling the offline server counts as a failure. |
| `catalog` | Check IDs by scanning 65,536 clip entries or building an index within the call. Both implementations run locally and are checked by arithmetic. |
| `vector` | Exact top-five search on CPU or OpenCL, with both cold and already prepared GPU indices, on Linux and Studio with full or single-slot CPU budgets. Compare scores and indices exactly. |

### Recorded live comparisons

Each file is `live-<study>.jsonl.gz`. `N` is rounds per case per policy per block. All fleet studies include the four senders above. The mixed workload combines `single`, `batch` and `lab`. The new-size workload contains 5 single cases, 4 batch cases and 15 script cases, versus 6, 4 and 12 respectively on familiar sizes. Compare policies within a study, never raw speed changes between different mixtures.

| Study | Suite | Seed | N | Blocks | Policies | Main question |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `generalization` | Fleet, mixed new sizes | 106847 | 12 | 60 | 12 | Do predictions transfer to new sizes and an untrained operation? |
| `wide` | Fleet, mixed | 106721 | 12 | 60 | 12 | Do full width labels, feedback and reuse pay? |
| `priming` | Fleet, mixed new sizes | 222317 | 12 | 60 | 12 | What changes with one small local example per task? |
| `project` | Fleet, mixed new sizes | 287669 | 12 | 60 | 13 | Does a network that remembers individual machines make better choices? |
| `main` | Fleet, mixed | 60139 | 12 | 60 | 11 | Does the first portable model beat simple policies? |
| `catalog` | Fleet, catalog | 70381 | 20 | 20 | 12 | Can local learning from scratch switch algorithms? |
| `personalLive` | Studio, new catalog sizes | 238759 | 80 | 5 | 9 | Does a network trained on prior decisions save time during real dispatch? |
| `lookup` | Studio, new catalog sizes | 267191 | 80 | 10 | 10 | Does in-process inference improve the history-trained router? |
| `stream` | Studio, new catalog sizes | 311707 | 30 | 5 | 12 | What does fitting during a short session cost? |
| `background` | Studio, new catalog sizes | 315637 | 128 | 5 | 13 | What if work continues while the network trains? |
| `streamGpu` | Linux, new catalog sizes | 329111 | 128 | 5 | 12 | Can background CUDA training keep up, including XL? |
| `sustained` | Linux, new catalog sizes | 363551 | 512 | 5 | 12 | What happens with four times as many calls per session? |
| `resident` | Linux, batch | 78553 | 48 | 5 | 11 | How much do longer sessions amortize CUDA startup? |
| `wideGpu` | Linux, batch, new sizes | 185507 | 96 | 5 | 10 | Does a larger network help when each session runs 384 batches? |
| `faults` | Fleet, stress | 142933 | 8 | 20 | 14 | How much protection comes from the cooldown? Deliberate failures preclude promotion. |
| `original` | Fleet, mixed | 40529 | 24 | 60 | 8 | Exploratory first run |
| `unseen` | Fleet, mixed new sizes | 52127 | 12 | 60 | 11 | Exploratory distribution shift |
| `batch` | Fleet, batch | 48183 | 24 | 20 | 11 | Exploratory comparison of widths |
| `gpu` | Linux, mixed | 45007 | 12 | 15 | 10 | Exploratory first CUDA run |

The last four runs predate per-row configuration fingerprints. They are preserved as measured, fail the configuration check and cannot justify a default change. The fixtures use unpriced handlers. The audit tracks estimated cost and attempted serialized input bytes including practice. Neither measures actual bills, wire bytes, responses or provider overhead. `trialMs` times task execution including selection, before the external correctness check. Foreground learners drain feedback during each trial. Background learners drain at shutdown. `totalMs` includes the external check and all drains. `modelMs` covers ranking for successful ranked calls, including a second prediction for the reuse rule when applicable. A rejected or unranked call adds no model time to that counter.

### Policy key

- `cold` starts the normal Rust planner with bare profiles and then uses history. `auto` fits profiles before using history. `static` freezes that fit with history disabled. `quick` uses just one round at each endpoint after the warmup, then freezes. For the full fit each endpoint gets a warmup and `min(11,N)` timed rounds per handler. The fit uses median handler times net of separately accounted queue and upload estimates, with nonnegative intercept and slope. Batches also warm all lanes. Fixed `local`, `remote`, `scan` and `index` pins skip practice. The best simple control is reselected from the controls actually run.
- `regression` starts with full practice and updates online. `online` and `explore` use three verified practice examples per handler. The latter allows a 10% randomized attempt rate within estimated penalty 10 ms, ten attempts per session, zero remote bytes and zero estimated spend for exploration. It only considers local clip checks.
- `distilled` uses the first compact model and full fitted profiles. `unprimed` uses it without fitting. `adaptive` adds online corrections to the unprimed model. `joint` additionally ranks every permitted width. `few` adds three verified scalar practice examples per handler. `firstReuse` applies the local reuse rule to `joint`.
- `wide` uses the second portable model with all widths and no practice or correction. `update` adds chosen-only corrections. `tuned` starts `update` with three checked examples per handler. `reuse` applies the local reuse rule to `update` without practice. Both reuse comparisons use a 120-second window and a 150 ms predicted extra time limit. All of these choices still require fresh Rust admission.
- `primed` gives Rust one checked local job per operation. `firstLocal` and `widthLocal` apply that same treatment to `joint` and `update`. Each example uses the smaller calibration endpoint. The sample starts a local worker, provides a timing and never sends remote bytes. A single scalar probe need only warm one batch worker. We added this comparison after seeing how often cold workers went unused on the primary new-size mix. Its new seed changes the inputs and order. The original evaluation stays intact.
- `personal` and `generic` run tiny CPU networks on Studio, with updates enabled and no practice. The personal network saw only ordinary clip lookup decisions from the first shadow session on each sender. The general network uses the first sweep’s tiny checkpoint. Neither model was trained on the new live jobs.
- `project` and `lookup` run small networks with learned name embeddings inside Node. `project` uses the paired width training set. `taught` blends the same measurements with predictions from twelve larger teachers. `lookup` uses only the same 960 observed decisions as `personal`. `projectUpdate` and `lookupUpdate` add online regression. `projectLocal` adds the local practice call to `projectUpdate`. The fleet models can compare all allowed lane counts.
- `refit` trains a fresh tiny network every 48 successes using the latest 192. `refitPractice` includes six verified fixtures before the trials. `overlap` trains in the background. `XL` in a name selects the largest architecture and `More` raises the epochs per fit from 25 to 200. The CPU and CUDA comparisons use the same settings and seed 19.
- `tiny` and `xl` run the first generation neural worker with online corrections on CUDA. `gpu` used full calibration and one width per route. `resident` started the workers without practice and considered every eligible width. Each session includes worker startup and closing. The isolated speed test below examines already resident inference.
- `tiny2` and `xl2` use the second sweep’s validation winners for their size, seeds 37 and 53. They consider every width and update on the selected route. Neither gets any task practice. The comparison uses only new-size batches, with a new seed for inputs and policy order.
- `jointNoCooldown` and `updateNoCooldown` differ from `joint` and `update` only in setting the failure cooldown to zero. Both still honor explicit availability. We replaced a one-block pilot at seed 60251 after finding a successful call under CPU load failed to mark the worker warm. The new campaign corrects the warmth signal, records remote attempts per phase and includes the controls without cooldown.

### Failure and recovery

Each policy faced 1,920 jobs, 240 per phase. `cold` failed or timed out 460 times. For the first learned model the count went from 56 without cooldown to 14 with it. For the updating width model it went from 375 to 53. A local pin avoided all the injected server faults. A server pin failed 720 calls, including 240 that Rust rejected before dispatch. No policy invoked a route declared offline. The intentionally injected timeout and transport faults happened inside the test handler, without interrupting a real server.

Every recovery call succeeded. The updating model tried the server on 14 of 240 recovery calls without cooldown and zero with cooldown. The first model tried it 22 times without cooldown and twice with cooldown. Rust from scratch tried it 226 times. Recovery ran immediately after the outage. These numbers measure avoidance in that interval. They do not establish how quickly a router notices a healthy server after the 30-second timer expires.

## Paired data

Each `<split>.jsonl.gz` contains session-contiguous JSONL. A row holds the pre-execution context and a list of measured options in execution order. Match by target, implementation **and parallelism**, never by array position. The schedule cycles each option through each position independently of case order. Earlier captures were assigned the independently checked expected `sessionRows` at packaging. The collectors now write it directly. [The evidence tests](../../learning/test_evidence.py) verify declared counts, disjoint sessions, shape separation, the serialized fields, model fingerprints and live campaign integrity.

| Split | Trial jobs | Practice rows | Measured trial options | Seed and rounds |
| --- | ---: | ---: | ---: | --- |
| `train` | 5,184 | 1,224 | 10,368 | Fleet 1049 and 4079 × 24. Vector 8021 × 20 |
| `val` | 1,440 | 644 | 2,880 | Fleet 6091 × 12. Vector 8027 × 8 |
| `test` | 2,080 | 644 | 4,160 | Fleet 9199 × 16. Vector 8039 × 14 |
| `unseen` | 1,152 | 676 | 2,304 | New sizes and prime sieve, 20939 × 12 |
| `wtrain` | 1,152 | 4 | 11,136 | All widths, 88783 × 12 |
| `wval` | 384 | 4 | 3,712 | All widths, 89521 × 4 |
| `wtest` | 288 | 4 | 2,880 | New batch shapes with all widths, 90971 × 12 |
| `stress` | 384 | 288 | 720 | Injected conditions, 9239 × 8 |
| `shift` | 960 | 480 | 1,800 | New sizes with faults, 83717 × 16 |
| `clips` | 384 | 96 | 768 | Clip membership, 84257 × 16 |
| `cloud` | 48 | 18 | 144 | Studio plus Cloudflare, 1201 × 8 |

Training uses all training rows, including checked practice. Trial metrics exclude practice. The first batch traces timed one width per handler. The second round added every permitted worker count for batches of 2, 4, 6, 8, 12 and 16 trips with 8, 11, 14 and 16 stops. The 24 `wtest` shapes combine 3, 9 and 13 trips, 10 and 15 stops and four senders. Sixteen shapes also occurred in the earlier new-size diagnostic with different inputs and timing. None occurred in training. The new live comparisons use fresh seeds. Earlier diagnostics motivated the width and reuse experiments, so the final mixture is not a blind test of an untouched research program.

## Learning and controls

The [trainer](../../learning/torch_router.py) uses numeric job and resource features plus identifier embeddings for the set models. The portable student uses just numeric features. An optional local regression corrects the student. The neural checkpoint worker updates a regression on learned features of the chosen path. A streaming worker learns all layers in memory from scratch. None of these modes automatically replaces installed weights.

- [project-training.json](project-training.json) covers six additional students with identifier embeddings. Each uses 8,770 parameters and the same width data as the numeric model. Each group used seeds 19, 37 and 53. The separate validation winners were [direct-53](project.json) and [pooled-53](taught.json). The pooled variant blended each log time equally with the mean prediction of twelve teachers in log space. The [report builder](../../learning/study.py) runs both shipped JS models on pre-decision contexts before comparing with paired measurements.

- [training.json](training.json) covers 6,408 original rows, with 5,256 additional views hiding fitted executor costs. [width-training.json](width-training.json) covers the second experiment with 7,564 rows. Extra views are data augmentation and add no independent measurements. Validation has 2,084 and 2,472 rows respectively. Each run selects its epoch on validation mean log slowdown plus 0.2 times absolute log-time error, penalizing failed choices. The same validation sessions fit interval scaling and winner temperature. This reuses validation information, so we measure coverage on separate sessions. The training log reports the loss metrics from the selected epoch, before export calibration.
- Each full sweep uses seeds 19, 37 and 53 at four sizes. The resulting twelve networks also teach three 7,106-parameter students. Three students train directly without teachers. The first study keeps the validation winner per size and separately for direct and pooled students. The weights here are [pooled-53](distilled.json), [direct-37](direct.json) and [tiny-19](tiny.npz). The first portable live comparison used the pooled student specifically to study distillation. The direct student had a better first-generation validation score. The second study takes the lowest validation score among all six portable candidates for [width.json](width.json) and records the best neural checkpoint overall and per size in [width-replay.json](width-replay.json). Test outcomes do not select checkpoints.
- [scaling.json](scaling.json) contains 24 additional runs. They use one quarter or half of a fixed row shuffle with the same profiles. The smaller sets retain timing hints from some calibration calls whose labels were removed. This measures reducing the number of supervised rows, without reducing the upstream calibration effort.
- [scaling-replay.json](scaling-replay.json) scores all 48 neural checkpoints on identical held-out choices, with updates disabled. Averaging all three seeds per size on 6,408 training rows, tiny and XL picked routes taking 5.975 and 5.974 ms on familiar inputs, and 6.076 and 6.391 ms on new sizes. After adding the width measurements the new-size means were 6.024 and 6.206 ms. The last column of the report changes both the label distribution and the validation set. We saw no consistent advantage from adding parameters on these workloads.
- On 288 additional new batch jobs with 2,880 checked route and width timings, the second portable model picked routes averaging 9.21 ms. The first portable model picked 8.95 ms. The widest local option averaged 11.43 ms and perfect hindsight 6.74 ms. The second model placed 64.9% of jobs within 5% of fastest. Those are frozen replay results. In live sessions one choice can change the worker state for the next decision.
- [replay.json](replay.json) contains the first-generation results. `frozen` scores before any observations, `online` updates on preceding checked probes and the selected route in chronological order. The separate `auto` dispatch may see different history, width or load. It cannot be paired with the fastest pin as if the trials were simultaneous. We exclude it from regret. A fixed policy contributes only to the subset on which it is defined. For example, the CPU and GPU controls cover the 672 vector trials of `test`, and the first-remote control covers 1,408 other jobs. Check denominators before comparing.
- `within5pct` is the fraction of successful comparable choices within 5% of the fastest measured success. Regret is extra milliseconds relative to that success. A failed attempt has no latency target, never a fast zero. Failures are tabulated separately. The replay Brier score sums squared errors over all options against the one-hot fastest outcome. Calibration error averages the absolute gap between confidence in the top choice and its empirical win rate over ten probability bins, weighted by count. Both require all-success multi-option trials. No replay simulates the live cooldown.
- On 2,080 familiar trials the first tiny and XL networks picked paths averaging 5.975 and 5.974 ms. They landed within 5% of the fastest choice on 94.81% and 94.86% of jobs. Hindsight averaged 5.53 ms. On 1,152 new-size trials the first tiny and XL models averaged 6.00 and 6.34 ms, versus 4.86 ms in hindsight. The [boosted tree control](../../learning/trees.py) with 63 leaves reached 94.38% and 88.8% within 5%. This amount of data does not establish a benefit from growing model size.
- `noPi` refits the tiny and direct models after removing the Pi from both training and validation. Each used seed 37, 48 epochs, learning rate 0.003 and batches of 256. On the 640 Pi trials in `test` and `unseen` together, the first planner option averaged 8.28 ms and the frozen tiny model averaged 8.56 ms. This transfer test still allows the new machine to supply its own calibrated profiles.
- [intervals.json](intervals.json) uses the first exported pooled model. After inspecting the first distribution shift, we tested step sizes on timing intervals and kept 0.1 with a target hit rate of 0.8. The model’s base interval is a floor. The fresh clip and shifted-fault sessions changed from 69.27% to 83.07% and from 54.89% to 69.52% coverage. Both also improved the mean central interval score in log time, which penalizes width and adds ten times the distance outside the interval. The small cloud sample’s score got worse. Only successful ranked choices enter this calculation.

### Hardware

[scoring.json](scoring.json) records 39 configurations on the same Linux host with the same 2,080 familiar contexts repeated three times. The reported medians and rates exclude startup, the first request and a warm group. The cost includes the Node selector and, for the neural worker, serialization, the long-lived Python process and transfer. CUDA uses one host thread. The control processes use one or six intra-operation CPU threads. At each concurrency we ran the portable JS student, then increasing neural sizes. The order was CUDA, one CPU thread, six threads for concurrency 1 and 64, reversed for 8. Each cell has one independent process run, without confidence intervals. Warmup differs by group shape. One fast synchronous individual prediction need not yield the lowest wait in a busy queue.

On XL, a single warmed CUDA prediction had median 1.32 ms versus 12.37 ms with six CPU threads and 23.25 ms with one. At 64 simultaneous requests CUDA delivered about 4,594 predictions per second with a 12.71 ms median wait per caller. These are decisions, not completed jobs. The actual `resident` sessions also include Python startup, feedback and the chosen jobs.

In the second-generation live CUDA test, each policy ran 1,920 batches, 384 in each of five sessions. The second XL averaged 26.06 ms per batch and the second tiny model 25.85 ms. Their difference was inconclusive (95% interval for XL savings from −10.6% to +14.4%). The second updating portable model took 15.70 ms, Rust from scratch 21.87 ms and local with the widest batch 4.76 ms. This comparison includes startup and runs one batch at a time. It does not establish how a busy, continuously running GPU service would behave.

[native-sessions.json](native-sessions.json) and [native.jsonl.gz](native.jsonl.gz) record 80 sessions. Seeds 41077, 41081, 41083, 41089 and 41093, two machines, two CPU budgets and four policies gave 3,840 selected dispatches. Each session has 48 measured jobs. The first seed used fixed order per budget, then order varied by seed, host and CPU limit. A selected call runs before two checked pins on the same generated work. CPU, GPU, planner and portable model each own an independent dispatch. For the prepared-index condition we build a GPU index for every strategy, including CPU-only. `selectedMs` includes actual dispatch and ranking. `modelLoadMs`, `preparationMs`, paired verification runs and data generation are outside that clock. This measures route quality from controlled starting states. It is not a full wall-clock promotion comparison.

## Learning from saved decisions

This test asks whether Truman can learn a previously unfamiliar algorithm choice when each job runs just once. It uses the same scan and index code as `catalog`. Both methods share a device and have the same numeric profile. The methods differ only in their opaque implementation names. The two alternatives therefore look identical to a frozen, identity-free portable network. The neural network can tell them apart. An independent timing curve per method can also tell them apart.

[The collector](../../boxes/bench/observed.mjs) checks every answer, saves decisions in a private SQLite database and exports them with `writeRoutingSession`. Only completed choices and their pre-decision menus enter the files. The export removes recommendations, practice calls, calibration delay and selection time. It includes no clip IDs or answer values. It retains the planner’s estimated times and history indicator for auditing. The neural feature allowlist ignores both. The learner sees no untried timing, favorable or unfavorable.

Each history uses the same order, sizes and generated values on four machines. Each machine gets 24 repetitions at ten sizes from 4 through 720 lookups with seed 203971. Each of the five `observed-<mode>.jsonl.gz` logs has 960 individual outcomes. [The counts](observed-counts.json) report actual randomized attempts in each run.

| History | What chose the method | Scans | Indexes |
| --- | --- | ---: | ---: |
| `shadow` | Ordinary Rust planner while the learner watches | 494 | 466 |
| `stalled` | Initial learning run that got stuck despite permission to explore | 0 | 960 |
| `explore` | Corrected learner with the same budget and random seed | 604 | 356 |
| `practice` | Corrected learner after six separate verified fixtures per machine | 635 | 325 |
| `balanced` | Cycle the two methods equally for each size, one call per job | 480 | 480 |

The original regression started favoring the first method with three successful timings. It overrode the planner’s preferred scan on 880 calls before seeing a single scan time. Uncalibrated estimates stopped overlapping and exploration never fired. The regression now recommends the first healthy planner choice until it has three samples of that choice. Explicit exploration can still choose a competitor. In the corrected runs, exploration was limited to local lookups, a 20% draw when alternatives qualified, an estimated penalty up to 10 ms, at most 48 randomized attempts per machine and zero remote bytes and spend. It made 67 randomized choices without practice and 70 with it. The original failure is preserved as captured data. The running SDK has no switch to reintroduce it.

[The training study](../../learning/personal.py) fits all layers separately for each history. Each of four sizes uses seeds 19, 37 and 53, the original learning rates, batches of 64 and exactly 35 epochs on CUDA. There is no paired training data, validation, early stopping or seed selection in this test. [All 60 results](personal.json) include the last training loss and each checkpoint’s mean held-out time. A simple competitor fits time as a nonnegative intercept plus a nonnegative slope times ID count for each seen machine and method. It cannot choose a method with no observations. The neural model can extrapolate to such a method but has no direct timing evidence for it.

[The paired test](observed-test.jsonl.gz) uses a different seed, 216277. Its 480 jobs cover ten different sizes from 2 through 768, each repeated twelve times per machine. Both methods run in rotating order only for this test. No model receives feedback while scoring it. Always scanning averaged 5.729 ms, always building the index 3.774 ms and picking the faster measured method in hindsight 2.222 ms. The straight lines fit to the Rust history averaged 2.233 ms. These averages exclude fitting and decision time.

The three tiny CUDA fits trained on Rust history all averaged 2.225 ms. The three XL fits averaged 2.228 ms. With the stalled history the averages deteriorated to 5.204 ms and 4.167 ms, respectively. The fastest XL seed on the stalled history got 2.990 ms, the slowest 5.738 ms. Growing the network did not solve the lack of observations.

We separately saved [a tiny model trained on CPU](personal.npz) with seed 19 and the same Rust history. The [recorded CPU check](personal-cpu.json) and [tests](../../learning/test_torch_router.py) verify its decisions against the paired holdout. It averaged 2.225 ms, picking the faster method 475 times and landing within 5% on 478 of 480. The two larger misses were at 128 IDs on server1. There are just 40 machine and size combinations in the test. The training history had unusually good coverage too. Every one of its 40 combinations included **at least six examples of each method**, even though every job supplied only one timing.

The small apparent gain over straight lines came entirely from twelve 80-ID trials on Linux. Changing only the target names in the saved test contexts from `device` to `scan` and `index` changed those twelve decisions and erased that gain. The implementation names stayed fixed. This is one reason to keep route names stable. The live catalog harness uses those aliases to pin the methods. This change alone flipped no Studio choices in replay. The live jobs also have fresh inputs and online feedback.

**Fresh live check.** On Studio each policy ran five new sessions of 800 lookups at the ten held-out sizes. Learning all layers from this project’s history cut wall time from 2.607 ms with a generic tiny network to 1.862 ms per request, a 28.6% saving (paired 95% interval 27.0% to 30.0%). The online regression with six probes took 1.005 ms, bare Rust 0.929 ms and the quick fit 0.923 ms. The personalized network still took twice as long as the quick fit. Its setup cost 0.499 ms per request and prediction another 0.204 ms. Offline training is excluded. These comparisons measure a short local job and a fresh CPU worker per session. They say little about a resident GPU on large jobs.

**In-process follow-up.** A [7,746-parameter project model](lookup.json) trained on the same 960 observations came within 5% on 473 of 480 tests, matching the line fits at 2.233 ms. With ten new sessions of 800 lookups per policy, this model took 0.981 ms per trial, saving 47.1% versus 1.852 for the personalized tiny worker (95% interval 45.9% to 48.0%). Architecture, runtime and feedback all changed together. Adding online corrections to this model took 0.985 ms. Regression took 0.973 ms. The quick fit still won at 0.908 ms, with the fixed project model 8.0% slower (6.7% to 9.4%).

The [logged bandit feedback literature](https://proceedings.mlr.press/v37/swaminathan15.html) discusses using the probability of taking an action to correct for selection. [Doubly robust policy evaluation](https://arxiv.org/abs/1103.4601) combines action probabilities and an outcome model. Our trainer fits observed latency directly. We use independent paired measurements to test the resulting choices. We make no claim to infer unbiased savings for arbitrary policies from a deterministic log.

We separately [tested the randomized log checker](../../boxes/test/evaluation.test.mjs) with the 480 paired lookups. The frozen project model disagreed with the first option 276 times. Keeping only deterministic observations left all 276 disagreements unsupported. We then hid one timing per job in ten complementary simulations. Each disputed choice used the alternative once in ten passes. With costs capped at 10 ms, the mean of those ten estimates reproduced the paired difference of 1.529 ms per job to numerical precision. This checks the arithmetic by enumerating assignments. The masks share outcomes and provide no evidence of independent coverage or live speedup. See [the assumptions and bound](../../learning/README.md#what-can-we-tell-from-a-job-that-ran-only-once).

## Training during use

**What a rolling window can learn.** [The replay](../../learning/continual.py) feeds each sender’s saved decisions, in order, to an independent learner. Every 48 successes a fresh fit sees up to 192 recent observations. After each fit the locked model ranks the same 480 paired tests across the four machines. Each test gets only its own sender’s model. The tests never contribute training data. Repeating the tests gives a trajectory, not five independent holdouts. The simple line fits see the same windows.

The [first CUDA sweep](continual.json) trained for 25 epochs per fit. It covers 300 fits across three seeds, four sizes on ordinary history and tiny on the stalled history. After 192 examples per machine, tiny, small, large and XL chose routes averaging 3.887, 3.032, 4.180 and 5.335 ms respectively. The lines achieved 2.233 ms. A [follow-up](longer.json) gave tiny eight times as many epochs. That added 120 fits across both histories. The five means on ordinary history ranged from 2.225 to 2.231 ms. With only index timings the support check kept the default on every test at 3.774 ms. More training could not supply the missing comparison. The longer schedule was chosen after seeing the first results and is exploratory.

**What it costs live.** The Studio short test started a fresh CPU worker for each session of 300 jobs. Including setup and shutdown, 25 epochs took 5.558 ms per job and 200 epochs took 12.049 ms. Six practice calls moved the 25-epoch result to 5.544 ms. Quick calibration took 0.972 ms. The long fit could compare two routes on 1,260 of 1,500 trials and changed 147 Rust recommendations.

In the longer Studio test, each policy ran five sessions of 1,280 jobs. Each session scheduled 26 fits. Training and execution can overlap, so the time in the trainer cannot be added to elapsed wall time. The table counts actual comparisons where Rust’s first healthy choice and at least one competitor each had three successes. Overrides count those comparisons where a different action ran. A replacement means only the newest queued window was retained. Shutdown waited for the last one.

| Studio policy | Wall ms per job | Active p99 ms | Completed fits | Replaced | Comparisons | Overrides |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 25 epochs, wait | 3.315 | 62.93 | 130 | 0 | 6,160 | 2,680 |
| 25 epochs, background | 2.165 | 6.81 | 111 | 19 | 5,021 | 2,400 |
| 200 epochs, wait | 11.104 | 460.76 | 130 | 0 | 6,160 | 1,612 |
| 200 epochs, background | 2.593 | 6.77 | 24 | 106 | 4,337 | 1,062 |

Background training saved 34.7% (34.0% to 35.4%) at 25 epochs and 76.6% (75.8% to 77.9%) at 200 epochs versus waiting. This compares two real scheduling policies with different numbers of fits. Quick calibration still took only 0.904 ms. The Studio runs supersede pilots at seeds 294341 and 307891. The new runs count supported comparisons and use the worker that finishes pending training even when requests stop.

**Training on CUDA.** Five Linux sessions of 1,280 jobs each used the RTX 3060 Ti for training and prediction. The handlers ran locally on CPU. Every model trained in the background. At 25 passes XL actually changed 1,535 choices. At 200 passes it completed two fits per session but never got to compare the two methods during a live decision. Most of the total time came at shutdown. Even a low measured active time would tell us little about the largest model’s decisions here. The fastest simple policy took 2.438 ms per job. Do not infer GPU versus CPU speedups by comparing this host to Studio.

| CUDA network | Wall ms per job | Active p99 ms | Completed fits | Replaced | Comparisons | Overrides |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Tiny, 25 passes | 8.815 | 36.50 | 65 | 65 | 3,481 | 2,009 |
| Tiny, 200 passes | 11.659 | 23.73 | 15 | 115 | 2,116 | 465 |
| XL, 25 passes | 14.009 | 63.99 | 29 | 101 | 2,098 | 1,535 |
| XL, 200 passes | 20.485 | 23.75 | 10 | 120 | 0 | 0 |

**Giving the GPU time to learn.** In the follow-up each policy ran five sessions of 5,120 lookups. We extended the sessions after seeing that the 200-pass XL model had never compared routes in the shorter test. In every longer session it did. Its first supported comparison came at job 2,429 at the median, with a range of 2,325 to 2,453. Jobs are numbered from one. The model finished 27 fits, replaced 503 queued windows and changed 7,055 of 13,555 supported choices.

| CUDA network | Median job at first comparison | Comparisons | Changes | Ranking ms per job | Wall ms per job |
| --- | ---: | ---: | ---: | ---: | ---: |
| Tiny, 25 passes | 578 | 22,665 | 12,804 | 2.219 | 7.918 |
| Tiny, 200 passes | 862 | 15,559 | 7,287 | 2.303 | 9.212 |
| XL, 25 passes | 855 | 18,565 | 11,823 | 10.621 | 18.254 |
| XL, 200 passes | 2,429 | 13,555 | 7,055 | 7.915 | 17.831 |

Every row includes 25,600 decisions. For the 200-pass XL network, ranking alone cost more than the full job with quick calibration at 2.376 ms. The rest of the active call averaged 5.447 ms and time outside the call averaged 4.469 ms, including setup, checks and final training. Background compute overlaps these times. In successive quarters of the session, mean active time was 4.903, 4.195, 18.745 and 25.605 ms. Quick calibration stayed between 2.32 and 2.34 ms. These quarters describe the same five sessions. The timing change could reflect competition with training, inference or which lookup method was chosen. This comparison cannot isolate their effects. The 95% paired interval for XL at 200 passes versus 25 ranged from 4.0% slower to 8.5% faster.

### Runtime check

The Node entry point uses worker threads, SQLite, process spawning and other Node APIs. The package declares Node 24+ and CI uses 24. We also ran the built SDK under Bun 1.4.4 on Studio. The [local example](../../boxes/examples/learned-routing.mjs) completed eight jobs across shadow and live sessions. In a separate one-block compatibility test at seed 352817 the planner, online regression, fixed project network and background PyTorch worker each ran 1,280 lookups. All answers and six regression probes verified. The worker completed 13 fits and changed 472 of 891 comparable choices. A prior 100-job smoke test completed its fits too late to change any calls. These runs test compatibility on the specified path only. The promotion experiments all used Node.

On Studio the same 120 routing tests passed under Node 25.2.1 and Bun 1.4.4, using the built SDK and the real PyTorch worker. This includes sensor mocks, checked practice, shadow and live routing, logging, failure cases and the benchmark harness. We also generated 240 entries for each combination of five collection modes and two runtimes at seed 572189. Both runtimes read all 2,400 entries. The Python trace loader verified 960 single-outcome jobs and 240 paired tests per runtime. Only the routing subset is covered here. This leaves the build toolchain, other SDK features and deployment services unverified on Bun.

For a cross-runtime check, each runtime supplied its own 240 shadow decisions. We trained one project network per file on CPU for 35 epochs with seed 19, batch size 64 and learning rate 0.003. Node and Bun then each scored both networks on all 480 held-out descriptions. They agreed on all 960 choices. Agreement here measures implementation consistency, not route quality.

## Reproduce the measurements

Use an isolated build with a release catalog, the matching SDK and `truman-host`. For signed loopback runs the public key must match the local test catalog. Collectors refuse to replace existing output files. The repository test command builds the SDK. Training used Python 3.12, PyTorch 2.10 with CUDA and NumPy 2 on Linux. The optional tree comparison used scikit-learn 1.7.2. The [model notes](../../learning/NEURAL.md) cover the devices and supported checkpoints. Hardware, caches and software versions affect exact results.

### Inspect existing evidence

```sh
python3 -m unittest learning.test_evidence learning.test_audit learning.test_traces
python3 -m learning.audit --input eval/routing/live-generalization.jsonl.gz \
  --comparators auto cold static quick local remote \
  --contenders joint firstReuse wide update tuned reuse \
  --expected-blocks 60 --expected-sources linux server1 studio pi \
  --expected-suites single batch lab
python3 -m learning.study --check
```

The report is a standalone HTML document. `python3 -m learning.study` rebuilds the embedded numbers from the archives and summary files. It runs the built JavaScript scorer with **only** pre-decision contexts, then joins the predictions to measurements in Python. It requires the compiled Box SDK and uses no Python ML packages. The JavaScript report test visits every held-out example with network access disabled. The study does not retrain the models when refreshing the report.

The runtime comparison uses the same eight test files. With the built SDK and `TRUMAN_TEST_PYTHON` set to a PyTorch interpreter, these Bash commands include the worker integration tests.

```sh
files=(boxes/test/{learning,evaluation,shadow,machine,calibration,neural,measure,measure-compare}.test.mjs)
node --test --test-concurrency=2 "${files[@]}"
bun test --timeout 50000 "${files[@]}"
```

### Collect a fresh session

```sh
export BENCH_SOURCE=studio BENCH_SEED=1049 BENCH_N=24
node boxes/bench/placement.mjs --machine --out target/single.jsonl
node boxes/bench/placement.mjs --machine --batch --out target/batches.jsonl
node boxes/bench/lab.mjs --machine --out target/scripts.jsonl
BENCH_SEED=83717 BENCH_N=16 node boxes/bench/lab.mjs \
  --machine --unseen --stress --out target/shift.jsonl
BENCH_SEED=84257 BENCH_N=16 node boxes/bench/catalog.mjs --machine --out target/clips.jsonl
BENCH_SEED=88783 BENCH_N=12 node boxes/bench/widths.mjs --machine --out target/widths.jsonl
```

Use `--unseen` on placement, lab or widths for the additional shapes. A fresh session ID is generated by default. For multiple senders the calling process must have a private `TRUMAN_BENCH_RELAY` loopback tunnel and a matching ephemeral `TRUMAN_BENCH_KEY` for the appropriate test host. Without a relay the harness starts its own local endpoint. Only `placement.mjs --cloudflare` or the explicit live cloud suite uses the configured private Cloudflare endpoint, which needs a valid test token. The [vector instructions](../../demos/vector/README.md#collect-paired-routing-traces) use an actual OpenCL device.

### Fit, replay and time the models

```sh
data=eval/routing
python -m learning.sweep --device cuda --train "$data/train.jsonl.gz" \
  --validation "$data/val.jsonl.gz" --out target/models
python -m learning.sweep --device cuda --train "$data/train.jsonl.gz" "$data/wtrain.jsonl.gz" \
  --validation "$data/val.jsonl.gz" "$data/wval.jsonl.gz" --out target/widths
python -m learning.sweep --device cuda --train "$data/train.jsonl.gz" "$data/wtrain.jsonl.gz" \
  --validation "$data/val.jsonl.gz" "$data/wval.jsonl.gz" --project-teachers target/widths --out target/project
python -m learning.replay --input "$data/test.jsonl.gz" \
  --models "$data/distilled.json" "$data/direct.json" "$data/tiny.npz" --device cpu
python -m learning.replay --input "$data/wtest.jsonl.gz" \
  --models "$data/distilled.json" "$data/width.json" "$data/project.json" "$data/taught.json"
python -m learning.trees
node boxes/bench/intervals.mjs --input "$data/shift.jsonl.gz" --model "$data/distilled.json"
TRUMAN_DEVICE=cuda TRUMAN_PYTHON="$(command -v python)" node boxes/bench/score.mjs \
  --input "$data/test.jsonl.gz" --model target/models/xl-19.npz --concurrency 64 --rounds 3
```

Use `--denominator 2` or `4` with the first sweep and a new output directory for the nested training subsets. Keep only the epoch and seed chosen by validation. The original larger checkpoints are reproducible from the traces and settings. Binary identity is not guaranteed across platforms, devices or PyTorch versions.

### Run matched policies

The live suite runs checked jobs with all model setup, probes and feedback enabled as declared. For a full fleet comparison, each machine runs the following with its own source, relay settings and unique session name. Remove `--unseen` and use seed 106721 for familiar shapes.

```sh
export BENCH_SEED=106847 BENCH_N=12
for suite in batch single lab; do
  node boxes/bench/compare.mjs --suite "$suite" --blocks 5 --unseen \
    --policies=auto,cold,static,quick,local,remote,joint,firstReuse,wide,update,tuned,reuse \
    --model=joint=eval/routing/distilled.json --model=firstReuse=eval/routing/distilled.json \
    --model=wide=eval/routing/width.json --model=update=eval/routing/width.json \
    --model=tuned=eval/routing/width.json --model=reuse=eval/routing/width.json \
    --rank-widths=joint --rank-widths=firstReuse --rank-widths=wide \
    --rank-widths=update --rank-widths=tuned --rank-widths=reuse \
    --unprimed=joint --unprimed=firstReuse --unprimed=wide --unprimed=update --unprimed=reuse \
    --personalize=joint --personalize=firstReuse --personalize=update \
    --personalize=tuned --personalize=reuse --fixtures=tuned --reuse=firstReuse --reuse=reuse \
    --out "target/live-$BENCH_SOURCE-$suite.jsonl"
done
```

To audit new results, pass all output paths after `--input` and declare the grid that was actually planned. With one sender and three suites the expected count is 15. The recorded live files compress the original complete blocks and never impute missing results.

### Reproduce focused comparisons

The local sample comparison uses the same fresh client and job protocol, with seed 222317 and the model declarations below. Run one block grid per suite and source. The CUDA-only comparison on Linux used seed 185507, 96 rounds and the same `--unseen` option. It uses the second set of trained checkpoints.

```sh
export BENCH_N=12 BENCH_SEED=222317
for suite in batch single lab; do
  node boxes/bench/compare.mjs --suite="$suite" --blocks=5 --unseen \
    --policies=auto,cold,primed,local,remote,static,quick,joint,firstLocal,update,widthLocal,reuse \
    --model=joint=eval/routing/distilled.json --model=firstLocal=eval/routing/distilled.json \
    --model=update=eval/routing/width.json --model=widthLocal=eval/routing/width.json \
    --model=reuse=eval/routing/width.json \
    --rank-widths=joint --rank-widths=firstLocal --rank-widths=update --rank-widths=widthLocal --rank-widths=reuse \
    --personalize=joint --personalize=firstLocal --personalize=update --personalize=widthLocal --personalize=reuse \
    --unprimed=joint --unprimed=update --unprimed=reuse --reuse=reuse \
    --prime-local=firstLocal --prime-local=widthLocal --out "target/priming-$BENCH_SOURCE-$suite.jsonl"
done

export BENCH_N=12 BENCH_SEED=287669
for suite in batch single lab; do
  node boxes/bench/compare.mjs --suite="$suite" --blocks=5 --unseen \
    --policies=auto,cold,primed,local,remote,static,quick,update,widthLocal,project,projectUpdate,projectLocal,taught \
    --model=update=eval/routing/width.json --model=widthLocal=eval/routing/width.json \
    --model=project=eval/routing/project.json --model=projectUpdate=eval/routing/project.json \
    --model=projectLocal=eval/routing/project.json --model=taught=eval/routing/taught.json \
    --rank-widths=update --rank-widths=widthLocal --rank-widths=project --rank-widths=projectUpdate \
    --rank-widths=projectLocal --rank-widths=taught \
    --personalize=update --personalize=widthLocal --personalize=projectLocal --personalize=projectUpdate \
    --unprimed=update --unprimed=project --unprimed=projectUpdate --unprimed=taught \
    --prime-local=widthLocal --prime-local=projectLocal --out "target/project-$BENCH_SOURCE-$suite.jsonl"
done

BENCH_SEED=185507 BENCH_N=96 TRUMAN_DEVICE=cuda TRUMAN_PYTHON="$(command -v python)" \
  node boxes/bench/compare.mjs --suite=batch --blocks=5 --unseen \
  --policies=auto,cold,local,remote,static,quick,update,reuse,tiny2,xl2 \
  --model=update=eval/routing/width.json --model=reuse=eval/routing/width.json \
  --model=tiny2=target/widths/tiny-37.npz --model=xl2=target/widths/xl-53.npz \
  --personalize=update --personalize=reuse --reuse=reuse \
  --unprimed=update --unprimed=reuse --unprimed=tiny2 --unprimed=xl2 \
  --rank-widths=update --rank-widths=reuse --rank-widths=tiny2 --rank-widths=xl2 \
  --out target/linux-gpu.jsonl
```

For the disruption test, `--no-cooldown` disables the timer for one declared model only. All cases still pass through the same resource and permission checks.

```sh
BENCH_N=8 BENCH_SEED=142933 node boxes/bench/compare.mjs --suite=stress --blocks=5 \
  --policies=auto,cold,local,remote,static,regression,distilled,adaptive,joint,few,jointNoCooldown,update,updateNoCooldown,reuse \
  --model=distilled=eval/routing/distilled.json --model=adaptive=eval/routing/distilled.json \
  --model=joint=eval/routing/distilled.json --model=few=eval/routing/distilled.json \
  --model=jointNoCooldown=eval/routing/distilled.json --model=update=eval/routing/width.json \
  --model=updateNoCooldown=eval/routing/width.json --model=reuse=eval/routing/width.json \
  --no-cooldown=jointNoCooldown --no-cooldown=updateNoCooldown \
  --rank-widths=joint --rank-widths=few --rank-widths=jointNoCooldown \
  --rank-widths=update --rank-widths=updateNoCooldown --rank-widths=reuse \
  --unprimed=adaptive --unprimed=joint --unprimed=jointNoCooldown \
  --unprimed=update --unprimed=updateNoCooldown --unprimed=reuse --fixtures=few \
  --personalize=adaptive --personalize=joint --personalize=few --personalize=jointNoCooldown \
  --personalize=update --personalize=updateNoCooldown --personalize=reuse --reuse=reuse \
  --out "target/faults-$BENCH_SOURCE.jsonl"
```

The lookup experiments work entirely locally. IDs and seeds define a repeatable, generated catalog snapshot. The four collection commands below illustrate how to create new logs. The training commands use the checked-in logs and write separate checkpoints. `--observed` can also be combined with independent paired `--train` files. The larger sweep uses all five recorded histories, including the preserved failure case.

```sh
unset TRUMAN_BENCH_RELAY TRUMAN_BENCH_KEY
export BENCH_SOURCE=studio
for mode in shadow explore practice balanced; do
  BENCH_N=24 BENCH_SEED=203971 node boxes/bench/observed.mjs --mode "$mode" \
    --out "target/observed-$BENCH_SOURCE-$mode.jsonl"
done
BENCH_N=12 BENCH_SEED=216277 node boxes/bench/observed.mjs --mode test \
  --out "target/observed-$BENCH_SOURCE-test.jsonl"

python -m learning.personal --device cuda --out target/history-models
python -m learning.continual --device cuda --epochs 25 --out target/continual
python -m learning.continual --device cuda --epochs 200 --tiny-only --out target/longer
python -m learning.torch_router train --observed eval/routing/observed-shadow.jsonl.gz \
  --output target/lookup.json --size project --device cpu --epochs 35 --seed 19 --batch-size 64 --lr 0.003
python -m learning.torch_router train --observed eval/routing/observed-shadow.jsonl.gz \
  --output target/personal.npz --size tiny --device cpu --epochs 35 --seed 19 --batch-size 64 --lr 0.003
python -m learning.replay --input eval/routing/observed-test.jsonl.gz \
  --models target/personal.npz --device cpu --frozen-only

BENCH_N=80 BENCH_SEED=238759 TRUMAN_PYTHON="$(command -v python)" TRUMAN_DEVICE=cpu \
  node boxes/bench/compare.mjs --suite=catalog --unseen --blocks=5 \
  --policies=auto,cold,quick,static,scan,index,online,generic,personal \
  --model=generic=eval/routing/tiny.npz --unprimed=generic \
  --model=personal=eval/routing/personal.npz --unprimed=personal \
  --out target/personal-live.jsonl
```

The next comparisons use the stored checkpoints so each policy has the recorded weights. The last comparison ran on Linux with CUDA. Set `BENCH_N=512 BENCH_SEED=363551` and change the output path to `target/live-sustained.jsonl` for the longer CUDA run. The others ran on Studio. For the Bun compatibility check, the four policies were `cold,online,lookup,stream` with `--stream=stream=tiny,48,192,25,19 --unprimed=stream --background=stream`, a single block, 128 rounds and the same lookup checkpoint.

```sh
export TRUMAN_PYTHON="$(command -v python)" TRUMAN_DEVICE=cpu BENCH_SOURCE=studio
BENCH_N=80 BENCH_SEED=267191 node boxes/bench/compare.mjs --suite=catalog --blocks=10 --unseen \
  --policies=auto,cold,quick,static,scan,index,online,personal,lookup,lookupUpdate \
  --model=personal=eval/routing/personal.npz --unprimed=personal \
  --model=lookup=eval/routing/lookup.json --unprimed=lookup \
  --model=lookupUpdate=eval/routing/lookup.json --unprimed=lookupUpdate --personalize=lookupUpdate \
  --out target/live-lookup.jsonl

BENCH_N=30 BENCH_SEED=311707 node boxes/bench/compare.mjs --suite=catalog --blocks=5 --unseen \
  --policies=auto,cold,quick,static,scan,index,online,personal,lookup,refit,refitMore,refitPractice \
  --model=lookup=eval/routing/lookup.json --unprimed=lookup \
  --model=personal=eval/routing/personal.npz --unprimed=personal \
  --stream=refit=tiny,48,192,25,19 --unprimed=refit \
  --stream=refitMore=tiny,48,192,200,19 --unprimed=refitMore \
  --stream=refitPractice=tiny,48,192,25,19 --fixtures=refitPractice --out target/live-stream.jsonl

BENCH_N=128 BENCH_SEED=315637 node boxes/bench/compare.mjs --suite=catalog --blocks=5 --unseen \
  --policies=auto,cold,quick,static,scan,index,online,personal,lookup,refit,refitMore,overlap,overlapMore \
  --model=lookup=eval/routing/lookup.json --unprimed=lookup \
  --model=personal=eval/routing/personal.npz --unprimed=personal \
  --stream=refit=tiny,48,192,25,19 --unprimed=refit \
  --stream=refitMore=tiny,48,192,200,19 --unprimed=refitMore \
  --stream=overlap=tiny,48,192,25,19 --unprimed=overlap --background=overlap \
  --stream=overlapMore=tiny,48,192,200,19 --unprimed=overlapMore --background=overlapMore \
  --out target/live-background.jsonl

export TRUMAN_DEVICE=cuda BENCH_SOURCE=linux
BENCH_N=128 BENCH_SEED=329111 node boxes/bench/compare.mjs --suite=catalog --blocks=5 --unseen \
  --policies=auto,cold,quick,static,scan,index,online,lookup,overlap,overlapMore,overlapXL,overlapXLMore \
  --model=lookup=eval/routing/lookup.json --unprimed=lookup \
  --stream=overlap=tiny,48,192,25,19 --unprimed=overlap --background=overlap \
  --stream=overlapMore=tiny,48,192,200,19 --unprimed=overlapMore --background=overlapMore \
  --stream=overlapXL=xl,48,192,25,19 --unprimed=overlapXL --background=overlapXL \
  --stream=overlapXLMore=xl,48,192,200,19 --unprimed=overlapXLMore --background=overlapXLMore \
  --out target/live-streamGpu.jsonl
```
