"""Audit matched live benchmark sessions, with one resampling unit per independent block."""

import argparse
import json
import math
import random
import re
from collections import Counter

if __package__:
    from .traces import records, require
else:
    from traces import records, require

ERRORS = ("failures", "timeouts", "wrong", "violations")
COUNTS = (*ERRORS, "verified", "calibrationCalls", "calibrationSentBytes", "sentBytes")
MAX_SAFE = 2**53 - 1


def labels(names, role):
    require(not isinstance(names, str), f"Expected a list of {role}")
    names = list(names)
    require(names and all(isinstance(n, str) and n.strip() for n in names),
            f"Expected nonempty {role} names")
    require(len(set(names)) == len(names), f"Duplicate {role}")
    return sorted(names)


def validate(row):
    require(isinstance(row, dict), "Expected a session summary")
    for key in ("block", "session", "source", "suite", "policy"):
        require(isinstance(row.get(key), str) and row[key].strip(), f"Missing {key}")
    require(type(row.get("seed")) is int and 0 <= row["seed"] < 2**32, "Invalid workload seed")
    require(isinstance(row.get("workload"), str) and re.fullmatch(r"[0-9a-f]{64}", row["workload"]),
            "Invalid workload fingerprint")
    if "configuration" in row:
        config = row["configuration"]
        require(isinstance(config, dict) and isinstance(config.get("kind"), str) and config["kind"],
                "Missing policy configuration")
        if config["kind"] in ("compact", "neural", "project"):
            require(isinstance(config.get("checkpointSha256"), str) and
                    re.fullmatch(r"[0-9a-f]{64}", config["checkpointSha256"]), "Missing checkpoint fingerprint")
        json.dumps(config, allow_nan=False)
    for key in COUNTS:
        require(type(row.get(key)) is int and 0 <= row[key] <= MAX_SAFE, f"Invalid {key}")
    cost = row.get("estimatedCostMicros")
    require(type(cost) in (int, float) and 0 <= cost <= MAX_SAFE, "Invalid estimatedCostMicros")
    trials = row.get("trialMs")
    require(isinstance(trials, list) and trials, "Expected at least one trial")
    for ms in (row.get("setupMs"), row.get("calibrationMs"), row.get("machineCalibrationMs", 0)):
        require(type(ms) in (int, float) and 0 <= ms < math.inf, "Invalid duration")
    require(row.get("machineCalibrationMs", 0) <= row["setupMs"],
            "setupMs must include machine calibration")
    for ms in (row.get("totalMs"), *trials):
        require(type(ms) in (int, float) and 0 < ms < math.inf, "Expected positive trial and total durations")
    calibration = row["calibrationCalls"]
    require((calibration > 0) == (row["calibrationMs"] > 0), "Inconsistent calibration time and call count")
    require(row["calibrationSentBytes"] <= row["sentBytes"] and
            (calibration > 0 or row["calibrationSentBytes"] == 0), "Invalid calibration byte count")
    attempts = len(trials) + calibration
    require(row["verified"] + row["failures"] + row["timeouts"] == attempts,
            "Verified calls plus failures and timeouts must cover every trial and calibration call")
    require(max(row["wrong"], row["violations"]) <= attempts, "Too many errors for attempted calls")
    lanes = row.get("lanes")
    require(isinstance(lanes, dict) and all(
        isinstance(k, str) and re.fullmatch(r"[A-Za-z0-9._:/-]{1,128}-[1-9][0-9]{0,2}", k) and
        int(k.rsplit("-", 1)[1]) <= 256 and type(v) is int and v > 0
        for k, v in lanes.items()), "Invalid lane counts")
    completed = sum(lanes.values())
    require(completed <= len(trials) and 0 <= row["verified"] - completed <= calibration,
            "Lane counts must match verified trial calls")
    if "rankedCalls" in row or "modelMs" in row:
        ranked, ms = row.get("rankedCalls"), row.get("modelMs")
        require(type(ranked) is int and 0 <= ranked <= completed and
                type(ms) in (int, float) and 0 <= ms <= sum(trials) and (ranked > 0 or ms == 0),
                "Invalid ranking measurements")
    config = row.get("configuration", {})
    if config.get("kind") == "stream" or "stream" in config or "training" in row:
        stream, training = config.get("stream"), row.get("training")
        require(config.get("kind") == "stream" and isinstance(stream, dict) and isinstance(training, dict)
                and stream.get("size") in ("tiny", "small", "large", "xl")
                and config.get("device") in ("cpu", "cuda", "mps") and "checkpointSha256" not in config
                and all(type(stream.get(k)) is int for k in ("every", "window", "epochs", "seed"))
                and 1 <= stream["every"] <= stream["window"] <= 4096
                and 1 <= stream["epochs"] <= 1000 and 0 <= stream["seed"] < 2**32,
                "Invalid streaming settings")
        # Full batch calibration additionally warms each handler outside the learner.
        warmups = 2 if row["suite"] == "batch" and config.get("calibration") == "fit" else 0
        unlabeled = row.get("verifiedWarmups", None if warmups else 0)
        successes = row["verified"] - completed
        require(type(unlabeled) is int and 0 <= unlabeled <= min(warmups, successes)
                and warmups - unlabeled <= calibration - successes, "Inconsistent warmup count")
        requested = (row["verified"] - unlabeled) // stream["every"]
        fits, skipped = training.get("fits"), training.get("coalesced", 0)
        require(type(stream.get("background", False)) is bool and type(skipped) is int and skipped >= 0
                and type(fits) is int and fits >= 0 and fits + skipped == requested
                and (not skipped or stream.get("background") and fits >= 2)
                and type(training.get("lastWindow")) is int
                and training["lastWindow"] == min(stream["window"], requested * stream["every"])
                and type(training.get("ms")) in (int, float) and 0 <= training["ms"] <= row["totalMs"]
                and bool(fits) == (training["ms"] > 0), "Inconsistent streaming fits or time")
        if any(k in row for k in ("trainedCalls", "comparableCalls", "overrides")):
            trained, eligible, changed = (row.get(k) for k in ("trainedCalls", "comparableCalls", "overrides"))
            require(all(type(v) is int for v in (trained, eligible, changed))
                    and 0 <= changed <= eligible <= trained <= row.get("rankedCalls", 0)
                    and (not trained or fits > 0), "Invalid number of supported calls")
            if "firstComparable" in row:
                first = row["firstComparable"]
                require(type(first) is int and eligible > 0 and 1 <= first <= len(trials) - eligible + 1
                        and first + successes - unlabeled > stream["every"], "Invalid first comparison")
    reuse = config.get("reuse")
    if reuse is not None or "coldRankings" in row or "startedForReuse" in row:
        cold, started = row.get("coldRankings"), row.get("startedForReuse")
        require(isinstance(reuse, dict) and type(reuse.get("windowMs")) is int
                and 0 < reuse["windowMs"] <= 86_400_000
                and type(reuse.get("maxPenaltyMs")) in (int, float) and reuse["maxPenaltyMs"] >= 0
                and type(cold) is int and type(started) is int
                and 0 <= started <= cold <= row.get("rankedCalls", 0),
                "Invalid reuse settings or startup counts")
    if "explored" in row:
        limits = row.get("configuration", {}).get("exploration", {})
        require(isinstance(limits, dict) and type(limits.get("maxAttempts", 0)) is int and
                type(row["explored"]) is int and
                0 <= row["explored"] <= min(row.get("rankedCalls", 0), limits.get("maxAttempts", 0)),
                "Invalid exploration count")
    if "conditions" in row:
        phases = row["conditions"]
        require(isinstance(phases, dict) and phases, "Missing trial conditions")
        for phase, stats in phases.items():
            require(isinstance(phase, str) and phase and isinstance(stats, dict) and all(
                type(stats.get(k)) is int and 0 <= stats[k] <= len(trials)
                for k in ("verified", "failures", "timeouts")), "Invalid condition counts")
            if "remoteAttempts" in stats:
                calls = sum(stats[k] for k in ("verified", "failures", "timeouts"))
                require(type(stats["remoteAttempts"]) is int and 0 <= stats["remoteAttempts"] <= calls
                        and (phase != "outage" or stats["remoteAttempts"] == 0),
                        "Invalid remote attempt count")
        attempts = {k: sum(s[k] for s in phases.values()) for k in ("verified", "failures", "timeouts")}
        require(sum(attempts.values()) == len(trials) and attempts["verified"] == completed and
                all(attempts[k] <= row[k] for k in attempts), "Inconsistent condition counts")
    elapsed = math.fsum((row["setupMs"], row["calibrationMs"], *trials))
    require(row["totalMs"] >= elapsed or math.isclose(row["totalMs"], elapsed, abs_tol=1e-6),
            "totalMs must include setup, calibration and serial trials")


def match(rows):
    blocks, seen, seeds, workloads = {}, set(), set(), set()
    configurations = {}
    for i, row in enumerate(rows, 1):
        try:
            validate(row)
        except (ValueError, OverflowError) as exc:
            raise ValueError(f"Invalid session {i}: {exc}") from exc
        session = row["session"]
        require(session not in seen, f"Repeated session {session}")
        seen.add(session)
        block, policy = row["block"], row["policy"]
        config = json.dumps(row.get("configuration"), sort_keys=True)
        require(configurations.setdefault(policy, config) == config, f"Mixed configurations for {policy}")
        group = blocks.setdefault(block, {})
        require(policy not in group, f"Duplicate policy {policy} in block {block}")
        if group:
            reference = next(iter(group.values()))
            for field in ("source", "suite", "seed", "workload"):
                require(row[field] == reference[field], f"Mismatched {field} in block {block}")
            require(len(row["trialMs"]) == len(reference["trialMs"]),
                    f"Unequal trial counts in block {block}")
        else:
            segment = row["source"], row["suite"]
            for values, key in ((seeds, "seed"), (workloads, "workload")):
                identity = (*segment, row[key])
                require(identity not in values, f"Repeated {key} for {segment}")
                values.add(identity)
        group[policy] = row
    require(blocks, "No sessions")
    return blocks


def summarize(sessions):
    times = sorted(t for row in sessions for t in row["trialMs"])
    lanes = Counter()
    for row in sessions:
        lanes.update(row["lanes"])
    totals = {key: math.fsum(row[key] for row in sessions)
              for key in ("setupMs", "calibrationMs", "totalMs", "estimatedCostMicros")}
    counts = {key: sum(row[key] for row in sessions) for key in COUNTS}
    if all("rankedCalls" in row for row in sessions):
        counts["rankedCalls"] = sum(row["rankedCalls"] for row in sessions)
        totals["modelMs"] = math.fsum(row["modelMs"] for row in sessions)
    if all("explored" in row for row in sessions):
        counts["explored"] = sum(row["explored"] for row in sessions)
    if all("training" in row for row in sessions):
        counts["fits"] = sum(row["training"]["fits"] for row in sessions)
        counts["coalesced"] = sum(row["training"].get("coalesced", 0) for row in sessions)
        if all("trainedCalls" in row for row in sessions):
            for key in ("trainedCalls", "comparableCalls", "overrides"):
                counts[key] = sum(row[key] for row in sessions)
        totals["trainingMs"] = math.fsum(row["training"]["ms"] for row in sessions)
    if all("coldRankings" in row for row in sessions):
        for key in ("coldRankings", "startedForReuse"):
            counts[key] = sum(row[key] for row in sessions)
    return {
        **totals, **counts, "lanes": dict(sorted(lanes.items())),
        "trialTotalMs": math.fsum(times),
        "wallMsPerTrial": totals["totalMs"] / len(times),
        "p95Ms": times[math.ceil(0.95 * len(times)) - 1],
        "p99Ms": times[math.ceil(0.99 * len(times)) - 1],
    }


def gain(candidate_ms, base_ms):
    value = (base_ms - candidate_ms) / base_ms
    require(math.isfinite(value), "Unrepresentable time ratio")
    return value


def intervals(groups, strata, comparators, contenders, seed, resamples):
    """Preserve each source/suite's block count. Reselect the fastest comparator in every draw."""
    rng = random.Random(seed)
    times = {p: [group[p]["totalMs"] for group in groups] for p in comparators + contenders}
    draws = {p: ([], []) for p in contenders}
    for _ in range(resamples):
        samples = [[rng.choice(indices) for _ in indices] for indices in strata]
        sample = [i for indices in samples for i in indices]
        # Trial counts match within each draw. The total includes each policy's own calibration.
        totals = {p: math.fsum(wall[i] for i in sample) for p, wall in times.items()}
        best = min(totals[p] for p in comparators)
        segmented = math.fsum(min(math.fsum(times[p][i] for i in indices) for p in comparators)
                              for indices in samples)
        for p in contenders:
            overall, local = draws[p]
            overall.append(gain(totals[p], best))
            local.append(gain(totals[p], segmented))
    tail = (resamples - 1) // 40

    def interval(values):
        values.sort()
        return [values[tail], values[-1 - tail]]

    return {p: (interval(overall), interval(local)) for p, (overall, local) in draws.items()}


def audit(rows, comparators, *, contenders=None, seed=1, resamples=10000,
          expected_blocks=None, expected_sources=None, expected_suites=None):
    """Compare live policies on a declared holdout. Gain is a fraction of comparator wall time."""
    require(type(seed) is int, "Expected integer seed")
    require(type(resamples) is int and resamples >= 40, "Expected at least 40 resamples")
    blocks = match(rows)
    if expected_blocks is not None:
        require(type(expected_blocks) is int and expected_blocks > 0, "Expected a positive block count")
        require(len(blocks) == expected_blocks, f"Expected {expected_blocks} blocks, found {len(blocks)}")
    comparators = labels(comparators, "comparator")
    if contenders is None:
        contenders = {p for group in blocks.values() for p in group} - set(comparators)
    contenders = labels(contenders, "contender")
    require(set(comparators).isdisjoint(contenders), "A contender cannot be a comparator")
    policies = comparators + contenders
    for block, group in blocks.items():
        require(set(group) == set(policies), f"Incomplete or unexpected policy set in block {block}")
    groups = [blocks[b] for b in sorted(blocks)]
    strata = {}
    for i, group in enumerate(groups):
        row = group[comparators[0]]
        strata.setdefault((row["source"], row["suite"]), []).append(i)
    sources = sorted({source for source, _ in strata})
    suites = sorted({suite for _, suite in strata})
    if expected_sources is not None or expected_suites is not None:
        machines = sources if expected_sources is None else labels(expected_sources, "source")
        tasks = suites if expected_suites is None else labels(expected_suites, "suite")
        require(set(strata) == {(s, t) for s in machines for t in tasks},
                "Missing or unexpected source/suite in the declared grid")
        require(len({len(indices) for indices in strata.values()}) == 1,
                "Unequal block counts in the declared source/suite grid")

    def report(indices):
        summaries = {p: summarize([groups[i][p] for i in indices]) for p in policies}
        best = min(comparators, key=lambda p: (summaries[p]["totalMs"], summaries[p]["p95Ms"], p))
        return {
            "blocks": len(indices),
            "trialsPerPolicy": sum(len(groups[i][best]["trialMs"]) for i in indices),
            "bestComparator": best, "policies": summaries,
        }

    segments = [dict(source=source, suite=suite, **report(indices))
                for (source, suite), indices in sorted(strata.items())]
    pooled = report(range(len(groups)))
    summaries, best = pooled["policies"], pooled["bestComparator"]
    reference = summaries[best]
    segmented = math.fsum(s["policies"][s["bestComparator"]]["totalMs"] for s in segments)
    ci = intervals(groups, strata.values(), comparators, contenders, seed, resamples)
    comparisons = {}
    for policy in contenders:
        stats = summaries[policy]
        reasons = []
        if expected_blocks is None:
            reasons.append("No expected block count declared")
        if any("configuration" not in groups[0][p] for p in [policy, *comparators]):
            reasons.append("Missing policy configuration")
        if groups[0][policy].get("configuration", {}).get("kind") == "stream":
            if not stats.get("comparableCalls"):
                reasons.append("No recorded choice between supported routes")
            elif not stats["overrides"]:
                reasons.append("The trained model never changed the planner's choice")
        overall_ci, segmented_ci = ci[policy]
        if overall_ci[0] < 0.10:
            reasons.append("Lower confidence bound below 10% wall-time savings")
        if segmented_ci[0] < 0:
            reasons.append("Lower confidence bound below the best simple policies per source/suite")
        if stats["p95Ms"] > 1.05 * reference["p95Ms"]:
            reasons.append("Observed p95 exceeds the comparator by more than 5%")
        for segment in segments:
            label = f'{segment["source"]}/{segment["suite"]}'
            if segment["blocks"] < 5:
                reasons.append(f"Fewer than five paired blocks for {label}")
            local = segment["policies"]
            comparator = segment["bestComparator"]
            if local[policy]["p95Ms"] > 1.05 * local[comparator]["p95Ms"]:
                reasons.append(f"Observed p95 exceeds {comparator} by more than 5% for {label}")
        for p in [policy, *comparators]:
            if any(summaries[p][field] for field in ERRORS):
                reasons.append(f"Errors or violations recorded for {p}")
        comparisons[policy] = {
            "gain": gain(stats["totalMs"], reference["totalMs"]),
            "gainCI95": overall_ci,
            "gainVsSegmentWinners": gain(stats["totalMs"], segmented),
            "gainVsSegmentWinnersCI95": segmented_ci,
            "p95DeltaMs": stats["p95Ms"] - reference["p95Ms"],
            "sentBytesDelta": stats["sentBytes"] - reference["sentBytes"],
            "passesGate": not reasons,
            "reasons": reasons,
        }
    return {
        **pooled,
        "expectedBlocks": expected_blocks,
        "sources": sources,
        "suites": suites,
        "segments": segments,
        "comparators": comparators,
        "comparisons": comparisons,
        "bootstrap": {
            "seed": seed, "resamples": resamples,
            "method": "Paired block percentile within each source/suite, comparators reselected overall "
                      "and per source/suite in every draw",
        },
        "scope": (
            "Assumes independent held-out blocks with matching jobs and randomized policy order. "
            "Intervals are per contender and may be unstable with few blocks. "
            "P95 is checked overall and against the fastest comparator per source/suite. "
            "Passing applies only to the measured workload mix."
        ),
    }


def read(paths):
    for path in paths:
        yield from records(path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", nargs="+", required=True, help="JSONL summaries with inclusive totalMs")
    parser.add_argument("--comparators", nargs="+", required=True)
    parser.add_argument("--contenders", nargs="+", help="Require this exact contender set")
    parser.add_argument("--expected-blocks", type=int,
                        help="Exact total paired blocks across all inputs. Required to pass the gate.")
    parser.add_argument("--expected-sources", nargs="+",
                        help="Require these sources, with equal blocks in every source/suite combination")
    parser.add_argument("--expected-suites", nargs="+",
                        help="Require these suites, with equal blocks in every source/suite combination")
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--resamples", type=int, default=10000)
    args = parser.parse_args()
    try:
        result = audit(read(args.input), args.comparators, contenders=args.contenders,
                       seed=args.seed, resamples=args.resamples, expected_blocks=args.expected_blocks,
                       expected_sources=args.expected_sources, expected_suites=args.expected_suites)
        print(json.dumps(result, sort_keys=True, allow_nan=False))
    except (OSError, ValueError, OverflowError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
