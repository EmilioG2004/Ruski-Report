'use strict';

// Synthetic adjudication only. The operator discovers that the scorekeeper
// attributed both sides backwards. Keep every original command, replay the
// action sequence against opposite roster slots, and publish a new revision.
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {createRequire} = require('node:module');
const {resolve} = require('node:path');
const engine = createRequire(resolve(__dirname, '../../../backend/dist/tournament-engine/index.js'));
const {TournamentEngineTransactionManager} = engine('./persistence/engine-transaction.manager');
const {engineExecutor} = engine('./persistence/postgres-engine-executor');
const {PostgresMatchWriterRepository} = engine('./persistence/postgres-match-writer.repository');
const {PostgresMatchRevisionRepository} = engine('./persistence/postgres-match-revision.repository');
const {PostgresCanonicalStatisticRepository} = engine('./persistence/postgres-canonical-statistic.repository');
const {PostgresTournamentProgressionRepository} = engine('./persistence/postgres-tournament-progression.repository');
const {RUSKI_CANONICAL_SCORING_RULES_VERSION} = engine('./scoring/contracts');
const {createLiveScoringState, applyLiveScoringAction} = engine('./scoring/live');
const {canonicalSha256} = engine('./workbook/canonical-json');

function swapSides({session, commands}) {
  const roster = session.state.roster;
  const opposite = new Map();
  roster.teams.forEach((team, i) => {
    const other = roster.teams[1 - i];
    opposite.set(team.teamId, other.teamId);
    for (const player of team.players) {
      const counterpart = other.players.find(p => p.rosterSlot === player.rosterSlot);
      opposite.set(player.playerId, counterpart.playerId);
    }
  });

  let state = createLiveScoringState(session.sessionId);
  const frames = new Map(), events = new Map();
  for (const {action, occurredAt} of commands) {
    const corrected = {...action};
    if (action.teamId) corrected.teamId = opposite.get(action.teamId);
    if (action.playerId) corrected.playerId = opposite.get(action.playerId);
    const step = applyLiveScoringAction({
      state, action: corrected, commandId: randomUUID(), occurredAt, expectedVersion: state.version,
      ...(action.kind === 'start' ? {startRoster: roster} : {}),
      ...(action.kind === 'undo' ? {targetUndoFrame: frames.get(action.targetSequence)} : {})
    });
    state = step.state;
    if (step.canonicalEvent) events.set(state.version, step.canonicalEvent);
    if (step.undoFrame) frames.set(state.version, step.undoFrame);
    if (step.voidInstruction) events.delete(step.voidInstruction.targetSequence);
  }
  const {winnerTeamId, scores} = state.result;
  assert.equal(winnerTeamId, opposite.get(session.state.result.winnerTeamId));
  const teams = roster.teams.map(({teamId, displayName, side, players}) => ({
    teamId, displayName, sideNumber: side, players,
    result: teamId === winnerTeamId ? 'win' : 'loss',
    score: scores.find(s => s.teamId === teamId).score
  }));
  return {teams, events: [...events.values()], winnerTeamId};
}

async function correctFinal(database, projections, adminId, input) {
  const {tournamentId, matchId, finalizedRevisionId: previousRevisionId} = input.session;
  assert(previousRevisionId && input.projection.revisionId === previousRevisionId,
    'Correction requires an active M7 final');
  const {teams, events, winnerTeamId} = swapSides(input);
  const revisionId = randomUUID();
  const actor = {kind: 'administrator', id: adminId};
  const occurredAt = new Date().toISOString();
  const confirmationDigest = canonicalSha256({matchId, previousRevisionId, teams, events});
  const audit = commandType => ({eventId: randomUUID(), commandType, actor, occurredAt,
    details: {matchId, revisionId, previousRevisionId, confirmationDigest}});
  const writer = new PostgresMatchWriterRepository(database);
  const holderId = 'operator:' + revisionId;
  return new TournamentEngineTransactionManager(database).run(async tx => {
    const executor = engineExecutor(database, tx);
    const lease = await writer.acquireInTransaction({
      tournamentId, matchId, mode: 'operator_correction', holderId, acquiredAt: occurredAt,
      expiresAt: new Date(Date.now() + 30000).toISOString()
    }, tx);
    assert(lease.acquired, 'The synthetic live writer has not released its lease');
    const {fencingToken} = lease;
    const match = (await executor.query(
      'SELECT row_version FROM engine_matches WHERE id = $1', [matchId])).rows[0];
    await new PostgresMatchRevisionRepository(database).activateRevisionInTransaction({
      tournamentId, matchId, expectedMatchRowVersion: Number(match.row_version),
      revision: {id: revisionId, publicKey: 'correction-' + revisionId, revisionNumber: 2,
        previousRevisionId, status: 'final', scoreAvailability: 'complete', reason: 'correction',
        sourceAdapter: 'operator_correction', actorId: adminId, createdAt: occurredAt,
        correctionReason: 'Synthetic rehearsal of reversed side attribution', confirmationDigest},
      teams, events, writerFence: {mode: 'operator_correction', holderId, fencingToken, checkedAt: occurredAt},
      audit: audit('match_revision_corrected')
    }, tx);
    await new PostgresCanonicalStatisticRepository(database).refreshActiveRevisionsInTransaction({
      tournamentId, revisions: [{matchId, revisionId}], calculatedAt: occurredAt,
      rulesVersion: RUSKI_CANONICAL_SCORING_RULES_VERSION
    }, tx);
    await new PostgresTournamentProgressionRepository(database).refreshProgressionAfterRevisionInTransaction({
      tournamentId, matchId, revisionId, confirmationDigest, actor, occurredAt
    }, tx);
    const tournament = (await executor.query(
      'SELECT row_version FROM engine_tournaments WHERE id = $1', [tournamentId])).rows[0];
    const {projectionVersion} = await projections.buildAndActivateCanonicalInTransaction({
      tournamentId, expectedTournamentRowVersion: Number(tournament.row_version),
      createdAt: occurredAt, activatedAt: occurredAt, audit: audit('canonical_projection_activated')
    }, tx);
    assert(await writer.releaseInTransaction({
      tournamentId, matchId, holderId, fencingToken, releasedAt: new Date().toISOString()
    }, tx));
    return {projectionVersion, revisionId, winnerTeamId};
  });
}

module.exports = {correctFinal};
