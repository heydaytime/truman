"""Train a portable numeric network or a local network with learned identifier embeddings."""

import math

import torch
from torch import nn
from torch.nn import functional as F

from . import neural


class Compact(nn.Module):
    def __init__(self, vocabulary=None):
        super().__init__()
        self.register_buffer("center", torch.zeros(neural.FIELDS))
        self.register_buffer("spread", torch.ones(neural.FIELDS))
        self.first = nn.Linear(neural.FIELDS, 64)
        self.second = nn.Linear(64, 64)
        self.head = nn.Linear(64, 2)
        self.vocabulary = vocabulary
        self.embedding = None
        if vocabulary is not None:
            self.embedding = nn.Embedding(len(vocabulary) + 1, 64, padding_idx=0)
            nn.init.zeros_(self.embedding.weight)

    def forward(self, features, ids, mask):
        x = ((features - self.center) / self.spread).clamp(-6, 6)
        first = self.first(x)
        if self.embedding is not None:
            # One dropout mask per job so alternatives see the same missing fields.
            if self.training:
                keep = torch.rand(ids.shape[0], 1, ids.shape[-1], device=ids.device) >= 0.1
                ids = ids * keep
            first = first + self.embedding(ids).sum(-2)
        hidden = F.silu(self.second(F.silu(first)))
        correction, raw = self.head(hidden).unbind(-1)
        mu = features[..., 3] + correction.clamp(-16, 16)
        return mu, F.softplus(raw).clamp(0.025, 3.0), hidden


@torch.inference_mode()
def teacher_targets(data, paths, vocab, device, batch_size):
    from .torch_router import load_model
    features, ids, mask, actual, _ = data
    targets = []
    for path in paths:
        net, teacher_vocab = load_model(path, device)
        if teacher_vocab != vocab:
            raise ValueError("Train each teacher on exactly the same set of identifiers")
        values = []
        for start in range(0, len(features), batch_size):
            block = slice(start, start + batch_size)
            mu, _, _ = net(features[block], ids[block], mask[block])
            values.append(mu.clamp(math.log(neural.MIN_MS), math.log(neural.MAX_MS)))
        targets.append(torch.cat(values))
        del net
    # Smooth noisy labels toward the geometric mean of the teachers.
    return 0.5 * (actual + torch.stack(targets).mean(0))


@torch.inference_mode()
def export(net, validation):
    calibration = (neural.calibrate(net, validation) if validation is not None
                   else dict(temperature=None, radiusScale=1))
    if net.embedding is None and calibration["temperature"] is None:
        raise ValueError("Calibration requires at least one successful multi-route trial")

    def vector(t):
        return [round(v, 8) for v in t.flatten().tolist()]

    identity = {}
    if net.embedding is not None:
        weights = net.embedding.weight.cpu()
        identity["embeddings"] = {key: vector(weights[i]) for key, i in net.vocabulary.items()}
    return {
        "format": "truman.project/1" if identity else "truman.compact/1",
        **identity,
        "center": vector(net.center),
        "spread": vector(net.spread),
        "layers": [dict(weights=vector(layer.weight), bias=vector(layer.bias))
                   for layer in (net.first, net.second, net.head)],
        **calibration,
    }


@torch.inference_mode()
def reference(model, rows):
    """Reference for cross-runtime checks against the exported Box scorer."""
    if model["format"] not in ("truman.compact/1", "truman.project/1") or len(model["layers"]) != 3:
        raise ValueError("Expected a Truman compact or project model v1")
    vocab = None
    if model["format"] == "truman.project/1":
        vocab = {key: i for i, key in enumerate(model["embeddings"], 1)}
    net = Compact(vocab)
    if vocab is not None:
        for key, i in vocab.items():
            net.embedding.weight[i].copy_(torch.tensor(model["embeddings"][key]))
    for source, layer in zip(model["layers"], [net.first, net.second, net.head], strict=True):
        layer.weight.copy_(torch.tensor(source["weights"]).reshape_as(layer.weight))
        layer.bias.copy_(torch.tensor(source["bias"]).reshape_as(layer.bias))
    net.center.copy_(torch.tensor(model["center"]).reshape_as(net.center))
    net.spread.copy_(torch.tensor(model["spread"]).reshape_as(net.spread))
    batch = [neural.encode(row["context"]) for row in rows]
    features, ids, mask = neural.batch(batch, vocab or {}, "cpu")
    mu, radius, _ = net.eval()(features, ids, mask)
    times = mu.exp().clamp(neural.MIN_MS, neural.MAX_MS)
    uncertainty = times * torch.expm1(radius * model["radiusScale"])
    if model["temperature"] is None:
        return [
            [dict(ms=m, uncertainty=u) for m, u in estimates[:len(options)]]
            for options, estimates in zip(batch, torch.stack((times, uncertainty), dim=-1).tolist(), strict=True)
        ]
    logits = (-mu / model["temperature"]).masked_fill(~mask, -math.inf)
    results = torch.stack((times, uncertainty, logits.softmax(-1)), dim=-1).tolist()
    return [
        [dict(ms=m, uncertainty=u, probabilityFastest=p) for m, u, p in estimates[:len(options)]]
        for options, estimates in zip(batch, results, strict=True)
    ]
