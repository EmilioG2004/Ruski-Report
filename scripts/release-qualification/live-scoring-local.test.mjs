import assert from "node:assert/strict";
import test from "node:test";

import { runLiveScoringLocalQualification } from "./live-scoring-local.mjs";
import { LIVE_SCORING_SOAK_MARKER } from "./live-scoring-soak-evidence.mjs";

const sha = "a".repeat(40);
const environment = {
  LIVE_SCORING_SOAK: "1",
  TEST_DATABASE_URL: "postgresql://localhost/ruski_live_soak"
};

test("records local proxy evidence while leaving hardware gates blocked", () => {
  let invocation;
  const summary = runLiveScoringLocalQualification(environment, (
    command,
    args,
    options
  ) => {
    invocation = { command, args, options };
    return { status: 0, stdout: marker(false), stderr: "" };
  }, dependencies(false));

  assert.equal(invocation.command, "npm");
  assert.deepEqual(invocation.args, [
    "test",
    "--",
    "--runTestsByPath",
    "src/tournament-engine/qualification/live-scoring-soak.integration.spec.ts"
  ]);
  assert.equal(invocation.options.cwd, "/repo/backend");
  assert.equal(invocation.options.environment.LIVE_SCORING_SOAK, "1");
  assert.deepEqual(summary.counts, { passed: 2, failed: 0, blocked: 2 });
  assert.equal(summary.releaseReady, false);
  assert.deepEqual(summary.gates.slice(1), [
    {
      id: "local-live-scoring-soak-proxy",
      status: "passed",
      evidenceCode: "isolated_proxy_completed"
    },
    {
      id: "pi-class-ssd-live-scoring-soak",
      status: "blocked",
      evidenceCode: "pi_class_ssd_evidence_required"
    },
    {
      id: "physical-iphone-live-scoring",
      status: "blocked",
      evidenceCode: "physical_iphone_evidence_required"
    }
  ]);
  assert.equal(
    summary.liveScoring.localProxy.evidenceBoundary,
    "isolated_local_proxy_not_pi_evidence"
  );
});

test("never marks a dirty candidate ready", () => {
  const summary = runLiveScoringLocalQualification(
    environment,
    () => ({ status: 0, stdout: marker(true), stderr: "" }),
    dependencies(true)
  );

  assert.equal(summary.gates[0].status, "failed");
  assert.equal(summary.releaseReady, false);
});

test("fails the local proxy gate when documented latency SLOs are missed", () => {
  const evidence = markerValue(false);
  evidence.commandLatencyMs.p95 = 251;
  evidence.commandLatencyMs.p99 = 251;
  evidence.commandLatencyMs.max = 252;
  const summary = runLiveScoringLocalQualification(
    environment,
    () => ({
      status: 0,
      stdout: `${LIVE_SCORING_SOAK_MARKER}${JSON.stringify(evidence)}`,
      stderr: ""
    }),
    dependencies(false)
  );

  assert.equal(summary.gates[1].status, "failed");
  assert.equal(summary.gates[1].evidenceCode, "soak_slo_failed");
});

test("fails the local proxy gate on any unexpected command failure", () => {
  const evidence = markerValue(false);
  evidence.counts.accepted -= 1;
  evidence.counts.failed = 1;
  const summary = runLiveScoringLocalQualification(
    environment,
    () => ({
      status: 0,
      stdout: `${LIVE_SCORING_SOAK_MARKER}${JSON.stringify(evidence)}`,
      stderr: ""
    }),
    dependencies(false)
  );

  assert.equal(summary.gates[1].status, "failed");
  assert.equal(summary.gates[1].evidenceCode, "soak_checks_failed");
});

test("fails closed on a missing marker without retaining subprocess output", () => {
  const summary = runLiveScoringLocalQualification(
    environment,
    () => ({
      status: 1,
      stdout: "private test details",
      stderr: "postgresql://private.example/production"
    }),
    dependencies(false)
  );

  assert.equal(summary.gates[1].status, "failed");
  assert.equal(summary.gates[1].evidenceCode, "soak_command_failed");
  assert.equal(summary.liveScoring.localProxy.available, false);
  assert.doesNotMatch(
    JSON.stringify(summary),
    /private test details|private\.example/u
  );
});

test("requires explicit opt-in and a query-free disposable loopback database", () => {
  assert.throws(
    () => runLiveScoringLocalQualification({
      TEST_DATABASE_URL: environment.TEST_DATABASE_URL
    }),
    /LIVE_SCORING_SOAK=1/u
  );
  assert.throws(
    () => runLiveScoringLocalQualification({
      ...environment,
      TEST_DATABASE_URL:
        "postgresql://localhost/ruski_live_soak?service=production"
    }),
    /query overrides/u
  );
});

function dependencies(dirty) {
  return {
    loadConfiguration: () => ({ repositoryRoot: "/repo" }),
    readCandidate: () => ({
      commitSha: sha,
      dirty,
      toolVersions: { git: "2.50.1", node: "22.18.0" }
    })
  };
}

function marker(dirty) {
  return `${LIVE_SCORING_SOAK_MARKER}${JSON.stringify(markerValue(dirty))}`;
}

function markerValue(dirty) {
  return {
    schemaVersion: 1,
    evidenceBoundary: "isolated_local_proxy_not_pi_evidence",
    candidate: { gitSha: sha, dirty },
    runtime: {
      node: "22.18.0",
      platform: "darwin",
      arch: "arm64",
      durationSeconds: 10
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
    commandLatencyMs: { p50: 1, p95: 2, p99: 3, max: 4 },
    postCommitVisibleMs: { p50: 1, p95: 2, p99: 3, max: 4 },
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
