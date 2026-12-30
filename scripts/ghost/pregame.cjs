'use strict';
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const path = require('node:path');
const {evaluate, calibration, fit} = require('./metrics.cjs');

// Scale one feature unit to a ten percentage point shooting difference. The
// untrained reference maps that gap to 60/40. It is not a fitted coefficient.
const UNIT = 0.10;
const REFERENCE = Math.log(0.6 / 0.4) / UNIT;

function features(math, row, variant) {
  const options = {variant, ageByTournament: row.ageByTournament,
    replacementTeamIds: row.replacementTeamIds};
  if (row.history) {
    assert(row.history.matchId === row.matchId && row.history.tournamentId === row.tournamentId,
      'History is not pinned to this match');
    return row.history.mode === 'start' ? math.pregameAtStart(row.history, options) :
      math.pregameFeatures(row.history, options);
  }
  return math.pregameFromSummary(row.summary, options);
}

// Fit only one symmetric slope. A cohort without a shooting difference has
// no information about the slope, and must not produce a trained artifact.
function train(math, rows) {
  assert(rows.length, 'Empty training cohort');
  const data = rows.map(row => ({x: features(math, row, 'pooled').advantage / UNIT, y: row.y}));
  assert(data.some(r => r.x !== 0), 'Unidentified training slope');
  return fit(data) / UNIT;
}

function forecast(math, row, slope, variants) {
  const base = features(math, row, 'pooled');
  const probabilities = {neutral: 0.5, shooting: base.shooting, prototype: row.prototype};
  for (const variant of variants) {
    const {advantage} = variant === 'pooled' ? base : features(math, row, variant);
    probabilities[variant] = math.pregameProbabilities(advantage, slope)[0];
  }
  return {
    probabilities,
    cohorts: base.teams.map(t => t.cohort),
    uncertain: row.history ? base.teams.some(t => t.uncertain) : null,
    replacement: base.teams.some(t => t.replacement === true) ? true :
      base.teams.every(t => t.replacement === false) ? false : null
  };
}

function metrics(rows, method) {
  const pairs = rows.map(r => ({p: r.probabilities[method], y: r.y}));
  const {n, brier, logLoss, correct, tied} = evaluate(pairs);
  return {n, brier, logLoss, correct, tied, weightedGap: calibration(pairs).weightedGap};
}

// Pipe only de-identified numerical values and temporary indices to the local
// Python helper. No team/player IDs, paths, per-match files or error payloads.
function paired(rows, methods) {
  const input = methods.map(method => rows.map(({y, probabilities: p}, i) => ({
    tournamentId: 'archive', matchId: String(i).padStart(6, '0'), status: 'scored',
    checkpoint: 0, p: p[method], y, baselines: [p.neutral, p.shooting]
  })));
  const result = spawnSync('python3.12', ['-I', '-B', path.join(__dirname, 'paired.py')], {
    input: JSON.stringify(input), encoding: 'utf8'
  });
  assert(result.status === 0, 'Paired comparison failed. Check Python 3.12.');
  const stats = JSON.parse(result.stdout);
  return Object.fromEntries(methods.map((m, i) => [m, stats[i]]));
}

// One row per match. Each cohort includes matches with at least one such
// lineup. Suppress sparse cells and their complements in exported reports.
function diagnostics(rows) {
  const result = {};
  const groups = ['newcomers', 'mixed', 'new_partnership', 'returning_pair', 'replacement', 'uncertain'];
  for (const group of groups) {
    const flag = group === 'replacement' || group === 'uncertain';
    if (flag && rows.some(r => r[group] === null)) {
      result[group] = 'unknown';
      continue;
    }
    const subset = rows.filter(r => flag ? r[group] : r.cohorts.includes(group));
    const others = rows.length - subset.length;
    if (subset.length === 0) result[group] = 'no eligible games';
    else if (subset.length < 10 || (others > 0 && others < 10)) result[group] = 'suppressed';
    else result[group] = {pooled: metrics(subset, 'pooled'), shooting: metrics(subset, 'shooting')};
  }
  return result;
}

// One predeclared split, no search over outcomes or coefficients. Rows must
// already carry their own earlier, frozen features. Callers own chronology.
function compare(math, {training, test, variants = ['pooled', 'pair']}) {
  assert(test.length > 0 && variants.includes('pooled'), 'Missing evaluation group');
  const seen = new Set();
  for (const row of [...(training ?? []), ...test]) {
    assert(row.matchId && row.tournamentId === test[0].tournamentId, 'Expected one tournament');
    assert(!seen.has(row.matchId), 'Duplicate or overlapping game');
    seen.add(row.matchId);
  }
  const slope = training ? train(math, training) : REFERENCE;
  const scored = test.map(row => ({...forecast(math, row, slope, variants), y: row.y}));
  const methods = Object.keys(scored[0].probabilities);
  const performance = Object.fromEntries(methods.map(m => [m, metrics(scored, m)]));
  return {
    trainingGames: training?.length ?? 0, testGames: scored.length, slope,
    performance, pairedAgainstNeutralAndShooting: paired(scored, ['prototype', ...variants]),
    diagnostics: diagnostics(scored)
  };
}

module.exports = {compare, forecast, train, REFERENCE};
