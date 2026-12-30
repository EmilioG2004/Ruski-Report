#!/usr/bin/env node
// Local, read-only replay for the reviewed GHOST sources and Ruski Report (f9f3fb4 or 130222d).
// Run with Node 22+ and two paths: ruski_bets and the built Ruski Report project.
// Requires the Report backend's installed ExcelJS, TypeScript, and compiled parser.
// Does not load the downloaded node_modules or run the web app. Aggregate output only.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const ghostDir = process.argv[2];
const reportDir = process.argv[3];
if (!ghostDir || !reportDir) {
  console.error('Usage: node ghost-replay.cjs <ruski_bets> <built Ruski Report root>');
  process.exit(2);
}
const backend = path.resolve(reportDir, 'backend');
const modelHashes = {
  "src/model/seasonWeights.ts": "b9fca42f4523865686ba51dae438c68ebbb8100cfacc433c49fd3f39107c2770",
  "src/model/playerRatings.ts": "040e79f235a944c22add01d972186c0ff7485af0687f9e3766c459b9336b9806",
  "src/model/pricing.ts": "de64ccc027b7098bb37fc2041a394c9525292d9298dcbb7abc7ac8819015cc65",
  "src/model/simulation.ts": "9b1aa446cb1b50031cbf3bec8a962d09bbe32050a8baee5cb64c2707e1277978",
  "src/model/teamRatings.ts": "98fda033c126c3486ee6a2177e682462231776fcacb0298806cee8fee64353d9",
  "src/model/math.ts": "f7f08ec156c37a4fdc5925469dd1336c55d7f1299ad18a30e9e81c7184be4731",
  "src/data/aliases.ts": "e727228c8a227f68616445329f88a6473f3471e5d4c55cdb5e6485ab40bd79f0",
  "src/data/parseWorkbook.ts": "0e277088c7415299014a4d7e40672039e05d7681a325ee79914ac625f245ae1d",
  "src/data/loadTournamentData.ts": "5afec6b4910e77ee1f1e36c0858d385d52a5405329c8605050d8db948d00b0af"
};
// Pin the early and completed 2026 snapshots separately. They share a filename.
const inputHashes = {
  '23 Ruski Stats.xlsx': '6f59873845796a597d28863ecee0a3e1bc3288603bd8a0ff3aa60c66b2da2f0c',
  '2025 Ruski Stat Sheet.xlsx': 'ad55bf665cfce4097343a044b48f190c3cf77bc938d148046e32acf8d2d40b6e',
  '2026 Ruski Stat Sheet.xlsx': 'c68809686d6f7c7a7590efccfc2f46d44964fe03a9dd58b3dc4c0cbc3a84da6c'
};
const completedHash = '696e8937b7dc794ec006ba03adcc85dce2719e1e0131be29c0a1661f8b4dbe2e';
const years = [
  [2023, '23 Ruski Stats.xlsx'],
  [2025, '2025 Ruski Stat Sheet.xlsx'],
  [2026, '2026 Ruski Stat Sheet.xlsx']
];
let stage = 'setup';
const sum = numbers => numbers.reduce((s, x) => s + x, 0);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const logistic = x => 1 / (1 + Math.exp(-x));
const logit = p => Math.log(p / (1 - p));

// Load just the reviewed model, its parsers, and the record-merging helpers.
// ExcelJS supplies cached cells, with the origin shifted to the used range.
// No filesystem or package access is needed from the original model functions.
function getModel(ts) {
  const known = new Map();
  function part(name, start, end, expose = '') {
    const file = 'src/' + name + '.ts';
    let code = fs.readFileSync(path.join(ghostDir, file), 'utf8');
    assert.equal(digest(code), modelHashes[file]);
    if (start) { assert(code.includes(start)); code = code.slice(code.indexOf(start)); }
    if (end) { assert(code.includes(end)); code = code.slice(0, code.indexOf(end)); }
    const {outputText} = ts.transpileModule(code + '\n' + expose, {
      compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS}
    });
    const exports = {};
    const localRequire = request => {
      const entry = path.posix.join(path.posix.dirname(name), request);
      assert(known.has(entry));
      return known.get(entry);
    };
    new vm.Script(outputText).runInNewContext(
      {exports, require: localRequire},
      {timeout: 1000, contextCodeGeneration: {strings:false, wasm:false}}
    );
    known.set(name, exports);
    return exports;
  }
  const aliases = part('data/aliases');
  part('model/seasonWeights');
  part('model/math');
  part('model/playerRatings');
  const teams = part('model/teamRatings');
  part('model/pricing', null, 'function toAmericanOddsPair');
  const simulation = part('model/simulation');
  const parser = part('data/parseWorkbook', 'import { buildTeamKey', 'function requireSheet',
    'export {parseStatsSheet, parseStandingsSheet, WORKBOOK_CONFIGS}');
  const loader = part('data/loadTournamentData', 'import { normalizeName',
    'export function buildTournamentDataFromCsvTexts', 'export {buildTournamentDataFromRecords}');
  return {aliases, teams, simulation, parser, loader};
}
function cached(cell) {
  if (cell == null || cell.error) return null;
  if (cell.formula || cell.sharedFormula) return cached(cell.result);
  if (cell.richText) return cell.richText.map(x => x.text).join('');
  return cell;
}
function readSnapshot(file, expectedHash) {
  const bytes = fs.readFileSync(file);
  assert.equal(digest(bytes), expectedHash);
  return bytes;
}
async function loadYear(Excel, parser, year, buffer) {
  const w = new Excel.Workbook();
  await w.xlsx.load(buffer);
  const config = parser.WORKBOOK_CONFIGS.find(c => c.seasonYear === year);
  function rows(spec) {
    const sheet = w.worksheets.find(s => s.name.trim() === spec.sheetName);
    assert(sheet);
    const left = sheet.dimensions.left;
    const out = [];
    for (let i = 1; i <= sheet.rowCount; i++) {
      const row = sheet.getRow(i);
      const cells = [];
      for (let j = left; j <= sheet.columnCount; j++) cells.push(cached(row.getCell(j).value));
      if (cells.some(x => x != null)) out.push(cells);
    }
    return out;
  }
  const stats = (spec, group) => spec ? parser.parseStatsSheet(rows(spec), group, year, spec.parser) : [];
  return {
    regular: stats(config.regularStatsSheet, 'regular'),
    playoffs: stats(config.playoffStatsSheet, 'playoff'),
    standings: parser.parseStandingsSheet(rows(config.standingsSheet), year, config.standingsSheet.parser)
  };
}

// Retrospective sample only. Requiring a later shot by each side uses future
// information and must never determine whether to issue a live prediction.
// A special miss is still one attempt. A standalone Vom is not a shot.
function checkpoint(card, k) {
  const shots = card.game.sides.map(side => side.shotRows.map(row => row.eventFlags)
    .filter(e => e.make || e.miss || e.tri || e.di || e.guy || e['splash-out'])
    .map(e => e.make ? 1 : e.di ? 2 : e.tri ? 3 : 0));
  if (shots.some(s => s.length <= k)) return null;
  const cups = shots.map(s => sum(s.slice(0, k)));
  const final = shots.map(sum);
  if (Math.max(...cups) >= 10 || final[0] === final[1]) return null;
  return {x: cups[0] - cups[1], y: Number(final[0] > final[1])};
}
// Fit one logistic coefficient, no intercept, unit L2 penalty. Team swapping
// negates the lead, so a tied score always gives a probability of 0.5.
function fit(rows) {
  let b = 0;
  for (let i = 0; i < 25; i++) {
    let gradient = -b, curvature = 1;
    for (const {x, y} of rows) {
      const p = logistic(b * x);
      gradient += x * (y - p);
      curvature += x * x * p * (1 - p);
    }
    b += gradient / curvature;
  }
  return b;
}
function evaluate(rows) {
  assert(rows.length);
  const n = rows.length;
  for (const {p, y} of rows) assert(p > 0 && p < 1 && (y === 1 || y === 0));
  return {
    n,
    correct: rows.filter(({p,y}) => p !== 0.5 && (p > 0.5) === !!y).length,
    tied: rows.filter(({p}) => p === 0.5).length,
    brier: sum(rows.map(({p,y}) => (p - y) ** 2)) / n,
    logLoss: -sum(rows.map(({p,y}) => Math.log(y ? p : 1-p))) / n,
    averageFavorite: sum(rows.map(({p}) => Math.max(p,1-p))) / n
  };
}
async function run() {
  const Excel = require(path.join(backend, 'node_modules/exceljs'));
  const ts = require(path.join(backend, 'node_modules/typescript'));
  const {RuskiScorebookParser} = require(path.join(backend, 'dist/games/ruski/parser'));
  const {RuskiScorebookNormalizer} = require(path.join(backend, 'dist/games/ruski/normalizer'));
  stage = 'reviewed source checksums';
  const {aliases, teams, simulation, parser, loader} = getModel(ts);
  const name = aliases.toCanonicalAliasName;
  const pair = aliases.buildTeamKey;
  const rosters = sheet => sheet.game.sides.map(s => s.players.map(p => name(p.name)));
  const opponents = sheet => rosters(sheet).map(pair).sort().join('::');
  const dataFile = f => path.join(ghostDir, 'public/data', f);
  stage = 'workbook checksums';
  const inputs = new Map(years.map(([, f]) => [f, readSnapshot(dataFile(f), inputHashes[f])]));
  const finalName = years[2][1];
  const completed = readSnapshot(path.join(reportDir, 'docs', finalName), completedHash);
  stage = 'GHOST inputs';
  const yearsData = await Promise.all(years.map(([y,f]) => loadYear(Excel, parser, y, inputs.get(f))));
  const ghost = loader.buildTournamentDataFromRecords(
    yearsData.flatMap(d => d.regular), yearsData.flatMap(d => d.playoffs), yearsData.flatMap(d => d.standings)
  );
  async function parse(buffer) {
    return new RuskiScorebookParser().parseScorebook({
      buffer, originalName: finalName, sizeBytes: buffer.byteLength, metadata: {year: 2026}
    });
  }
  stage = '2026 input reconciliation';
  const initial = (await parse(inputs.get(finalName))).sheets.filter(s => s.game);
  const finalBook = await parse(completed);
  const complete = finalBook.sheets.filter(s => s.game);
  const snap = await new RuskiScorebookNormalizer(undefined, {
    now: () => '2026-12-30T00:00:00.000Z', year: 2026
  }).normalizeScorebook(finalBook);
  assert.equal(initial.length, 22);
  assert.equal(complete.length, 56);
  assert.equal(snap.matches.length, 59);
  const initialPairs = new Set(initial.map(opponents));
  assert.equal(initialPairs.size, initial.length);
  const sheetMap = new Map(complete.map(s => [s.name, s]));
  const initialNames = new Set(initial.map(s => s.name));
  const attempts = new Map();
  for (const s of initial) {
    assert.equal(s.game.status, 'FINAL');
    const original = sheetMap.get(s.name);
    assert(original && opponents(original) === opponents(s));
    const a = checkpoint(s,10), b = checkpoint(original,10);
    assert(a && b && a.x === b.x && a.y === b.y);
    for (const side of s.game.sides) for (const row of side.boxScoreTotals) {
      const key = name(row.playerName);
      const totals = attempts.get(key) || [0,0];
      totals[0] += row.stats.make || 0;
      totals[1] += row.stats.miss || 0;
      attempts.set(key,totals);
    }
  }
  const allPlayers = yearsData[2].regular;
  assert.equal(new Set(allPlayers.map(x => x.canonicalName)).size,64);
  for (const row of allPlayers) {
    const actual = attempts.get(row.canonicalName) || [0,0];
    assert.equal(row.hits,actual[0]);
    assert.equal(row.misses,actual[1]);
  }
  stage = 'match and roster checks';
  const byTeam = new Map(snap.tournament.teams.map(t => [t.id,pair(t.players.map(p => name(p.displayName)))]));
  const sample = [], excluded = {noCard:0, overlap:0, repeatedPairing:0, roster:0};
  for (const match of snap.matches) {
    const sheet = sheetMap.get(match.metadata?.sourceSheetName);
    if (!sheet) {excluded.noCard++; continue;}
    if (initialNames.has(sheet.name)) {excluded.overlap++; continue;}
    if (initialPairs.has(opponents(sheet))) {excluded.repeatedPairing++; continue;}
    const players = rosters(sheet);
    if (players.some((lineup, i) => pair(lineup) !== byTeam.get(match.participants[i].teamId) ||
        lineup.some(p => !ghost.playerProfiles[p]))) {excluded.roster++; continue;}
    assert.equal(match.status, 'final');
    const winner = match.participants.findIndex(p => p.teamId === match.score.winnerTeamId);
    assert(winner === 0 || winner === 1);
    const y = Number(winner === 0);
    assert.equal(y, checkpoint(sheet,10).y);
    sample.push({sheet, players, y, ids: match.participants.map(p => p.teamId)});
  }
  assert.equal(sample.length,32);
  stage = 'pregame replay';
  const neutral = sample.map(({y}) => ({y,p:0.5}));
  for (const row of sample) {
    const models = row.players.map(players => teams.buildTeamModel(teams.createTeamSelection(players),ghost));
    const result = simulation.evaluateMatchup(...models);
    const probs = result.fairMarket.moneyline.probabilities;
    assert(Math.abs(probs.optionA + probs.optionB - 1) < 1e-12);
    row.p = probs.optionA;
    row.standings = models.filter(m => m.standingsRecord).length;
    row.shooting = models.map(m => sum(m.profiles.map(p => p.shrunkPct)));
    row.evidence = result.fairMarket.confidence.label;
  }
  const output = {
    simulationsPerMatch: simulation.DEFAULT_SIMULATION_ITERATIONS,
    earlierGames: initial.length, excluded,
    totalTeamsInSample: new Set(sample.flatMap(r => r.ids)).size,
    referenceAttempts: sum(snap.matches.map(m => m.events.filter(e => e.type !== 'vom').length)),
    pregame: {
      neutral: evaluate(neutral), ghost: evaluate(sample),
      bothStandings: evaluate(sample.filter(r => r.standings === 2)),
      incompleteStandings: evaluate(sample.filter(r => r.standings < 2)),
      highCoverage: evaluate(sample.filter(r => r.evidence === 'High')),
      betterShootingCorrect: sample.filter(r => (r.shooting[0] > r.shooting[1]) === !!r.y && r.shooting[0] !== r.shooting[1]).length,
      shootingTies: sample.filter(r => r.shooting[0] === r.shooting[1]).length
    },
    live: {}
  };
  stage = 'live checkpoint replay';
  for (const k of [10,20]) {
    const training = initial.map(s => checkpoint(s,k)).filter(Boolean);
    const beta = fit(training);
    const rows = sample.flatMap(r => {
      const obs = checkpoint(r.sheet,k);
      if (!obs) return [];
      assert.equal(obs.y,r.y);
      return [{...obs, pregame:r.p}];
    });
    const forecast = f => evaluate(rows.map(r => ({y:r.y,p:f(r)})));
    const lead = forecast(r => logistic(beta * r.x));
    output.live[k] = {
      training:training.length, beta, lead,
      // Exploratory fixed alternatives. No held-out outcomes go into the fit.
      leadPlusPregame:forecast(r => logistic(beta * r.x + logit(r.pregame))),
      leader60:forecast(r => r.x === 0 ? 0.5 : r.x > 0 ? 0.6 : 0.4),
      pregame:forecast(r => r.pregame)
    };
  }
  console.log(JSON.stringify(output,null,2));
}
run().catch(() => {
  console.error('Replay stopped at ' + stage + '. Check the two paths, compiled backend, original sources and workbook versions.');
  process.exitCode = 1;
});
