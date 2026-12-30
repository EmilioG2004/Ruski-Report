import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";

import { loadDatabaseConfig } from "../../config/database.config";
import { MigrationRunner, PostgresDatabase } from "../../database";
import { AppExceptionFilter } from "../../errors";
import { APP_LOGGER, LogContext } from "../../logging";
import {
  LIVE_SCORING_COMMAND_REPOSITORY
} from "../../live-scoring/commands/live-scoring-command.service";
import type {
  LiveScoringAction,
  LiveScoringReceipt,
  LiveScoringSessionView
} from "../../live-scoring/live-scoring-wire";
import { LiveScoringModule } from "../../live-scoring/live-scoring.module";
import {
  PostgresLiveScoringMaterializer
} from "../../live-scoring/materialization/postgres-live-scoring.materializer";
import {
  loadScorekeeperSecurityConfig
} from "../../live-scoring/security/scorekeeper-security.config";
import {
  ScorekeeperSecurityTokens
} from "../../live-scoring/security/scorekeeper-security.tokens";
import {
  PostgresPublicProjectionReadRepository
} from "../../public-api/v2/postgres-public-projection-read.repository";
import type { TransactionContext } from "../../repositories/transaction";
import {
  copyTournamentConfiguration,
  OFFICIAL_STANDINGS_RULES,
  POD_AND_SINGLE_ELIMINATION_FORMAT,
  TOURNAMENT_FORMAT_VERSION
} from "../configuration";
import { parseStableUuid, StableUuidKind, TournamentId } from "../domain";
import type {
  LiveScoringMaterializationInput,
  LiveScoringMaterializationPort,
  LiveScoringMaterializationResult
} from "../persistence/live-scoring-contracts";
import { PostgresLiveScoringRepository } from "../persistence/postgres-live-scoring.repository";
import { PostgresProjectionRepository } from "../persistence/postgres-projection.repository";
import { PostgresTournamentSetupRepository } from "../persistence/postgres-tournament-setup.repository";
import type { EngineAuditCommand } from "../persistence/contracts";
import { PostgresLiveProjectionWriter } from "../public-projection/postgres-live-projection.writer";
import type { ScheduledPodMatch } from "../scheduling";
import { createTournamentSetupPreview } from "../setup";

const soakEnabled = process.env.LIVE_SCORING_SOAK === "1";
const soakDescribe = soakEnabled ? describe : describe.skip;
const requiredDatabaseName = "ruski_live_soak_test";
const marker = "LIVE_SCORING_SOAK_RESULT";

interface SoakConfig {
  readonly tournaments: number;
  readonly scheduledMatchesPerTournament: number;
  readonly concurrentMatches: number;
  readonly eventsPerMatch: number;
  readonly longMatchEvents: number;
  readonly inLockDelayMs: number;
}

interface Counters {
  commands: number;
  accepted: number;
  replayed: number;
  failed: number;
  projections: number;
}

interface Checks {
  exactVersionReads: boolean;
  deterministicReplay: boolean;
  rollbackAtomicity: boolean;
  leaseRecovery: boolean;
  checkpointCoherence: boolean;
  passed: boolean;
}

interface DatabaseSample {
  readonly rows: number;
  readonly relationBytes: number;
  readonly projections: number;
}

interface LatencySummary {
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
}

interface SoakReport {
  readonly schemaVersion: 1;
  readonly evidenceBoundary: "isolated_local_proxy_not_pi_evidence";
  readonly candidate: { readonly gitSha: string; readonly dirty: boolean };
  readonly runtime: {
    readonly node: string;
    readonly platform: string;
    readonly arch: string;
    readonly durationSeconds: number;
  };
  readonly config: SoakConfig;
  readonly counts: Counters;
  readonly commandLatencyMs: LatencySummary;
  readonly postCommitVisibleMs: LatencySummary;
  readonly resources: {
    readonly cpuUserMicros: number;
    readonly cpuSystemMicros: number;
    readonly rssStartBytes: number;
    readonly rssPeakBytes: number;
    readonly rssEndBytes: number;
  };
  readonly database: {
    readonly rowsBefore: number;
    readonly rowsAfter: number;
    readonly logicalRowGrowth: number;
    readonly relationBytesBefore: number;
    readonly relationBytesAfter: number;
  };
  readonly checks: Checks;
}

interface SoakFixture {
  readonly input: ReturnType<typeof createFixtureInput>["input"];
  readonly tournamentId: TournamentId;
  readonly previewDigest: string;
  readonly matches: readonly ScheduledPodMatch[];
  readonly teams: ReturnType<typeof createFixtureInput>["teams"];
}

interface ClaimedMatch {
  readonly match: ScheduledPodMatch;
  readonly sessionId: string;
  readonly headers: Readonly<Record<string, string>>;
  fencingToken: string;
  version: number;
}

interface RequestMetrics {
  readonly counters: Counters;
  readonly commandLatencies: number[];
  readonly visibleLatencies: number[];
  unexpectedFailures: number;
  exactReads: boolean;
  rssPeakBytes: number;
}

interface HttpResult<T> {
  readonly status: number;
  readonly body: T;
  readonly durationMs: number;
}

class FailOnceAfterMaterialization implements LiveScoringMaterializationPort {
  private readonly commandIds = new Set<string>();

  constructor(private readonly delegate: LiveScoringMaterializationPort) {}

  failOnce(commandId: string): void {
    this.commandIds.add(commandId);
  }

  async materializeInTransaction(
    input: LiveScoringMaterializationInput,
    transaction: TransactionContext
  ): Promise<LiveScoringMaterializationResult> {
    const result = await this.delegate.materializeInTransaction(input, transaction);
    if (this.commandIds.delete(input.command.commandId)) {
      throw new Error("Injected local soak transaction rollback.");
    }
    return result;
  }
}

soakDescribe("native live scoring isolated local soak", () => {
  jest.setTimeout(900_000);

  const config: SoakConfig = {
    tournaments: 1,
    scheduledMatchesPerTournament: 12,
    concurrentMatches: 8,
    eventsPerMatch: readPositiveInteger("LIVE_SCORING_SOAK_EVENTS_PER_MATCH", 24),
    longMatchEvents: readPositiveInteger("LIVE_SCORING_SOAK_LONG_MATCH_EVENTS", 192),
    inLockDelayMs: 0
  };
  let adminDatabase: PostgresDatabase;
  let database: PostgresDatabase;
  let schema: string;
  let schemaCreated = false;
  let app: INestApplication;
  let api: string;
  let headersByMatch: ReadonlyMap<string, Readonly<Record<string, string>>>;
  let fixture: SoakFixture;
  let repository: PostgresLiveScoringRepository;
  let failureMaterializer: FailOnceAfterMaterialization;
  let reader: PostgresPublicProjectionReadRepository;
  let lastUnhandledError: string | undefined;

  beforeAll(async () => {
    const databaseUrl = process.env.TEST_DATABASE_URL;
    if (databaseUrl === undefined) {
      throw new Error("LIVE_SCORING_SOAK requires a disposable TEST_DATABASE_URL.");
    }
    guardDisposableDatabase(databaseUrl);
    if (config.longMatchEvents <= config.eventsPerMatch) {
      throw new Error("The long-game event count must exceed the ordinary match count.");
    }

    adminDatabase = new PostgresDatabase(loadDatabaseConfig({
      DATABASE_URL: databaseUrl
    }));
    schema = `live_soak_${randomUUID().replaceAll("-", "")}`;
    await adminDatabase.query(`CREATE SCHEMA ${ident(schema)}`);
    schemaCreated = true;

    const scopedUrl = new URL(databaseUrl);
    scopedUrl.searchParams.set("options", `-c search_path=${schema}`);
    const databaseConfig = loadDatabaseConfig({
      DATABASE_URL: scopedUrl.toString(),
      DATABASE_POOL_MAX: "24",
      DATABASE_MIGRATIONS_DIR: `${process.cwd()}/migrations`
    });
    database = new PostgresDatabase(databaseConfig);
    await new MigrationRunner(database, databaseConfig).migrate();
    const currentSchema = await database.query<{ current_schema: string }>(
      "SELECT current_schema()"
    );
    if (currentSchema.rows[0]?.current_schema !== schema) {
      throw new Error("The local soak did not enter its isolated PostgreSQL schema.");
    }

    fixture = createSoakFixture();
    const setup = new PostgresTournamentSetupRepository(database);
    const projections = new PostgresProjectionRepository(database);
    await setup.createDraft(fixture.input);
    await setup.publishSetup({
      tournamentId: fixture.tournamentId,
      expectedRowVersion: 1,
      expectedPreviewDigest: fixture.previewDigest,
      visibility: "public",
      publishedAt: new Date().toISOString(),
      audit: audit(200, "tournament_setup_published")
    });
    await projections.buildAndActivateCanonical({
      tournamentId: fixture.tournamentId,
      expectedTournamentRowVersion: 2,
      createdAt: new Date().toISOString(),
      activatedAt: new Date().toISOString(),
      audit: audit(201, "canonical_projection_activated")
    });

    const identities = await assignFixtureScorekeepers(
      database,
      fixture.tournamentId,
      fixture.matches.slice(0, config.concurrentMatches)
    );
    headersByMatch = new Map(identities.map((identity) => [
      identity.matchId,
      {
        Authorization: `Bearer ${identity.bearerToken}`,
        "Content-Type": "application/json"
      }
    ]));
    const writer = new PostgresLiveProjectionWriter(database, projections);
    failureMaterializer = new FailOnceAfterMaterialization(
      new PostgresLiveScoringMaterializer(database, writer)
    );
    repository = new PostgresLiveScoringRepository(database, failureMaterializer);
    reader = new PostgresPublicProjectionReadRepository(database);

    const moduleRef = await Test.createTestingModule({
      imports: [LiveScoringModule.register({ enabled: true })]
    })
      .overrideProvider(PostgresDatabase)
      .useValue({
        query: database.query.bind(database),
        connect: database.connect.bind(database)
      })
      .overrideProvider(LIVE_SCORING_COMMAND_REPOSITORY)
      .useValue(repository)
      .overrideProvider(APP_LOGGER)
      .useValue({
        debug: jest.fn(),
        info: jest.fn(),
        warning: jest.fn(),
        error: jest.fn()
      })
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix("api");
    app.useGlobalFilters(new AppExceptionFilter({
      debug: jest.fn(),
      info: jest.fn(),
      warning: jest.fn(),
      error: (_message: string, context?: LogContext) => {
        lastUnhandledError = context?.error?.message;
      }
    }));
    await app.listen(0, "127.0.0.1");
    api = `${await app.getUrl()}/api/scoring/v1`;
  });

  afterAll(async () => {
    await app?.close();
    await database?.onApplicationShutdown();
    if (adminDatabase !== undefined && schemaCreated) {
      await adminDatabase.query(`DROP SCHEMA ${ident(schema)} CASCADE`);
    }
    await adminDatabase?.onApplicationShutdown();
  });

  it("runs eight production-wired scorecards with recovery and exact public reads", async () => {
    const candidate = readCandidate();
    const rowsBefore = await sampleDatabase(database);
    const startedAt = performance.now();
    const startedCpu = process.cpuUsage();
    const rssStartBytes = process.memoryUsage().rss;
    const counters: Counters = {
      commands: 0,
      accepted: 0,
      replayed: 0,
      failed: 0,
      projections: 0
    };
    const metrics: RequestMetrics = {
      counters,
      commandLatencies: [],
      visibleLatencies: [],
      unexpectedFailures: 0,
      exactReads: true,
      rssPeakBytes: rssStartBytes
    };
    let deterministicReplay = false;
    let rollbackAtomicity = false;
    let leaseRecovery = false;
    let checkpointCoherence = false;
    let viewerFailed = false;
    let stopViewer = false;
    let emitted = false;
    let rowsAfter = rowsBefore;

    const emit = (passed: boolean): void => {
      if (emitted) return;
      emitted = true;
      const cpu = process.cpuUsage(startedCpu);
      const rssEndBytes = process.memoryUsage().rss;
      metrics.rssPeakBytes = Math.max(metrics.rssPeakBytes, rssEndBytes);
      const checks: Checks = {
        exactVersionReads: metrics.exactReads && !viewerFailed,
        deterministicReplay,
        rollbackAtomicity,
        leaseRecovery,
        checkpointCoherence,
        passed: false
      };
      checks.passed = passed && Object.entries(checks)
        .filter(([key]) => key !== "passed")
        .every(([, value]) => value);
      counters.projections = Math.max(0, rowsAfter.projections - rowsBefore.projections);
      const report: SoakReport = {
        schemaVersion: 1,
        evidenceBoundary: "isolated_local_proxy_not_pi_evidence",
        candidate,
        runtime: {
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          durationSeconds: round((performance.now() - startedAt) / 1_000)
        },
        config,
        counts: counters,
        commandLatencyMs: summarize(metrics.commandLatencies),
        postCommitVisibleMs: summarize(metrics.visibleLatencies),
        resources: {
          cpuUserMicros: cpu.user,
          cpuSystemMicros: cpu.system,
          rssStartBytes,
          rssPeakBytes: metrics.rssPeakBytes,
          rssEndBytes
        },
        database: {
          rowsBefore: rowsBefore.rows,
          rowsAfter: rowsAfter.rows,
          logicalRowGrowth: Math.max(0, rowsAfter.rows - rowsBefore.rows),
          relationBytesBefore: rowsBefore.relationBytes,
          relationBytesAfter: rowsAfter.relationBytes
        },
        checks
      };
      process.stdout.write(`\n${marker} ${JSON.stringify(report)}\n`);
    };

    try {
      const matches = fixture.matches.slice(0, config.concurrentMatches);
      if (fixture.matches.length !== config.scheduledMatchesPerTournament ||
          matches.length !== config.concurrentMatches) {
        throw new Error("The soak fixture does not contain the required match fan-out.");
      }
      const claimed = await Promise.all(matches.map((match) => claim(match)));

      const rollback = claimed[2];
      const duplicate = claimed[1];
      if (rollback === undefined || duplicate === undefined) {
        throw new Error("The rollback and duplicate probes require eight matches.");
      }
      rollbackAtomicity = await verifyRollbackProbe(rollback, metrics);
      const duplicateId = randomUUID();
      const [duplicateAccepted, duplicateReplay] = await Promise.all([
        submit(
          { ...duplicate, version: 0 },
          { kind: "start" },
          metrics,
          "accepted",
          duplicateId
        ),
        submit(
          { ...duplicate, version: 0 },
          { kind: "start" },
          metrics,
          "replayed",
          duplicateId
        )
      ]);
      duplicate.version = duplicateReplay.acceptedVersion;
      deterministicReplay = sameReceipt(duplicateAccepted, duplicateReplay);

      const viewer = runConcurrentPublicViewer(matches, () => stopViewer)
        .catch(() => { viewerFailed = true; });
      await Promise.all(claimed.map((entry, index) => runMatch(
        entry,
        index === config.concurrentMatches - 1
          ? config.longMatchEvents
          : config.eventsPerMatch,
        index === config.concurrentMatches - 1,
        metrics,
        index === 0 ? (value) => { leaseRecovery = value; } : undefined
      )));
      stopViewer = true;
      await viewer;

      const finalized = claimed[0];
      if (finalized === undefined) throw new Error("The replay probe match is missing.");
      const finalCommand = await readFinalCommand(finalized.sessionId);
      const finalReplay = await submit(
        { ...finalized, version: finalCommand.expectedVersion },
        { kind: "finalize" },
        metrics,
        "replayed",
        finalCommand.commandId
      );
      deterministicReplay = deterministicReplay &&
        finalReplay.acceptedVersion === finalCommand.acceptedVersion &&
        finalReplay.projectionVersion === finalCommand.projectionVersion;

      checkpointCoherence = await verifyCheckpointCoherence(claimed);
      rowsAfter = await sampleDatabase(database);
      metrics.rssPeakBytes = Math.max(metrics.rssPeakBytes, process.memoryUsage().rss);
      if (metrics.counters.commands !== metrics.counters.accepted +
          metrics.counters.replayed + metrics.counters.failed) {
        throw new Error("The command outcome counters are not exhaustive.");
      }
      if (metrics.unexpectedFailures !== 0) {
        throw new Error("The soak observed an unexpected command or public-read failure.");
      }
      emit(true);
      if (!metrics.exactReads || viewerFailed || !deterministicReplay ||
          !rollbackAtomicity || !leaseRecovery || !checkpointCoherence) {
        throw new Error("One or more local soak correctness checks failed.");
      }
    } catch (error) {
      stopViewer = true;
      try {
        rowsAfter = await sampleDatabase(database);
      } catch {
        rowsAfter = rowsBefore;
      }
      emit(false);
      throw error;
    }

    async function claim(match: ScheduledPodMatch): Promise<ClaimedMatch> {
      const matchHeaders = headersByMatch.get(match.id);
      if (matchHeaders === undefined) {
        throw new Error("The local soak match is missing its scorekeeper identity.");
      }
      const response = await http<LiveScoringSessionView>(
        `${api}/matches/${match.id}/claim`,
        { method: "POST", headers: matchHeaders }
      );
      if (response.status !== 200 || response.body.lease.kind !== "owned") {
        throw new Error("A local soak scorecard could not be claimed.");
      }
      return {
        match,
        sessionId: response.body.state.sessionId,
        headers: matchHeaders,
        fencingToken: response.body.lease.fencingToken,
        version: response.body.state.version
      };
    }

    async function submit(
      session: ClaimedMatch,
      action: LiveScoringAction,
      requestMetrics: RequestMetrics,
      expected: "accepted" | "replayed" | "failed",
      commandId: string = randomUUID(),
      expectedVersion = session.version,
      fencingToken = session.fencingToken
    ): Promise<LiveScoringReceipt> {
      const measured = expected !== "failed";
      if (measured) requestMetrics.counters.commands += 1;
      let response: HttpResult<LiveScoringReceipt>;
      try {
        response = await http<LiveScoringReceipt>(
          `${api}/sessions/${session.sessionId}/commands`,
          {
            method: "POST",
            headers: session.headers,
            body: JSON.stringify({
              commandId,
              expectedVersion,
              fencingToken,
              action
            })
          }
        );
      } catch (error) {
        if (measured) requestMetrics.counters.failed += 1;
        requestMetrics.unexpectedFailures += 1;
        throw error;
      }
      if (measured) {
        requestMetrics.commandLatencies.push(response.durationMs);
      }
      requestMetrics.rssPeakBytes = Math.max(
        requestMetrics.rssPeakBytes,
        process.memoryUsage().rss
      );
      if (expected === "failed") {
        if (response.status < 400) {
          requestMetrics.unexpectedFailures += 1;
          throw new Error("An expected rejected command was accepted.");
        }
        return response.body;
      }
      if (response.status !== 200 || !isReceipt(response.body)) {
        requestMetrics.counters.failed += 1;
        requestMetrics.unexpectedFailures += 1;
        const code = errorCode(response.body);
        throw new Error(
          `A live-scoring command returned HTTP ${response.status}` +
          (code === undefined ? "." : ` (${code}).`) +
          (lastUnhandledError === undefined ? "" :
            ` ${sanitizeDiagnostic(lastUnhandledError)}`)
        );
      }
      requestMetrics.counters[expected] += 1;
      const visibleStartedAt = performance.now();
      const visible = await waitForExactPublicVersion(
        session.match.id,
        response.body.projectionVersion
      );
      requestMetrics.visibleLatencies.push(performance.now() - visibleStartedAt);
      requestMetrics.exactReads &&= visible;
      if (!visible) {
        throw new Error("A committed command was not visible at its exact projection version.");
      }
      return response.body;
    }

    async function verifyRollbackProbe(
      session: ClaimedMatch,
      requestMetrics: RequestMetrics
    ): Promise<boolean> {
      const commandId = randomUUID();
      failureMaterializer.failOnce(commandId);
      const before = await readAtomicState(session.sessionId);
      await submit(
        session,
        { kind: "start" },
        requestMetrics,
        "failed",
        commandId
      );
      const rolledBack = await readAtomicState(session.sessionId);
      const unchanged = JSON.stringify(before) === JSON.stringify(rolledBack);
      const accepted = await submit(
        session,
        { kind: "start" },
        requestMetrics,
        "accepted",
        commandId
      );
      session.version = accepted.acceptedVersion;
      return unchanged && accepted.acceptedVersion === 1;
    }

    async function runMatch(
      session: ClaimedMatch,
      eventCount: number,
      longGame: boolean,
      requestMetrics: RequestMetrics,
      recordRecovery?: (value: boolean) => void
    ): Promise<void> {
      if (session.version === 0) {
        session.version = (await submit(
          session,
          { kind: "start" },
          requestMetrics,
          "accepted"
        )).acceptedVersion;
      }
      const [firstTeamId, secondTeamId] = session.match.participantTeamIds;
      session.version = (await submit(
        session,
        { kind: "begin_normal", teamId: firstTeamId },
        requestMetrics,
        "accepted"
      )).acceptedVersion;

      if (recordRecovery !== undefined) {
        const oldFence = session.fencingToken;
        const released = await http<{ released: boolean }>(
          `${api}/sessions/${session.sessionId}/release`,
          {
            method: "POST",
            headers: session.headers,
            body: JSON.stringify({ fencingToken: oldFence })
          }
        );
        const reclaimed = await claim(session.match);
        const probeId = randomUUID();
        await submit(
          session,
          scoreAction(session, 0),
          requestMetrics,
          "failed",
          probeId,
          session.version,
          oldFence
        );
        session.fencingToken = reclaimed.fencingToken;
        const recoveryReceipt = await submit(
          session,
          scoreAction(session, 0),
          requestMetrics,
          "accepted",
          probeId
        );
        session.version = recoveryReceipt.acceptedVersion;
        recordRecovery(
          released.status === 200 && released.body.released &&
          reclaimed.sessionId === session.sessionId &&
          BigInt(reclaimed.fencingToken) > BigInt(oldFence)
        );
      }

      const offset = recordRecovery === undefined ? 0 : 1;
      const firstPhaseBoundary = longGame ? Math.min(5, eventCount) : -1;
      const secondPhaseBoundary = longGame ? Math.min(10, eventCount) : -1;
      for (let index = offset; index < eventCount; index += 1) {
        if (index === firstPhaseBoundary) {
          session.version = (await submit(
            session,
            { kind: "enter_redemption", teamId: secondTeamId },
            requestMetrics,
            "accepted"
          )).acceptedVersion;
          session.version = (await submit(
            session,
            { kind: "begin_overtime", teamId: firstTeamId },
            requestMetrics,
            "accepted"
          )).acceptedVersion;
        }
        if (index === secondPhaseBoundary) {
          session.version = (await submit(
            session,
            { kind: "enter_redemption", teamId: secondTeamId },
            requestMetrics,
            "accepted"
          )).acceptedVersion;
          const overtime = await submit(
            session,
            { kind: "begin_overtime", teamId: firstTeamId },
            requestMetrics,
            "accepted"
          );
          session.version = overtime.acceptedVersion;
          session.version = (await submit(
            session,
            { kind: "undo", targetSequence: overtime.acceptedVersion },
            requestMetrics,
            "accepted"
          )).acceptedVersion;
          session.version = (await submit(
            session,
            { kind: "begin_overtime", teamId: firstTeamId },
            requestMetrics,
            "accepted"
          )).acceptedVersion;
        }
        const receipt = await submit(
          session,
          scoreAction(session, index),
          requestMetrics,
          "accepted"
        );
        session.version = receipt.acceptedVersion;
        if ((index + 1) % 12 === 0 && index + 1 < eventCount) {
          await heartbeat(session);
        }
      }
      await heartbeat(session);
      session.version = (await submit(
        session,
        { kind: "finalize" },
        requestMetrics,
        "accepted"
      )).acceptedVersion;
    }

    function scoreAction(session: ClaimedMatch, index: number): LiveScoringAction {
      const [firstTeamId, secondTeamId] = session.match.participantTeamIds;
      const first = fixture.teams.find((team) => team.id === firstTeamId);
      const second = fixture.teams.find((team) => team.id === secondTeamId);
      const firstPlayer = first?.players[index % 2]?.id;
      const secondPlayer = second?.players[index % 2]?.id;
      if (firstPlayer === undefined || secondPlayer === undefined) {
        throw new Error("The soak scoring target is missing from the frozen roster.");
      }
      switch (index % 7) {
      case 0: return { kind: "shot", outcome: "make", playerId: firstPlayer };
      case 1: return { kind: "shot", outcome: "miss", playerId: secondPlayer };
      case 2: return {
        kind: "shot", outcome: "miss", classification: "splash_out",
        playerId: firstPlayer
      };
      case 3: return {
        kind: "shot", outcome: "miss", classification: "guy",
        playerId: secondPlayer
      };
      case 4: return {
        kind: "shot", outcome: "miss", classification: "di",
        playerId: firstPlayer
      };
      case 5: return { kind: "vom", playerId: secondPlayer };
      default: return {
        kind: "shot", outcome: "miss", classification: "tri",
        playerId: firstPlayer
      };
      }
    }

    async function heartbeat(session: ClaimedMatch): Promise<void> {
      const response = await http<{ kind: string; fencingToken?: string }>(
        `${api}/sessions/${session.sessionId}/heartbeat`,
        {
          method: "POST",
          headers: session.headers,
          body: JSON.stringify({ fencingToken: session.fencingToken })
        }
      );
      if (response.status !== 200 || response.body.kind !== "owned" ||
          response.body.fencingToken !== session.fencingToken) {
        metrics.unexpectedFailures += 1;
        throw new Error("A live-scoring heartbeat did not preserve ownership.");
      }
      metrics.rssPeakBytes = Math.max(metrics.rssPeakBytes, process.memoryUsage().rss);
    }

    async function runConcurrentPublicViewer(
      matches: readonly ScheduledPodMatch[],
      stopped: () => boolean
    ): Promise<void> {
      let cursor = 0;
      while (!stopped()) {
        const discovery = await reader.listActiveTournaments();
        const tournament = discovery.find(
          (item) => item.tournament.id === fixture.input.tournament.publicKey
        );
        if (tournament === undefined) {
          throw new Error("The public reader lost the active soak tournament.");
        }
        const version = tournament.projection.version;
        const detail = await reader.findTournament(
          fixture.input.tournament.publicKey,
          version
        );
        const match = matches[cursor % matches.length];
        if (detail?.projection.version !== version || match === undefined) {
          throw new Error("A pinned public tournament read was incoherent.");
        }
        const matchDetail = await reader.findMatch(match.id, version);
        if (matchDetail?.projection.version !== version) {
          throw new Error("A pinned public match read was incoherent.");
        }
        cursor += 1;
        metrics.rssPeakBytes = Math.max(metrics.rssPeakBytes, process.memoryUsage().rss);
        await delay(5);
      }
    }

    async function waitForExactPublicVersion(
      matchId: string,
      projectionVersion: number
    ): Promise<boolean> {
      const deadline = performance.now() + 2_000;
      do {
        const result = await reader.findMatch(matchId, projectionVersion);
        if (result?.projection.version === projectionVersion) return true;
        await delay(5);
      } while (performance.now() < deadline);
      return false;
    }

    async function readAtomicState(sessionId: string): Promise<unknown> {
      const result = await database.query(`
        SELECT session.current_version::text,
               session.latest_projection_version::text,
               match.status,
               match.score_availability,
               active.projection_version::text,
               (SELECT count(*)::text
                FROM engine_live_scoring_commands command
                WHERE command.session_id = session.id) AS command_count
        FROM engine_live_scoring_sessions session
        JOIN engine_matches match ON match.id = session.match_id
        JOIN engine_active_projection_versions active
          ON active.tournament_id = session.tournament_id
        WHERE session.id = $1::uuid
      `, [sessionId]);
      return result.rows[0];
    }

    async function readFinalCommand(sessionId: string): Promise<{
      readonly commandId: string;
      readonly expectedVersion: number;
      readonly acceptedVersion: number;
      readonly projectionVersion: number;
    }> {
      const result = await database.query<{
        command_id: string;
        expected_version: string | number;
        sequence: string | number;
        projection_version: string | number;
      }>(`
        SELECT command_id::text, expected_version, sequence, projection_version
        FROM engine_live_scoring_commands
        WHERE session_id = $1::uuid AND action_kind = 'finalize'
      `, [sessionId]);
      const row = result.rows[0];
      if (row === undefined) throw new Error("The final receipt probe is unavailable.");
      return {
        commandId: row.command_id,
        expectedVersion: Number(row.expected_version),
        acceptedVersion: Number(row.sequence),
        projectionVersion: Number(row.projection_version)
      };
    }

    async function verifyCheckpointCoherence(
      sessions: readonly ClaimedMatch[]
    ): Promise<boolean> {
      const result = await database.query<{
        session_count: string;
        finalized_count: string;
        invalid_session_heads: string;
        missing_projections: string;
        active_version: string;
        maximum_version: string;
        overtime_rounds: string;
      }>(`
        SELECT
          (SELECT count(*)::text FROM engine_live_scoring_sessions
           WHERE tournament_id = $1::uuid) AS session_count,
          (SELECT count(*)::text FROM engine_live_scoring_sessions
           WHERE tournament_id = $1::uuid AND status = 'finalized'
             AND finalized_revision_id IS NOT NULL) AS finalized_count,
          (SELECT count(*)::text FROM engine_live_scoring_sessions session
           WHERE session.tournament_id = $1::uuid AND (
             session.current_version <> (SELECT count(*)
               FROM engine_live_scoring_commands command
               WHERE command.session_id = session.id)
             OR session.last_command_id IS NULL
             OR session.latest_projection_version <> (SELECT command.projection_version
               FROM engine_live_scoring_commands command
               WHERE command.session_id = session.id
               ORDER BY command.sequence DESC LIMIT 1)
           )) AS invalid_session_heads,
          (SELECT count(*)::text FROM engine_live_scoring_commands command
           JOIN engine_live_scoring_sessions session ON session.id = command.session_id
           LEFT JOIN engine_projection_versions projection
             ON projection.tournament_id = session.tournament_id
            AND projection.version = command.projection_version
           WHERE session.tournament_id = $1::uuid AND projection.version IS NULL)
             AS missing_projections,
          (SELECT projection_version::text FROM engine_active_projection_versions
           WHERE tournament_id = $1::uuid) AS active_version,
          (SELECT max(version)::text FROM engine_projection_versions
           WHERE tournament_id = $1::uuid) AS maximum_version,
          (SELECT count(*)::text FROM engine_live_scoring_commands command
           JOIN engine_live_scoring_sessions session ON session.id = command.session_id
           WHERE session.tournament_id = $1::uuid
             AND command.action_kind = 'begin_overtime') AS overtime_rounds
      `, [fixture.tournamentId]);
      const row = result.rows[0];
      return row !== undefined &&
        Number(row.session_count) === sessions.length &&
        Number(row.finalized_count) === sessions.length &&
        Number(row.invalid_session_heads) === 0 &&
        Number(row.missing_projections) === 0 &&
        row.active_version === row.maximum_version &&
        Number(row.overtime_rounds) >= 3;
    }
  });
});

function createSoakFixture(): SoakFixture {
  const built = createFixtureInput();
  const setup = {
    tournamentId: built.tournamentId,
    teams: built.teams.map((team) => ({
      id: team.id,
      name: team.name,
      playerIds: team.players.map((player) => player.id)
    })),
    pods: built.pods.map((pod) => ({
      id: pod.id,
      name: pod.name,
      sequence: pod.sequence,
      teamAssignments: built.teams.filter((team) => team.podId === pod.id)
        .map((team) => ({ teamId: team.id, initialSeed: team.initialSeed }))
    }))
  };
  const preview = createTournamentSetupPreview(built.input.configuration, setup, 1);
  if (!preview.valid || preview.digest === null || preview.matches.length !== 12) {
    throw new Error("The synthetic eight-match soak setup is invalid.");
  }
  return {
    input: built.input,
    tournamentId: built.tournamentId,
    previewDigest: preview.digest,
    matches: preview.matches,
    teams: built.teams
  };
}

function createFixtureInput() {
  const tournamentId = stable(7001, "tournament");
  const podIds = [stable(7010, "pod"), stable(7011, "pod")] as const;
  const teamIds = Array.from({ length: 8 }, (_, index) =>
    stable(7020 + index, "tournament_team")
  );
  const playerIds = Array.from({ length: 16 }, (_, index) =>
    stable(7040 + index, "tournament_player")
  );
  const membershipIds = Array.from({ length: 16 }, (_, index) =>
    stable(7070 + index, "roster_membership")
  );
  const configuration = copyTournamentConfiguration({
    formatVersion: TOURNAMENT_FORMAT_VERSION,
    formatType: POD_AND_SINGLE_ELIMINATION_FORMAT,
    teamCount: 8,
    podCount: 2,
    podSizes: [4, 4],
    playersPerTeam: 2,
    gamesPerPair: 1,
    qualifiersPerPod: 1,
    bracketSize: 2,
    allowByes: false,
    standingsRules: OFFICIAL_STANDINGS_RULES
  });
  const pods = podIds.map((id, index) => ({
    id,
    publicKey: `soak-pod-${index + 1}`,
    name: `Soak Pod ${index + 1}`,
    normalizedName: `soak pod ${index + 1}`,
    sequence: index + 1
  }));
  const teams = teamIds.map((id, index) => ({
    id,
    publicKey: `soak-team-${index + 1}`,
    name: `Soak Team ${index + 1}`,
    normalizedName: `soak team ${index + 1}`,
    sequence: index + 1,
    podId: podIds[Math.floor(index / 4)] as typeof podIds[number],
    initialSeed: index % 4 + 1,
    players: [0, 1].map((offset) => {
      const playerIndex = index * 2 + offset;
      return {
        id: playerIds[playerIndex]!,
        publicKey: `soak-player-${playerIndex + 1}`,
        displayName: `Soak Player ${playerIndex + 1}`,
        membershipId: membershipIds[playerIndex]!,
        membershipPublicKey: `soak-membership-${playerIndex + 1}`,
        rosterSlot: offset + 1
      };
    })
  }));
  const input = {
    tournament: {
      id: tournamentId,
      publicKey: "local-live-scoring-soak",
      gameType: "ruski",
      year: 2028,
      name: "Synthetic Live Scoring Soak",
      visibility: "public" as const
    },
    configuration,
    pods,
    teams,
    createdAt: new Date().toISOString(),
    audit: audit(199, "tournament_draft_created")
  };
  return { input, tournamentId, pods, teams };
}

async function assignFixtureScorekeepers(
  database: PostgresDatabase,
  tournamentId: string,
  matches: readonly ScheduledPodMatch[]
): Promise<readonly { matchId: string; bearerToken: string }[]> {
  const administratorId = randomUUID();
  const authenticatedAt = new Date(Date.now() - 60_000).toISOString();
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  await database.query(`
    INSERT INTO admin_accounts (
      id, login_name, normalized_login_name, display_name, created_at, updated_at
    ) VALUES ($1, $2, $2, 'Synthetic Soak Administrator', $3, $3)
  `, [administratorId, `local-admin-${administratorId}`, authenticatedAt]);
  const tokens = new ScorekeeperSecurityTokens(
    loadScorekeeperSecurityConfig({ NODE_ENV: "test" })
  );
  return Promise.all(matches.map(async (match, index) => {
    const scorekeeperId = randomUUID();
    const sessionId = randomUUID();
    const loginName = `local-soak-${scorekeeperId}`;
    const displayName = `Synthetic Soak Scorekeeper ${index + 1}`;
    const token = tokens.issue("session");
    await database.query(`
      INSERT INTO scorekeeper_accounts (
        id, login_name, normalized_login_name, display_name,
        created_by_admin_id, created_at, updated_at
      ) VALUES ($1, $2, $2, $3, $4, $5, $5)
    `, [scorekeeperId, loginName, displayName, administratorId, authenticatedAt]);
    await database.query(`
      INSERT INTO scorekeeper_account_credentials (
        scorekeeper_id, hash_algorithm, hash_version, password_hash, updated_at
      ) VALUES ($1, 'scrypt', 1, 'synthetic-local-soak-hash', $2)
    `, [scorekeeperId, authenticatedAt]);
    await database.query(`
      INSERT INTO scorekeeper_sessions (
        id, scorekeeper_id, token_hash, credential_version, created_at,
        last_seen_at, idle_expires_at, expires_at
      ) VALUES ($1, $2, $3, 1, $4, $4, $5, $5)
    `, [sessionId, scorekeeperId, token.hash, authenticatedAt, expiresAt]);
    await database.query(`
      INSERT INTO scorekeeper_assignments (
        id, scorekeeper_id, scope_kind, tournament_id, match_id,
        granted_by_admin_id, granted_at
      ) VALUES ($1, $2, 'match', $3, $4, $5, $6)
    `, [
      randomUUID(), scorekeeperId, tournamentId, match.id,
      administratorId, authenticatedAt
    ]);
    return { matchId: match.id, bearerToken: token.raw };
  }));
}

async function sampleDatabase(database: PostgresDatabase): Promise<DatabaseSample> {
  const result = await database.query<{
    row_count: string;
    relation_bytes: string;
    projection_count: string;
  }>(`
    WITH relations(name) AS (VALUES
      ('engine_live_scoring_sessions'),
      ('engine_live_scoring_commands'),
      ('engine_live_public_projection_checkpoints'),
      ('engine_projection_versions'),
      ('engine_match_revisions'),
      ('engine_match_events')
    ), sizes AS (
      SELECT COALESCE(sum(pg_total_relation_size(to_regclass(name))), 0)::text
        AS relation_bytes
      FROM relations
    )
    SELECT (
      (SELECT count(*) FROM engine_live_scoring_sessions) +
      (SELECT count(*) FROM engine_live_scoring_commands) +
      (SELECT count(*) FROM engine_live_public_projection_checkpoints) +
      (SELECT count(*) FROM engine_projection_versions) +
      (SELECT count(*) FROM engine_match_revisions) +
      (SELECT count(*) FROM engine_match_events)
    )::text AS row_count,
    sizes.relation_bytes,
    (SELECT count(*)::text FROM engine_projection_versions) AS projection_count
    FROM sizes
  `);
  const row = result.rows[0];
  if (row === undefined) throw new Error("The soak database sample is unavailable.");
  return {
    rows: Number(row.row_count),
    relationBytes: Number(row.relation_bytes),
    projections: Number(row.projection_count)
  };
}

async function http<T>(url: string, init: RequestInit): Promise<HttpResult<T>> {
  const startedAt = performance.now();
  const response = await fetch(url, init);
  const durationMs = performance.now() - startedAt;
  const body = await response.json() as T;
  return { status: response.status, body, durationMs };
}

function isReceipt(value: unknown): value is LiveScoringReceipt {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.commandId === "string" &&
    typeof record.acceptedVersion === "number" &&
    typeof record.projectionVersion === "number" &&
    typeof record.stateAfterCommand === "object" &&
    record.stateAfterCommand !== null;
}

function errorCode(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const code = (value as Record<string, unknown>).code;
  return typeof code === "string" && /^[A-Z0-9_]+$/u.test(code)
    ? code
    : undefined;
}

function sanitizeDiagnostic(value: string): string {
  return value
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/giu, "<uuid>")
    .replace(/postgresql?:\/\/[^\s]+/giu, "<database-url>")
    .slice(0, 300);
}

function sameReceipt(first: LiveScoringReceipt, second: LiveScoringReceipt): boolean {
  return JSON.stringify(first) === JSON.stringify(second);
}

function summarize(values: readonly number[]): LatencySummary {
  if (values.length === 0) return { p50: 0, p95: 0, p99: 0, max: 0 };
  const sorted = [...values].sort((first, second) => first - second);
  const percentile = (fraction: number): number => {
    const index = Math.max(0, Math.ceil(sorted.length * fraction) - 1);
    return round(sorted[index] ?? 0);
  };
  return {
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    max: round(sorted.at(-1) ?? 0)
  };
}

function round(value: number): number {
  return Number(value.toFixed(3));
}

function readCandidate(): { gitSha: string; dirty: boolean } {
  const root = `${process.cwd()}/..`;
  const gitSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8"
  }).trim();
  const status = execFileSync(
    "git",
    ["status", "--porcelain", "--untracked-files=normal"],
    { cwd: root, encoding: "utf8" }
  );
  return { gitSha, dirty: status.trim().length > 0 };
}

function guardDisposableDatabase(raw: string): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("TEST_DATABASE_URL must be a valid PostgreSQL URL.");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("The local soak requires a PostgreSQL protocol.");
  }
  if (!["localhost", "127.0.0.1", "::1"].includes(url.hostname)) {
    throw new Error("The local soak database must be on loopback.");
  }
  if (url.search !== "" || url.hash !== "") {
    throw new Error("The local soak rejects URL query and fragment overrides.");
  }
  if (decodeURIComponent(url.pathname.slice(1)) !== requiredDatabaseName) {
    throw new Error(`The local soak requires the disposable ${requiredDatabaseName} database.`);
  }
}

function readPositiveInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > 10_000) {
    throw new Error(`${name} must be an integer between 1 and 10000.`);
  }
  return parsed;
}

function audit(sequence: number, commandType: string): EngineAuditCommand {
  return {
    eventId: rawUuid(sequence),
    commandType,
    actor: { kind: "administrator", id: "synthetic-local-soak-admin" },
    occurredAt: new Date().toISOString()
  };
}

function stable<Kind extends StableUuidKind>(sequence: number, kind: Kind) {
  return parseStableUuid(rawUuid(sequence), kind);
}

function rawUuid(sequence: number): string {
  return `00000000-0000-4000-8000-${sequence.toString().padStart(12, "0")}`;
}

function ident(value: string): string {
  if (!/^[a-z_][a-z0-9_]*$/u.test(value)) {
    throw new Error("Unsafe PostgreSQL identifier.");
  }
  return `"${value}"`;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
