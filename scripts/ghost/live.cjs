'use strict';
const assert = require('node:assert/strict');
const {fit, logistic, validPair, sum} = require('./metrics.cjs');

// One row per whole game, including both checkpoint states or explicit gaps.
// Use server commit order for native data. Tied orders belong to one batch.
// A result still open at the cutoff cannot train this window.
function splitGames(games, from, until) {
  assert(Number.isSafeInteger(from) && Number.isSafeInteger(until) && from < until,
    'Invalid development window');
  const seen = new Set();
  const training = [], test = [];
  for (const game of games) {
    const {tournamentId, matchId, startOrder, finalOrder} = game;
    const key = JSON.stringify([tournamentId, matchId]);
    assert([tournamentId, matchId].every(id => typeof id === 'string' && id) && !seen.has(key),
      'Missing or duplicate match, including revisions');
    seen.add(key);
    assert(Number.isSafeInteger(startOrder) && startOrder > 0 &&
      (finalOrder === null || (Number.isSafeInteger(finalOrder) && finalOrder >= startOrder)),
      'Unknown or inconsistent chronology');
    if (finalOrder !== null && finalOrder < from) training.push(game);
    if (startOrder >= from && startOrder < until) test.push(game);
  }
  return {training, test};
}

// This adapter requires the actual pinned reader output at the trigger.
// Possession means the team whose shot was recorded, never the suggested next
// shooter. The target and frozen pregame input must use this same A/B order.
function nativeObservation(model, read, checkpoint) {
  const prediction = model.liveBaselines(read, checkpoint);
  if (!prediction.available) return prediction;
  const {state} = read;
  const {cups, remainingCups, phase, turn, teamIds} = state;
  const side = teamIds.indexOf(turn?.teamId);
  const turnSide = side < 0 ? null : side === 0 ? 1 : -1;
  return { ...prediction, observation: {
    cups, remainingCups, phase, turnSide, shotInTurn: turn?.shotInTeamTurn ?? null
  }};
}

// Every added term changes sign on side swap. A raw difference in cups left
// duplicates the lead, so compare their smoothed log ratio instead.
function features({cups, remainingCups, turnSide, shotInTurn, phase, prototype}) {
  const counts = pair => Array.isArray(pair) && pair.length === 2 &&
    [...pair].every(n => Number.isSafeInteger(n) && n >= 0);
  assert(counts(cups), 'Invalid score');
  const lead = cups[0] - cups[1];
  let remaining = null, interaction = null;
  if (remainingCups != null) {
    assert(counts(remainingCups) && remainingCups.every(n => n <= 10), 'Invalid rack');
    const [a, b] = remainingCups;
    remaining = Math.log1p(b) - Math.log1p(a);
    interaction = lead * (1 - (a + b) / 20);
  }
  const possession = [1, -1].includes(turnSide) ? turnSide : null;
  const shot = possession !== null && Number.isSafeInteger(shotInTurn) && shotInTurn > 0 ?
    possession * shotInTurn : null;
  // Development contrast only. Phase is invariant at eligible v1 triggers.
  const phaseLead = phase === 'normal' ? 0 : ['redemption', 'overtime'].includes(phase) ? lead : null;
  const pregame = Number.isFinite(prototype) && prototype > 0 && prototype < 1 ?
    Math.log(prototype / (1 - prototype)) : null;
  return {lead, remaining, interaction, possession, shot, phaseLead, pregame};
}

function observations(games, checkpoint) {
  assert([10, 20].includes(checkpoint), 'Unsupported live checkpoint');
  return games.flatMap(({tournamentId, matchId, teamIds, checkpoints, y, finalOrder}) => {
    const state = checkpoints[checkpoint];
    if (state == null || finalOrder === null) return [];
    assert(y === 0 || y === 1, 'Missing winner');
    assert(state.phase === 'normal' || state.phase === null, 'Unsupported live phase');
    const x = features(state);
    assert(state.cups.every(n => n < 10), 'Rack already cleared');
    if (state.remainingCups != null) {
      assert(state.remainingCups.every((n, i) => n === 10 - state.cups[i]), 'Inconsistent regulation rack');
    }
    return [{tournamentId, matchId, teamIds, checkpoint, x, y}];
  });
}

function trainLead(rows) {
  assert(rows.some(row => row.x.lead !== 0), 'Unidentified lead coefficient');
  return fit(rows.map(({x, y}) => ({x: x.lead, y})));
}

// Freeze beta. Estimate only gamma in logit(p) = beta * lead + gamma * feature.
// An incomplete group never silently changes the cohort for a comparison.
function trainExtra(rows, slope, name) {
  if (!rows.length || rows.some(({x}) => !Number.isFinite(x[name]))) return null;
  if (rows.every(({x}) => x[name] === 0)) return null;
  const samples = rows.map(({x, y}) => ({value: x[name], offset: slope * x.lead, y}));
  assert(samples.every(r => Number.isFinite(r.offset) && (r.y === 0 || r.y === 1)));
  // A large fixed offset can make Newton steps oscillate. With a unit L2
  // penalty the derivative decreases strictly, crossing zero within ±sum |x|.
  let high = sum(samples.map(r => Math.abs(r.value))), low = -high;
  for (let i = 0; i < 64; i++) {
    const gamma = (low + high) / 2;
    let gradient = -gamma;
    for (const {value, offset, y} of samples) gradient += value * (y - logistic(offset + gamma * value));
    if (gradient === 0) return gamma;
    if (gradient > 0) low = gamma;
    else high = gamma;
  }
  return (low + high) / 2;
}

// These records exist only in memory, with separate probabilities per method.
// The outcome is joined after the forecasts, never passed to the predictor.
function predict(model, x, slope, coefficients) {
  const pairs = model.leadBaselines(x.lead, slope);
  assert(pairs.length === 3 && pairs.every(validPair), 'Invalid baseline pair');
  const [neutral, leader60, lead] = pairs.map(pair => pair[0]);
  const result = {neutral, leader60, lead};
  for (const [method, weight] of Object.entries(coefficients)) {
    if (weight === null) continue;
    const feature = ['fullBlend', 'learnedBlend'].includes(method) ? 'pregame' : method;
    assert(Number.isFinite(x[feature]) && Number.isFinite(weight), 'Missing comparison input');
    result[method] = logistic(slope * x.lead + weight * x[feature]);
  }
  return result;
}

function score(model, rows, slope, coefficients) {
  return rows.map(({tournamentId, matchId, teamIds, checkpoint, x, y}) => ({
    tournamentId, matchId, teamIds, checkpoint, probabilities: predict(model, x, slope, coefficients), y
  }));
}

module.exports = {splitGames, nativeObservation, features, observations, trainLead, trainExtra, predict, score};
