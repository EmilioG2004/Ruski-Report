'use strict';
const {randomUUID} = require('node:crypto');
const {setImmediate: later} = require('node:timers/promises');
const assert = require('node:assert/strict');
const {buildGhostHistory} = require('../../../backend/dist/ghost/history');
const {SyntheticGhostPilot} = require('../../../backend/dist/ghost/pilot');
const {liveScoringReceipt} = require('../../../backend/dist/live-scoring/commands/live-scoring-command.mapper');

// An explicitly synthetic earlier final. Team A has never played. The two
// members of B each made five of twelve attempts. No history from the game
// under test, including its future revisions, is available to this function.
function historyFixture(match) {
  const players = ids => ids.map((playerId, i) => ({playerId, rosterSlot: i + 1}));
  const teams = [
    {teamId: match.teamIds[1], players: players(match.playerIds[1])},
    {teamId: randomUUID(), players: players([randomUUID(), randomUUID()])}
  ];
  const events = Array.from({length: 48}, (_, i) => {
    const side = i % 2, turn = Math.floor(i / 2);
    const team = teams[side], make = turn % 5 < 2 && (side === 0 || turn < 16);
    return {id: randomUUID(), sequence: i + 1, type: 'shot_attempt', teamId: team.teamId,
      playerId: team.players[turn % 2].playerId,
      shotAttempt: {outcome: make ? 'make' : 'miss', cupDelta: make ? 1 : 0}};
  });
  return {tournamentId: match.tournamentId, matchId: match.matchId, poolBefore: 2, startOrder: 3,
    identities: match.playerIds[0].map(playerId => ({tournamentId: match.tournamentId,
      playerId, status: 'confirmed_new', commitOrder: 2})),
    history: [{tournamentId: match.tournamentId, matchId: randomUUID(), teams, events,
      stage: 'pod_play', attemptSource: 'canonical', commitOrder: 1,
      revision: {id: randomUUID(), revisionNumber: 1, sourceAdapter: 'in_app_live',
        status: 'final', scoreAvailability: 'complete'}}]};
}

function trial(match, {enabled = false, beforeIssue} = {}) {
  const {tournamentId, matchId, teamIds, sessionId} = match;
  const pilot = new SyntheticGhostPilot({enabled, tournamentId, matchId, beforeIssue});
  const prior = enabled ? historyFixture(match) : null;
  let history, head, currentPin, originalFinal, outcome;
  let generation = 0, busy = false, advancing = false, closed = false;
  let job = Promise.resolve(), failures = 0;
  const score = (status, scoreAvailability, sessionVersion, projectionVersion, scores, winnerTeamId) => ({
    schemaVersion: 1, synthetic: true, tournamentId, matchId, status, scoreAvailability,
    // The correction has a new publication and no active scoring session.
    // Keep the original M7 command count for reconciliation only.
    sessionId: outcome ? null : sessionId,
    sessionVersion, projectionVersion, winnerTeamId,
    teams: teamIds.map((id, i) => ({id, name: match.teamNames[i],
      score: scores.find(s => s.teamId === id)?.score ?? null}))
  });
  head = score('scheduled', 'not_started', match.sessionVersion, match.projectionVersion, [], null);

  function pinInput(pin) {
    if (enabled && !history) {
      // Independent of worker uptime, the receipt at sequence one is the
      // frozen roster. Rehydrate only the pre-Start fixture at its cutoff.
      const receipt = pin.commands[0].receipt;
      assert(receipt.acceptedVersion === 1 && receipt.stateAfterCommand.sessionId === sessionId);
      history = buildGhostHistory({...prior, target:{kind:'start',receipt}});
    }
    return {...pin, history};
  }

  async function capture(ticket, receipt) {
    // The immutable Start receipt and prior exist before any shots. Model
    // and database reads are deferred. A failed worker never rejects a write.
    await later();
    if (ticket !== generation || closed) return;
    const {stateAfterCommand: state} = receipt;
    const totals = state.result.reduction.teams.map(t => t.totals.attempts);
    if (state.version !== 1 && !(totals.length === 2 && [10,20].includes(totals[0]) &&
        totals[0] === totals[1])) return;
    const current = () => !closed && !advancing && ticket === generation;
    const pin = await match.readForWorker(current);
    if (!pin || !current() || pin.projection.sessionVersion !== state.version ||
        pin.projection.projectionVersion !== receipt.projectionVersion) return;
    currentPin = pinInput(pin);
    await pilot.submit(currentPin, current);
  }

  async function commit({commandId, expectedVersion, action}) {
    assert(!closed && !busy && !outcome, 'Rehearsal not writable');
    busy = true;
    // A replay of a previously accepted command cannot advance this head.
    advancing = expectedVersion === head.sessionVersion;
    try {
      const receipt = await match.commit(commandId, expectedVersion, action);
      const wire = liveScoringReceipt(receipt, {tournamentId, matchId});
      // M7 may return the original receipt for a retry of an older command.
      if (receipt.acceptedVersion <= head.sessionVersion) return wire;
      const {stateAfterCommand: state, projectionVersion} = receipt;
      assert.equal(state.version, head.sessionVersion + 1);
      head = score(state.status, state.scoreAvailability, state.version, projectionVersion,
        state.result.scores, state.result.winnerTeamId);
      currentPin = null;
      const ticket = ++generation;
      if (enabled) {
        job = capture(ticket, receipt).catch(() => { failures++; });
      }
      return wire;
    } finally { busy = advancing = false; }
  }

  function preview() {
    if (advancing || closed || !currentPin || outcome) return null;
    const entry = pilot.preview(currentPin);
    if (!entry) return null;
    const {projectionVersion, sessionVersion, checkpoint, modelVersion, probabilities,
      historyAttempts, issuedAt} = entry;
    return {tournamentId, matchId, sessionId, projectionVersion, sessionVersion, checkpoint,
      modelVersion, teamIds: entry.teamIds, probabilities, historyAttempts, issuedAt};
  }

  async function audit() {
    // Audit the entire independent command log even if the worker missed a job.
    const input = pinInput(await match.read());
    assert.equal(input.commands.length, head.sessionVersion);
    assert.equal(new Set(input.commands.map(c => c.receipt.commandId)).size, head.sessionVersion);
    assert.equal(input.session.version, head.sessionVersion);
    assert.equal(input.projection.projectionVersion, head.projectionVersion);
    for (const team of head.teams) {
      assert.equal(input.projection.scores.find(s => s.teamId === team.id).score, team.score);
    }
    const source = originalFinal ?? input;
    const resolved = pilot.resolution(source, outcome);
    if (enabled) {
      assert.equal(resolved?.revisionId, input.projection.revisionId);
      assert.equal(resolved?.winnerTeamId, head.winnerTeamId);
    }
    return {report: pilot.report(source, outcome), failures,
      attempts: input.session.state.result.reduction.match.attempts, commands: input.commands.length};
  }

  async function correct() {
    assert(!closed && !busy && !outcome && head.status === 'final');
    generation++;
    currentPin = null;
    pilot.invalidate();
    originalFinal = pinInput(await match.read());
    const corrected = await match.correct();
    outcome = {status:'final', scoreAvailability:'complete', sameParticipants:true,
      winnerTeamId:corrected.winnerTeamId, revisionId:corrected.revisionId};
    head = score('final', 'complete', head.sessionVersion, corrected.projectionVersion,
      corrected.scores, corrected.winnerTeamId);
  }

  return {commit, score: () => head, preview, audit, correct, settled: () => job,
    async close() {
      closed = true;
      generation++;
      pilot.close();
      currentPin = history = originalFinal = null;
      await match.close();
    }};
}
module.exports = {trial};
