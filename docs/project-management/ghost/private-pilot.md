# GHOST private recording rehearsal

[Issue #76](https://github.com/EmilioG2004/Ruski-Report/issues/76) exercises the [v1 evaluation rules](evaluation-v1.md) on disposable matches. No real enrollment, accuracy result or production switch is included.

## Boundary

The [recorder](../../../backend/src/ghost/pilot/index.ts) is disabled by default and refuses production opt-in. It has no registered service, public route, scoring callback, production database connection or schema change. The [test adapter](../../../scripts/ghost/rehearsal/trial.cjs) alone owns a recorder scoped to one synthetic tournament, match and first committed Start. Each process is private to the operator running the exercise. Inspect only the synthetic aggregate output. Never submit real records.

The fixture uses the M7 repository, migrations and materializer against a new in-memory PostgreSQL database (PGlite) behind a temporary Unix socket. Its synthetic principal holds a real M7 writer lease. The script uses the repository directly and exercises its idempotency and version checks. It omits production authentication. A single PGlite connection serializes individual SQL statements, so this run cannot establish latency or throughput on native PostgreSQL or a Pi.

## What gets recorded

1. Freeze the two roster memberships per team from the accepted Start. The earlier synthetic final precedes the identity cutoff, which precedes Start. Only team B has prior attempts (24). Team A's two newcomers have none. The ordering applies within this fixture only. No cross-season links or comparison of tournament-local versions are needed.
2. Return scoring receipts independently. A deferred reader checks the exact committed session, public projection, original command sequence and void-aware events. A change of head interrupts reads and invalidates the display. A final synchronous generation check guards insertion. Replaying an accepted command never advances that generation.
3. At Start, retain neutral and fixed shooting estimates. At the first eligible 10 and 20 regulation attempts per side, retain neutral, fixed leader and [frozen fitted lead](live-benchmark.md) pairs in stable team order. All three checkpoints have **no distinct candidate**. The fitted lead is a comparator. The synthetic display uses neutral at Start and fitted lead at the other two checkpoints.
4. Retain only the first timely bundle at each checkpoint, with trigger and source event IDs, roster reference, history cutoff and coverage, issue time, versions and both team IDs. The session version bounds live features. No receipt, roster, player names or final revision enters that log. A retrospective calculation has scope `replay` and no issue time. An Undo can remove a displayed forecast but cannot reopen its opportunity.
5. Audit the committed commands independently, including opportunities that the worker missed. Resolve the winning team and revision separately. An operator correction publishes a new official projection and changes the outcome join. The original issuance and M7 final stay intact. Only a verified final with the same participants is scorable.

The log lives in memory for one hour by default, capped at 24 hours and cleared on close. Losing the process loses these synthetic issues. No production persistence or durable evidence collection is implied. Any real pilot requires separate authorization, qualified scoring, prospective registration, restricted encrypted records and deletion under [v1](evaluation-v1.md#privacy-and-retention).

## Reproduce the private aggregate

From the repository root with Node 22, use a clean backend dependency install or an existing matching checkout.

```bash
(cd backend && npm ci --ignore-scripts --no-audit --no-fund && npm run lint && npm run build && npm test -- src/ghost/)
(cd scripts/ghost/rehearsal && npm ci --ignore-scripts --no-audit --no-fund && npm test)
```

The [scenario](../../../scripts/ghost/rehearsal/play.cjs) asserts the expected result and prints one synthetic aggregate per mode. The disabled run issues no jobs and returns no report. These are qualification fixtures only.

| Mode | Eligible | Issued | Missed | Skipped | Unscorable | Scored |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Enabled | 3 | 3 | 0 | 0 | 0 | 3 |
| Slow at 10, failed at 20 | 3 | 1 | 2 | 0 | 0 | 1 |

Each run commits 50 commands with 44 effective attempts. Four requests repeat prior command IDs. The slow worker stays blocked until Undo commits. Re-crossing 10 cannot replace the missed issuance. The 20-attempt worker throws. Separate tests cover a blocked database reader, handoff, skips, expiry, duplicate workers and unscorable outcomes. The three modes have identical public standings, seeds and bracket state at final and again at correction. The fixture covers a single pod match, so it provides no load or complete playoff qualification. Synthetic games add zero matches to [#77](https://github.com/EmilioG2004/Ruski-Report/issues/77).
