"""Permutation-equivariant distributional scorer for an already admitted set."""

import hashlib
import math
from dataclasses import dataclass

import torch
from torch import nn
from torch.nn import functional as F

from .traces import name, route

# Width, residual blocks, attention heads, categorical embedding dimension.
SIZES = {
    "tiny": (32, 1, 2, 4),
    "small": (96, 3, 4, 8),
    "large": (384, 5, 6, 24),
    "xl": (768, 8, 12, 32),
}
RATES = {"tiny": 0.003, "small": 0.0015, "large": 0.0004, "xl": 0.0002}
MIN_MS = 0.001
MAX_MS = 86_400_000.0
LATENT = 12
VOCAB_LIMIT = 16_384
SENSORS = ("cpuBusy", "gpuBusy", "gpuFreeMiB", "freeMiB", "cpus", "cpuUnitsPerMs",
           "memoryMiBPerMs", "ageMs")
FIELDS = 27 + 2 * len(SENSORS)


def number(value, lo=0, hi=2**53 - 1):
    if type(value) not in (float, int) or not lo <= value <= hi:
        raise ValueError("Invalid numeric feature")
    return value


def integer(value, lo=1, hi=2**53 - 1):
    if type(value) is not int or not lo <= value <= hi:
        raise ValueError("Invalid integer feature")
    return value


@dataclass(frozen=True)
class Option:
    ids: tuple[str, ...]
    features: tuple[float, ...]
    lanes: int
    warm: bool
    local: bool


def encode(context: dict) -> tuple[Option, ...]:
    """Explicit feature allowlist. Reconstruct profile time independently of history."""
    names = tuple(name(context[k]) for k in ("operation", "version", "source"))
    size = integer(context["bytes"], 0)
    units = integer(context["workUnits"])
    calls = integer(context["invocations"], 1, 4096)
    largest = integer(context["largestInputBytes"], 0, size)
    options = context["options"]
    if not isinstance(options, list) or not 1 <= len(options) <= 128:
        raise ValueError("Expected 1 to 128 admitted options")
    rows, seen = [], set()
    for option in options:
        ids = names + route(option)
        lanes = integer(option["parallelism"], 1, min(calls, 256))
        if (ids, lanes) in seen:
            raise ValueError("Duplicate implementation and lane count")
        seen.add((ids, lanes))
        r = option["resources"]
        if not isinstance(r, dict) or route(r) != ids[3:] or r["local"] is not option["local"]:
            raise ValueError("Invalid resource profile")
        local, warm = option["local"], r.get("warm", False)
        if type(local) is not bool or type(warm) is not bool:
            raise ValueError("Invalid locality or warmth")
        waves = math.ceil(calls / lanes)
        per_lane = math.ceil(units / lanes)
        upload = 0 if local else size * 0.008 / number(r.get("uploadMbps", 20), 1e-12)
        base = number(r.get("baseMs", 0)) * waves
        startup = 0 if warm else number(r.get("startupMs", 0))
        queue = number(r.get("queueMs", 0))
        compute = number(r.get("msPerUnit", 0)) * per_lane
        copying = number(r.get("msPerKiB", 0)) * size / (1024 * lanes)
        split = number(r.get("shardMs", 0)) * (lanes - 1)
        executor = base + startup + compute + copying + split
        # No executor estimate means the job is unpriced, even on a known link.
        estimate = queue + upload + (executor or 1.0)
        prior = math.log(min(MAX_MS, max(MIN_MS, estimate)))
        resources = [number(r.get(k, default)) for k, default in (
            ("slots", 1), ("cpus", 1), ("gpus", 0), ("memoryMiB", 0),
            ("requiredCpus", 1), ("requiredGpus", 0), ("requiredMemoryMiB", 1),
        )]
        amounts = (size, units, calls, largest, size / calls, units / calls, lanes,
                   per_lane, waves, *resources)
        costs = (base, startup, queue, compute, copying, split, upload)
        machine = option.get("machine", {})
        if not isinstance(machine, dict):
            raise ValueError("Invalid machine telemetry")
        telemetry = []
        for key in SENSORS:
            value = machine.get(key, 0)
            reading = number(value, 0, 1) if key.endswith("Busy") else math.log1p(number(value))
            telemetry.extend([float(key in machine), reading])
        features = (
            float(local), float(warm), float(executor > 0), prior,
            *(math.log1p(value) for value in amounts),
            *(math.log1p(100 * value) for value in costs),
            *telemetry,
        )
        rows.append(Option(ids, features, lanes, warm, local))
    return tuple(rows)


def tokens(option):
    return tuple(hashlib.sha256(f"{i}/{key}".encode()).hexdigest() for i, key in enumerate(option.ids))


def vocabulary(training):
    # ID 0 maps to a zero vector for identities absent from training.
    names = sorted({key for row in training for o in row for key in tokens(o)})
    if len(names) > VOCAB_LIMIT:
        raise ValueError("Too many routing IDs. Use stable task and machine names")
    return {key: i + 1 for i, key in enumerate(names)}


def batch(rows, vocab, device, *, width=None):
    """Right-pad heterogeneous sets. Every row has at least one real choice."""
    count, maximum = len(rows), width or max(map(len, rows))
    features = torch.zeros((count, maximum, len(rows[0][0].features)))
    ids = torch.zeros((count, maximum, 5), dtype=torch.long)
    mask = torch.zeros((count, maximum), dtype=torch.bool)
    for i, row in enumerate(rows):
        n = len(row)
        features[i, :n] = torch.tensor([o.features for o in row])
        ids[i, :n] = torch.tensor([[vocab.get(key, 0) for key in tokens(o)] for o in row])
        mask[i, :n] = True
    return tuple(t.to(device) for t in (features, ids, mask))


class Block(nn.Module):
    """No positional embeddings. Only real options serve as attention keys."""

    def __init__(self, width, heads):
        super().__init__()
        self.heads = heads
        self.norm = nn.LayerNorm(width)
        self.qkv = nn.Linear(width, 3 * width)
        self.proj = nn.Linear(width, width)
        self.ff = nn.Sequential(
            nn.LayerNorm(width), nn.Linear(width, 4 * width),
            nn.GELU(), nn.Dropout(0.05), nn.Linear(4 * width, width),
        )

    def forward(self, x, mask):
        n, choices, width = x.shape
        hidden = self.qkv(self.norm(x)).view(n, choices, 3, self.heads, width // self.heads)
        q, k, v = hidden.permute(2, 0, 3, 1, 4).unbind(0)
        attended = F.scaled_dot_product_attention(q, k, v, attn_mask=mask[:, None, None, :])
        x = x + self.proj(attended.transpose(1, 2).reshape_as(x))
        return x + self.ff(x)


class Router(nn.Module):
    def __init__(self, size, n_ids, fields):
        super().__init__()
        width, depth, heads, emb = SIZES[size]
        self.register_buffer("center", torch.zeros(fields))
        self.register_buffer("spread", torch.ones(fields))
        self.calibration = None
        self.embedding = nn.Embedding(n_ids + 1, emb, padding_idx=0)
        self.encoder = nn.Linear(fields + 5 * emb, width)
        self.blocks = nn.ModuleList(Block(width, heads) for _ in range(depth))
        self.readout = nn.Sequential(nn.LayerNorm(width), nn.Linear(width, LATENT), nn.SiLU())
        self.head = nn.Linear(LATENT, 2)
        # Start at the analytic prior and an initial log radius near 0.5.
        nn.init.zeros_(self.head.weight)
        nn.init.constant_(self.head.bias[0:1], 0)
        nn.init.constant_(self.head.bias[1:2], -0.5)

    def forward(self, features, ids, mask):
        if self.training:
            # Mask each type of identifier once per job to train cold identities.
            keep = torch.rand(ids.shape[0], 1, ids.shape[-1], device=ids.device) >= 0.1
            ids = ids * keep
        numeric = ((features - self.center) / self.spread).clamp(-6, 6)
        x = self.encoder(torch.cat((numeric, self.embedding(ids).flatten(2)), dim=2))
        for block in self.blocks:
            x = block(x, mask)
        hidden = self.readout(x)
        correction, raw = self.head(hidden).unbind(-1)
        mu = features[..., 3] + correction.clamp(-16, 16)
        return mu, F.softplus(raw).clamp(0.025, 3.0), F.normalize(hidden, dim=-1)


def loss(mu, radius, log_ms, ok):
    """Per-job loss. Failed options are unavailable as latency labels."""
    delta = mu - log_ms
    latency = F.smooth_l1_loss(mu, log_ms, beta=0.25, reduction="none")
    error = delta.detach().abs() - radius
    quantile = torch.maximum(0.80 * error, -0.20 * error)
    weight = ok / ok.sum(dim=1, keepdim=True)
    # A near-tie should have a softer target than a tenfold difference.
    logits = (-mu / 0.35).masked_fill(~ok, -1e4)
    target = (-log_ms / 0.35).masked_fill(~ok, -1e4).softmax(dim=1)
    ranking = -(target * logits.log_softmax(dim=1)).sum(dim=1)
    return ((weight * (latency + 0.4 * quantile)).sum(dim=1) + 0.35 * ranking).mean()


@torch.inference_mode()
def calibrate(net, validation, batch_size=256):
    """Fit an interval scale and winner probabilities on held-out sessions only."""
    features, ids, mask, labels, ok = validation
    values = []
    for i in range(0, len(features), batch_size):
        block = slice(i, i + batch_size)
        mu, radius, _ = net(features[block], ids[block], mask[block])
        values.append(torch.stack((mu, radius), dim=-1))
    mu, radius = torch.cat(values).unbind(-1)
    scores = (mu - labels).abs()[ok] / radius[ok]
    scale = float(torch.quantile(scores.cpu(), 0.8).clamp(0.1, 10))
    # Failed actions are censored. Never count them as the slowest latency class.
    keep = (ok == mask).all(1) & (mask.sum(1) > 1)
    if not keep.any():
        return dict(radiusScale=scale, temperature=None)
    times = mu[keep].masked_fill(~mask[keep], math.inf).cpu()
    best = labels[keep].masked_fill(~mask[keep], math.inf).argmin(1).cpu()
    temperatures = torch.logspace(-2, 1, 121)
    losses = torch.stack([F.cross_entropy(-times / t, best) for t in temperatures])
    return dict(radiusScale=scale, temperature=float(temperatures[losses.argmin()]))
