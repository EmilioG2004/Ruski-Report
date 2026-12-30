'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const math = require('../../../backend/dist/ghost/pregame');
const {buildGhostHistory} = require('../../../backend/dist/ghost/history');
const {compare, forecast, train, REFERENCE} = require('../pregame.cjs');
const {archiveRows} = require('../pregame-archive.cjs');

const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const tournamentId = id(1);
const side = (t,a,b) => ({teamId: id(t), players: [a,b].map((p,i) => ({
  playerId: id(p), rosterSlot: i + 1
}))});
const teams = [side(10,11,12), side(20,21,22)];

function observation(n, y, reverse = false) {
  const matchId = id(n + 100);
  const history = buildGhostHistory({
    tournamentId, matchId, poolBefore: 3, startOrder: 4, identities: [],
    target: {kind: 'replay', teams: reverse ? [...teams].reverse() : teams,
      revision: {id: id(500 + n), sourceAdapter: 'excel_import'}},
    history: [{
      tournamentId, matchId: id(2), stage: 'playoffs', commitOrder: 2, teams,
      revision: {id: id(4), status: 'final', scoreAvailability: 'complete',
        revisionNumber: 1, sourceAdapter: 'in_app_live'},
      attemptSource: 'canonical',
      events: [11, 12, 21, 22].map((p,i) => ({
        id: id(700 + i), sequence: i + 1, playerId: id(p), teamId: teams[i >> 1].teamId,
        type: 'shot_attempt',
        shotAttempt: {outcome: i < 2 ? 'make' : 'miss', cupDelta: i < 2 ? 1 : 0}
      }))
    }]
  });
  return {tournamentId, matchId, history, ageByTournament: {[tournamentId]: 0},
    y: reverse ? 1 - y : y, prototype: reverse ? 0.4 : 0.6};
}
const training = [observation(1,1),observation(2,1),observation(3,0)];
const heldOut = Array.from({length: 12}, (_,i) => observation(10 + i,i % 2));

test('the fitted slope is frozen before scoring and all candidates see the same outcomes', () => {
  const candidates = ['pooled', 'pair', 'recency', 'playoff'];
  const report = compare(math, {training, test: heldOut, variants: candidates});
  assert(report.slope > 0);
  assert.equal(report.slope, train(math, training));
  assert.equal(report.trainingGames, 3);
  assert.equal(report.testGames, 12);
  for (const method of Object.values(report.performance)) assert.equal(method.n, 12);
  assert.equal(report.performance.neutral.brier, 0.25);
  assert.equal(report.pairedAgainstNeutralAndShooting.pooled.n, 12);
  assert.deepEqual(report.performance.recency, report.performance.pooled);
  assert.notEqual(report.performance.playoff.brier, report.performance.pooled.brier);
  assert.deepEqual(report.diagnostics.returning_pair.pooled, report.performance.pooled);
  assert.deepEqual(report.diagnostics.uncertain.pooled, report.performance.pooled);
  assert.equal(report.diagnostics.replacement, 'unknown');
  assert.doesNotMatch(JSON.stringify(report), /00000000-0000|playerId|matchId/);
  const changed = compare(math, {training, test: heldOut.map(row => ({...row, y: 1}))});
  assert.equal(changed.slope, report.slope);
  assert.notEqual(changed.performance.pooled.brier, report.performance.pooled.brier);
});

test('reversing the two lineups and the winner preserves the slope and complements forecasts', () => {
  const variants = ['pooled', 'pair', 'recency', 'playoff'];
  const reversed = training.map((row,i) => observation(i+1,row.y,true));
  assert(Math.abs(train(math,training) - train(math,reversed)) < 1e-12);
  const a = forecast(math,training[0],REFERENCE,variants);
  const b = forecast(math,reversed[0],REFERENCE,variants);
  for (const key in a.probabilities) {
    assert(Math.abs(a.probabilities[key]+b.probabilities[key]-1) < 1e-12);
  }
});

test('rejects reused matches, mismatched history, no variation or empty training', () => {
  assert.throws(() => compare(math,{training,test:training}), /overlapping/);
  assert.throws(() => train(math,[{...training[0],matchId:id(1000)}]), /pinned/);
  assert.throws(() => train(math,[]), /Empty/);
  const players = Array(2).fill({makes:0,attempts:0});
  const summary = {pool:{makes:0,attempts:0},teams:[{teamId:'a',players},{teamId:'b',players}]};
  assert.throws(() => train(math,[{summary,y:1}]), /Unidentified/);
});

test('archive uses the earlier counts, never adds later shots or assumes duplicate pairings', () => {
  const roster = ['a','b','c','d'];
  const allPlayers = roster.map((canonicalName,i) => ({canonicalName,hits:i,misses:3-i}));
  const early = roster.slice(0,2).map((playerName,i) =>
    ({playerName,stats:{make:i,miss:3-i}}));
  const initial = [{game:{sides:[{players:[{name:'a'},{name:'b'}],boxScoreTotals:early}]}}];
  const sample = [{sheet:{name:'holdout', index:1}, players:[['a','b'],['c','d']],
    ids:['A','B'],p:0.5,y:1}];
  const match = {metadata:{sourceSheetName:'holdout'},podId:'p',
    participants:[{teamId:'A'},{teamId:'B'}]};
  const snap = {matches:[match],tournament:{pods:[{id:'p',teamIds:['A','B']}]}};
  const input = {snap,initial,allPlayers,sample,name:x=>x,pair:p=>[...p].sort().join('-')};
  const data = archiveRows(input);
  assert.deepEqual(data.pool,{makes:6,attempts:12});
  assert.deepEqual(data.rows[0].summary.teams[0].joint,{makes:1,attempts:6});
  sample[0].sheet.game = {sides:[]};
  assert.deepEqual(data,archiveRows(input));
  snap.matches.push({...match,metadata:{sourceSheetName:'rematch'}});
  assert.throws(()=>archiveRows(input),/Ambiguous/);
});
