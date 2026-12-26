"""Read chronological sessions with paired measurements or a single recorded decision per job."""

import gzip
import json
import math
import re
import zlib
from pathlib import Path


def require(ok, message):
    if not ok:
        raise ValueError(message)


def _object(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), "Duplicate JSON field")
    return obj


def _finite(text):
    value = float(text)
    require(math.isfinite(value), "Non-finite JSON number")
    return value


def records(path):
    """Read plain or gzip JSONL, rejecting ambiguous or incomplete evidence."""
    reader = gzip.open if Path(path).suffix == ".gz" else open
    count = 0
    try:
        with reader(path, "rt", encoding="utf-8") as stream:
            for count, raw in enumerate(stream, 1):
                try:
                    row = json.loads(raw, object_pairs_hook=_object, parse_constant=_finite,
                                     parse_float=_finite)
                    require(isinstance(row, dict), "Expected a JSON object")
                except (ValueError, RecursionError) as error:
                    raise ValueError(f"{path}:{count}: {error}") from error
                yield row
    except (EOFError, gzip.BadGzipFile, zlib.error) as error:
        raise ValueError(f"{path}: invalid or truncated gzip stream") from error
    require(count, f"Empty input {path}")


def integer(n, minimum=0, maximum=2**53 - 1):
    require(type(n) is int and minimum <= n <= maximum, "Invalid count or size")
    return n


def name(s, route=False):
    pattern = r"[A-Za-z0-9._:/-]{1,128}" if route else r"[A-Za-z0-9._-]{1,128}"
    require(isinstance(s, str) and re.fullmatch(pattern, s), "Invalid identifier")
    return s


def route(option):
    return name(option["target"], True), name(option["implementation"], True)


def identity(option):
    return (*route(option), integer(option["parallelism"], 1, 256))


def aligned(row: dict) -> list[dict]:
    options = [identity(o) for o in row["context"]["options"]]
    measurements = row["measurements"]
    require(len(set(options)) == len(options), "Duplicate option")
    by_id = {identity(m): m for m in measurements}
    require(len(by_id) == len(measurements) and set(by_id) == set(options),
            "Expected one paired measurement for every eligible option and lane count")
    return [by_id[key] for key in options]


def validate(row, *, live):
    require(type(row["schema"]) is int and row["schema"] == 1, "Unknown trace schema")
    name(row["session"])
    name(row["condition"])
    total = row.get("sessionRows")
    require(type(total) is int and 1 <= total <= 2**53 - 1, "Invalid or missing sessionRows")
    require(integer(row["seq"]) < total, "Sequence exceeds sessionRows")
    phase = row["phase"]
    require(phase in ("trial", "calibration"), "Invalid phase")
    context = row["context"]
    for key in ("source", "operation", "version"):
        name(context[key])
    size = integer(context["bytes"])
    calls = integer(context["invocations"], 1, 4096)
    largest = integer(context["largestInputBytes"], 0, size)
    require(largest * calls >= size, "Inconsistent input sizes")
    integer(context["workUnits"], calls)
    options = context["options"]
    require(isinstance(options, list) and 1 <= len(options) <= 128, "Invalid choice set")
    by_id = {route(o): o for o in options}
    require(len({identity(o) for o in options}) == len(options), "Duplicate candidate")
    locality = {}
    for o in options:
        require(identity(o)[-1] <= calls, "Too many lanes")
        require(type(o["local"]) is bool and route(o) == route(o["resources"]) and
                o["local"] is o["resources"]["local"], "Option/profile mismatch")
        require(locality.setdefault(o["target"], o["local"]) == o["local"],
                "Inconsistent locality for target")
    require(isinstance(row["measurements"], list), "Invalid measurements")
    if phase == "trial" and live:
        require(not row["measurements"], "Expected chosen-only trial")
    else:
        aligned(row)
    for m in row["measurements"] + ([row["auto"]] if "auto" in row else []):
        require(route(m) in by_id and identity(m)[-1] <= calls, "Ineligible route")
        require(m["status"] in ("ok", "failed", "timeout", "cancelled"), "Invalid outcome")
        ms = m["elapsedMs"]
        require(type(ms) in (float, int) and math.isfinite(ms) and ms >= 0, "Invalid latency")
        require(m["status"] != "ok" or ms > 0, "Expected positive successful latency")
        expected = 0 if by_id[route(m)]["local"] else size
        sent = integer(m["sentBytes"], 0, expected)
        require(m["status"] != "ok" or sent == expected, "Incorrect sent byte count")
    if phase == "trial" and live:
        require(identity(row["auto"]) in {identity(o) for o in options}, "Missing chosen route")


def load_traces(paths: list[str], *, live=False) -> list[dict]:
    """Each session declares its full calibration + trial count on every row.
    Multiple adjacent sessions may share one file. A session cannot span files.
    """
    rows, seen = [], set()
    for path in paths:
        session = None
        source = None
        seq = total = 0
        trial = False
        for line, row in enumerate(records(path), 1):
            try:
                validate(row, live=live)
                if session != row["session"]:
                    require(seq == total, f"Incomplete session {session}: expected {total} rows, got {seq}")
                    session, seq, trial = row["session"], 0, False
                    total, source = row["sessionRows"], row["context"]["source"]
                    require(session not in seen, "Repeated or interleaved session")
                    seen.add(session)
                require(row["sessionRows"] == total, "Changed sessionRows within session")
                require(row["context"]["source"] == source, "Changed source within session")
                require(row["seq"] == seq, "Missing or duplicate sequence")
                seq += 1
                require(not trial or row["phase"] == "trial", "Calibration after a trial")
                trial = row["phase"] == "trial"
                require(seq < total or trial, "Session contains no trials")
                rows.append(row)
            except (ValueError, KeyError, TypeError, OverflowError) as error:
                raise ValueError(f"{path}:{line}: {error}") from error
        require(seq == total, f"{path}: incomplete session {session}: expected {total} rows, got {seq}")
    require(rows, "No traces supplied")
    return rows
