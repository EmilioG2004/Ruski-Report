'use strict';
const assert = require('node:assert/strict');
const {checkpointDetail} = require('./historical.cjs');
const {archiveRows} = require('./pregame-archive.cjs');
const {splitGames, observations, trainLead, trainExtra, score} = require('./live.cjs');
const {summarizeLive} = require('./live-metrics.cjs');

// Only archive-local ordinals and counts leave this adapter. Batches are
// snapshot and stage boundaries, never sheet positions or claimed Start times.
function archiveGames(inputs) {
  const {rows} = archiveRows(inputs);
  const keys = new Set();
  function game(sheet, batch, prototype, winner, teamIds) {
    assert(!keys.has(sheet.name), 'Repeated archive card');
    keys.add(sheet.name);
    const checkpoints = {};
    for (const k of [10, 20]) {
      const detail = checkpointDetail(sheet, k);
      if (!detail) continue;
      winner ??= detail.y;
      assert(winner === detail.y);
      // Both cumulative totals are still below ten. Use the regulation rack
      // as an explicit replay assumption. Never invent possession or phase.
      checkpoints[k] = {cups: detail.cups, remainingCups: detail.cups.map(c => 10 - c),
        phase: null, prototype};
    }
    return {tournamentId: 'snapshot', matchId: String(keys.size).padStart(4, '0'),
      startOrder: batch, finalOrder: batch, teamIds, checkpoints, y: winner};
  }
  return [
    ...inputs.initial.map(sheet => game(sheet, 1)),
    ...inputs.sample.map(({sheet, ids}, i) => {
      const {stage, prototype, y} = rows[i];
      return game(sheet, stage === 'pod' ? 2 : 3, prototype, y, ids);
    })
  ];
}

function compareCheckpoint(model, games, k) {
  const primary = splitGames(games, 2, 4);
  const early = observations(primary.training, k);
  const later = observations(primary.test, k);
  const slope = trainLead(early);
  const frozen = model.LIVE_BASELINE.checkpoints[k];
  assert(early.length === frozen.trainingGames && Math.abs(slope - frozen.slope) < 1e-12,
    'Exported lead coefficient does not reproduce the earlier fit');
  const coefficients = {};
  for (const name of ['remaining', 'interaction', 'possession', 'shot', 'phaseLead']) {
    coefficients[name] = trainExtra(early, slope, name);
  }
  coefficients.fullBlend = 1;
  const main = summarizeLive(k, score(model, later, slope, coefficients));

  // The early cards have no as-of prototype forecast. Fit the extra weight
  // on later pods only, retaining the exact same frozen lead model. Playoffs
  // are a subset of the primary comparison, never a second sample to pool.
  const stage = splitGames(games, 3, 4);
  const pods = observations(stage.training.filter(g => g.startOrder === 2), k);
  const playoffs = observations(stage.test, k);
  const learnedBlend = trainExtra(pods, slope, 'pregame');
  assert(learnedBlend !== null && pods.length + playoffs.length === later.length);
  const blend = summarizeLive(k, score(model, playoffs, slope, {fullBlend: 1, learnedBlend}));
  return {
    slope,
    snapshot: {training: early.length, tested: later.length, coverage: later.length / primary.test.length,
      coefficients, ...main},
    playoffs: {weightTraining: pods.length, tested: playoffs.length, coverage: playoffs.length / stage.test.length,
      learnedBlend, ...blend}
  };
}

function runLiveArchive(model, inputs, replay) {
  const games = archiveGames(inputs);
  const report = {
    version: 'ghost-live-replay-v1', baseline: model.LIVE_BASELINE.version,
    scope: 'retrospective only, legacy later-shot filter, no verified turn or phase',
    coverage: {early: inputs.initial.length, afterSnapshot: inputs.snap.matches.length - inputs.initial.length,
      matched: inputs.sample.length, pods: games.filter(g => g.startOrder === 2).length,
      playoffs: games.filter(g => g.startOrder === 3).length},
    checkpoints: {}
  };
  assert(report.coverage.pods === 21 && report.coverage.playoffs === 11);
  for (const k of [10, 20]) {
    const result = compareCheckpoint(model, games, k);
    const {performance} = result.snapshot;
    for (const [key, old] of [['lead', 'lead'], ['leader60', 'leader60'], ['fullBlend', 'leadPlusPregame']]) {
      const original = replay.live[k][old];
      assert(performance[key].n === original.n);
      for (const loss of ['brier', 'logLoss']) assert(Math.abs(performance[key][loss] - original[loss]) < 1e-12);
    }
    report.checkpoints[k] = result;
  }
  return report;
}

module.exports = {runLiveArchive, compareCheckpoint};
