'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {summarizeLive} = require('./live-metrics.cjs');

// Same synthetic candidate and three comparators as test_paired.py.
const rows = [
  [0.8, 1, 0.6, 0.73, 0.4], [0.25, 0, 0.4, 0.31, 0.6],
  [0.55, 1, 0.5, 0.5, 0.4], [0.3, 0, 0.4, 0.35, 0.6],
  [0.4, 1, 0.6, 0.66, 0.4], [0.7, 1, 0.6, 0.66, 0.4],
  [0.9, 1, 0.6, 0.83, 0.4], [0.1, 0, 0.4, 0.2, 0.6]
].map(([learnedBlend, y, leader60, lead, fullBlend], i) => ({
  tournamentId: 'private-event', matchId: 'private-game-' + i,
  y, probabilities: {neutral: 0.5, leader60, lead, learnedBlend, fullBlend}
}));
const close = (a, b) => assert(Math.abs(a - b) < 1e-12);

test('live baselines, v1 gains and blend diagnostics share the same sorted games', () => {
  const report = summarizeLive(10, rows);
  const {performance, paired} = report;
  assert.deepEqual(summarizeLive(10, [...rows].reverse()), report);
  assert.doesNotMatch(JSON.stringify(report), /private|matchId|tournamentId|probabilities/);
  assert.deepEqual(performance.neutral, {
    n: 8, brier: 0.25, logLoss: Math.log(2), weightedGap: 0.125, correct: 0, tied: 8
  });
  close(performance.lead.brier, 0.1052);
  close(paired.lead.lowerBound, 0.0357375);
  assert.equal(paired.lead.meanGains.length, 2);
  assert.equal(paired.learnedBlend.meanGains.length, 3);
  for (const [i, expected] of [0.141875, 0.063125, -0.002925].entries()) {
    close(paired.learnedBlend.meanGains[i], expected);
  }
  close(paired.learnedBlend.lowerBound, -0.0747125);
  const direct = paired.learnedBlendVsFullBlend;
  assert.equal(direct.meanGains.length, 1);
  close(direct.meanGains[0], performance.fullBlend.brier - performance.learnedBlend.brier);
  close(direct.lowerBound, 0.1603125);
});

test('a baseline-only checkpoint needs no pregame data', () => {
  const data = rows.map(row => ({...row, probabilities: {neutral: 0.5, lead: 0.5, leader60: 0.5}}));
  const {paired} = summarizeLive(20, data);
  assert.deepEqual(paired, {lead: {n: 8, meanGains: [0, 0], lowerBound: 0, worstGainOmittingOneTeam: null}});
});

test('omitting a team drops all its appearances without exporting its identity', () => {
  const games = Array.from({length:12}, (_,i) => ({
    tournamentId:'test', matchId:String(i), teamIds:[i<2 ? 'repeat' : 'left'+i, 'right'+i],
    y:i<2 ? 1 : 0, probabilities:{neutral:0.5, leader60:0.6, lead:0.75}
  }));
  const report = summarizeLive(20,games);
  close(report.paired.lead.worstGainOmittingOneTeam, 0.5**2 - 0.75**2);
  assert.doesNotMatch(JSON.stringify(report), /repeat|teamIds/);
  games[2].teamIds[0] = 'repeat';
  assert.equal(summarizeLive(20,games).paired.lead.worstGainOmittingOneTeam,null);
});

test('reject invalid, misaligned or duplicate matches before pairing', () => {
  assert.throws(() => summarizeLive(0, rows), /checkpoint/);
  assert.throws(() => summarizeLive(10, []), /No scored/);
  const p = rows[1].probabilities;
  for (const change of [
    {tournamentId: 'private-other'}, {matchId: rows[0].matchId}, {checkpoint: 20}, {y: 2},
    {probabilities: {...p, neutral: 0.51}}, {probabilities: {...p, leader60: 0.61}},
    {probabilities: {...p, lead: NaN}}, {probabilities: {...p, extra: 0.5}},
    {probabilities: {neutral: 0.5, leader60: 0.5, lead: 0.5}}
  ]) {
    assert.throws(() => summarizeLive(10, [rows[0], {...rows[1], ...change}]),
      err => err instanceof assert.AssertionError && !err.message.includes('private'));
  }
});
