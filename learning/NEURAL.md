# Learning which route is fastest

A laptop may win on a small job because it already has the data. A machine with faster hardware might win on a big job, then lose again if its queue fills up. This experiment estimates the time for **each option the planner admits**. The caller picks one. The scorer cannot register a machine, run the job, raise a budget or change a lane count.

There are four ways to learn.

1. **Practice with paired trials.** Run a repeatable benchmark on every eligible option and record the measured times. Training learns across jobs which combinations of size, load and resources make a route faster. Paired runs require safe, explicitly approved benchmarks. This worker never launches one.
2. **Learn from the chosen result.** Once a job finishes, the worker nudges one route's estimate up or down. It has no measurement for the other routes. If the policy stops choosing a machine, the model can stay wrong about it indefinitely. Exploration belongs to the caller.
3. **Train all layers from saved decisions.** An explicit training run can read [exported decisions](README.md#train-a-new-network-from-ordinary-decisions). Other routes remain visible to the network as choices, but only the actual execution supplies a time. A log with one successful label per job cannot teach the ranking loss directly. It can teach the latency loss and the error range. The model can compare timings learned from similar requests.
4. **Train during use.** A worker can learn all layers of a new network while jobs arrive. It keeps a rolling window in memory and forgets it on shutdown. Early decisions still need the planner.

## What the worker sees

It gets operation, version and source identifiers, total and largest input size, work units and invocation count. Work units are the application's estimate of how much computation a job needs. Each option supplies its target, implementation, lane count, locality, warmth, capacity, requirements, queue and timing profile. Optional machine readings include CPU and GPU use, free memory, throughput and age. Presence indicators distinguish a missing reading from zero load.

The worker never needs the job body. Two equally described jobs with different hidden complexity are indistinguishable. Session ID, condition, phase, sequence, measured history, planner score, rejection reasons and the winner are excluded from the features. Generate the paired choice set **before** running the pins and freeze it. A history-derived lane count, profile or eligibility decision can still leak information upstream.

The checkpoint contains numeric arrays plus a JSON manifest with the architecture and SHA-256 hashes of identifiers, separated by field. New names map to zero embeddings. Randomly hiding identifier fields during training encourages transfer across projects. The online state stores a hash per execution path and numeric regression statistics. Hashes of predictable names are guessable. Treat traces, model and state as private.

## Why a network that looks at a set

Each option has 43 numeric features and five identifier embeddings. Numeric features use log scaling for positive magnitudes, train-only normalization and clipping. The initial timing estimate combines queue and upload with startup, per-wave setup, per-lane compute, copying and sharding. An unpriced executor gets a 1 ms reference before the logarithm.

A shared encoder and residual self-attention compare available options. There is no position embedding. Reordering choices reorders the scores, and masked padding lets rows have different numbers of options. This follows the symmetry in [Deep Sets](https://arxiv.org/abs/1703.06114) and the attention design in [Set Transformer](https://proceedings.mlr.press/v97/lee19d.html). A two-choice problem may gain little from global attention, so compare results with simple baselines.

| Size | Width | Blocks | Heads | Approximate parameters |
| --- | ---: | ---: | ---: | ---: |
| tiny | 32 | 1 | 2 | 15 thousand |
| small | 96 | 3 | 4 | 345 thousand |
| large | 384 | 5 | 6 | 8.94 million |
| xl | 768 | 8 | 12 | 56.87 million |

The training vocabulary determines the exact count. The same head returns two numbers per option.

- `ms` is the exponential of the corrected log time, clipped to 0.001 ms through one day. This estimates a typical time. Long right tails can make the arithmetic mean considerably higher.
- `uncertainty` is the distance in milliseconds from the prediction to its estimated upper bound. For radius `r` on log time, the interval runs from `ms × exp(-r)` to `ms × exp(r)`. The model aims to cover 80% of successful labels. Validation fits one multiplier to the 80th percentile of absolute log error divided by radius. Check actual coverage on unseen sessions.
- When validation includes multiple all-success options, the worker also derives `probabilityFastest` from the corrected log times. It fits a [softmax temperature](https://proceedings.mlr.press/v70/guo17a.html) to winners from the validation sessions. This estimate is conditional on success and can get worse under load, new workloads or online updates. It is unrelated to the probability of randomized exploration.


Training combines three terms per job. The first is smooth L1 error on log time. The second is 0.4 times the [80th-percentile pinball loss](https://scikit-learn.org/stable/modules/generated/sklearn.metrics.mean_pinball_loss.html) on absolute log error, detached from the time prediction. The third is 0.35 times cross entropy against a soft ordering of successful options, in the spirit of [listwise ranking](https://www.microsoft.com/en-us/research/publication/learning-to-rank-from-pairwise-approach-to-listwise-approach/). Both orderings use softmax of negative log time divided by 0.35. Near ties get less decisive targets. Failed, timed-out and cancelled outcomes provide no latency label. Jobs with no successes are excluded. This scorer does not estimate failure probability.

### Correct a saved checkpoint

The network stays frozen. The worker keeps a small linear fit on 12 learned features plus a constant for each combination of operation, version, source, target, implementation, locality, warmth and lane count. This separates representation learning from last-layer updates, a distinction explored in [Deep Bayesian Bandits Showdown](https://arxiv.org/abs/1802.09127). The update here is deterministic discounted ridge regression.

Each completed success contributes the log error of the original prediction, after subtracting the policy's selection time from observed latency. Every earlier sample on that path retains 96% of its weight per update. Errors and corrections are limited to three log units in either direction. Regularization of 3 pulls corrections toward zero. The cache retains 512 most recently updated paths. This moves the center of the interval while keeping its width in log units fixed. Check coverage again after adaptation.

Corrections expire after a day without an update. An optional private SQLite file is tied to the checkpoint by its digest. Both selection time and any wait for startup calibration are removed from a successful timing label.

### Train during use

`NeuralPredictor.open({ python, cwd, device: "cuda", stream: { size: "tiny" } })` starts without a checkpoint or state file. See the [complete example](README.md#start-empty-and-train-as-jobs-finish) and the [measurements](../eval/routing/README.md). CPU, MPS and CUDA use the same model. A streaming worker has its own private history. Share it only across tasks that should learn together.

Each successful execution adds the encoded choices, selected index and observed duration, including verified practice calls. No work is repeated. A new fit is scheduled every 48 successes, using up to the latest 192. These settings accept `1 ≤ every ≤ window ≤ 4096`. An incomplete final interval does not trigger a fit. Records older than a day are discarded and a model expires when its oldest label does. The approach draws on [experience replay](https://arxiv.org/abs/1811.11682). Reusing recent evidence cannot make an unobserved route measurable.

Each fit starts fresh, with the same loss, identifier masking and learning rate as that model size in the offline sweep. It uses at most 64 jobs and 512 padded choices per minibatch. It leaves the timing hints as observed. Defaults are 200 epochs and seed 19. No validation labels arrive with the stream, so the worker keeps the final epoch, reports an uncalibrated radius and omits winner probabilities. Predictions include `samples` for the specific path in the published window. Before the first fit the count is zero. Greedy ranking needs at least three samples on the first healthy route and on any competing route it considers.

Node enables `background` by default. One training thread fits an immutable snapshot while the previous model keeps serving. The worker publishes a complete replacement between requests. If several windows arrive during a fit, it keeps the newest pending snapshot, counts the superseded windows in `coalesced` and starts the pending fit even if traffic stops. Budget memory for the active model, a completed replacement, the training model, optimizer and data. The background worker uses eager inference because CUDA graph capture cannot safely overlap training on another thread.

`await predictor.flush()` waits for outstanding replies and the latest scheduled fit. Then `predictor.training()` gives `fits`, `coalesced`, `lastWindow` and total training `ms`. This compute time can overlap application work. A failed fit surfaces on subsequent requests, flush or close. For controlled comparisons, `background: false` runs training on the observation path and the normal request timeout must cover each fit. The equivalent command-line service uses `serve --stream tiny` for serial fits and `serve --stream tiny --background` for overlap.

### A portable student

The [compact scorer](compact.py) uses only the 43 numeric features and two 64-unit SiLU layers. It has 7,106 parameters, no ID vocabulary and no positional input. It trains on either measured log times alone or a 50/50 blend of measured log times and the mean teacher log time. This is a regression variant of [knowledge distillation](https://arxiv.org/abs/1503.02531). Every teacher must have the same vocabulary. The student uses the same validation procedure for timing intervals and winner probabilities. Its JSON contains numeric arrays and two calibration scalars. [Rust](../crates/truman/src/compact.rs) and [JavaScript](../boxes/src/compact.ts) can score it in process.

`--size project` adds [learned identifier embeddings](https://arxiv.org/abs/1604.06737). For each of the five identifiers it adds a 64-number vector to the first layer before the SiLU activation. Unknown identifiers add zero. Each field is hidden at random for 10% of training jobs, consistently across the alternatives. The Node `ProjectPredictor` reads `truman.project/1` JSON. Its hashed vocabulary still reveals guessable names. The numeric `CompactPredictor` and native Rust reader accept `truman.compact/1`. Training a student from the ensemble follows the idea of [model compression](https://www.cs.cornell.edu/~caruana/compression.kdd06.pdf).

Offline training also sees copies of the training examples with fitted executor timing hints removed when available. This gives the model practice with new handlers. These extra views supply no independent measurements. Features that never vary in training have zero input weights. Machine data absent from the training corpus cannot acquire a random effect simply because a new sensor appears.

### How this relates to Jev

[TypeSafe's Jev announcement](https://typesafe.ai/blog/introducing-system-one-models-and-jev) describes typed probabilistic decisions, parallel sampling and reinforcement learning for calibrated decisions. The idea used here is to score a fixed set of legal options in one forward pass. Truman uses local supervised latency labels and a learned error radius. There is no Jev dependency, language model, text generation, API call or claim to reproduce TypeSafe's architecture or training process. A well-formed answer can still choose the slower machine.

## Train and compare

Use Python 3.11 or newer with NumPy and a PyTorch build for the selected device. Run from the checkout root. The trainer accepts complete JSONL sessions, including gzip input. Use `--train` for paired training data, `--observed` for saved single choices, or both. Evaluation and calibration require separate paired data.

```sh
python -m learning.torch_router train --observed eval/routing/observed-shadow.jsonl.gz \
  --output target/personal.npz --size tiny --device cpu --epochs 35 --seed 19 --batch-size 64 --lr 0.003
python -m learning.torch_router train --train target/train.jsonl \
  --validation target/tune.jsonl --output target/model.npz \
  --device cuda --size small --epochs 35 --batch-size 64 --lr 0.0015 --seed 1
python -m learning.torch_router serve --checkpoint target/model.npz \
  --state target/online.sqlite --device cuda
python -m learning.torch_router train --train eval/routing/train.jsonl.gz \
  --validation eval/routing/val.jsonl.gz --size compact --teachers eval/routing/tiny.npz \
  --output target/student.json --epochs 80 --lr 0.003 --device cpu
```

Devices are `cpu`, `cuda` and `mps`. An unavailable device fails explicitly. Checkpoints contain float32 weights, training statistics and the vocabulary. AdamW uses a cosine learning rate and gradient norm clipping at 1. Input sessions are padded and loaded into device memory. Training emits JSON with losses, validation metrics, parameter count, elapsed time and selected epoch. Model loading disables pickle and checks tensor membership, shape, type and finiteness. Only load trusted local files.

Separate sessions **before training**. Paired, observed and validation sessions must be disjoint. Validation chooses the epoch minimizing mean log slowdown against the fastest successful option, charging 5 log units per failed choice, plus 0.2 times mean absolute log error. That penalty is a tuning convention. Report failures separately. Without validation the trainer saves the final epoch and leaves winner probabilities unset. The numeric `compact` student requires validation for export. A `project` student can learn solely from observed decisions.

Each successful observed trial adds one training row. Practice from an observed session is excluded. A failure carries no timing label. The offline trainer applies the same feature masking and augmentation to either source. It leaves unexecuted choices out of the loss. There is no inverse-probability weighting. The sample reflects the decisions of the previous policy, so conclusions about alternatives depend on the coverage of the log and how well the model generalizes. Saving a checkpoint does not change a running worker.


Keep final test sessions untouched while choosing size, seed, learning rate and policy. Compare sizes on identical held-out sessions across multiple seeds and training set sizes. Replay chronologically, predicting before revealing the chosen observation. Compare frozen neural, adapting neural, planner and simple history baselines. Track wall time including policy calls, tail latency, failures, regret, sent bytes and interval coverage. Measure cold startup separately from resident inference. A larger network can improve fit while making small requests slower. Reusing a seed helps within an environment, but [PyTorch reproducibility limits](https://docs.pytorch.org/docs/stable/notes/randomness.html) apply across releases and devices.

For single-call decisions on CUDA without background training, the worker warms and captures a [CUDA graph](https://docs.nvidia.com/dl-cuda-graph/latest/cuda-graph-basics/introduction.html) for each required power-of-two width from 1 to 128. Padding is masked. Subsequent jobs reuse the graph and its input buffers. Worker startup and the first prediction cost more than a resident decision. The [measured results](../eval/routing/README.md) report both.

## Local Node integration

```ts
import { NeuralPredictor } from "@truman/box/node";

const predictor = await NeuralPredictor.open({
  python: "/absolute/path/to/python",
  cwd: "/absolute/path/to/truman",
  device: "cuda",
  cpuThreads: 1,
  checkpoint: "target/model.npz",
  state: "target/online.sqlite",
});
try {
  const predictions = await predictor.predict(context, signal);
  // The routing policy chooses an allowed index, then the job executes.
  await predictor.observe(context, chosenIndex, outcome);
  await predictor.flush();
} finally {
  await predictor.close();
}
```

Use a trusted interpreter and checkout. The Node adapter starts one Python process directly and passes through only PATH, SystemRoot and CUDA_VISIBLE_DEVICES. It waits up to 60 seconds for readiness and 5 seconds per request by default. The background flush request allows at least 120 seconds. Each line contains one request object or an array of concurrent prediction requests. Each request carries an ID and operation. Predict takes a context and returns ordered `{ms, uncertainty, probabilityFastest?, samples?}` objects. Observe adds an index and outcome and receives an acknowledgement.

`cpuThreads` sets the number of PyTorch threads within a CPU operation, from 1 to 256. The default is one. The equivalent worker argument is `--cpu-threads`. This is independent of how many jobs share a forward pass and how many workers execute the selected job. For a private state file on POSIX, both the neural worker and the Node profile store require owner-only access (mode 0600). Neither changes permissions on an existing file.

The Node adapter groups predictions submitted in the same microtask turn. It does not wait on a batching timer. An observation sends the pending group first, preserving the order of feedback. Like [dynamic batching](https://docs.nvidia.com/deeplearning/triton-inference-server/user-guide/docs/user_guide/batcher.html), this can increase throughput while individual callers wait longer. Each group gets one masked forward pass with at most 128 padded options in total. Rows cannot attend to other jobs. Grouped calls use eager PyTorch so concurrency does not multiply the number of captured CUDA graphs.

At most 64 requests are in flight, with a 1 MiB limit per line. At capacity the adapter pauses an awaiting observer. Up to 1,024 concurrent completions can wait in order. All outstanding requests together have a 4 MiB limit. Excess requests fail explicitly. Aborting a prediction stops its caller waiting. The adapter consumes the late reply so another job cannot receive it. A protocol failure or request timeout terminates the worker. Check `flush()` or `close()` for asynchronous observation errors after submissions stop. Concurrent flushes share a single drain. During that drain new submissions fail without terminating the worker. A checkpoint state file is optional, single-writer and bound to the exact checkpoint bytes. Use a fresh file for an independent run or different model.

`python -m unittest learning.test_torch_router` exercises CPU training, replay primitives and restart behavior. The Node tests use a controlled worker by default. Set `TRUMAN_TEST_PYTHON` to the environment's absolute interpreter path to include the real service test.
