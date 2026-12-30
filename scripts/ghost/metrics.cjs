'use strict';
const assert = require('node:assert/strict');

const sum = values => values.reduce((total, value) => total + value, 0);
const logistic = x => 1 / (1 + Math.exp(-x));
const fixedLeader = lead => lead === 0 ? 0.5 : lead > 0 ? 0.6 : 0.4;
const isProbability = p => Number.isFinite(p) && p >= 0 && p <= 1;

function validPair(pair) {
  return Array.isArray(pair) && pair.length === 2 &&
    isProbability(pair[0]) && isProbability(pair[1]) &&
    Math.abs(pair[0] + pair[1] - 1) <= 1e-6;
}

// Unit L2 penalty and no intercept. Reversing teams negates the lead.
function fit(rows) {
  assert(rows.length > 0, 'No development matches at this checkpoint');
  let b = 0;
  for (let i = 0; i < 25; i++) {
    let gradient = -b, curvature = 1;
    for (const {x, y} of rows) {
      assert(Number.isFinite(x) && (y === 0 || y === 1));
      const p = logistic(b * x);
      gradient += x * (y - p);
      curvature += x * x * p * (1 - p);
    }
    b += gradient / curvature;
  }
  return b;
}

// One probability of team A winning and one binary outcome per match.
// Only the log loss is clipped. The historical JSON retains its original shape.
function evaluate(rows) {
  const n = rows.length;
  assert(n > 0, 'No scored matches');
  for (const {p, y} of rows) {
    assert(isProbability(p) && (y === 1 || y === 0), 'Invalid probability or outcome');
  }
  return {
    n,
    correct: rows.filter(({p, y}) => p !== 0.5 && (p > 0.5) === Boolean(y)).length,
    tied: rows.filter(({p}) => p === 0.5).length,
    brier: sum(rows.map(({p, y}) => (p - y) ** 2)) / n,
    logLoss: -sum(rows.map(({p, y}) => {
      const clipped = Math.min(1 - 1e-6, Math.max(1e-6, p));
      return Math.log(y ? clipped : 1 - clipped);
    })) / n,
    averageFavorite: sum(rows.map(({p}) => Math.max(p, 1 - p))) / n
  };
}

function calibration(rows) {
  const bins = [0.5, 0.6, 0.75].map(min => ({min, n: 0, confidence: 0, wins: 0}));
  assert(rows.length > 0, 'No scored matches');
  for (const {p, y} of rows) {
    assert(isProbability(p) && (y === 1 || y === 0), 'Invalid probability or outcome');
    const confidence = Math.max(p, 1 - p);
    const bin = bins.findLast(b => confidence >= b.min);
    bin.n++;
    bin.confidence += confidence;
    bin.wins += p >= 0.5 ? y : 1 - y;
  }
  const nonempty = bins.filter(b => b.n > 0).map(({min, n, confidence, wins}) => ({
    min, n, confidence: confidence / n, winRate: wins / n,
    gap: Math.abs(confidence - wins) / n
  }));
  return {bins: nonempty, weightedGap: sum(nonempty.map(b => b.n * b.gap)) / rows.length};
}

module.exports = {sum, logistic, fixedLeader, validPair, fit, evaluate, calibration};
