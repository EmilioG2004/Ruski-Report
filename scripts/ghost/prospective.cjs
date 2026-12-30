'use strict';
const assert = require('node:assert/strict');
const {validPair, evaluate, calibration, fixedLeader} = require('./metrics.cjs');

// Offline audit of ONE match in server commit order. Each command is an
// already-reduced snapshot, interleaved with forecast issue records. The
// canonical scorer owns shot counting, score effects and Undo. Other matches'
// projection changes must be filtered out by the caller.
function validCounts(pair) {
  return Array.isArray(pair) && pair.length === 2 &&
    [...pair].every(value => Number.isSafeInteger(value) && value >= 0);
}

// Inspect only this snapshot. No need for a winner, a final or another shot.
function boundary(k, state) {
  if (['bye', 'cancelled', 'forfeited'].includes(state.status)) return 'excluded';
  if (k === 0 && state.kind !== 'start') return null;
  if (k !== 0 && state.kind !== 'shot') return null;
  if (!validCounts(state.attempts)) return 'unavailable';
  if (state.attempts.some(n => n > k)) return 'skipped';
  if (state.attempts.some(n => n < k)) return null;
  if (state.status !== 'in_progress' || state.scoreAvailability !== 'partial' ||
      state.resolvedRoster !== true || state.overtimeRound !== 0 || !validCounts(state.cups)) {
    return 'unavailable';
  }
  if (k === 0) {
    return state.phase === 'guy2guy' && state.cups.every(n => n === 0) ? 'eligible' : 'unavailable';
  }
  return state.phase === 'normal' && state.orderKnown === true && state.cups.every(n => n < 10)
    ? 'eligible' : 'unavailable';
}

// Comparators have a fixed order: neutral, 60/40 shooting or lead rule,
// then (live only) the frozen fitted slope. Do not silently score an empty,
// shifted or non-complementary column as the registered alternative.
function validBundle({candidate, baselines, checkpoint}, trigger) {
  if (!validPair(candidate) || !Array.isArray(baselines) ||
      baselines.length !== (checkpoint === 0 ? 2 : 3) || ![...baselines].every(validPair)) {
    return false;
  }
  if (baselines[0][0] !== 0.5) return false;
  const fixed = baselines[1][0];
  return checkpoint === 0 ? [0.4, 0.5, 0.6].includes(fixed)
    : fixed === fixedLeader(trigger.cups[0] - trigger.cups[1]);
}

// Checkpoint 0 means Start. The first boundary is immutable, even when a
// worker misses the deadline or Undo later crosses the same boundary again.
function opportunity(checkpoint, timeline) {
  assert([0, 10, 20].includes(checkpoint), 'Unsupported checkpoint');
  const seen = new Set();
  let trigger = null;
  for (const event of timeline) {
    if (event.kind === 'forecast') {
      if (!trigger || event.triggerId !== trigger.commandId || event.checkpoint !== checkpoint) continue;
      if (!validBundle(event, trigger)) return {status: 'missed'};
      return {status: 'issued', p: event.candidate[0], baselines: event.baselines.map(pair => pair[0])};
    }
    assert(typeof event.commandId === 'string' && event.commandId, 'Missing command ID');
    if (seen.has(event.commandId)) continue;
    seen.add(event.commandId);
    if (trigger) return {status: 'missed'};
    const status = boundary(checkpoint, event);
    if (status === 'eligible') trigger = event;
    else if (status) return {status};
  }
  return {status: trigger ? 'missed' : 'unreached'};
}

// Join the official result as of the registered outcome cutoff only after
// selecting the issued bundle. Each match has a single resolved outcome.
function audit(checkpoint, {tournamentId, matchId, timeline, outcome}) {
  const issued = opportunity(checkpoint, timeline);
  const key = {tournamentId, matchId, checkpoint};
  if (issued.status !== 'issued') return {...key, ...issued};
  if (outcome?.status !== 'final' || outcome.scoreAvailability !== 'complete' ||
      outcome.sameParticipants !== true || ![0, 1].includes(outcome.y)) {
    return {...key, ...issued, status: 'unscorable'};
  }
  return {...key, ...issued, status: 'scored', y: outcome.y};
}

function summarize(checkpoint, matches) {
  const seen = new Set();
  const counts = {excluded: 0, skipped: 0, unreached: 0, unavailable: 0, missed: 0, unscorable: 0, scored: 0};
  const scored = [];
  for (const match of matches) {
    const {tournamentId, matchId} = match;
    assert([tournamentId, matchId].every(id => typeof id === 'string' && id), 'Missing match identity');
    const key = JSON.stringify([tournamentId, matchId]);
    assert(!seen.has(key), 'Duplicate match or revision');
    seen.add(key);
    const row = audit(checkpoint, match);
    counts[row.status]++;
    if (row.status === 'scored') scored.push(row);
  }
  const issued = counts.scored + counts.unscorable;
  const eligible = issued + counts.missed;
  return {
    counts, issued, eligible,
    coverage: eligible ? issued / eligible : null,
    outcomeCompleteness: issued ? scored.length / issued : null,
    candidate: scored.length ? {...evaluate(scored), ...calibration(scored)} : null,
    baselines: scored.length ? scored[0].baselines.map((_, i) =>
      evaluate(scored.map(({baselines, y}) => ({p: baselines[i], y})))) : []
  };
}

module.exports = {opportunity, audit, summarize};
