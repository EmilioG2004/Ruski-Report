"""Offline paired Brier comparison for ghost-eval-v1. Python 3.12 stdlib only."""

from math import isfinite
from random import Random


def _probability(p):
    return type(p) in (int, float) and isfinite(p) and 0 <= p <= 1


def paired_comparison(scored):
    """Consume the privately held scored rows from prospective.cjs audit().

    A positive gain favors the candidate. Sample the same matches for every
    comparator. Keep the registered tournament, checkpoint and model fixed.
    """
    return _compare(scored)


def live_diagnostic(scored, kind):
    """Development only. Compare lead to two rules or one blend to another."""
    if kind not in ("lead", "blend"):
        raise ValueError("Unknown development comparison")
    return _compare(scored, 2 if kind == "lead" else 1)


def _compare(scored, diagnostic_width=None):
    if not scored:
        raise ValueError("No scored matches")
    tournament = scored[0]["tournamentId"]
    checkpoint = scored[0]["checkpoint"]
    if not tournament or checkpoint not in (0, 10, 20):
        raise ValueError("Invalid tournament or checkpoint")
    width = 2 if checkpoint == 0 else 3
    if diagnostic_width is not None:
        if checkpoint == 0:
            raise ValueError("Expected a live checkpoint")
        width = diagnostic_width
    gains = {}
    for row in scored:
        match = row["matchId"]
        if row["tournamentId"] != tournament or row["checkpoint"] != checkpoint:
            raise ValueError("A single tournament and checkpoint are required")
        if not match or match in gains:
            raise ValueError("Missing or duplicate match ID")
        p, y, baselines = row["p"], row["y"], row["baselines"]
        if (row["status"] != "scored" or y not in (0, 1) or len(baselines) != width
                or not all(map(_probability, [p, *baselines]))):
            raise ValueError("Invalid scored bundle")
        gains[match] = tuple((b - y) ** 2 - (p - y) ** 2 for b in baselines)
    matches = [gains[key] for key in sorted(gains)]
    n = len(matches)
    rng = Random(69)
    draws = []
    for _ in range(10_000):
        sampled = [matches[rng.randrange(n)] for _ in range(n)]
        draws.append(min(sum(column) / n for column in zip(*sampled)))
    return {
        "n": n,
        "meanGains": [sum(column) / n for column in zip(*matches)],
        "lowerBound": sorted(draws)[166],
    }


if __name__ == "__main__":
    import json
    import sys

    try:
        if sys.version_info[:2] != (3, 12):
            raise ValueError("Python 3.12 required")
        print(json.dumps([
            live_diagnostic(group["rows"], group["diagnostic"])
            if isinstance(group, dict) else paired_comparison(group)
            for group in json.load(sys.stdin)
        ]))
    except (ValueError, KeyError, TypeError, OverflowError, IndexError):
        sys.exit("Paired comparison unavailable. Check the runtime and scored bundles.")
