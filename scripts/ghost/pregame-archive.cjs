'use strict';
const assert = require('node:assert/strict');
const {compare} = require('./pregame.cjs');

// The pinned archive has no server commit log. Use only the original partial
// summary reconciled to the 22 early box scores. Do not synthesize live events
// or link 2023/25 aliases to the new forecasts. Keep names inside this module.
function archiveRows({initial, sample, snap, allPlayers, name, pair}) {
  const stats = new Map(allPlayers.map(p => [p.canonicalName,
    {makes: p.hits, attempts: p.hits + p.misses}]));
  assert(stats.size === allPlayers.length);
  const pool = {makes: 0, attempts: 0};
  for (const p of stats.values()) {
    pool.makes += p.makes;
    pool.attempts += p.attempts;
  }
  const joint = new Map();
  for (const sheet of initial) {
    for (const side of sheet.game.sides) {
      const roster = side.players.map(p => name(p.name));
      const hitters = side.boxScoreTotals.map(p => name(p.playerName));
      assert(roster.length === 2 && new Set(roster).size === 2 &&
        hitters.length === 2 && pair(roster) === pair(hitters));
      const key = pair(roster);
      const counts = joint.get(key) ?? {makes: 0, attempts: 0};
      for (const line of side.boxScoreTotals) {
        counts.makes += line.stats.make || 0;
        counts.attempts += (line.stats.make || 0) + (line.stats.miss || 0);
      }
      joint.set(key, counts);
    }
  }
  // A rematch can be attached to the wrong bracket row in a legacy workbook.
  // Assign a stage only for unique pairings corroborated by pod membership.
  const pods = new Map(snap.tournament.pods.flatMap(p => p.teamIds.map(id => [id, p.id])));
  const lookup = new Map(snap.matches.map(m => [m.metadata?.sourceSheetName, m]));
  const rows = sample.map(row => {
    const m = lookup.get(row.sheet.name);
    assert(m && m.participants.every((p, i) => p.teamId === row.ids[i]));
    assert(row.ids.every(id => pods.has(id)));
    const meetings = snap.matches.filter(game =>
      game.participants.length === 2 && game.participants.every(p => row.ids.includes(p.teamId)));
    assert(meetings.length === 1, 'Ambiguous pairing');
    const samePod = pods.get(row.ids[0]) === pods.get(row.ids[1]);
    assert(samePod ? m.podId && !m.bracketMatchId : m.bracketMatchId && !m.podId);
    // Archive-local indices exist only to pair predictions for the same game.
    // They carry no chronology and are never used as production identities.
    const teams = row.players.map((players, i) => ({
      teamId: String(i), joint: joint.get(pair(players)),
      players: players.map(n => {
        assert(stats.has(n));
        return stats.get(n);
      })
    }));
    return {
      tournamentId: 'snapshot', matchId: row.sheet.index, stage: samePod ? 'pod' : 'playoffs',
      summary: {pool, teams}, y: row.y, prototype: row.p
    };
  });
  return {rows, pool};
}

function runArchive(math, inputs) {
  const {rows, pool} = archiveRows(inputs);
  const training = rows.filter(row => row.stage === 'pod');
  const test = rows.filter(row => row.stage === 'playoffs');
  assert(training.length === 21 && test.length === 11);
  return {
    version: 'ghost-pregame-replay-v1',
    scope: 'retrospective only',
    cutoff: 'frozen 22-card partial snapshot',
    pool, pooledRate: pool.makes / pool.attempts,
    coverage: {afterSnapshot: inputs.snap.matches.length - inputs.initial.length,
      withCards: inputs.sample.length + inputs.excluded.roster + inputs.excluded.repeatedPairing,
      compared: rows.length},
    fixedReference: compare(math, {test: rows}),
    stageSplit: compare(math, {training, test}),
    recency: 'unidentified without verified cross-season links',
    playoffWeight: 'unidentified without unambiguous prior playoff history'
  };
}

module.exports = {archiveRows, runArchive};
