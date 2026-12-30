'use strict';
const assert = require('node:assert/strict');
const {sum} = require('./metrics.cjs');

// Retrospective sample only. Requiring a later shot by each side uses future
// information and must never determine whether to issue a live prediction.
// A special miss is still one attempt. A standalone Vom is not a shot.
function checkpointDetail(card, k) {
  if (!card?.game) return null;
  const shots = card.game.sides.map(side => side.shotRows.map(row => row.eventFlags)
    .filter(e => e.make || e.miss || e.tri || e.di || e.guy || e['splash-out'])
    .map(e => e.make ? 1 : e.di ? 2 : e.tri ? 3 : 0));
  if (shots.some(s => s.length <= k)) return null;
  const cups = shots.map(s => sum(s.slice(0, k)));
  const final = shots.map(sum);
  if (Math.max(...cups) >= 10 || final[0] === final[1]) return null;
  return {cups, x: cups[0] - cups[1], y: Number(final[0] > final[1])};
}

function checkpoint(card, k) {
  const detail = checkpointDetail(card, k);
  return detail && {x: detail.x, y: detail.y};
}

// The pinned archive lacks stable cross-workbook IDs. These conservative
// worksheet and lineup filters are intentionally confined to historical replay.
function historicalRosters(name, pair) {
  const rosters = sheet => sheet.game.sides.map(s => s.players.map(p => name(p.name)));
  const opponents = sheet => rosters(sheet).map(pair).sort().join('::');
  return {rosters, opponents};
}

function historicalSample({matches, teams, sheetMap, initial, profiles, name, pair}) {
  const {rosters, opponents} = historicalRosters(name, pair);
  const initialNames = new Set(initial.map(s => s.name));
  const initialPairs = new Set(initial.map(opponents));
  const byTeam = new Map(teams.map(t => [t.id,pair(t.players.map(p => name(p.displayName)))]));
  const sample = [], excluded = {noCard:0, overlap:0, repeatedPairing:0, roster:0};
  for (const match of matches) {
    const sheet = sheetMap.get(match.metadata?.sourceSheetName);
    if (!sheet) {excluded.noCard++; continue;}
    if (initialNames.has(sheet.name)) {excluded.overlap++; continue;}
    if (initialPairs.has(opponents(sheet))) {excluded.repeatedPairing++; continue;}
    const players = rosters(sheet);
    if (players.some((lineup, i) => pair(lineup) !== byTeam.get(match.participants[i].teamId) ||
        lineup.some(p => !Object.hasOwn(profiles, p) || !profiles[p]))) {excluded.roster++; continue;}
    assert.equal(match.status, 'final');
    const winner = match.participants.findIndex(p => p.teamId === match.score.winnerTeamId);
    assert(winner === 0 || winner === 1);
    const y = Number(winner === 0);
    assert.equal(y, checkpoint(sheet,10).y);
    sample.push({sheet, players, y, ids: match.participants.map(p => p.teamId)});
  }
  return {sample, excluded};
}

// Never include actual data, unexpected fields or private paths in diagnostics.
function verifyReplay(actual, expected) {
  const message = 'Historical replay differs from the reviewed aggregate';
  if (typeof expected === 'number') {
    const tolerance = Number.isInteger(expected) ? 0 : 1e-12;
    assert(Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance, message);
    return;
  }
  assert(expected && typeof expected === 'object' && !Array.isArray(expected), message);
  assert(actual && typeof actual === 'object' && !Array.isArray(actual), message);
  assert(Object.keys(actual).length === Object.keys(expected).length, message);
  for (const key of Object.keys(expected)) {
    assert(Object.hasOwn(actual, key), message);
    verifyReplay(actual[key], expected[key]);
  }
}

module.exports = {checkpoint, checkpointDetail, historicalSample, historicalRosters, verifyReplay};
