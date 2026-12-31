import { randomUUID } from "node:crypto";

import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Workbook } from "exceljs";

import { ScorekeeperManagementRepository } from "../../admin/scorekeepers/scorekeeper-management.repository";
import { AdminTournamentWorkbookService } from "../../admin/tournament-workbooks/admin-tournament-workbook.service";
import { loadDatabaseConfig } from "../../config/database.config";
import { MigrationRunner, PostgresDatabase } from "../../database";
import { LiveScoringCommandQueryRepository } from "../../live-scoring/commands/live-scoring-command-query.repository";
import { LiveScoringCommand } from "../../live-scoring/live-scoring-wire";
import { LiveScoringModule } from "../../live-scoring/live-scoring.module";
import { PostgresLiveScoringMaterializer } from "../../live-scoring/materialization/postgres-live-scoring.materializer";
import { ScorekeeperPrincipal } from "../../live-scoring/security";
import { loadScorekeeperSecurityConfig } from "../../live-scoring/security/scorekeeper-security.config";
import { ScorekeeperSecurityTokens } from "../../live-scoring/security/scorekeeper-security.tokens";
import { PostgresPublicProjectionReadRepository } from "../../public-api/v2/postgres-public-projection-read.repository";
import {
  copyTournamentConfiguration,
  OFFICIAL_STANDINGS_RULES,
  POD_AND_SINGLE_ELIMINATION_FORMAT,
  TOURNAMENT_FORMAT_VERSION
} from "../configuration";
import { parseStableUuid, StableUuidKind } from "../domain";
import { PostgresLiveProjectionWriter } from "../public-projection/postgres-live-projection.writer";
import { createTournamentSetupPreview } from "../setup";
import { PostgresWorkbookReconciliationRepository } from "../workbook/persistence/postgres-workbook-reconciliation.repository";
import { CANONICAL_SCORECARD } from "../workbook/schema";
import { EngineAuditCommand } from "./contracts";
import { TournamentEngineTransactionManager } from "./engine-transaction.manager";
import { PostgresCanonicalStatisticRepository } from "./postgres-canonical-statistic.repository";
import { PostgresLiveScoringRepository } from "./postgres-live-scoring.repository";
import { PostgresProjectionRepository } from "./postgres-projection.repository";
import { PostgresRosterRepository } from "./postgres-roster.repository";
import { PostgresTournamentSetupRepository } from "./postgres-tournament-setup.repository";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const postgresDescribe = testDatabaseUrl === undefined ? describe.skip : describe;

postgresDescribe("canonical public projection PostgreSQL persistence", () => {
  let database: PostgresDatabase;
  let projections: PostgresProjectionRepository;
  let setup: PostgresTournamentSetupRepository;
  let rosters: PostgresRosterRepository;
  let scoringHTTPApp: INestApplication | undefined;

  beforeAll(async () => {
    const config = loadDatabaseConfig({
      DATABASE_URL: testDatabaseUrl,
      DATABASE_MIGRATIONS_DIR: `${process.cwd()}/migrations`
    });
    database = new PostgresDatabase(config);
    await new MigrationRunner(database, config).migrate();
    projections = new PostgresProjectionRepository(database);
    setup = new PostgresTournamentSetupRepository(database);
    rosters = new PostgresRosterRepository(database);
  });

  beforeEach(async () => {
    await clearFixture(database);
  });

  afterEach(async () => {
    await scoringHTTPApp?.close();
    scoringHTTPApp = undefined;
    await clearFixture(database);
  });

  afterAll(async () => {
    await database.onApplicationShutdown();
  });

  async function clearFixture(database: PostgresDatabase) {
    await database.query("TRUNCATE engine_tournaments CASCADE");
    await database.query(
      "DELETE FROM match_identities WHERE tournament_id = 'projection-2027'"
    );
    await database.query("DELETE FROM tournaments WHERE id = 'projection-2027'");
  }

  it("builds and activates a zero-game projection without bumping row version", async () => {
    const fixture = await createPublishedFixture();
    const result = await projections.buildAndActivateCanonical({
      tournamentId: fixture.tournamentId,
      expectedTournamentRowVersion: 2,
      createdAt: "2027-02-01T00:00:00.000Z",
      activatedAt: "2027-02-01T00:00:01.000Z",
      audit: audit(101, "canonical_projection_activated")
    });

    expect(result).toMatchObject({
      publicTournamentId: "projection-2027",
      projectionVersion: 1,
      rowVersion: 2,
      changedMatchIds: expect.arrayContaining([
        fixture.matchPublicKeys[0], fixture.matchPublicKeys[1]
      ])
    });
    const stored = await database.query<{
      row_version: string;
      match_count: number;
      source: string;
      status: string;
    }>(`
      SELECT tournament.row_version::text, payload.match_count,
             payload.tournament_detail -> 'matches' -> 0 ->> 'status' AS status,
             projection.metadata ->> 'source' AS source
      FROM engine_tournaments tournament
      JOIN engine_active_projection_versions active
        ON active.tournament_id = tournament.id
      JOIN engine_projection_versions projection
        ON projection.tournament_id = active.tournament_id
       AND projection.version = active.projection_version
      JOIN engine_public_tournament_projection_payloads payload
        ON payload.tournament_id = active.tournament_id
       AND payload.projection_version = active.projection_version
      WHERE tournament.id = $1::uuid
    `, [fixture.tournamentId]);
    expect(stored.rows[0]).toEqual({
      row_version: "2",
      match_count: 2,
      status: "scheduled",
      source: "canonical"
    });
  });

  it("publishes independent scorecards and round-trips long native games through immutable Excel snapshots", async () => {
    const fixture = await createPublishedFixture();
    await projections.buildAndActivateCanonical({
      tournamentId: fixture.tournamentId,
      expectedTournamentRowVersion: 2,
      createdAt: new Date().toISOString(),
      activatedAt: new Date().toISOString(),
      audit: audit(191, "canonical_projection_activated")
    });
    const { principal, bearerToken } = await assignFixtureScorekeeper(database, fixture.tournamentId);
    const repository = new PostgresLiveScoringRepository(database,
      new PostgresLiveScoringMaterializer(database, new PostgresLiveProjectionWriter(database, projections)));
    const reader = new PostgresPublicProjectionReadRepository(database);
    const scorerQueries = new LiveScoringCommandQueryRepository(database);
    const first = fixture.matches[0]!;
    const second = fixture.matches[1]!;
    const module = await Test.createTestingModule({ imports: [LiveScoringModule.register({ enabled: true })] })
      .overrideProvider(PostgresDatabase)
      .useValue({ query: database.query.bind(database), connect: database.connect.bind(database) })
      .compile();
    scoringHTTPApp = module.createNestApplication({ logger: false });
    scoringHTTPApp.setGlobalPrefix("api");
    await scoringHTTPApp.listen(0, "127.0.0.1");
    const api = `${await scoringHTTPApp.getUrl()}/api/scoring/v1`;
    const headers = { Authorization: `Bearer ${bearerToken}`, "Content-Type": "application/json" };
    const assignments = await fetch(`${api}/assignments`, { headers });
    expect(assignments.status).toBe(200);
    expect(await assignments.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ matchId: first.id, status: "scheduled", phase: null })
    ]));
    const [writeFirst, writeSecond] = await Promise.all([
      claimNativeMatch(repository, principal, fixture.tournamentId, first.id),
      claimNativeMatch(repository, principal, fixture.tournamentId, second.id)
    ]);
    const claimResponse = await fetch(`${api}/matches/${first.id}/claim`, { method: "POST", headers });
    expect(claimResponse.status).toBe(200);
    const { state, lease } = await claimResponse.json() as { state: { sessionId: string }; lease: { fencingToken: string } };
    const startResponse = fetch(`${api}/sessions/${state.sessionId}/commands`, {
      method: "POST", headers, body: JSON.stringify({
        commandId: randomUUID(), expectedVersion: 0, fencingToken: lease.fencingToken, action: { kind: "start" }
      })
    });
    const [started] = await Promise.all([startResponse, writeSecond(0, { kind: "start" })]);
    expect(started.status).toBe(200);
    expect(await started.json()).toMatchObject({ acceptedVersion: 1, stateAfterCommand: { status: "in_progress" } });
    const firstTeam = fixture.input.teams[0]!;
    const secondTeam = fixture.input.teams[2]!;
    await Promise.all([
      writeFirst(1, { kind: "begin_normal", teamId: firstTeam.id }),
      writeSecond(1, { kind: "begin_normal", teamId: secondTeam.id })
    ]);
    const [made, otherMade] = await Promise.all([
      writeFirst(2, { kind: "shot", outcome: "make", playerId: firstTeam.players[0]!.id }),
      writeSecond(2, { kind: "shot", outcome: "make", playerId: secondTeam.players[0]!.id })
    ]);
    expect(new Set([made.receipt.projectionVersion, otherMade.receipt.projectionVersion])).toEqual(new Set([6, 7]));
    expect(await scorerQueries.readPublicProjectionNotification(fixture.tournamentId, first.id, made.receipt.projectionVersion))
      .toEqual({ publicTournamentId: fixture.input.tournament.publicKey, changedPublicMatchIds: [first.id], membershipMayHaveChanged: false });
    const live = await reader.findMatch(first.id, made.receipt.projectionVersion);
    expect(live?.match).toMatchObject({ status: "in_progress", scoreAvailability: "partial" });
    expect(live?.match.participants.map((participant) => participant.score)).toContain(1);
    expect(live?.match.events.map((event) => event.type)).toEqual([
      "phase_transition", "phase_transition", "shot_attempt"
    ]);
    expect(live?.match.scorecard?.rows).toHaveLength(1);
    expect(live?.match.matchupHistory).toEqual(live?.match.participants.map(p => ({
      teamId: p.team.id, games: 0, attempts: 0, makes: 0
    })));
    // Match Detail can explain game flow only when both public snapshots
    // preserve the observed order, cup effect and match-level sample sizes.
    expect(live?.match.events[2]).toMatchObject({
      teamId: firstTeam.publicKey,
      details: { phase: "normal", turnNumber: 1, shotInTeamTurn: 1, outcome: "make", cupDelta: 1 }
    });
    expect((await reader.findTournament(fixture.input.tournament.publicKey))?.tournament.matches)
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ id: first.id, status: "in_progress" }),
        expect.objectContaining({ id: second.id, status: "in_progress" })
      ]));

    await writeFirst(3, { kind: "undo", targetSequence: 3 });
    expect((await reader.findMatch(first.id))?.match.events.map((event) => event.type)).not.toContain("shot_attempt");
    expect(await reader.findMatch(first.id, made.receipt.projectionVersion)).toEqual(live);
    await writeFirst(4, { kind: "shot", outcome: "make", playerId: firstTeam.players[0]!.id });
    const finalId = randomUUID();
    const final = await writeFirst(5, { kind: "finalize" }, finalId);
    expect(await scorerQueries.readPublicProjectionNotification(fixture.tournamentId, first.id, final.receipt.projectionVersion))
      .toMatchObject({ changedPublicMatchIds: expect.arrayContaining([first.id]), membershipMayHaveChanged: true });
    expect(await writeFirst(5, { kind: "finalize" }, finalId)).toEqual({ receipt: final.receipt, replayed: true });
    const finalMatch = await reader.findMatch(first.id);
    expect(finalMatch?.match).toMatchObject({
      status: "final", scoreAvailability: "complete", revision: 1,
      winner: { id: firstTeam.publicKey }
    });
    expect(finalMatch?.match.scorecard?.rows).toHaveLength(1);
    expect(finalMatch?.match.matchupHistory).toEqual(live?.match.matchupHistory);
    expect(finalMatch?.match.events.find(e => e.type === "shot_attempt")?.details)
      .toMatchObject({ phase: "normal", turnNumber: 1, shotInTeamTurn: 1, outcome: "make", cupDelta: 1 });
    for (const snapshot of [live, finalMatch]) {
      expect(snapshot?.match.statistics.find(s => s.subject?.id === firstTeam.publicKey))
        .toMatchObject({ scope: "match", scopeId: first.id, stage: "pod_play", values: { makes: 1, attempts: 1 } });
    }
    expect((await reader.findTournament(fixture.input.tournament.publicKey))?.tournament.matches
      .some(match => "matchupHistory" in match)).toBe(false);
    const otherMatch = await reader.findMatch(second.id);
    expect(otherMatch?.match.status).toBe("in_progress");
    expect(otherMatch?.match.scorecard?.rows).toHaveLength(1);
    await writeSecond(3, { kind: "undo", targetSequence: 3 });
    expect((await reader.findMatch(second.id))?.match.events.map((event) => event.type)).not.toContain("shot_attempt");
    expect(await reader.findMatch(second.id, final.receipt.projectionVersion)).toEqual(otherMatch);
    const tournament = await reader.findTournament(fixture.input.tournament.publicKey);
    expect(tournament?.tournament.pods.flatMap((pod) => pod.standings))
      .toContainEqual(expect.objectContaining({ team: expect.objectContaining({ id: firstTeam.publicKey }), wins: 1 }));
    expect((await database.query(`
      SELECT revision.source_adapter, revision.actor_id
      FROM engine_matches match
      JOIN engine_match_revisions revision ON revision.id = match.active_revision_id
      WHERE match.id = $1::uuid
    `, [first.id])).rows).toEqual([{ source_adapter: "in_app_live", actor_id: principal.scorekeeperId }]);

    const tournamentRow = await database.query<{ row_version: string }>(`
      SELECT row_version::text FROM engine_tournaments WHERE id = $1::uuid
    `, [fixture.tournamentId]);
    await projections.reactivateCanonical({
      tournamentId: fixture.tournamentId,
      version: 1,
      expectedTournamentRowVersion: Number(tournamentRow.rows[0]?.row_version),
      activatedAt: new Date().toISOString(),
      reason: "Fixture rollback",
      audit: audit(192, "canonical_projection_reactivated")
    });
    expect((await reader.findMatch(first.id))?.match.status).toBe("scheduled");
    const resumed = await writeSecond(4, { kind: "shot", outcome: "make", playerId: secondTeam.players[0]!.id });
    expect(resumed.receipt.projectionVersion).toBeGreaterThan(final.receipt.projectionVersion + 1);
    expect((await reader.findMatch(first.id))?.match.status).toBe("final");
    expect((await reader.findMatch(second.id))?.match.scorecard?.rows).toHaveLength(1);
    expect(await reader.findMatch(first.id, made.receipt.projectionVersion)).toEqual(live);

    let version = resumed.receipt.acceptedVersion;
    for (const action of [
      { kind: "enter_redemption", teamId: secondTeam.id },
      { kind: "begin_overtime", teamId: secondTeam.id },
      { kind: "enter_redemption", teamId: secondTeam.id },
      { kind: "begin_overtime", teamId: secondTeam.id }
    ] as const) {
      version = (await writeSecond(version, action)).receipt.acceptedVersion;
    }
    const shot = { kind: "shot", outcome: "make", playerId: secondTeam.players[0]!.id } as const;
    for (let shotIndex = 0; shotIndex < 81; shotIndex += 1) {
      version = (await writeSecond(version, shot)).receipt.acceptedVersion;
    }

    const handoffRepository = new ScorekeeperManagementRepository(database);
    const sessionId = resumed.receipt.stateAfterCommand.sessionId;
    const administrator = await database.query<{ id: string }>(`
      SELECT created_by_admin_id::text AS id FROM scorekeeper_accounts WHERE id = $1::uuid
    `, [principal.scorekeeperId]);
    const administratorId = administrator.rows[0]!.id;
    const adminPrincipal = {
      administratorId, loginName: "projection-fixture-admin", displayName: "Projection Fixture Admin",
      sessionId: randomUUID(), authenticatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    };
    const workbookRepository = new PostgresWorkbookReconciliationRepository(
      database, undefined, undefined, undefined, undefined, undefined, projections
    );
    const workbooks = new AdminTournamentWorkbookService(workbookRepository);
    const workbookSource = (await workbookRepository.readGenerationSource(fixture.tournamentId))!;
    const scorecardSource = workbookSource.matches.find((match) => match.matchId === second.id)!.activeScorecardSource;
    expect(scorecardSource?.rows).toHaveLength(82);
    expect(scorecardSource?.phaseTransitions).toContainEqual(expect.objectContaining({
      toPhase: expect.objectContaining({ kind: "overtime", overtimeRound: 2 })
    }));
    const generationRequest = { expectedTournamentRowVersion: workbookSource.tournament.rowVersion };
    const generated = await workbooks.generate(fixture.tournamentId, generationRequest, adminPrincipal);
    expect(generated.schemaVersion).toBe(2);
    expect(await workbooks.generate(fixture.tournamentId, generationRequest, adminPrincipal)).toEqual(generated);
    const artifact = await workbooks.download(fixture.tournamentId, generated.id);
    const upload = (buffer: Buffer) => ({
      buffer, originalname: artifact.filename, size: buffer.byteLength,
      mimetype: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    });
    const unchanged = await workbooks.preview(fixture.tournamentId, upload(artifact.artifact), adminPrincipal);
    expect(unchanged).toMatchObject({ status: "preview_ready", counts: { unchanged: 2, proposed: 0, invalid: 0 } });
    await expect(workbooks.apply(fixture.tournamentId, unchanged.id, {
      previewDigest: unchanged.previewDigest, acceptedObservationIds: []
    }, adminPrincipal)).resolves.toMatchObject({ status: "no_op", acceptedCount: 0, materializedRevisions: [] });

    expect(await handoffRepository.handoffLiveScorecard(sessionId, version - 1, administratorId, "Fixture handoff"))
      .toBe("changed");
    expect(await handoffRepository.handoffLiveScorecard(sessionId, version, administratorId, "Fixture handoff"))
      .toBe("handed_off");
    expect(await repository.claim({ principal, tournamentId: fixture.tournamentId, matchId: second.id, leaseSeconds: 120 }))
      .toMatchObject({ acquired: false, lease: { kind: "read_only", reason: "administrator_takeover" } });
    expect((await reader.findMatch(second.id))?.match.scorecard?.rows).toHaveLength(82);
    const editedWorkbook = new Workbook();
    await editedWorkbook.xlsx.load(Uint8Array.from(artifact.artifact).buffer);
    const sheetName = artifact.sheets.find((sheet) => sheet.matchId === second.id)?.sheetName;
    const worksheet = sheetName === undefined ? undefined : editedWorkbook.getWorksheet(sheetName);
    const lastRow = scorecardSource?.rows.at(-1);
    if (worksheet === undefined || lastRow === undefined) throw new Error("The live scorecard is missing from the workbook.");
    const [missColumn, makeColumn] = lastRow.sideNumber === 1 ? CANONICAL_SCORECARD.markerColumns.left : CANONICAL_SCORECARD.markerColumns.right;
    expect(lastRow.worksheetRow).toBeGreaterThan(CANONICAL_SCORECARD.legacyEndRow);
    expect(worksheet.getCell(`${makeColumn}${lastRow.worksheetRow}`).value).toBe("X");
    worksheet.getCell(`${makeColumn}${lastRow.worksheetRow}`).value = null;
    worksheet.getCell(`${missColumn}${lastRow.worksheetRow}`).value = "X";
    const editedUpload = upload(Buffer.from(await editedWorkbook.xlsx.writeBuffer()));
    const changed = await workbooks.preview(fixture.tournamentId, editedUpload, adminPrincipal);
    const proposed = changed.observations.find((observation) => observation.matchId === second.id)!;
    expect(proposed).toMatchObject({
      classification: "proposed", proposedImpact: { matchTotals: { attempts: 82, makes: 81, misses: 1 } }
    });
    const replaced = await workbooks.apply(fixture.tournamentId, changed.id, {
      previewDigest: changed.previewDigest, acceptedObservationIds: [proposed.id]
    }, adminPrincipal);
    expect(replaced).toMatchObject({ status: "applied", acceptedCount: 1 });
    expect(await workbooks.download(fixture.tournamentId, generated.id)).toMatchObject({ artifact: artifact.artifact });
    expect((await database.query(`
      SELECT revision.source_adapter
      FROM engine_matches match JOIN engine_match_revisions revision ON revision.id = match.active_revision_id
      WHERE match.id = $1::uuid
    `, [second.id])).rows).toEqual([{ source_adapter: "excel_import" }]);
    expect((await reader.findMatch(second.id))?.match.participants.map((participant) => participant.score)).toContain(81);
    expect(await workbooks.preview(fixture.tournamentId, editedUpload, adminPrincipal))
      .toMatchObject({ status: "preview_ready", counts: { unchanged: 2, proposed: 0, invalid: 0 } });

    const mixedSource = (await workbookRepository.readGenerationSource(fixture.tournamentId))!;
    const mixedGeneration = await workbooks.generate(fixture.tournamentId, {
      expectedTournamentRowVersion: mixedSource.tournament.rowVersion
    }, adminPrincipal);
    expect(mixedGeneration.id).not.toBe(generated.id);
    const mixedArtifact = await workbooks.download(fixture.tournamentId, mixedGeneration.id);
    expect(await workbooks.preview(fixture.tournamentId, upload(mixedArtifact.artifact), adminPrincipal))
      .toMatchObject({ status: "preview_ready", counts: { unchanged: 2, proposed: 0, invalid: 0 } });
  }, 30_000);

  it("finalizes a pod match while a second match in that pod still has an open scorecard", async () => {
    const fixture = await createPublishedFixture(2);
    const now = new Date().toISOString();
    await projections.buildAndActivateCanonical({
      tournamentId: fixture.tournamentId,
      expectedTournamentRowVersion: 2,
      createdAt: now,
      activatedAt: now,
      audit: audit(193, "canonical_projection_activated")
    });
    const { principal } = await assignFixtureScorekeeper(database, fixture.tournamentId);
    const reader = new PostgresPublicProjectionReadRepository(database);
    const repository = new PostgresLiveScoringRepository(database,
      new PostgresLiveScoringMaterializer(database, new PostgresLiveProjectionWriter(database, projections)));
    const first = fixture.matches[0]!;
    const second = fixture.matches.find((match) => match.id !== first.id && match.podId === first.podId)!;
    const [writeFirst, writeSecond] = await Promise.all([
      claimNativeMatch(repository, principal, fixture.tournamentId, first.id),
      claimNativeMatch(repository, principal, fixture.tournamentId, second.id)
    ]);
    const team = fixture.input.teams.find((candidate) => candidate.podId === first.podId)!;
    await Promise.all([writeFirst(0, { kind: "start" }), writeSecond(0, { kind: "start" })]);
    await Promise.all([
      writeFirst(1, { kind: "begin_normal", teamId: team.id }),
      writeSecond(1, { kind: "begin_normal", teamId: team.id })
    ]);
    const shot = { kind: "shot", outcome: "make", playerId: team.players[0]!.id } as const;
    const [, otherShot] = await Promise.all([writeFirst(2, shot), writeSecond(2, shot)]);

    await writeFirst(3, { kind: "finalize" });

    expect((await reader.findMatch(first.id))?.match).toMatchObject({ status: "final", winner: { id: team.publicKey } });
    expect((await reader.findMatch(second.id))?.match).toMatchObject({ status: "in_progress", scoreAvailability: "partial" });
    const otherInput = await database.query(`
      SELECT match.status, match.score_availability, match.revision_id, match.disposition,
             match.blocking_reason, source.input -> 'liveSource' AS live_source
      FROM engine_active_pod_standing_calculations active
      JOIN engine_standing_calculation_matches match ON match.calculation_id = active.calculation_id
      JOIN engine_standing_calculations calculation ON calculation.id = active.calculation_id
      JOIN LATERAL jsonb_array_elements(calculation.calculation_input -> 'matches') source(input)
        ON source.input ->> 'matchId' = match.match_id::text
      WHERE active.tournament_id = $1::uuid AND active.pod_id = $2::uuid AND match.match_id = $3::uuid
    `, [fixture.tournamentId, first.podId, second.id]);
    expect(otherInput.rows).toEqual([{
      status: "in_progress", score_availability: "partial", revision_id: null,
      disposition: "blocking", blocking_reason: "in_progress",
      live_source: { sessionId: otherShot.receipt.stateAfterCommand.sessionId, currentVersion: 3 }
    }]);
  });

  it("projects pod final and forfeit winners from active revision teams", async () => {
    const fixture = await createPublishedFixture();
    const finalRevisionId = await seedResolvedMatch(
      database, fixture, 0, "final", 1200
    );
    const forfeitRevisionId = await seedResolvedMatch(
      database, fixture, 1, "forfeited", 1210
    );
    await new TournamentEngineTransactionManager(database).run((transaction) =>
      new PostgresCanonicalStatisticRepository(database)
        .refreshActiveRevisionsInTransaction({
          tournamentId: fixture.tournamentId,
          rulesVersion: 1,
          calculatedAt: "2027-01-03T00:01:00.000Z",
          revisions: [
            { matchId: fixture.matches[0]!.id, revisionId: finalRevisionId },
            { matchId: fixture.matches[1]!.id, revisionId: forfeitRevisionId }
          ]
        }, transaction)
    );
    await seedActiveRulesVersionTwo(database, fixture, finalRevisionId);
    await projections.buildAndActivateCanonical({
      tournamentId: fixture.tournamentId,
      expectedTournamentRowVersion: 2,
      createdAt: "2027-02-01T02:00:00.000Z",
      activatedAt: "2027-02-01T02:00:01.000Z",
      audit: audit(115, "canonical_projection_activated")
    });

    const payloads = await database.query<{
      match_public_key: string;
      status: string;
      winner_id: string;
      scores: Array<number | null>;
      player_count: number;
      statistic_count: number;
      box_score_row_count: number | null;
      team_makes: number | null;
    }>(`
      SELECT match_public_key, detail_payload ->> 'status' AS status,
             detail_payload -> 'winner' ->> 'id' AS winner_id,
             ARRAY(SELECT (participant ->> 'score')::integer
               FROM jsonb_array_elements(detail_payload -> 'participants') participant
               ORDER BY (participant ->> 'side')::integer) AS scores,
             (SELECT count(*)::integer
              FROM jsonb_array_elements(detail_payload -> 'participants') participant,
                   jsonb_array_elements(participant -> 'players')) AS player_count,
             jsonb_array_length(detail_payload -> 'statistics') AS statistic_count,
             jsonb_array_length(detail_payload -> 'boxScore' -> 'rows')
               AS box_score_row_count,
             (SELECT (statistic -> 'values' ->> 'makes')::integer
              FROM jsonb_array_elements(detail_payload -> 'statistics') statistic
              WHERE statistic ->> 'scope' = 'match'
                AND statistic -> 'subject' ->> 'id' = 'team-1'
              LIMIT 1) AS team_makes
      FROM engine_public_match_projection_payloads
      WHERE tournament_id = $1::uuid AND projection_version = 1
      ORDER BY match_public_key
    `, [fixture.tournamentId]);
    expect(payloads.rows.map((row) => ({
      status: row.status,
      winnerId: row.winner_id,
      scores: row.scores,
      playerCount: row.player_count,
      statisticCount: row.statistic_count,
      boxScoreRowCount: row.box_score_row_count,
      teamMakes: row.team_makes
    }))).toEqual(expect.arrayContaining([{
      status: "final",
      winnerId: expect.stringMatching(/^team-/),
      scores: [1, 0],
      playerCount: 4,
      statisticCount: 1,
      boxScoreRowCount: 1,
      teamMakes: 99
    }, {
      status: "forfeited",
      winnerId: expect.stringMatching(/^team-/),
      scores: [null, null],
      playerCount: 4,
      statisticCount: 0,
      boxScoreRowCount: null,
      teamMakes: null
    }]));
    const finalPayload = payloads.rows.find((row) => row.status === "final");
    expect(finalPayload?.statistic_count).toBeGreaterThan(0);
    expect(finalPayload?.box_score_row_count).toBeGreaterThan(0);
  });

  it("pins old payloads and refreshes scheduled matches with the current roster", async () => {
    const fixture = await createPublishedFixture();
    await projections.buildAndActivateCanonical({
      tournamentId: fixture.tournamentId,
      expectedTournamentRowVersion: 2,
      createdAt: "2027-02-02T00:00:00.000Z",
      activatedAt: "2027-02-02T00:00:01.000Z",
      audit: audit(102, "canonical_projection_activated")
    });
    await rosters.replacePlayer({
      tournamentId: fixture.tournamentId,
      teamId: fixture.teamIds[0],
      expectedTournamentRowVersion: 2,
      replacedMembershipId: fixture.membershipIds[0],
      replacement: {
        id: stable(1090, "tournament_player"),
        publicKey: "player-replacement",
        displayName: "Replacement Player",
        membershipId: stable(1091, "roster_membership"),
        membershipPublicKey: "membership-replacement",
        rosterSlot: 1
      },
      effectiveAt: "2027-02-02T01:00:00.000Z",
      reason: "Sanitized replacement",
      actorId: "administrator-1",
      audit: audit(103, "roster_player_replaced")
    });
    const second = await projections.buildAndActivateCanonical({
      tournamentId: fixture.tournamentId,
      expectedTournamentRowVersion: 3,
      createdAt: "2027-02-02T02:00:00.000Z",
      activatedAt: "2027-02-02T02:00:01.000Z",
      audit: audit(104, "canonical_projection_activated")
    });

    expect(second.rowVersion).toBe(3);
    expect(second.changedMatchIds).toContain(fixture.matchPublicKeys[0]);
    const versions = await database.query<{
      projection_version: string;
      players: string[];
    }>(`
      SELECT projection_version::text,
             ARRAY(
               SELECT player ->> 'id'
               FROM jsonb_array_elements(detail_payload -> 'participants') participant,
                    jsonb_array_elements(participant -> 'players') player
               ORDER BY player ->> 'id'
             ) AS players
      FROM engine_public_match_projection_payloads
      WHERE tournament_id = $1::uuid AND match_public_key = $2
      ORDER BY projection_version
    `, [fixture.tournamentId, fixture.matchPublicKeys[0]]);
    expect(versions.rows[0]?.players).toContain("player-1");
    expect(versions.rows[1]?.players).toContain("player-replacement");
  });

  it("reactivates an immutable old version as an audited rollback", async () => {
    const fixture = await createPublishedFixture();
    await projections.buildAndActivateCanonical({
      tournamentId: fixture.tournamentId,
      expectedTournamentRowVersion: 2,
      createdAt: "2027-02-03T00:00:00.000Z",
      activatedAt: "2027-02-03T00:00:01.000Z",
      audit: audit(105, "canonical_projection_activated")
    });
    await rosters.replacePlayer({
      tournamentId: fixture.tournamentId,
      teamId: fixture.teamIds[0],
      expectedTournamentRowVersion: 2,
      replacedMembershipId: fixture.membershipIds[0],
      replacement: {
        id: stable(1092, "tournament_player"),
        publicKey: "rollback-replacement",
        displayName: "Rollback Replacement",
        membershipId: stable(1093, "roster_membership"),
        membershipPublicKey: "rollback-membership",
        rosterSlot: 1
      },
      effectiveAt: "2027-02-03T00:30:00.000Z",
      reason: "Create a distinct projection source",
      actorId: "administrator-1",
      audit: audit(110, "roster_player_replaced")
    });
    await projections.buildAndActivateCanonical({
      tournamentId: fixture.tournamentId,
      expectedTournamentRowVersion: 3,
      createdAt: "2027-02-03T01:00:00.000Z",
      activatedAt: "2027-02-03T01:00:01.000Z",
      audit: audit(106, "canonical_projection_activated")
    });
    await projections.reactivateCanonical({
      tournamentId: fixture.tournamentId,
      version: 1,
      expectedTournamentRowVersion: 3,
      activatedAt: "2027-02-03T02:00:00.000Z",
      reason: "Restore prior qualified projection",
      audit: audit(107, "canonical_projection_rolled_back")
    });

    const active = await database.query<{
      projection_version: string;
      action: string;
      reason: string;
      payload_count: string;
    }>(`
      SELECT active.projection_version::text, activation.action,
             activation.reason,
             (SELECT count(*)::text
              FROM engine_public_tournament_projection_payloads payload
              WHERE payload.tournament_id = active.tournament_id) AS payload_count
      FROM engine_active_projection_versions active
      JOIN engine_public_projection_activations activation
        ON activation.tournament_id = active.tournament_id
       AND activation.projection_version = active.projection_version
       AND activation.action = 'rollback'
      WHERE active.tournament_id = $1::uuid
    `, [fixture.tournamentId]);
    expect(active.rows[0]).toEqual({
      projection_version: "1",
      action: "rollback",
      reason: "Restore prior qualified projection",
      payload_count: "2"
    });
  });

  it("rejects partial activation and late inserts while preserving the old pointer", async () => {
    const fixture = await createPublishedFixture();
    await projections.buildAndActivateCanonical({
      tournamentId: fixture.tournamentId,
      expectedTournamentRowVersion: 2,
      createdAt: "2027-02-04T00:00:00.000Z",
      activatedAt: "2027-02-04T00:00:01.000Z",
      audit: audit(108, "canonical_projection_activated")
    });
    await expect(database.query(`
      INSERT INTO engine_public_tournament_projection_payloads
      SELECT * FROM engine_public_tournament_projection_payloads
      WHERE tournament_id = $1::uuid AND projection_version = 1
    `, [fixture.tournamentId])).rejects.toThrow(/only while building/i);
    await expect(database.query(`
      UPDATE engine_projection_versions SET source_digest = $2
      WHERE tournament_id = $1::uuid AND version = 1
    `, [fixture.tournamentId, "d".repeat(64)]))
      .rejects.toThrow(/source headers are immutable/i);
    await expect(database.query(`
      UPDATE engine_active_projection_versions
      SET activated_at = activated_at + interval '1 second'
      WHERE tournament_id = $1::uuid
    `, [fixture.tournamentId])).rejects.toThrow(/active public projection/i);

    await database.query(`
      INSERT INTO engine_projection_versions (
        tournament_id, version, status, payload_schema_version,
        source_digest, source_tournament_row_version, source_pointers,
        created_at, metadata
      ) VALUES ($1::uuid, 2, 'building', 2, $2, 2, '{}'::jsonb, $3, '{}'::jsonb)
    `, [fixture.tournamentId, "f".repeat(64), "2027-02-04T01:00:00.000Z"]);
    await database.query(`
      INSERT INTO engine_public_tournament_projection_payloads (
        tournament_id, projection_version, tournament_public_key,
        visibility, lifecycle, year, tournament_summary, tournament_detail,
        tournament_summary_digest, tournament_detail_digest, match_count,
        source_tournament_row_version, source_pointers, created_at
      ) VALUES (
        $1::uuid, 2, 'projection-2027', 'public', 'setup_published', 2027,
        '{}'::jsonb, '{}'::jsonb, $2, $2, 1, 2, '{}'::jsonb, $3
      )
    `, [fixture.tournamentId, "e".repeat(64), "2027-02-04T01:00:00.000Z"]);
    await database.query(`
      UPDATE engine_projection_versions SET status = 'ready', ready_at = $2
      WHERE tournament_id = $1::uuid AND version = 2
    `, [fixture.tournamentId, "2027-02-04T01:00:01.000Z"]);

    await expect(projections.activate({
      tournamentId: fixture.tournamentId,
      version: 2,
      expectedTournamentRowVersion: 2,
      activatedAt: "2027-02-04T01:00:02.000Z",
      audit: audit(109, "partial_projection_activation_rejected")
    })).rejects.toThrow(/active public projection/i);
    expect(await activeVersion(database, fixture.tournamentId)).toBe("1");
  });

  it("serializes concurrent builds and rejects the unchanged loser", async () => {
    const fixture = await createPublishedFixture();
    const outcomes = await Promise.allSettled([
      projections.buildAndActivateCanonical({
        tournamentId: fixture.tournamentId,
        expectedTournamentRowVersion: 2,
        createdAt: "2027-02-05T00:00:00.000Z",
        activatedAt: "2027-02-05T00:00:01.000Z",
        audit: audit(111, "canonical_projection_activated")
      }),
      projections.buildAndActivateCanonical({
        tournamentId: fixture.tournamentId,
        expectedTournamentRowVersion: 2,
        createdAt: "2027-02-05T00:00:02.000Z",
        activatedAt: "2027-02-05T00:00:03.000Z",
        audit: audit(112, "canonical_projection_activated")
      })
    ]);

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find((outcome) => outcome.status === "rejected");
    expect(rejected).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({
        message: expect.stringMatching(/already active|could not serialize/i)
      })
    });
    expect(await activeVersion(database, fixture.tournamentId)).toBe("1");
    expect(await database.query<{ count: string }>(`
      SELECT count(*)::text AS count FROM engine_projection_versions
      WHERE tournament_id = $1::uuid
    `, [fixture.tournamentId])).toMatchObject({ rows: [{ count: "1" }] });
  });

  it("publishes setup with v2 active before notifying and rolls back on build failure", async () => {
    const fixture = createFixture();
    let notification: unknown;
    const integratedSetup = new PostgresTournamentSetupRepository(
      database,
      undefined,
      projections,
      (result) => { notification = result; }
    );
    await integratedSetup.createDraft(fixture.input);
    await integratedSetup.publishSetup({
      tournamentId: fixture.tournamentId,
      expectedRowVersion: 1,
      expectedPreviewDigest: fixture.previewDigest,
      visibility: "public",
      publishedAt: "2027-02-06T00:00:00.000Z",
      audit: audit(113, "tournament_setup_published")
    });
    expect(notification).toMatchObject({
      publicTournamentId: "projection-2027",
      projectionVersion: 1
    });
    expect(await activeVersion(database, fixture.tournamentId)).toBe("1");

    await clearFixture(database);
    const failing = createFixture();
    await integratedSetup.createDraft(failing.input);
    await database.query(`
      INSERT INTO engine_projection_versions (
        tournament_id, version, status, payload_schema_version,
        source_digest, created_at, ready_at, activated_at, metadata
      ) VALUES ($1::uuid, 9, 'active', 1, $2, $3, $3, $3, '{}'::jsonb)
    `, [failing.tournamentId, "c".repeat(64), "2027-02-06T01:00:00.000Z"]);
    await database.query(`
      INSERT INTO engine_active_projection_versions (
        tournament_id, projection_version, activated_at
      ) VALUES ($1::uuid, 9, $2)
    `, [failing.tournamentId, "2027-02-06T01:00:00.000Z"]);
    await database.query(`
      CREATE FUNCTION test_fail_public_projection_build()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected public projection build failure'; END;
      $$
    `);
    await database.query(`
      CREATE TRIGGER test_fail_public_projection_build
      BEFORE INSERT ON engine_public_tournament_projection_payloads
      FOR EACH ROW EXECUTE FUNCTION test_fail_public_projection_build()
    `);
    try {
      await expect(integratedSetup.publishSetup({
        tournamentId: failing.tournamentId,
        expectedRowVersion: 1,
        expectedPreviewDigest: failing.previewDigest,
        visibility: "public",
        publishedAt: "2027-02-06T02:00:00.000Z",
        audit: audit(114, "tournament_setup_published")
      })).rejects.toThrow("injected public projection build failure");
    } finally {
      await database.query(`
        DROP TRIGGER test_fail_public_projection_build
          ON engine_public_tournament_projection_payloads
      `);
      await database.query("DROP FUNCTION test_fail_public_projection_build()")
    }
    expect(await activeVersion(database, failing.tournamentId)).toBe("9");
    expect(await database.query<{ lifecycle: string; matches: string }>(`
      SELECT tournament.lifecycle, count(match.id)::text AS matches
      FROM engine_tournaments tournament
      LEFT JOIN engine_matches match ON match.tournament_id = tournament.id
      WHERE tournament.id = $1::uuid GROUP BY tournament.id
    `, [failing.tournamentId])).toMatchObject({
      rows: [{ lifecycle: "draft_setup", matches: "0" }]
    });
  });

  async function createPublishedFixture(gamesPerPair = 1) {
    const fixture = createFixture(gamesPerPair);
    await setup.createDraft(fixture.input);
    await setup.publishSetup({
      tournamentId: fixture.tournamentId,
      expectedRowVersion: 1,
      expectedPreviewDigest: fixture.previewDigest,
      visibility: "public",
      publishedAt: "2027-01-02T00:00:00.000Z",
      audit: audit(100, "tournament_setup_published")
    });
    return fixture;
  }
});

async function claimNativeMatch(
  repository: PostgresLiveScoringRepository,
  principal: ScorekeeperPrincipal,
  tournamentId: string,
  matchId: string
) {
  const claim = await repository.claim({ principal, tournamentId, matchId, leaseSeconds: 120 });
  if (!claim.acquired) throw new Error("The fixture's match could not be claimed.");
  return (expectedVersion: number, action: LiveScoringCommand["action"], commandId = randomUUID()) =>
    repository.submitCommandWithOutcome({
      principal,
      sessionId: claim.session.sessionId,
      command: { commandId, expectedVersion, action, fencingToken: claim.lease.fencingToken }
    });
}

async function assignFixtureScorekeeper(
  database: PostgresDatabase,
  tournamentId: string
): Promise<{ principal: ScorekeeperPrincipal; bearerToken: string }> {
  const administratorId = randomUUID();
  const scorekeeperId = randomUUID();
  const sessionId = randomUUID();
  const loginName = `scorer-${scorekeeperId}`;
  const displayName = "Projection Scorekeeper";
  const authenticatedAt = new Date(Date.now() - 60_000).toISOString();
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const token = new ScorekeeperSecurityTokens(loadScorekeeperSecurityConfig({ NODE_ENV: "test" })).issue("session");
  await database.query(`
    INSERT INTO admin_accounts (id, login_name, normalized_login_name, display_name, created_at, updated_at)
    VALUES ($1, $2, $2, 'Projection Administrator', $3, $3)
  `, [administratorId, `admin-${administratorId}`, authenticatedAt]);
  await database.query(`
    INSERT INTO scorekeeper_accounts (
      id, login_name, normalized_login_name, display_name, created_by_admin_id, created_at, updated_at
    ) VALUES ($1, $2, $2, $3, $4, $5, $5)
  `, [scorekeeperId, loginName, displayName, administratorId, authenticatedAt]);
  await database.query(`
    INSERT INTO scorekeeper_account_credentials (scorekeeper_id, hash_algorithm, hash_version, password_hash, updated_at)
    VALUES ($1, 'scrypt', 1, 'synthetic-fixture-hash', $2)
  `, [scorekeeperId, authenticatedAt]);
  await database.query(`
    INSERT INTO scorekeeper_sessions (
      id, scorekeeper_id, token_hash, credential_version, created_at, last_seen_at, idle_expires_at, expires_at
    ) VALUES ($1, $2, $3, 1, $4, $4, $5, $5)
  `, [sessionId, scorekeeperId, token.hash, authenticatedAt, expiresAt]);
  await database.query(`
    INSERT INTO scorekeeper_assignments (id, scorekeeper_id, scope_kind, tournament_id, granted_by_admin_id, granted_at)
    VALUES ($1, $2, 'tournament', $3, $4, $5)
  `, [randomUUID(), scorekeeperId, tournamentId, administratorId, authenticatedAt]);
  return {
    principal: { scorekeeperId, loginName, displayName, sessionId, authenticatedAt, expiresAt },
    bearerToken: token.raw
  };
}

async function seedActiveRulesVersionTwo(
  database: PostgresDatabase,
  fixture: ReturnType<typeof createFixture>,
  revisionId: string
): Promise<void> {
  const matchRunId = rawUuid(1250);
  const aggregateRunId = rawUuid(1251);
  const createdAt = "2027-01-03T00:02:00.000Z";
  await database.query(`
    INSERT INTO engine_statistic_runs (
      id, tournament_id, input_digest, rules_version, created_at, metadata
    ) VALUES
      ($1::uuid, $3::uuid, $4, 2, $6, '{}'::jsonb),
      ($2::uuid, $3::uuid, $5, 2, $6, '{}'::jsonb)
  `, [
    matchRunId,
    aggregateRunId,
    fixture.tournamentId,
    "8".repeat(64),
    "9".repeat(64),
    createdAt
  ]);
  await database.query(`
    INSERT INTO engine_canonical_statistic_run_scopes (
      statistic_run_id, tournament_id, run_kind, match_id, revision_id,
      rules_version, created_at, metadata
    ) VALUES
      ($1::uuid, $3::uuid, 'match_revision', $4::uuid, $5::uuid,
       2, $6, '{}'::jsonb),
      ($2::uuid, $3::uuid, 'tournament_aggregate', NULL, NULL,
       2, $6, '{}'::jsonb)
  `, [
    matchRunId,
    aggregateRunId,
    fixture.tournamentId,
    fixture.matches[0]!.id,
    revisionId,
    createdAt
  ]);
  await database.query(`
    INSERT INTO engine_canonical_statistic_values (
      id, tournament_id, statistic_run_id, scope, match_id, pod_id, stage,
      subject_type, subject_id, metric, numerator, denominator, value, metadata
    ) VALUES (
      $1::uuid, $2::uuid, $3::uuid, 'match', $4::uuid, NULL, 'pod',
      'team', $5::uuid, 'makes', 99, NULL, 99, '{}'::jsonb
    )
  `, [
    rawUuid(1252),
    fixture.tournamentId,
    matchRunId,
    fixture.matches[0]!.id,
    fixture.teamIds[0]
  ]);
  await database.query(`
    UPDATE engine_active_tournament_statistic_runs
    SET statistic_run_id = $2::uuid, rules_version = 2, activated_at = $3
    WHERE tournament_id = $1::uuid
  `, [fixture.tournamentId, aggregateRunId, createdAt]);
}

async function activeVersion(database: PostgresDatabase, tournamentId: string) {
  return (await database.query<{ projection_version: string }>(`
    SELECT projection_version::text FROM engine_active_projection_versions
    WHERE tournament_id = $1::uuid
  `, [tournamentId])).rows[0]?.projection_version;
}

function createFixture(gamesPerPair = 1) {
  const tournamentId = stable(1001, "tournament");
  const podIds = [stable(1010, "pod"), stable(1011, "pod")] as const;
  const teamIds = [1020, 1021, 1022, 1023].map((id) =>
    stable(id, "tournament_team")
  );
  const playerIds = Array.from({ length: 8 }, (_, index) =>
    stable(1030 + index, "tournament_player")
  );
  const membershipIds = Array.from({ length: 8 }, (_, index) =>
    stable(1050 + index, "roster_membership")
  );
  const configuration = copyTournamentConfiguration({
    formatVersion: TOURNAMENT_FORMAT_VERSION,
    formatType: POD_AND_SINGLE_ELIMINATION_FORMAT,
    teamCount: 4,
    podCount: 2,
    podSizes: [2, 2],
    playersPerTeam: 2,
    gamesPerPair,
    qualifiersPerPod: 1,
    bracketSize: 2,
    allowByes: false,
    standingsRules: OFFICIAL_STANDINGS_RULES
  });
  const pods = podIds.map((id, index) => ({
    id,
    publicKey: `pod-${index + 1}`,
    name: `Pod ${index + 1}`,
    normalizedName: `pod ${index + 1}`,
    sequence: index + 1
  }));
  const teams = teamIds.map((id, index) => ({
    id,
    publicKey: `team-${index + 1}`,
    name: `Team ${index + 1}`,
    normalizedName: `team ${index + 1}`,
    sequence: index + 1,
    podId: podIds[Math.floor(index / 2)] as typeof podIds[number],
    initialSeed: index % 2 + 1,
    players: [0, 1].map((offset) => {
      const playerIndex = index * 2 + offset;
      return {
        id: playerIds[playerIndex],
        publicKey: `player-${playerIndex + 1}`,
        displayName: `Player ${playerIndex + 1}`,
        membershipId: membershipIds[playerIndex],
        membershipPublicKey: `membership-${playerIndex + 1}`,
        rosterSlot: offset + 1
      };
    })
  }));
  const input = {
    tournament: {
      id: tournamentId,
      publicKey: "projection-2027",
      gameType: "ruski",
      year: 2027,
      name: "Projection Tournament",
      visibility: "public" as const
    },
    configuration,
    pods,
    teams,
    createdAt: "2027-01-01T00:00:00.000Z",
    audit: audit(99, "tournament_draft_created")
  };
  const setup = {
    tournamentId,
    teams: teams.map((team) => ({
      id: team.id,
      name: team.name,
      playerIds: team.players.map((player) => player.id)
    })),
    pods: pods.map((pod) => ({
      id: pod.id,
      name: pod.name,
      sequence: pod.sequence,
      teamAssignments: teams.filter((team) => team.podId === pod.id)
        .map((team) => ({ teamId: team.id, initialSeed: team.initialSeed }))
    }))
  };
  const preview = createTournamentSetupPreview(configuration, setup, 1);
  const previewDigest = preview.digest;
  if (previewDigest === null) throw new Error("Projection fixture is invalid.");
  return {
    input,
    tournamentId,
    teamIds,
    membershipIds,
    previewDigest,
    matchPublicKeys: preview.matches.map((match) => match.id),
    matches: preview.matches
  };
}

async function seedResolvedMatch(
  database: PostgresDatabase,
  fixture: ReturnType<typeof createFixture>,
  matchIndex: number,
  status: "final" | "forfeited",
  idBase: number
): Promise<string> {
  const match = fixture.matches[matchIndex];
  if (match === undefined) throw new Error("Resolved match fixture is missing.");
  const revisionId = stable(idBase, "match_revision");
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
    INSERT INTO engine_match_revisions (
      id, tournament_id, match_id, public_key, revision_number,
      status, score_availability, reason, source_adapter, actor_id,
      created_at, metadata
    ) VALUES (
      $1::uuid, $2::uuid, $3::uuid, $4, 1, $5, $6,
      'operator_resolution', 'operator_correction', 'administrator-1', $7,
      '{}'::jsonb
    )
  `, [
    revisionId,
    fixture.tournamentId,
    match.id,
    `revision-${idBase}`,
    status,
    status === "final" ? "complete" : "not_applicable",
    "2027-01-03T00:00:00.000Z"
  ]);
    for (const [sideIndex, teamId] of match.participantTeamIds.entries()) {
      const team = fixture.input.teams.find((item) => item.id === teamId);
      if (team === undefined) throw new Error("Resolved match team is missing.");
      const side = sideIndex + 1;
      await client.query(`
      INSERT INTO engine_match_revision_teams (
        tournament_id, revision_id, side_number, team_id, score,
        result, display_name_at_revision, metadata
      ) VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5, $6, $7, '{}'::jsonb)
    `, [
      fixture.tournamentId,
      revisionId,
      side,
      team.id,
      status === "final" ? side === 1 ? 1 : 0 : null,
      side === 1 ? "win" : status === "forfeited" ? "forfeited" : "loss",
      team.name
    ]);
      for (const player of team.players) {
        await client.query(`
        INSERT INTO engine_match_revision_players (
          tournament_id, revision_id, side_number, team_id, player_id,
          roster_membership_id, roster_slot, display_name_at_revision, metadata
        ) VALUES (
          $1::uuid, $2::uuid, $3, $4::uuid, $5::uuid,
          $6::uuid, $7, $8, '{}'::jsonb
        )
        `, [
          fixture.tournamentId,
          revisionId,
          side,
          team.id,
          player.id,
          player.membershipId,
          player.rosterSlot,
          player.displayName
        ]);
      }
    }
    if (status === "final") {
      for (const [sideIndex, teamId] of match.participantTeamIds.entries()) {
        const team = fixture.input.teams.find((item) => item.id === teamId);
        if (team === undefined) throw new Error("Scoring team is missing.");
        const eventId = stable(idBase + sideIndex + 1, "scoring_event");
        await client.query(`
          INSERT INTO engine_match_events (
            id, tournament_id, revision_id, sequence, event_type,
            team_id, player_id, created_at, metadata
          ) VALUES (
            $1::uuid, $2::uuid, $3::uuid, $4, 'shot_attempt',
            $5::uuid, $6::uuid, $7, '{}'::jsonb
          )
        `, [
          eventId,
          fixture.tournamentId,
          revisionId,
          sideIndex + 1,
          team.id,
          team.players[0]?.id,
          "2027-01-03T00:00:00.000Z"
        ]);
        await client.query(`
          INSERT INTO engine_shot_attempts (
            event_id, outcome, cup_delta
          ) VALUES ($1::uuid, $2, $3)
        `, [eventId, sideIndex === 0 ? "make" : "miss", sideIndex === 0 ? 1 : 0]);
      }
    }
    await client.query(`
    UPDATE engine_matches
    SET active_revision_id = $3::uuid, status = $4,
        score_availability = $5, participants_frozen_at = $6,
        started_at = $6, ended_at = $6, row_version = row_version + 1,
        updated_at = $6
    WHERE tournament_id = $1::uuid AND id = $2::uuid
  `, [
    fixture.tournamentId,
    match.id,
    revisionId,
    status,
    status === "final" ? "complete" : "not_applicable",
    "2027-01-03T00:00:00.000Z"
    ]);
    await client.query("COMMIT");
    return revisionId;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function audit(sequence: number, commandType: string): EngineAuditCommand {
  return {
    eventId: rawUuid(sequence),
    commandType,
    actor: { kind: "administrator", id: "administrator-1" },
    occurredAt: "2027-01-01T00:00:00.000Z"
  };
}

function stable<Kind extends StableUuidKind>(sequence: number, kind: Kind) {
  return parseStableUuid(rawUuid(sequence), kind);
}

function rawUuid(sequence: number): string {
  return `00000000-0000-4000-8000-${sequence.toString().padStart(12, "0")}`;
}
