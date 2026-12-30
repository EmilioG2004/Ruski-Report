'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const model = require('../../../backend/dist/ghost/live/baseline');
const fixture = require('./live-fixtures.json');
const {compareCheckpoint} = require('../live-archive.cjs');
const {features, predict, trainLead, trainExtra, observations, splitGames, score} = require('../live.cjs');
const {logistic} = require('../metrics.cjs');

const close = (x, y) => assert(Math.abs(x - y) < 1e-12);
function state(a, b, turnSide, shotInTurn, prototype) {
  return {cups: [a,b], remainingCups: [10-a,10-b], phase: 'normal', turnSide, shotInTurn, prototype};
}
function game(id, startOrder, y, ten, twenty = null) {
  return {matchId: String(id), tournamentId: 'test', startOrder, finalOrder: startOrder,
    y, checkpoints: {10: ten, 20: twenty}};
}
const early = [
  game(1,1,1,state(6,4,1,1),state(8,7,-1,2)),
  game(2,1,0,state(3,4,-1,2),state(6,7,1,1)),
  game(3,1,0,state(4,5,1,1))
];
const pods = [
  game(4,2,1,state(2,3,1,1,0.7)), game(5,2,0,state(4,2,-1,2,0.3))
];
const playoffs = [
  game(6,3,0,state(5,4,1,2,0.8)), game(7,3,1,state(3,3,-1,1,0.4))
];
const games = [...early,...pods,...playoffs];

test('the versioned fixture agrees with compiled inference for all comparator columns', () => {
  const {version, protocol, checkpoints} = model.LIVE_BASELINE;
  assert.equal(version, fixture.version);
  assert.equal(protocol, fixture.protocol);
  for (const {checkpoint, cups, expectedA} of fixture.cases) {
    const predicted = predict(model, features({cups}), checkpoints[checkpoint].slope, {});
    assert.deepEqual(Object.keys(predicted), fixture.columns);
    fixture.columns.forEach((name, i) => close(predicted[name], expectedA[i]));
  }
});

test('whole-match windows exclude unfinished, concurrent and future games from fitting', () => {
  const pending = {...game(8,1,null,null),finalOrder:null};
  const simultaneous = {...game(9,1,1,state(9,1,1,2)),finalOrder:2};
  const all = [...games, pending, simultaneous];
  const window = splitGames(all,2,3);
  assert.deepEqual(window.training, early);
  assert.deepEqual(window.test, pods);
  assert.deepEqual(splitGames(all,3,4).training, [...early,...pods,simultaneous]);
  assert.equal(observations(window.training,10).length, 3);
  assert.equal(observations(window.training,20).length, 2);
  assert.throws(() => splitGames([...games,{...early[0],startOrder:3,finalOrder:3}],2,4), /duplicate/);
  assert.throws(() => splitGames([{...pods[0],finalOrder:1}],2,4), /chronology/);
  assert.throws(() => trainLead([]), /Unidentified/);
  assert.throws(() => trainLead([{x:{lead:0},y:0}]), /Unidentified/);
  const bad = {...state(4,2,1,1),remainingCups:[6,7]};
  assert.throws(() => observations([game(1,1,1,bad)],10),/Inconsistent regulation rack/);
});

test('separate feature fits preserve the lead, invert on side swap and reject missing evidence', () => {
  const training = observations(early,10);
  const slope = trainLead(training);
  const base = score(model,training,slope,{});
  for (const group of ['remaining','interaction','possession','shot']) {
    const weight = trainExtra(training,slope,group);
    assert(Number.isFinite(weight));
    const extra = score(model,training,slope,{[group]:weight});
    for (const [i, row] of extra.entries()) {
      const {[group]: candidate, ...baselines} = row.probabilities;
      assert.deepEqual(baselines,base[i].probabilities);
      assert(Number.isFinite(candidate));
    }
  }
  assert.equal(trainExtra(training,slope,'phaseLead'),null);
  assert.equal(trainExtra(training,slope,'pregame'),null);
  const missing = features({cups:[4,3],phase:null});
  for (const name of ['phaseLead','possession','shot','remaining','interaction']) {
    assert.equal(trainExtra([...training,{x:missing,y:1}],slope,name),null);
  }
  assert.throws(() => predict(model,missing,slope,{possession:1}),/Missing/);
  const weights = {remaining:0.5,interaction:-0.2,possession:0.4,shot:0.25,
    phaseLead:0.3,fullBlend:1,learnedBlend:-0.15};
  for (const phase of ['normal','redemption','overtime']) {
    const a = features({...state(5,2,1,3,0.65),phase});
    const b = features({...state(2,5,-1,3,0.35),phase});
    const p = predict(model,a,slope,weights), q = predict(model,b,slope,weights);
    for (const name of Object.keys(p)) close(p[name]+q[name],1);
    close(a.possession,1);
    close(a.shot,3);
    close(a.phaseLead,phase === 'normal' ? 0 : 3);
    if (phase !== 'normal') {
      assert.throws(() => observations([game(1,1,0,{...state(2,1,1,1),phase})],10),/phase/);
    }
  }
});

test('the frozen offset fit converges even under a strong opposing lead', () => {
  const data = Array.from({length:12},(_,i) => ({x:{lead:-6,shot:3},y:i%2}));
  const gamma = trainExtra(data,1,'shot');
  close(36 * (0.5 - logistic(-6 + 3 * gamma)),gamma);
  assert.throws(() => trainExtra(data,Infinity,'shot'));
});

test('a non-regulation phase can change a development fit only outside the v1 comparison', () => {
  const normal = features({cups:[5,4],phase:'normal'});
  const overtime = features({cups:[12,11],phase:'overtime'});
  const redemption = features({cups:[10,9],phase:'redemption'});
  const training = [{x:normal,y:1},{x:overtime,y:0},{x:redemption,y:0}];
  const phaseLead = trainExtra(training,0.5,'phaseLead');
  assert(phaseLead < 0);
  const baseline = predict(model,normal,0.5,{phaseLead});
  close(baseline.phaseLead,baseline.lead);
  assert(predict(model,overtime,0.5,{phaseLead}).phaseLead < baseline.lead);
  assert.equal(trainExtra(training.slice(0,1),0.5,'phaseLead'),null);
});

test('playoff labels cannot influence either fitted coefficient or the matched game selection', () => {
  const training = observations(early,10);
  const slope = trainLead(training);
  const frozen = { ...model, LIVE_BASELINE: {checkpoints: {10: {slope,trainingGames:3}}} };
  const report = compareCheckpoint(frozen,games,10);
  const changed = compareCheckpoint(frozen,games.map(g=>g.startOrder === 3 ? {...g,y:1-g.y} : g),10);
  assert.equal(report.slope,changed.slope);
  assert.deepEqual(report.snapshot.coefficients,changed.snapshot.coefficients);
  assert.equal(report.playoffs.learnedBlend,changed.playoffs.learnedBlend);
  assert(report.playoffs.learnedBlend > 0);
  assert.notEqual(report.playoffs.performance.learnedBlend.brier,changed.playoffs.performance.learnedBlend.brier);
  assert.equal(report.snapshot.tested,4);
  assert.equal(report.playoffs.weightTraining,2);
  for (const perf of Object.values(report.playoffs.performance)) assert.equal(perf.n,2);
  assert.equal(report.playoffs.paired.learnedBlendVsFullBlend.n,2);
  assert.throws(() => compareCheckpoint(model,games,10),/coefficient/);
  assert.doesNotMatch(JSON.stringify(report), /matchId|tournamentId|probabilities|teamId/);
});
