"""Train a candidate-set model or run it as a persistent JSONL process."""

import argparse
import hashlib
import json
import math
import os
import re
import sqlite3
import sys
import tempfile
import time
from collections import Counter, deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Lock

import numpy as np
import torch

from . import compact, neural

FORMAT = "truman.neural/1"
DIM = neural.LATENT + 1
MAX_HEADS = 512
HEAD_TTL_SECONDS = 86_400
STATE_ID = 0x54525059
MAX_LINE = 1 << 20


def check_device(device):
    if device == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("Requested CUDA device is unavailable")
    if device == "mps" and not torch.backends.mps.is_available():
        raise RuntimeError("Requested Metal device is unavailable")
    if device not in ("cpu", "cuda", "mps"):
        raise ValueError("Choose cpu, cuda or mps")


def save(path, write):
    path = Path(path)
    path.parent.mkdir(exist_ok=True, parents=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
        tmp = Path(output.name)
    try:
        with tmp.open("wb") as f:
            write(f)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def save_model(path, net, vocab, size):
    """Write only numeric arrays and a JSON manifest. Never serialize Python objects."""
    meta = json.dumps(dict(format=FORMAT, size=size, vocab=vocab, calibration=net.calibration),
                      allow_nan=False).encode()
    weights = {key: t.detach().cpu().numpy() for key, t in net.state_dict().items()}
    save(path, lambda f: np.savez(f, manifest=np.frombuffer(meta, dtype=np.uint8), **weights))


def load_model(path, device):
    check_device(device)
    with np.load(path, allow_pickle=False) as weights:
        manifest = weights["manifest"]
        if manifest.dtype != np.uint8 or manifest.ndim != 1:
            raise ValueError("Invalid manifest")
        meta = json.loads(manifest.tobytes())
        vocab = meta["vocab"]
        if (meta["format"] != FORMAT or meta["size"] not in neural.SIZES
                or not isinstance(vocab, dict) or len(vocab) > neural.VOCAB_LIMIT
                or any(not re.fullmatch("[a-f0-9]{64}", key) or type(value) is not int
                       for key, value in vocab.items())
                or sorted(vocab.values()) != list(range(1, len(vocab) + 1))):
            raise ValueError("Invalid model identity or vocabulary")
        model = neural.Router(meta["size"], len(vocab), neural.FIELDS)
        calibration = meta["calibration"]
        if calibration is not None:
            if not isinstance(calibration, dict) or set(calibration) != {"radiusScale", "temperature"}:
                raise ValueError("Invalid calibration")
            neural.number(calibration["radiusScale"], 0.099, 10)
            if calibration["temperature"] is not None:
                neural.number(calibration["temperature"], 0.009, 10)
            model.calibration = calibration
        params = model.state_dict()
        if sorted(weights.files) != sorted([*params, "manifest"]):
            raise ValueError("Checkpoint does not match architecture")
        for name, tensor in params.items():
            source = weights[name]
            if source.dtype != np.float32 or source.shape != tensor.shape or not np.isfinite(source).all():
                raise ValueError("Invalid model tensor")
            tensor.copy_(torch.from_numpy(source))
        if (model.spread <= 0).any():
            raise ValueError("Invalid feature normalization")
    return model.eval().to(device), vocab


def unpriced(context):
    """A cold-start view of the same work, with fitted executor costs hidden."""
    fields = {"baseMs", "msPerUnit", "msPerKiB", "startupMs", "shardMs"}
    options = []
    changed = False
    for option in context["options"]:
        profile = option["resources"]
        if any(profile.get(k, 0) for k in fields):
            changed = True
        options.append(dict(option, resources={k: v for k, v in profile.items() if k not in fields}))
    return dict(context, options=options) if changed else None


def data(rows, device, vocab=None, *, augment=False, observed=()):
    from .traces import aligned, identity, require

    inputs, labels = [], []

    def duration(m):
        if m["status"] != "ok":
            return 0.0
        return max(neural.MIN_MS, min(neural.MAX_MS, neural.number(m["elapsedMs"])))

    def add(context, times):
        if any(times):
            inputs.append(neural.encode(context))
            labels.append(times)
            if augment and (cold := unpriced(context)) is not None:
                inputs.append(neural.encode(cold))
                labels.append(times)

    for row in rows:
        add(row["context"], [duration(m) for m in aligned(row)])
    for row in observed:
        if row["phase"] == "calibration":
            continue
        require(not row["measurements"], "Only chosen outcomes belong in --observed")
        context, outcome = row["context"], row["auto"]
        options = [identity(o) for o in context["options"]]
        chosen = identity(outcome)
        require(options.count(chosen) == 1, "Missing or ambiguous executed route")
        # All options remain visible to attention. Only the executed one has a timing label.
        # With one such label the listwise ranking loss and its gradient are zero.
        times = [0.0] * len(options)
        times[options.index(chosen)] = duration(outcome)
        add(context, times)
    return samples(inputs, labels, device, vocab)


def samples(inputs, labels, device, vocab=None):
    """Tensorize encoded choices. Zero is the missing-label marker."""
    if not inputs:
        raise ValueError("No successful measurements")
    if vocab is None:
        vocab = neural.vocabulary(inputs)
    features, ids, mask = neural.batch(inputs, vocab, device)
    ms = torch.zeros(mask.shape)
    for i, values in enumerate(labels):
        ms[i, :len(values)] = torch.tensor(values)
    ms = ms.to(device)
    return (features, ids, mask, ms.clamp(min=neural.MIN_MS).log(), ms > 0), vocab


@torch.inference_mode()
def evaluate(net, samples, batch_size):
    """Evaluate a frozen model with labels only on the scoring side."""
    net.eval()
    values = []
    for i in range(0, len(samples[0]), batch_size):
        features, ids, mask, labels, ok = (t[i:i + batch_size] for t in samples)
        mu, radius, _ = net(features, ids, mask)
        error = (mu - labels).abs()
        covered = (error <= radius) & ok
        # Never use execution status to decide what the model would have picked.
        chosen = mu.masked_fill(~mask, math.inf).argmin(1, keepdim=True)
        succeeded = ok.gather(1, chosen).squeeze(1)
        fastest = labels.masked_fill(~ok, math.inf).min(1).values
        selected = labels.gather(1, chosen).squeeze(1)
        values.append(torch.stack((
            (error * ok).sum(1), covered.sum(1), ok.sum(1), succeeded.float(),
            (selected.exp() - fastest.exp()) * succeeded, (selected - fastest) * succeeded,
        ), dim=1))
    sums = torch.cat(values).cpu().double().sum(0).tolist()
    error, covered, count, successes, regret, log_regret = sums
    failed = len(samples[0]) - successes
    return dict(
        meanAbsoluteLogError=error / count, coverage80=covered / count, failedChoices=int(failed),
        successfulMeanRegretMs=regret / successes if successes else None,
        score=(log_regret + 5 * failed) / len(samples[0]) + 0.2 * error / count,
    )


def train(rows, output, *, validation=None, size="small", device="cpu", epochs=35,
          seed=1, batch_size=256, lr=0.002, teachers=(), observed=()):
    check_device(device)
    neural.integer(seed, 0, 2**32 - 1)
    neural.integer(epochs)
    neural.integer(batch_size)
    neural.number(lr, 1e-8, 1)
    paired_ids = {r["session"] for r in rows}
    observed_ids = {r["session"] for r in observed}
    if paired_ids & observed_ids or (paired_ids | observed_ids).intersection(
            r["session"] for r in validation or ()):
        raise ValueError("Training, observations and validation sessions must be disjoint")
    successes = sum(r["phase"] == "trial" and r["auto"]["status"] == "ok" for r in observed)
    if observed and not successes:
        raise ValueError("No successful observed trials")
    torch.manual_seed(seed)
    start = time.perf_counter()
    train_data, vocab = data(rows, device, augment=True, observed=observed)
    val_data = None if validation is None else data(validation, device, vocab)[0]
    net, constant, best_epoch, history = optimize(train_data, vocab, val_data, size, device, epochs,
                                                  batch_size, lr, teachers, output)
    real_rows = successes + sum(any(m["status"] == "ok" for m in r["measurements"]) for r in rows)
    return dict(device=device, size=size, seed=seed, epochs=epochs, batchSize=batch_size, lr=lr,
                maskedFeatures=constant.nonzero().flatten().tolist(),
                observedRows=successes,
                trainingRows=real_rows, augmentedRows=len(train_data[0]) - real_rows,
                validationRows=len(val_data[0]) if val_data else 0,
                parameters=sum(p.numel() for p in net.parameters()), bestEpoch=best_epoch,
                seconds=time.perf_counter() - start, history=history)


def optimize(train_data, vocab, val_data, size, device, epochs, batch_size, lr, teachers=(), output=None):
    """Fit all layers. A streaming fit uses the final epoch and keeps weights in memory."""
    features, _, mask, _, _ = train_data
    if size in ("compact", "project"):
        if size == "compact" and val_data is None:
            raise ValueError("Compact training requires disjoint validation data for calibration")
        if teachers:
            targets = compact.teacher_targets(train_data, teachers, vocab, device, batch_size)
            train_data = (*train_data[:3], targets.clone(), train_data[4])
        net = compact.Compact(vocab if size == "project" else None).to(device)
    else:
        if teachers:
            raise ValueError("Use --size compact or project with --teachers")
        net = neural.Router(size, len(vocab), neural.FIELDS).to(device)
    visible = features[mask]
    constant = (visible == visible[:1]).all(0)
    net.center.copy_(torch.where(constant, visible[0], visible.mean(0)))
    net.spread.copy_(visible.std(0, unbiased=False).clamp_min(0.25))
    # A feature never seen to vary has no identifiable effect. Zeroing the weights
    # also protects exported scorers when an extra sensor later appears.
    with torch.no_grad():
        first = net.first if isinstance(net, compact.Compact) else net.encoder
        first.weight[:, :neural.FIELDS].masked_fill_(constant[None], 0)
    optimizer = torch.optim.AdamW(net.parameters(), lr=lr, weight_decay=0.01)
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, epochs, eta_min=0.05 * lr)
    best, best_epoch, history = math.inf, 0, []
    for epoch in range(1, epochs + 1):
        net.train()
        total = torch.zeros((), device=device)
        for indices in torch.randperm(len(features), device=device).split(batch_size):
            x, ids, valid, y, ok = (t.index_select(0, indices) for t in train_data)
            mu, radius, _ = net(x, ids, valid)
            loss = neural.loss(mu, radius, y, ok)
            optimizer.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(net.parameters(), 1.0, error_if_nonfinite=True)
            optimizer.step()
            total += loss.detach() * len(indices)
        scheduler.step()
        metrics = evaluate(net, val_data, batch_size) if val_data is not None else None
        history.append(dict(epoch=epoch, loss=total.item() / len(features), validation=metrics))
        if (metrics and metrics["score"] < best) or (metrics is None and epoch == epochs):
            best = metrics["score"] if metrics else history[-1]["loss"]
            best_epoch = epoch
            if output is None:
                continue
            if isinstance(net, compact.Compact):
                exported = json.dumps(compact.export(net, val_data), allow_nan=False, separators=(",", ":"))
                save(output, lambda f, value=exported: f.write(value.encode()))
            else:
                if val_data is not None:
                    net.calibration = neural.calibrate(net, val_data, batch_size)
                save_model(output, net, vocab, size)
    if not best_epoch:
        raise RuntimeError("No finite validation score")
    return net.eval(), constant, best_epoch, history



class OnlineHeads:
    """Bounded, discounted ridge fits over neural features, one per execution path."""

    def __init__(self, path, signature):
        self.cache = {}
        self.db = None
        if path is None:
            return
        if str(path) != ":memory:":
            descriptor = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
            try:
                if os.name == "posix" and os.fstat(descriptor).st_mode & 0o077:
                    raise ValueError("Use a dedicated private neural state file with mode 0600")
            finally:
                os.close(descriptor)
        self.db = sqlite3.connect(path)
        try:
            self.db.execute("PRAGMA trusted_schema=OFF")
            with self.db:
                self.db.execute("BEGIN IMMEDIATE")
                identity = self.db.execute("PRAGMA application_id").fetchone()[0]
                version = self.db.execute("PRAGMA user_version").fetchone()[0]
                if (identity, version) == (0, 0) and not self.db.execute("SELECT 1 FROM sqlite_schema").fetchone():
                    self.db.execute(f"PRAGMA application_id={STATE_ID}")
                    self.db.execute("PRAGMA user_version=1")
                    self.db.execute("CREATE TABLE model(id TEXT PRIMARY KEY)")
                    self.db.execute("INSERT INTO model VALUES(?)", (signature,))
                    self.db.execute("CREATE TABLE heads(k TEXT UNIQUE NOT NULL, at REAL NOT NULL, v BLOB NOT NULL)")
                elif (identity, version) != (STATE_ID, 1):
                    raise ValueError("Expected a dedicated Truman neural state database")
                if self.db.execute("SELECT id FROM model").fetchall() != [(signature,)]:
                    raise ValueError("State belongs to a different checkpoint")
                now = time.time()
                self.db.execute("DELETE FROM heads WHERE at > ? OR at <= ?", (now, now - HEAD_TTL_SECONDS))
                for key, at, blob in self.db.execute("SELECT k,at,v FROM heads ORDER BY rowid"):
                    values = np.frombuffer(blob, dtype="<f8").reshape(DIM, DIM + 1)
                    if (len(self.cache) >= MAX_HEADS or not np.isfinite(values).all() or
                            not re.fullmatch("[a-f0-9]{64}", key) or type(at) is not float):
                        raise ValueError("Invalid online state")
                    self.cache[key] = (at, values)
        except BaseException:
            self.db.close()
            raise

    def close(self):
        if self.db is not None:
            self.db.close()

    @staticmethod
    def key(option):
        path = json.dumps([*option.ids, option.local, option.warm, option.lanes])
        return hashlib.sha256(path.encode()).hexdigest()

    def current(self, key, now):
        if key not in self.cache:
            return None
        at, data = self.cache[key]
        return data if 0 <= now - at < HEAD_TTL_SECONDS else None

    def correct(self, option, vector):
        data = self.current(self.key(option), time.time())
        if data is None:
            return 0.0
        weights = np.linalg.solve(data[:, :DIM] + np.eye(DIM) * 3, data[:, DIM])
        return float(np.clip(vector @ weights, -3, 3))

    def update(self, option, vector, residual):
        key = self.key(option)
        now = time.time()
        target = np.clip(residual, -3, 3)
        values = np.outer(vector, np.append(vector, target))
        if (previous := self.current(key, now)) is not None:
            values += 0.96 * previous
        evict = next(iter(self.cache)) if key not in self.cache and len(self.cache) >= MAX_HEADS else None
        if self.db is not None:
            with self.db:
                if evict is not None:
                    self.db.execute("DELETE FROM heads WHERE k=?", (evict,))
                self.db.execute("INSERT OR REPLACE INTO heads VALUES (?,?,?)",
                                (key, now, values.astype("<f8").tobytes()))
        if evict is not None:
            del self.cache[evict]
        self.cache.pop(key, None)
        self.cache[key] = (now, values)


class CudaForward:
    """One persistent set of buffers per padded width. Calls are serialized by serve()."""

    def __init__(self, net, inputs):
        self.buffers = [t.cuda() for t in inputs]
        stream = torch.cuda.Stream()
        stream.wait_stream(torch.cuda.current_stream())
        with torch.cuda.stream(stream):
            for _ in range(3):
                net(*self.buffers)
        torch.cuda.current_stream().wait_stream(stream)
        self.graph = torch.cuda.CUDAGraph()
        with torch.cuda.graph(self.graph):
            self.output = forward(net, self.buffers)

    def run(self, inputs):
        for buffer, value in zip(self.buffers, inputs, strict=True):
            buffer.copy_(value, non_blocking=True)
        self.graph.replay()
        return self.output


def forward(net, inputs):
    mu, radius, hidden = net(*inputs)
    return torch.cat((mu[..., None], radius[..., None], hidden), -1)


class Scorer:
    def __init__(self, model, vocab, device, heads, *, graphs=True):
        self.model = model
        self.vocab = vocab
        self.device = device
        self.heads = heads
        self.use_graphs = graphs
        self.pending = {}
        self.graphs = {}

    def close(self):
        self.heads.close()
        self.graphs.clear()

    def reset(self):
        """Start an independent replay with the same frozen weights."""
        if self.heads.db is not None:
            raise ValueError("Replay requires a memory-only predictor")
        self.heads.cache.clear()
        self.pending.clear()

    @torch.inference_mode()
    def _features(self, rows):
        if self.use_graphs and self.device == "cuda" and len(rows) == 1:
            # Up to eight graph shapes for 1–128 candidates. Padding is always masked.
            width = 1 << (len(rows[0]) - 1).bit_length()
            inputs = neural.batch(rows, self.vocab, "cpu", width=width)
            if width not in self.graphs:
                self.graphs[width] = CudaForward(self.model, inputs)
            output = self.graphs[width].run(inputs)
        else:
            output = forward(self.model, neural.batch(rows, self.vocab, self.device))
        values = output.cpu().numpy()
        if not np.isfinite(values).all():
            raise ValueError("Invalid neural prediction")
        return [[(float(row[0]), float(row[1]), np.append(1.0, row[2:]))
                 for row in batch[:len(options)]]
                for batch, options in zip(values, rows, strict=True)]

    def predict(self, context):
        return self.predict_many([context])[0]

    def predict_many(self, contexts):
        return self.score(encode_batch(contexts))

    def score(self, rows):
        # No observations can interleave inside this forward pass. Cache at most the last frame.
        self.pending = dict(zip(rows, self._features(rows), strict=True))
        return [self._predictions(options, self.pending[options]) for options in rows]

    def _predictions(self, options, values):
        predictions = []
        calibration = self.model.calibration
        scale = calibration["radiusScale"] if calibration else 1.0
        for option, (mu, radius, vector) in zip(options, values, strict=True):
            correction = self.heads.correct(option, vector)
            center = max(math.log(neural.MIN_MS), min(math.log(neural.MAX_MS), mu + correction))
            ms = math.exp(center)
            predictions.append({"ms": ms, "uncertainty": ms * math.expm1(radius * scale)})
        if calibration and (temperature := calibration["temperature"]) is not None:
            logits = [-math.log(p["ms"]) / temperature for p in predictions]
            high = max(logits)
            masses = [math.exp(logit - high) for logit in logits]
            total = math.fsum(masses)
            for prediction, mass in zip(predictions, masses, strict=True):
                prediction["probabilityFastest"] = mass / total
        return predictions

class Predictor(Scorer):
    def __init__(self, checkpoint, device="cpu", state=None):
        if state is not None and Path(state).resolve() == Path(checkpoint).resolve():
            raise ValueError("State and checkpoint need separate paths")
        signature = None
        # A training run can atomically replace this path during device initialization.
        # Bind the online state to the file that supplied the weights.
        with open(checkpoint, "rb") as source:
            model, vocab = load_model(source, device)
            if state is not None:
                source.seek(0)
                signature = hashlib.file_digest(source, "sha256").hexdigest()
        super().__init__(model, vocab, device, OnlineHeads(state, signature))

    def observe(self, context, index, outcome):
        options = neural.encode(context)
        elapsed = observation(options, index, outcome)
        if elapsed is None:
            return
        option = options[index]
        features = self.pending.get(options) or self._features([options])[0]
        mu, _, vector = features[index]
        residual = math.log(max(neural.MIN_MS, min(elapsed, neural.MAX_MS))) - mu
        self.heads.update(option, vector, residual)


def observation(options, index, outcome):
    """Only a successful execution supplies a time. Exclude waiting for the router itself."""
    option = options[neural.integer(index, 0, len(options) - 1)]
    for field, value in (("target", option.ids[3]), ("implementation", option.ids[4]),
                         ("parallelism", option.lanes)):
        if field in outcome and outcome[field] != value:
            raise ValueError("Observation does not match the selected option")
    if outcome["status"] in ("timeout", "failed", "cancelled"):
        return
    if outcome["status"] != "ok":
        raise ValueError("Unknown observation status")
    elapsed = neural.number(outcome["elapsedMs"])
    elapsed -= neural.number(outcome.get("selectionMs", 0), 0, elapsed)
    elapsed -= neural.number(outcome.get("calibrationMs", 0), 0, elapsed)
    return elapsed


def encode_batch(contexts):
    if not 1 <= len(contexts) <= 64:
        raise ValueError("Expected 1 to 64 simultaneous predictions")
    rows = [neural.encode(c) for c in contexts]
    if len(rows) * max(map(len, rows)) > 128:
        raise ValueError("More than 128 padded choices")
    return rows


class StreamingPredictor:
    """Refit all layers on a bounded window of successes. Never save or repeat the work."""

    def __init__(self, size="tiny", device="cpu", *, every=48, window=192, epochs=200, seed=19, background=False):
        check_device(device)
        if size not in neural.SIZES:
            raise ValueError("Unknown streaming model size")
        self.size = size
        self.device = device
        self.every = neural.integer(every, 1, 4096)
        self.rows = deque(maxlen=neural.integer(window, self.every, 4096))
        self.epochs = neural.integer(epochs, 1, 1000)
        self.seed = neural.integer(seed, 0, 2**32 - 1)
        self.scorer = None
        self.support = Counter()
        self.since_fit = 0
        self.fits = 0
        self.pool = ThreadPoolExecutor(max_workers=1) if background else None
        self.lock = Lock()
        self.working = False
        self.active = None
        self.queued = None
        self.ready = None
        self.coalesced = 0
        self.training_ms = 0
        self.last_window = 0

    def close(self):
        try:
            if self.pool is not None:
                self.flush()
        finally:
            if self.pool is not None:
                self.pool.shutdown()
            self._discard()
            self.rows.clear()
            self.active = self.queued = self.ready = None
            self.since_fit = 0

    def _discard(self):
        if self.scorer is not None:
            self.scorer.close()
            self.scorer = None
        self.support.clear()

    def _expire(self, now):
        cutoff = now - HEAD_TTL_SECONDS
        while self.rows and self.rows[0][0] <= cutoff:
            self.rows.popleft()
        self.since_fit = min(self.since_fit, len(self.rows))
        if self.scorer is not None and self.oldest_label <= cutoff:
            self._discard()

    def _harvest(self, wait=False):
        if self.active is not None and (wait or self.active.done()):
            # A failed future stays attached. No subsequent request can skip the error.
            self.active.result()
            self.active = None
        with self.lock:
            fitted, self.ready = self.ready, None
        if fitted is not None:
            self._publish(fitted)

    def _drain(self, snapshot):
        # A burst can end before the active fit finishes. Drain the latest queued
        # window even if the application submits no further jobs.
        while True:
            cutoff = time.monotonic() - HEAD_TTL_SECONDS
            snapshot = tuple(row for row in snapshot if row[0] > cutoff)
            fitted = self._fit(snapshot) if snapshot else None
            with self.lock:
                if fitted is None:
                    self.coalesced += 1
                else:
                    self._record(fitted)
                    self.ready = fitted
                if self.queued is None:
                    self.working = False
                    return
                snapshot, self.queued = self.queued, None

    def flush(self):
        self._harvest(wait=True)
        self._expire(time.monotonic())
        return dict(fits=self.fits, ms=self.training_ms, lastWindow=self.last_window, coalesced=self.coalesced)

    def predict(self, context):
        return self.predict_many([context])[0]

    def predict_many(self, contexts):
        rows = encode_batch(contexts)
        self._harvest()
        self._expire(time.monotonic())
        if self.scorer is None:
            # Zero support keeps the planner's recommendation before the first fit.
            return [[dict(ms=math.exp(o.features[3]), uncertainty=max(1.0, math.exp(o.features[3])),
                          samples=0) for o in options] for options in rows]
        predictions = self.scorer.score(rows)
        for options, group in zip(rows, predictions, strict=True):
            for o, p in zip(options, group, strict=True):
                p["samples"] = self.support[OnlineHeads.key(o)]
        return predictions

    def observe(self, context, index, outcome):
        self._harvest()
        options = neural.encode(context)
        elapsed = observation(options, index, outcome)
        if elapsed is None:
            return
        now = time.monotonic()
        self._expire(now)
        self.rows.append((now, options, index, max(neural.MIN_MS, min(elapsed, neural.MAX_MS))))
        self.since_fit += 1
        if self.since_fit < self.every:
            return
        self.since_fit = 0
        snapshot = tuple(self.rows)
        if self.pool is None:
            fitted = self._fit(snapshot)
            self._publish(fitted)
            return self._record(fitted)
        with self.lock:
            if not self.working:
                self.working = True
                self.active = self.pool.submit(self._drain, snapshot)
            else:
                self.coalesced += int(self.queued is not None)
                self.queued = snapshot

    def _fit(self, snapshot):
        start = time.monotonic()
        inputs, labels, support = [], [], Counter()
        for _, choices, selected, ms in snapshot:
            inputs.append(choices)
            times = [0.0] * len(choices)
            times[selected] = ms
            labels.append(times)
            support[OnlineHeads.key(choices[selected])] += 1
        torch.manual_seed(self.seed)
        training, vocab = samples(inputs, labels, self.device)
        batch_size = min(64, 512 // max(map(len, inputs)))
        model, _, _, _ = optimize(training, vocab, None, self.size, self.device, self.epochs,
                                  batch_size, neural.RATES[self.size])
        # CUDA graph capture cannot safely overlap work on another thread.
        scorer = Scorer(model, vocab, self.device, OnlineHeads(None, None), graphs=self.pool is None)
        return scorer, support, snapshot[0][0], len(snapshot), (time.monotonic() - start) * 1000

    def _publish(self, fitted):
        # The message loop swaps whole models only between requests.
        self._discard()
        self.scorer, self.support, self.oldest_label, _, _ = fitted

    def _record(self, fitted):
        _, _, _, count, ms = fitted
        self.last_window = count
        self.training_ms += ms
        self.fits += 1
        return dict(labels=count, ms=ms)


def emit(value):
    print(json.dumps(value, allow_nan=False, separators=(",", ":")), flush=True)


def serve(predictor):
    emit({"ready": True})
    while line := sys.stdin.buffer.readline(MAX_LINE + 1):
        ids = [None]
        try:
            if len(line) > MAX_LINE:
                while line and not line.endswith(b"\n"):
                    line = sys.stdin.buffer.readline(MAX_LINE + 1)
                raise ValueError("Request exceeds 1 MiB")
            msg = json.loads(line)
            if isinstance(msg, list):
                ids = [neural.integer(r["id"], 0) for r in msg]
                if len(set(ids)) != len(ids) or any(r["op"] != "predict" for r in msg):
                    raise ValueError("Only independent predictions may share a frame")
                predictions = predictor.predict_many([r["context"] for r in msg])
                for request_id, group in zip(ids, predictions, strict=True):
                    emit(dict(id=request_id, predictions=group))
                continue
            request_id = neural.integer(msg["id"], 0)
            ids = [request_id]
            if msg["op"] == "predict":
                emit(dict(id=request_id, predictions=predictor.predict(msg["context"])))
            elif msg["op"] == "observe":
                fit = predictor.observe(msg["context"], msg["index"], msg["outcome"])
                emit(dict(id=request_id, ok=True, **({"fit": fit} if fit else {})))
            elif msg["op"] == "flush" and isinstance(predictor, StreamingPredictor):
                emit(dict(id=request_id, ok=True, training=predictor.flush()))
            else:
                raise ValueError("Unknown request")
        except (KeyError, ValueError, TypeError, IndexError, OverflowError, RecursionError):
            for request_id in dict.fromkeys(ids or [None]):
                emit(dict(id=request_id, error="Invalid neural routing request"))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    training = commands.add_parser("train")
    training.add_argument("--train", nargs="+", help="Complete paired training sessions")
    training.add_argument("--observed", nargs="+", help="Chosen-only training sessions, excluding probes")
    training.add_argument("--validation", nargs="+")
    training.add_argument("--output", required=True)
    training.add_argument("--size", choices=[*neural.SIZES, "compact", "project"], default="small")
    training.add_argument("--teachers", nargs="+", default=[])
    training.add_argument("--epochs", type=int, default=35)
    training.add_argument("--batch-size", type=int, default=256)
    training.add_argument("--lr", type=float, default=0.002)
    training.add_argument("--seed", type=int, default=1)
    serving = commands.add_parser("serve")
    mode = serving.add_mutually_exclusive_group(required=True)
    mode.add_argument("--checkpoint")
    mode.add_argument("--stream", choices=neural.SIZES, help="Start empty and train on successful jobs")
    serving.add_argument("--every", type=int)
    serving.add_argument("--window", type=int)
    serving.add_argument("--epochs", type=int)
    serving.add_argument("--seed", type=int)
    serving.add_argument("--background", action="store_true", help="Serve the last model while training")
    serving.add_argument("--state")
    serving.add_argument("--cpu-threads", type=int, default=1,
                         help="Intra-op CPU threads in the inference process")
    for command in (training, serving):
        command.add_argument("--device", choices=("cpu", "cuda", "mps"), default="cpu")
    args = parser.parse_args()
    torch.set_num_threads(neural.integer(args.cpu_threads, 1, 256) if args.command == "serve" else 1)
    if args.command == "train":
        from .traces import load_traces
        if not args.train and not args.observed:
            parser.error("Supply --train, --observed or both")
        for paths in (args.train, args.observed, args.validation, args.teachers):
            if any(Path(args.output).resolve() == Path(p).resolve() for p in paths or ()):
                parser.error("Choose a checkpoint output separate from all input files")
        rows = load_traces(args.train) if args.train else []
        observed = load_traces(args.observed, live=True) if args.observed else []
        validation = load_traces(args.validation) if args.validation else None
        emit(train(rows, args.output, validation=validation, size=args.size, device=args.device,
                   epochs=args.epochs, seed=args.seed, batch_size=args.batch_size, lr=args.lr,
                   teachers=args.teachers, observed=observed))
    else:
        stream = {k: getattr(args, k) for k in ("every", "window", "epochs", "seed") if getattr(args, k) is not None}
        if args.stream:
            if args.state is not None:
                parser.error("A stream is memory-only. Use --state with --checkpoint")
            predictor = StreamingPredictor(args.stream, args.device, background=args.background, **stream)
        else:
            if stream or args.background:
                parser.error("Training settings require --stream")
            predictor = Predictor(args.checkpoint, args.device, args.state)
        try:
            serve(predictor)
        finally:
            predictor.close()


if __name__ == "__main__":
    main()
