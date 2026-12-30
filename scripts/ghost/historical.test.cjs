'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const path = require('node:path');
const {checkpoint, historicalSample, verifyReplay} = require('./historical.cjs');
const {fit, logistic, fixedLeader, evaluate, calibration, validPair} = require('./metrics.cjs');

const close = (actual, expected) => assert(Math.abs(actual - expected) < 1e-12);
const makes = n => Array(n).fill('make');
const misses = n => Array(n).fill('miss');
const first = [...makes(6), ...misses(4)];
const second = [...makes(5), ...misses(5)];
const side = (attempts, roster) => ({
  shotRows: attempts.map(kind => ({eventFlags: {[kind]: true}})),
  players: roster.map(name => ({name}))
});
const card = (a, b, name = 'test') => ({name, game: {sides: [
  side(a, ['a1', 'a2']), side(b, ['b1', 'b2'])
]}});

test('historical checkpoint requires a later attempt by BOTH sides and an untied final', () => {
  assert.equal(checkpoint(null, 10), null);
  assert.equal(checkpoint(card(first, second), 10), null);
  assert.equal(checkpoint(card(first, [...second, 'miss']), 10), null);
  assert.equal(checkpoint(card([...first, 'miss'], [...second, 'make']), 10), null);
  assert.equal(checkpoint(card(makes(11), misses(11)), 10), null);
  assert.deepEqual(checkpoint(card([...first, 'miss'], [...second, 'miss']), 10), {x: 1, y: 1});
});

test('one attempt per special miss, with cup effects and no shot for Vom', () => {
  const a = ['vom', 'di', 'tri', 'guy', 'splash-out', 'make'];
  const b = ['make', 'miss', 'miss', 'miss', 'miss'];
  assert.deepEqual(checkpoint(card(a, b), 4), {x: 4, y: 1});
  assert.deepEqual(checkpoint(card(b, a), 4), {x: -4, y: 0});
});

test('historical exclusions keep distinct counts for overlap, rematches, missing cards and rosters', () => {
  const makeCard = name => card([...first, 'make'], [...second, 'miss'], name);
  const initial = makeCard('earlier');
  const repeat = makeCard('rematch');
  repeat.game.sides.reverse();
  const different = makeCard('different');
  different.game.sides[0].players[0].name = 'substitute';
  const noProfile = makeCard('unmatched');
  noProfile.game.sides[0].players[0].name = 'unknown';
  const later = makeCard('later');
  later.game.sides[0].players[0].name = 'returning';
  const sheets = [initial, repeat, different, noProfile, later];
  const matches = [...sheets.map(s => s.name), 'no card'].map(sourceSheetName => ({
    metadata: {sourceSheetName}, status: 'final',
    participants: [{teamId: sourceSheetName === 'unmatched' ? 'C' : 'A'}, {teamId: 'B'}],
    score: {winnerTeamId: 'A'}
  }));
  const team = (id, ...players) => ({id, players: players.map(displayName => ({displayName}))});
  const {sample, excluded} = historicalSample({
    initial: [initial], matches, sheetMap: new Map(sheets.map(s => [s.name, s])),
    teams: [team('A', 'returning', 'a2'), team('B', 'b1', 'b2'), team('C', 'unknown', 'a2')],
    profiles: {returning: {}, a2: {}, b1: {}, b2: {}, substitute: {}},
    name: x => x, pair: ids => [...ids].sort().join('|')
  });
  assert.deepEqual(excluded, {noCard: 1, overlap: 1, repeatedPairing: 1, roster: 2});
  assert.equal(sample.length, 1);
  assert.equal(sample[0].sheet, later);
});

test('a trained lead model is complementary on reversal and neutral at a tie', () => {
  const development = [{x: 1, y: 1}, {x: 2, y: 1}, {x: -1, y: 0}];
  const beta = fit(development);
  assert(beta > 0);
  close(beta, fit(development.map(({x, y}) => ({x: -x, y: 1 - y}))));
  close(logistic(beta) + logistic(-beta), 1);
  assert.equal(logistic(beta * 0), 0.5);
  assert.deepEqual([-1, 0, 1].map(fixedLeader), [0.4, 0.5, 0.6]);
  assert.throws(() => fit([]));
});

test('Brier, log loss, favorite and tie counts use the original probability precision', () => {
  const metrics = evaluate([{p: 0.5, y: 1}, {p: 0.8, y: 0}]);
  assert.equal(metrics.correct, 0);
  assert.equal(metrics.tied, 1);
  close(metrics.brier, 0.445);
  close(metrics.logLoss, Math.log(10) / 2);
  close(metrics.averageFavorite, 0.65);
  const clipped = evaluate([{p: 0, y: 1}]);
  assert.equal(clipped.brier, 1);
  close(clipped.logLoss, -Math.log(1e-6));
  assert.equal(evaluate([{p: 1, y: 0}]).brier, 1);
});

test('calibration includes 0.60 and 0.75 in the higher bin and counts team A on ties', () => {
  const {bins, weightedGap} = calibration([
    {p: 0.5, y: 1}, {p: 0.6, y: 1}, {p: 0.25, y: 0}, {p: 1, y: 0}
  ]);
  assert.deepEqual(bins.map(b => b.n), [1, 1, 2]);
  assert.deepEqual(bins.map(b => b.confidence), [0.5, 0.6, 0.875]);
  assert.deepEqual(bins.map(b => b.winRate), [1, 1, 0.5]);
  close(weightedGap, (0.5 + 0.4 + 2 * 0.375) / 4);
});

test('bad probabilities, outcomes and non-complementary pairs are rejected', () => {
  for (const p of [NaN, Infinity, -0.01, 1.1, null, '0.5']) {
    assert.throws(() => evaluate([{p, y: 1}]));
    assert.equal(validPair([p, 0.5]), false);
  }
  assert.throws(() => evaluate([{p: 0.5, y: 2}]));
  assert.throws(() => evaluate([]));
  assert.equal(validPair([0.5, 0.5 + 1e-7]), true);
  assert.equal(validPair([0.5, 0.5 + 1e-5]), false);
  assert.equal(validPair([0.5]), false);
});

test('replay comparison pins counts, keys and numeric tolerance and redacts unexpected data', () => {
  const reviewed = {n: 32, metrics: {brier: 0.201}};
  verifyReplay({n: 32, metrics: {brier: 0.201 + 5e-13}}, reviewed);
  for (const actual of [
    {...reviewed, n: 31}, {...reviewed, metrics: {brier: 0.201 + 2e-12}},
    {...reviewed, hiddenData: 'SYNTHETIC_PRIVATE_VALUE'}, {n: 32}
  ]) {
    assert.throws(() => verifyReplay(actual, reviewed), error =>
      error.message === 'Historical replay differs from the reviewed aggregate');
  }
});

test('CLI fails closed with no private dependencies or paths in output', () => {
  const missing = path.join(__dirname, 'SYNTHETIC_PRIVATE_PATH');
  const result = spawnSync(process.execPath, [path.join(__dirname, 'ghost-replay.cjs'), missing, missing],
    {encoding: 'utf8'});
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^Replay stopped at setup\./);
  assert.doesNotMatch(result.stderr, /SYNTHETIC_PRIVATE_PATH/);
});
