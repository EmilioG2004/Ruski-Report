'use strict';
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const path = require('node:path');
const {evaluate, calibration} = require('./metrics.cjs');

const BASELINES = ['neutral', 'leader60', 'lead'];
const BLEND_COMPARISON = 'learnedBlendVsFullBlend';

// Remove all games involving each team in turn, with the fitted model frozen.
// Only export the worst gain, and only when every retained group is large enough.
function worstTeamOmission(rows, method, comparators) {
  if (!rows.every(r => Array.isArray(r.teamIds) && r.teamIds.length === 2 &&
      r.teamIds.every(Boolean) && r.teamIds[0] !== r.teamIds[1])) return null;
  const teams = new Set(rows.flatMap(r => r.teamIds));
  let worst = Infinity;
  for (const team of teams) {
    const kept = rows.filter(r => !r.teamIds.includes(team));
    if (kept.length < 10) return null;
    for (const baseline of comparators) {
      const gain = kept.reduce((total, {probabilities: p, y}) =>
        total + ((p[baseline] - y) ** 2 - (p[method] - y) ** 2), 0) / kept.length;
      worst = Math.min(worst, gain);
    }
  }
  return worst;
}

function matched(rows, checkpoint) {
  assert([10, 20].includes(checkpoint), 'Expected a live checkpoint');
  assert(Array.isArray(rows) && rows.length, 'No scored matches');
  const {tournamentId, probabilities} = rows[0];
  const methods = Object.keys(probabilities);
  assert(typeof tournamentId === 'string' && tournamentId.trim(), 'Missing tournament');
  assert(BASELINES.every(key => methods.includes(key)) && !methods.includes(BLEND_COMPARISON),
    'Missing comparator or reserved method');
  const seen = new Set();
  for (const row of rows) {
    const {matchId, probabilities: p} = row;
    assert(row.tournamentId === tournamentId &&
      (row.checkpoint === undefined || row.checkpoint === checkpoint), 'Mixed tournament or checkpoint');
    assert(typeof matchId === 'string' && matchId.trim() && !seen.has(matchId),
      'Missing or duplicate match');
    seen.add(matchId);
    assert(p && Object.keys(p).length === methods.length && methods.every(m => Object.hasOwn(p, m)),
      'Mismatched method columns');
    assert(p.neutral === 0.5 && [0.4, 0.5, 0.6].includes(p.leader60), 'Invalid fixed comparator');
  }
  // Preserve protocol sort order in the anonymous indices used by Python.
  return [...rows].sort((a, b) => a.matchId < b.matchId ? -1 : 1);
}

function summarizeLive(checkpoint, rows) {
  const sorted = matched(rows, checkpoint);
  const methods = Object.keys(sorted[0].probabilities);
  const performance = Object.fromEntries(methods.map(method => {
    const pairs = sorted.map(({y, probabilities}) => ({p: probabilities[method], y}));
    const {n, brier, logLoss, correct, tied} = evaluate(pairs);
    return [method, {n, brier, logLoss, weightedGap: calibration(pairs).weightedGap, correct, tied}];
  }));

  // Live v1 uses all three columns. The two explicitly marked development
  // comparisons avoid scoring lead against itself or comparing different games.
  function group(method, comparators, diagnostic) {
    const input = sorted.map(({y, probabilities: p}, i) => ({
      tournamentId: 'local', matchId: String(i).padStart(10, '0'), status: 'scored',
      checkpoint, p: p[method], y, baselines: comparators.map(key => p[key])
    }));
    return diagnostic ? {diagnostic, rows: input} : input;
  }
  const comparisons = [['lead', 'lead', BASELINES.slice(0, 2), 'lead']];
  for (const m of methods) if (!BASELINES.includes(m)) comparisons.push([m, m, BASELINES]);
  if (methods.includes('learnedBlend') && methods.includes('fullBlend')) {
    comparisons.push([BLEND_COMPARISON, 'learnedBlend', ['fullBlend'], 'blend']);
  }
  const result = spawnSync('python3.12', ['-I', '-B', path.join(__dirname, 'paired.py')], {
    input: JSON.stringify(comparisons.map(([, ...args]) => group(...args))), encoding: 'utf8'
  });
  assert(result.status === 0, 'Paired live comparison failed. Check Python 3.12.');
  const stats = JSON.parse(result.stdout);
  const paired = Object.fromEntries(comparisons.map(([name, method, against], i) => {
    const worstGainOmittingOneTeam = worstTeamOmission(sorted, method, against);
    return [name, {...stats[i], worstGainOmittingOneTeam}];
  }));
  return {performance, paired};
}

module.exports = {summarizeLive};
