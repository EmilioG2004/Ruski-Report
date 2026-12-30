/** Runs the opt-in isolated live-scoring soak and emits bounded evidence. */

import { spawnSync } from "node:child_process";

import { readCandidateIdentity } from "./candidate-identity.mjs";
import { loadQualificationConfiguration } from "./configuration.mjs";
import { requireDisposableLoopbackDatabase } from "./database-guard.mjs";
import { createQualificationSummary } from "./evidence.mjs";
import {
  LIVE_SCORING_SOAK_EVIDENCE_BOUNDARY,
  parseLiveScoringSoakOutput
} from "./live-scoring-soak-evidence.mjs";

const REQUIRED_GATE_IDS = Object.freeze([
  "candidate-worktree",
  "local-live-scoring-soak-proxy",
  "pi-class-ssd-live-scoring-soak",
  "physical-iphone-live-scoring"
]);
const LOCAL_PROXY_SLO = Object.freeze({
  commandP95Ms: 250,
  commandP99Ms: 500,
  postCommitVisibleP95Ms: 2000
});

export function runLiveScoringLocalQualification(
  environment = process.env,
  execute = executeSoak,
  dependencies = {}
) {
  if (environment.LIVE_SCORING_SOAK !== "1") {
    throw new Error(
      "Set LIVE_SCORING_SOAK=1 to opt in to the isolated local soak."
    );
  }
  requireDisposableLoopbackDatabase(environment);

  const configuration = (
    dependencies.loadConfiguration ?? loadQualificationConfiguration
  )(environment);
  const candidate = (
    dependencies.readCandidate ?? readCandidateIdentity
  )(configuration.repositoryRoot);
  const result = execute("npm", [
    "test",
    "--",
    "--runTestsByPath",
    "src/tournament-engine/qualification/live-scoring-soak.integration.spec.ts"
  ], {
    cwd: `${configuration.repositoryRoot}/backend`,
    environment: { ...environment, LIVE_SCORING_SOAK: "1" }
  });

  const commandCompleted = result?.error === undefined && result?.status === 0;
  let localProxy = null;
  let parseFailed = false;
  try {
    localProxy = parseLiveScoringSoakOutput(
      `${String(result?.stdout ?? "")}\n${String(result?.stderr ?? "")}`,
      candidate
    );
  } catch {
    parseFailed = true;
  }

  // Intentional rejection probes are outside the measured outcome counters;
  // any measured failure therefore disqualifies the proxy evidence.
  const correctnessPassed = localProxy?.checks.passed === true &&
    localProxy.counts.failed === 0;
  const performancePassed = localProxy !== null &&
    localProxy.commandLatencyMs.p95 <= LOCAL_PROXY_SLO.commandP95Ms &&
    localProxy.commandLatencyMs.p99 <= LOCAL_PROXY_SLO.commandP99Ms &&
    localProxy.postCommitVisibleMs.p95 <=
      LOCAL_PROXY_SLO.postCommitVisibleP95Ms;
  const soakPassed = commandCompleted && !parseFailed && correctnessPassed &&
    performancePassed;
  const soakEvidenceCode = soakPassed
    ? "isolated_proxy_completed"
    : !commandCompleted && localProxy === null
      ? "soak_command_failed"
      : parseFailed
        ? "soak_evidence_invalid"
        : !correctnessPassed
          ? "soak_checks_failed"
          : !performancePassed
            ? "soak_slo_failed"
          : "soak_command_failed";

  const summary = createQualificationSummary("live-scoring-local", [
    {
      id: "candidate-worktree",
      status: candidate.dirty ? "failed" : "passed",
      evidenceCode: candidate.dirty ? "worktree_dirty" : "worktree_clean"
    },
    {
      id: "local-live-scoring-soak-proxy",
      status: soakPassed ? "passed" : "failed",
      evidenceCode: soakEvidenceCode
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
  ], {
    candidate,
    requiredGateIds: REQUIRED_GATE_IDS
  });

  return {
    ...summary,
    liveScoring: {
      localProxy: localProxy ?? {
        schemaVersion: 1,
        evidenceBoundary: LIVE_SCORING_SOAK_EVIDENCE_BOUNDARY,
        available: false
      }
    }
  };
}

export function executeSoak(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd,
    env: options.environment ?? process.env,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  });
}
