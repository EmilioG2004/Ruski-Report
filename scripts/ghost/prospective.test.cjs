'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {opportunity, audit, summarize} = require('./prospective.cjs');
const {fixedLeader, logistic} = require('./metrics.cjs');

function shot(commandId, a, b, change = {}) {
  return {
    kind: 'shot', commandId, attempts: [a, b], cups: [6, 5],
    phase: 'normal', overtimeRound: 0, status: 'in_progress', scoreAvailability: 'partial',
    resolvedRoster: true, orderKnown: true, ...change
  };
}

const start = shot('s', 0, 0, {kind: 'start', cups: [0, 0], phase: 'guy2guy'});
const equal = shot('e', 10, 10);
const before = shot('b', 10, 9);
const undo = {kind: 'undo', commandId: 'u'};
const final = {status: 'final', scoreAvailability: 'complete', sameParticipants: true, y: 1};
const pair = p => [p, 1 - p];
function bundle(snapshot, checkpoint = 10, p = 0.7) {
  const lead = snapshot.cups[0] - snapshot.cups[1];
  return {
    kind: 'forecast', checkpoint, triggerId: snapshot.commandId, candidate: pair(p),
    baselines: checkpoint === 0 ? [pair(0.5), pair(0.6)] :
      [pair(0.5), pair(fixedLeader(lead)), pair(logistic(lead))]
  };
}
function match(matchId, timeline, outcome = final) {
  return {tournamentId: 'T', matchId, timeline, outcome};
}

// The five examples in evaluation-v1.md, in the same order. Outcomes here
// represent the final authoritative read at the registered outcome cutoff.
const examples = [
  ['one side never shoots again', [before, equal, bundle(equal)], final, 'scored'],
  ['skipped before Undo', [before, shot('a', 11, 9), shot('c', 11, 10), undo, equal, bundle(equal)],
    final, 'skipped'],
  ['Undo before issue', [equal, undo, bundle(equal)], final, 'missed'],
  ['forfeit after issue', [equal, bundle(equal)], {status: 'forfeited'}, 'unscorable'],
  ['duplicate receipt and corrected winner', [equal, equal, bundle(equal), {kind: 'correction', commandId: 'c'}],
    {...final, y: 0}, 'scored']
];
for (const [name, timeline, outcome, status] of examples) {
  test('v1 boundary: ' + name, () => {
    const result = audit(10, match('m', timeline, outcome));
    assert.equal(result.status, status);
    if (status === 'scored') {
      assert.equal(result.p, 0.7);
      assert.equal(result.y, outcome.y);
    } else assert.equal(result.y, undefined);
  });
}

test('Start expires at opener selection and cannot use the later match state', () => {
  const opener = {kind: 'begin_normal', commandId: 'o'};
  assert.equal(opportunity(0, [start, bundle(start, 0), opener]).status, 'issued');
  assert.equal(opportunity(0, [start, opener, bundle(start, 0)]).status, 'missed');
  assert.equal(opportunity(0, [{...start, phase: 'normal'}]).status, 'unavailable');
  assert.equal(opportunity(0, [{...start, cups: [null, null]}]).status, 'unavailable');
  assert.equal(opportunity(0, [opener, bundle(start, 0)]).status, 'unreached');
});

test('20 each can be issued independently after a skipped 10 each', () => {
  const twenty = shot('z', 20, 20);
  const timeline = [before, shot('c', 11, 9), shot('d', 20, 19), twenty, bundle(twenty, 20)];
  assert.equal(opportunity(10, timeline).status, 'skipped');
  assert.equal(opportunity(20, timeline).status, 'issued');
  assert.throws(() => opportunity(15, timeline), /Unsupported checkpoint/);
});

test('changing future commands, a recrossing or the result cannot replace the issued forecast', () => {
  const first = [equal, bundle(equal)];
  const crossed = shot('new', 10, 10, {cups: [2, 8]});
  const changed = [...first, undo, crossed, bundle(crossed, 10, 0.1), shot('later', 11, 10)];
  function* prefixOnly() {
    yield* first;
    assert.fail('A prior forecast must not read even one future command');
  }
  assert.deepEqual(opportunity(10, prefixOnly()), opportunity(10, changed));
  assert.equal(audit(10, match('m', changed, {...final, y: 0})).p, 0.7);
  assert.equal(audit(10, match('m', changed, {...final, sameParticipants: false})).status, 'unscorable');
  assert.equal(audit(10, match('m', changed, {...final, scoreAvailability: 'unrecorded'})).status, 'unscorable');
});

test('exclude prior cancellations, never reinterpret an expired or ambiguous opportunity', () => {
  assert.equal(opportunity(10, [{...before, status: 'cancelled'}]).status, 'excluded');
  assert.equal(opportunity(10, [before]).status, 'unreached');
  assert.equal(opportunity(10, [equal, {...before, status: 'forfeited'}]).status, 'missed');
  for (const change of [
    {cups: [10, 9]}, {scoreAvailability: 'unrecorded'}, {cups: null}, {phase: 'redemption'},
    {phase: 'overtime', overtimeRound: 1}, {orderKnown: false}, {resolvedRoster: false}
  ]) {
    assert.equal(opportunity(10, [{...equal, ...change}, undo, equal]).status, 'unavailable');
  }
});

test('late, mismatched or invalid candidate and baseline pairs count as missed', () => {
  for (const change of [
    {triggerId: 'other'}, {checkpoint: 20}, {candidate: [0.8, 0.3]}, {candidate: [NaN, 0.4]},
    {baselines: []}, {baselines: [pair(0.5), pair(0.6), pair(2)]},
    {baselines: [pair(0.6), pair(0.5), pair(0.9)]},
    {baselines: [pair(0.5), pair(0.4), pair(0.9)]}
  ]) {
    assert.equal(opportunity(10, [equal, {...bundle(equal), ...change}]).status, 'missed');
  }
});

test('coverage and outcome completeness use separate denominators', () => {
  const matches = examples.map(([name, timeline, outcome]) => match(name, timeline, outcome));
  const result = summarize(10, matches);
  assert.deepEqual(result.counts, {
    excluded: 0, skipped: 1, unreached: 0, unavailable: 0, missed: 1, unscorable: 1, scored: 2
  });
  assert.equal(result.eligible, 4);
  assert.equal(result.issued, 3);
  assert.equal(result.coverage, 3 / 4);
  assert.equal(result.outcomeCompleteness, 2 / 3);
  assert.equal(result.candidate.n, 2);
  assert.equal(result.baselines.length, 3);
  for (const baseline of result.baselines) assert.equal(baseline.n, 2);
  const empty = summarize(10, [match('never', [before])]);
  assert.equal(empty.coverage, null);
  assert.equal(empty.outcomeCompleteness, null);
  assert.equal(empty.candidate, null);
});

test('one equal weight per match regardless of duration, revisions or same-year tournament', () => {
  const short = match('m', [equal, bundle(equal, 10, 1)]);
  const long = match('m', [
    equal, bundle(equal, 10, 0),
    ...Array.from({length: 50}, (_, i) =>
      shot('later' + i, 10 + Math.ceil((i + 1) / 2), 10 + Math.floor((i + 1) / 2)))
  ]);
  assert.throws(() => summarize(10, [short, long]), /Duplicate match/);
  const result = summarize(10, [short, {...long, tournamentId: 'other'}]);
  assert.equal(result.candidate.n, 2);
  assert.equal(result.candidate.brier, 0.5);
});
