'use strict';

// Optional after building backend and installing the rehearsal-only PGlite
// dependencies. Run node --test scripts/ghost/rehearsal/m7-smoke.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const {createMatch} = require('./m7.cjs');
const {trial} = require('./trial.cjs');

test('an unavailable post-commit reader cannot hold the next M7 write', {timeout:30000}, async t => {
  const match = await createMatch();
  let startRead, release;
  const reading = new Promise(resolve=>{ startRead = resolve; });
  const blocked = new Promise(resolve=>{ release = resolve; });
  const game = trial({...match,async readForWorker() {
    startRead();
    await blocked;
    throw new Error('Reader offline');
  }},{enabled:true});
  t.after(async () => { release(); await game.close(); });
  const start = {commandId:randomUUID(),expectedVersion:0,action:{kind:'start'}};
  const first = await game.commit(start);
  await reading;
  const job = game.settled();
  assert.equal((await game.commit(start)).projectionVersion,first.projectionVersion);
  const normal = await game.commit({commandId:randomUUID(),expectedVersion:1,
    action:{kind:'begin_normal',teamId:match.teamIds[0]}});
  assert.equal(normal.acceptedVersion,2);
  release();
  await job;
  assert.equal(game.preview(),null);
  const {commands} = await match.read();
  assert.equal(commands.length,2);
});

test('M7 pins survive retries, stale commands, Undo, final and a separate correction', async t => {
  const match = await createMatch();
  t.after(match.close);
  const {teamIds, playerIds, read, commit, correct} = match;
  const scores = pin => teamIds.map(id => pin.projection.scores.find(s => s.teamId === id).score);
  const initial = await read();
  assert.equal(initial.session.version, 0);
  assert.equal(initial.projection.status, 'scheduled');
  assert.deepEqual(scores(initial), [null, null]);
  await assert.rejects(correct(), /requires an active M7 final/);

  const first = randomUUID();
  const start = {kind: 'start'};
  const normal = {kind: 'begin_normal', teamId: teamIds[0]};
  const [receipt, frozen, duplicate, next, playing] = await Promise.all([
    commit(first, 0, start), read(), commit(first, 0, start), commit(randomUUID(), 1, normal), read()
  ]);
  assert(isDeepStrictEqual(receipt, duplicate));
  assert.equal(frozen.commands.length, 1);
  assert.equal(frozen.projection.projectionVersion, receipt.projectionVersion);
  assert.equal(playing.commands.length, 2);
  assert.equal(playing.projection.projectionVersion, next.projectionVersion);
  assert(playing.projection.projectionVersion > frozen.projection.projectionVersion);
  assert(frozen.session.state.roster.teams.every(team => team.players.length === 2));
  await assert.rejects(commit(first, 0, normal), {code: 'SCORING_COMMAND_REUSED'});

  const make = side => ({kind: 'shot', outcome: 'make', playerId: playerIds[side][0]});
  await assert.rejects(commit(randomUUID(), 1, make(0)), {code: 'SCORING_VERSION_STALE'});
  assert(isDeepStrictEqual(playing, await read()));
  await commit(randomUUID(), 2, make(0));
  assert.deepEqual(scores(await read()), [1, 0]);
  await commit(randomUUID(), 3, {kind: 'undo', targetSequence: 3});
  const undone = await read();
  assert.deepEqual(scores(undone), [0, 0]);
  assert.equal(undone.commands.length, 4);
  assert(!undone.effectiveEvents.some(event => event.sequence === 3));

  await commit(randomUUID(), 4, make(1));
  await commit(randomUUID(), 5, {kind: 'finalize'});
  const final = await read();
  assert.equal(final.session.status, 'finalized');
  assert.deepEqual(scores(final), [0, 1]);
  assert.equal(final.projection.sourceAdapter, 'in_app_live');
  assert.equal(final.projection.revisionId, final.session.finalizedRevisionId);

  const result = await correct();
  const corrected = await read();
  assert.equal(corrected.projection.sourceAdapter, 'operator_correction');
  assert.equal(corrected.projection.sessionVersion, null);
  assert.equal(corrected.projection.projectionVersion, result.projectionVersion);
  assert(result.projectionVersion > final.projection.projectionVersion);
  assert.equal(corrected.projection.revisionId, result.revisionId);
  assert.notEqual(result.revisionId, final.projection.revisionId);
  assert.equal(result.winnerTeamId, teamIds[0]);
  assert.deepEqual(scores(corrected), [1, 0]);
  assert(isDeepStrictEqual(corrected.commands, final.commands));
  assert(isDeepStrictEqual(corrected.effectiveEvents, final.effectiveEvents));
  assert(isDeepStrictEqual(corrected.session, final.session));
  await assert.rejects(correct(), /requires an active M7 final/);
  assert(isDeepStrictEqual(receipt, await commit(first, 0, start)));
  assert(isDeepStrictEqual(corrected, await read()));
});
