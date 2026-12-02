import assert from "node:assert/strict";
import test from "node:test";

import {
  LIVE_SCORING_SOAK_MARKER,
  parseLiveScoringSoakOutput
} from "./live-scoring-soak-evidence.mjs";

const sha = "a".repeat(40);

test("parses one sanitized, candidate-pinned soak marker", () => {
  const evidence = fixture();
  const result = parseLiveScoringSoakOutput(
    `Jest output\n    ${LIVE_SCORING_SOAK_MARKER}${JSON.stringify(evidence)}\n`,
    { commitSha: sha, dirty: false }
  );

  assert.deepEqual(result, evidence);
  assert.doesNotMatch(
    JSON.stringify(result),
    /postgres(?:ql)?:\/\/|\/Users\/|"(?:token|payload|sessionId)"\s*:/iu
  );
});

test("requires exactly one valid marker for the current candidate", () => {
  const marker = `${LIVE_SCORING_SOAK_MARKER}${JSON.stringify(fixture())}`;
  assert.throws(() => parseLiveScoringSoakOutput("no marker"), /exactly one/u);
  assert.throws(
    () => parseLiveScoringSoakOutput(`${marker}\n${marker}`),
    /exactly one/u
  );
  assert.throws(
    () => parseLiveScoringSoakOutput(marker, {
      commitSha: "b".repeat(40), dirty: false
    }),
    /does not match/u
  );
});

test("rejects unsafe fields and inconsistent measurements", () => {
  const unsafe = fixture();
  unsafe.database.databaseUrl = "postgresql://private";
  assert.throws(
    () => parseLiveScoringSoakOutput(marker(unsafe)),
    /database metrics fields/u
  );

  const latency = fixture();
  latency.commandLatencyMs.p95 = 0.1;
  assert.throws(
    () => parseLiveScoringSoakOutput(marker(latency)),
    /percentiles are inconsistent/u
  );

  const counts = fixture();
  counts.counts.commands += 1;
  assert.throws(
    () => parseLiveScoringSoakOutput(marker(counts)),
    /command counts are inconsistent/u
  );
});

test("parses a structurally consistent failed correctness marker", () => {
  const evidence = fixture();
  evidence.counts.accepted -= 1;
  evidence.counts.failed = 1;
  evidence.checks.checkpointCoherence = false;
  evidence.checks.passed = false;

  assert.equal(
    parseLiveScoringSoakOutput(marker(evidence)).checks.passed,
    false
  );
});

test("rejects undersized or empty proxy workloads", () => {
  const undersized = fixture();
  undersized.config.concurrentMatches = 7;
  assert.throws(
    () => parseLiveScoringSoakOutput(marker(undersized)),
    /at least eight matches/u
  );

  const empty = fixture();
  empty.counts = {
    commands: 0,
    accepted: 0,
    replayed: 0,
    failed: 0,
    projections: 0
  };
  assert.throws(
    () => parseLiveScoringSoakOutput(marker(empty)),
    /complete projected workload/u
  );

  const missingProjection = fixture();
  missingProjection.counts.projections =
    missingProjection.counts.accepted - 1;
  assert.throws(
    () => parseLiveScoringSoakOutput(marker(missingProjection)),
    /complete projected workload/u
  );
});

function marker(value) {
  return `${LIVE_SCORING_SOAK_MARKER}${JSON.stringify(value)}`;
}

function fixture() {
  return {
    schemaVersion: 1,
    evidenceBoundary: "isolated_local_proxy_not_pi_evidence",
    candidate: { gitSha: sha, dirty: false },
    runtime: {
      node: "22.18.0",
      platform: "darwin",
      arch: "arm64",
      durationSeconds: 12.5
    },
    config: {
      tournaments: 1,
      scheduledMatchesPerTournament: 63,
      concurrentMatches: 8,
      eventsPerMatch: 24,
      longMatchEvents: 192,
      inLockDelayMs: 0
    },
    counts: {
      commands: 193,
      accepted: 192,
      replayed: 1,
      failed: 0,
      projections: 192
    },
    commandLatencyMs: { p50: 1.1, p95: 2.2, p99: 3.3, max: 4.4 },
    postCommitVisibleMs: { p50: 0.5, p95: 1, p99: 1.5, max: 2 },
    resources: {
      cpuUserMicros: 100,
      cpuSystemMicros: 50,
      rssStartBytes: 1000,
      rssPeakBytes: 1500,
      rssEndBytes: 1200
    },
    database: {
      rowsBefore: 100,
      rowsAfter: 500,
      logicalRowGrowth: 400,
      relationBytesBefore: 8192,
      relationBytesAfter: 32768
    },
    checks: {
      exactVersionReads: true,
      deterministicReplay: true,
      rollbackAtomicity: true,
      leaseRecovery: true,
      checkpointCoherence: true,
      passed: true
    }
  };
}
