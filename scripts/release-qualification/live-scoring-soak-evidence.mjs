/** Parses and normalizes the single privacy-safe marker emitted by the soak. */

export const LIVE_SCORING_SOAK_MARKER = "LIVE_SCORING_SOAK_RESULT ";
export const LIVE_SCORING_SOAK_EVIDENCE_BOUNDARY =
  "isolated_local_proxy_not_pi_evidence";

const TOP_LEVEL_KEYS = [
  "schemaVersion",
  "evidenceBoundary",
  "candidate",
  "runtime",
  "config",
  "counts",
  "commandLatencyMs",
  "postCommitVisibleMs",
  "resources",
  "database",
  "checks"
];
const REQUIRED_CHECK_KEYS = [
  "exactVersionReads",
  "deterministicReplay",
  "rollbackAtomicity",
  "leaseRecovery",
  "checkpointCoherence",
  "passed"
];

export function parseLiveScoringSoakOutput(output, expectedCandidate) {
  if (typeof output !== "string") {
    throw new Error("Live-scoring soak output must be text.");
  }
  const markerLines = output.split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.startsWith(LIVE_SCORING_SOAK_MARKER));
  if (markerLines.length !== 1) {
    throw new Error("Live-scoring soak must emit exactly one evidence marker.");
  }

  let value;
  try {
    value = JSON.parse(markerLines[0].slice(LIVE_SCORING_SOAK_MARKER.length));
  } catch {
    throw new Error("Live-scoring soak evidence marker is not valid JSON.");
  }
  assertRecordWithExactKeys(value, TOP_LEVEL_KEYS, "evidence");
  if (value.schemaVersion !== 1) {
    throw new Error("Live-scoring soak evidence schema is unsupported.");
  }
  if (value.evidenceBoundary !== LIVE_SCORING_SOAK_EVIDENCE_BOUNDARY) {
    throw new Error("Live-scoring soak evidence boundary is invalid.");
  }

  const candidate = normalizeCandidate(value.candidate, expectedCandidate);
  const runtime = normalizeRuntime(value.runtime);
  const config = normalizeConfig(value.config);
  const counts = normalizeCounts(value.counts);
  const commandLatencyMs = normalizePercentiles(
    value.commandLatencyMs,
    "command latency"
  );
  const postCommitVisibleMs = normalizePercentiles(
    value.postCommitVisibleMs,
    "post-commit visibility"
  );
  const resources = normalizeResources(value.resources);
  const database = normalizeDatabase(value.database);
  const checks = normalizeChecks(value.checks);

  if (counts.accepted + counts.replayed + counts.failed !== counts.commands) {
    throw new Error("Live-scoring soak command counts are inconsistent.");
  }
  if (config.concurrentMatches < 8) {
    throw new Error("Live-scoring soak must exercise at least eight matches concurrently.");
  }
  if (counts.accepted === 0 || counts.projections < counts.accepted) {
    throw new Error("Live-scoring soak did not record a complete projected workload.");
  }

  return {
    schemaVersion: 1,
    evidenceBoundary: LIVE_SCORING_SOAK_EVIDENCE_BOUNDARY,
    candidate,
    runtime,
    config,
    counts,
    commandLatencyMs,
    postCommitVisibleMs,
    resources,
    database,
    checks
  };
}

function normalizeCandidate(value, expectedCandidate) {
  assertRecordWithExactKeys(value, ["gitSha", "dirty"], "candidate");
  if (!isCommitSha(value.gitSha) || typeof value.dirty !== "boolean") {
    throw new Error("Live-scoring soak candidate is invalid.");
  }
  if (expectedCandidate !== undefined && (
    value.gitSha !== expectedCandidate.commitSha ||
    value.dirty !== expectedCandidate.dirty
  )) {
    throw new Error("Live-scoring soak candidate does not match this worktree.");
  }
  return { gitSha: value.gitSha, dirty: value.dirty };
}

function normalizeRuntime(value) {
  assertRecordWithExactKeys(
    value,
    ["node", "platform", "arch", "durationSeconds"],
    "runtime"
  );
  for (const key of ["node", "platform", "arch"]) {
    if (
      typeof value[key] !== "string" ||
      !/^[A-Za-z0-9._+-]{1,64}$/u.test(value[key])
    ) {
      throw new Error(`Live-scoring soak runtime ${key} is invalid.`);
    }
  }
  return {
    node: value.node,
    platform: value.platform,
    arch: value.arch,
    durationSeconds: finiteNonnegative(value.durationSeconds, "runtime duration")
  };
}

function normalizeConfig(value) {
  const keys = [
    "tournaments",
    "scheduledMatchesPerTournament",
    "concurrentMatches",
    "eventsPerMatch",
    "longMatchEvents",
    "inLockDelayMs"
  ];
  assertRecordWithExactKeys(value, keys, "configuration");
  return Object.fromEntries(keys.map((key) => [
    key,
    key === "inLockDelayMs"
      ? nonnegativeInteger(value[key], `configuration ${key}`)
      : positiveInteger(value[key], `configuration ${key}`)
  ]));
}

function normalizeCounts(value) {
  const keys = ["commands", "accepted", "replayed", "failed", "projections"];
  assertRecordWithExactKeys(value, keys, "counts");
  return Object.fromEntries(keys.map((key) => [
    key,
    nonnegativeInteger(value[key], `count ${key}`)
  ]));
}

function normalizePercentiles(value, label) {
  const keys = ["p50", "p95", "p99", "max"];
  assertRecordWithExactKeys(value, keys, label);
  const result = Object.fromEntries(keys.map((key) => [
    key,
    finiteNonnegative(value[key], `${label} ${key}`)
  ]));
  if (!(result.p50 <= result.p95 && result.p95 <= result.p99 &&
        result.p99 <= result.max)) {
    throw new Error(`Live-scoring soak ${label} percentiles are inconsistent.`);
  }
  return result;
}

function normalizeResources(value) {
  const keys = [
    "cpuUserMicros",
    "cpuSystemMicros",
    "rssStartBytes",
    "rssPeakBytes",
    "rssEndBytes"
  ];
  assertRecordWithExactKeys(value, keys, "resources");
  const result = Object.fromEntries(keys.map((key) => [
    key,
    nonnegativeInteger(value[key], `resource ${key}`)
  ]));
  if (result.rssPeakBytes < result.rssStartBytes ||
      result.rssPeakBytes < result.rssEndBytes) {
    throw new Error("Live-scoring soak peak RSS is inconsistent.");
  }
  return result;
}

function normalizeDatabase(value) {
  const integerKeys = [
    "rowsBefore",
    "rowsAfter",
    "relationBytesBefore",
    "relationBytesAfter"
  ];
  assertRecordWithExactKeys(
    value,
    [...integerKeys.slice(0, 2), "logicalRowGrowth", ...integerKeys.slice(2)],
    "database metrics"
  );
  return {
    rowsBefore: nonnegativeInteger(value.rowsBefore, "database rowsBefore"),
    rowsAfter: nonnegativeInteger(value.rowsAfter, "database rowsAfter"),
    logicalRowGrowth: finiteNonnegative(
      value.logicalRowGrowth,
      "database logicalRowGrowth"
    ),
    relationBytesBefore: nonnegativeInteger(
      value.relationBytesBefore,
      "database relationBytesBefore"
    ),
    relationBytesAfter: nonnegativeInteger(
      value.relationBytesAfter,
      "database relationBytesAfter"
    )
  };
}

function normalizeChecks(value) {
  assertRecord(value, "checks");
  for (const key of REQUIRED_CHECK_KEYS) {
    if (!(key in value)) {
      throw new Error(`Live-scoring soak check '${key}' is missing.`);
    }
  }
  const normalized = {};
  for (const key of Object.keys(value).sort()) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(key) ||
        typeof value[key] !== "boolean") {
      throw new Error("Live-scoring soak checks must be safe boolean fields.");
    }
    normalized[key] = value[key];
  }
  const aggregate = Object.entries(normalized)
    .filter(([key]) => key !== "passed")
    .every(([, passed]) => passed);
  if (normalized.passed !== aggregate) {
    throw new Error("Live-scoring soak aggregate check is inconsistent.");
  }
  return normalized;
}

function assertRecordWithExactKeys(value, keys, label) {
  assertRecord(value, label);
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length ||
      actual.some((key, index) => key !== expected[index])) {
    throw new Error(`Live-scoring soak ${label} fields are invalid.`);
  }
}

function assertRecord(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Live-scoring soak ${label} must be an object.`);
  }
}

function positiveInteger(value, label) {
  const result = nonnegativeInteger(value, label);
  if (result === 0) throw new Error(`Live-scoring soak ${label} must be positive.`);
  return result;
}

function nonnegativeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Live-scoring soak ${label} must be a nonnegative integer.`);
  }
  return value;
}

function finiteNonnegative(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`Live-scoring soak ${label} must be a finite nonnegative number.`);
  }
  return value;
}

function isCommitSha(value) {
  return typeof value === "string" && /^[a-f0-9]{40,64}$/u.test(value);
}
