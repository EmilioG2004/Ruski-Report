'use strict';
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {setTimeout: wait} = require('node:timers/promises');
const {createMatch} = require('./m7.cjs');
const {trial} = require('./trial.cjs');

// The Mac driver and Simulator pair run this same deterministic scenario.
// A driver sends one native action and acknowledges its mapped receipt.
// Only the test driver waits for UI observation. The scoring path never
// waits for prediction, an observer, or a future shot.
async function play(mode, connect = async game => ({
  send: command => game.commit(command), observe: async () => {}
}), {correct = true, inspectProgression} = {}) {
  assert(['on','off','faults'].includes(mode));
  const match = await createMatch();
  const {teamIds, playerIds} = match;
  let hold, started, attempts = 0, jobs = 0;
  const delayed = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { hold = resolve; });
  const game = trial(match, {enabled: mode !== 'off', beforeIssue: async () => {
    jobs++;
    if (mode !== 'faults') return;
    if (jobs === 2) { started(); await gate; }
    if (jobs === 3) throw new Error('Synthetic worker failure');
  }});
  let driver;
  try {
    driver = await connect(game);
    let version = 0, last;
    const send = async (action, retry = false) => {
      const command = {commandId: randomUUID(), expectedVersion: version, action, fencingToken:'1'};
      const receipt = await driver.send(command);
      last = command;
      assert(!/forecast|probabilities|ghost/i.test(JSON.stringify(receipt)), 'Unexpected scorer field');
      version++;
      assert.equal(receipt.acceptedVersion, version);
      assert.equal(receipt.commandId, command.commandId);
      if (retry) {
        const copy = await driver.send(command);
        assert.equal(copy.acceptedVersion,version);
        assert.equal(copy.projectionVersion,receipt.projectionVersion);
      }
      assert.equal(game.score().sessionVersion, version);
    };
    const shot = (side, index, make, retry) => send({kind:'shot',playerId: playerIds[side][index % 2],
      outcome:make ? 'make' : 'miss'}, retry);
    async function check(label, checkpoint = null) {
      await game.settled();
      const forecast = game.preview();
      const score = game.score();
      if (checkpoint === null) assert.equal(forecast,null);
      else {
        assert.equal(forecast?.checkpoint, checkpoint);
        assert.equal(forecast.modelVersion,checkpoint===0?'ghost-pregame-neutral-v1':'ghost-live-lead-v1');
        assert.equal(forecast.tournamentId,match.tournamentId);
        assert.equal(forecast.matchId,match.matchId);
        assert(Number.isFinite(Date.parse(forecast.issuedAt)));
        assert.deepEqual(forecast.teamIds,teamIds);
        assert.deepEqual(forecast.historyAttempts,[0,24]);
        assert.equal(forecast.sessionVersion,version);
        assert.equal(forecast.projectionVersion,score.projectionVersion);
        assert.equal(forecast.sessionId,match.sessionId);
        const [a,b] = forecast.probabilities;
        assert(Math.abs(a+b-1)<1e-12);
        const expected = {0:0.5,10:0.6611934358326129,20:0.7519959439282794}[checkpoint];
        assert(Math.abs(a-expected)<1e-12);
      }
      await driver.observe(label,score,forecast);
    }

    await check('scheduled');
    await send({kind:'start'},true);
    await check('start',mode==='off'?null:0);
    await send({kind:'begin_normal',teamId:teamIds[0]});
    await check('normal');
    for (let i=0; i<20; i++) {
      await shot(0,i,i<6 || i===12 || i===16);
      await shot(1,i,i<5 || i===14,i===8);
      attempts += 2;
      if (i===9) {
        assert.deepEqual(game.score().teams.map(t=>t.score),[6,5]);
        if (mode==='faults') {
          await Promise.race([delayed,wait(5000,null,{ref:false}).then(()=>assert.fail('Worker did not start'))]);
          await driver.observe('slow',game.score(),null);
        } else await check('ten',mode==='on'?10:null);
        const oldJob = game.settled();
        await send({kind:'undo',targetSequence:version});
        hold();
        await oldJob;
        await check('undo');
        await shot(1,i,false);
        await check('recrossed');
        if (driver.reconnect) await driver.reconnect(game.score());
        assert.equal((await driver.send(last)).acceptedVersion,version);
        await check('reconnected');
      }
    }
    assert.deepEqual(game.score().teams.map(t=>t.score),[8,6]);
    await check('twenty',mode==='on'?20:null);
    await shot(0,20,true);
    await shot(0,21,true);
    await send({kind:'enter_redemption',teamId:teamIds[1]});
    await shot(1,20,false);
    await shot(1,21,false);
    attempts += 4;
    await send({kind:'finalize'},true);
    await check('final');
    assert.equal(game.score().winnerTeamId,teamIds[0]);
    const finalProgression = await match.progression();
    const audit = await game.audit();
    assert.equal(audit.commands,version);
    assert.equal(audit.attempts,attempts);
    assert.equal(audit.failures,0);
    assert.equal(jobs,mode==='off'?0:3);
    if (mode==='off') assert.equal(audit.report,null);
    else for (const k of [0,10,20]) {
      const counts = audit.report.checkpoints[k];
      const issued = mode==='faults' && k!==0 ? 0 : 1;
      assert.equal(counts.eligible,1);
      assert.equal(counts.issued,issued);
      assert.equal(counts.scored,issued);
      assert.equal(counts.skipped,0);
      assert.equal(counts.unscorable,0);
      assert.equal(counts.coverage,issued);
      assert.equal(counts.missed,1-issued);
    }
    if (correct) {
      const prior = game.score().projectionVersion;
      await game.correct();
      await check('corrected');
      assert.equal(game.score().winnerTeamId,teamIds[1]);
      assert.equal(game.score().sessionId,null);
      assert(game.score().projectionVersion>prior);
      assert.deepEqual((await game.audit()).report,audit.report);
    }
    inspectProgression?.([finalProgression,await match.progression()]);
    return {mode,commands:version,attempts,duplicateRetries:4,corrected:correct,report:audit.report};
  } finally {
    hold();
    try { await driver?.close?.(); } finally { await game.close(); }
  }
}

module.exports = {play};
if (require.main === module) {
  (async () => {
    let reference;
    function inspectProgression(results) {
      reference ??= results;
      assert.deepEqual(results,reference);
    }
    for (const mode of ['off','on','faults']) {
      console.log(JSON.stringify(await play(mode,undefined,{inspectProgression})));
    }
  })().catch(() => {
    console.error('Synthetic M7 rehearsal failed. Check the local fixture, build and dependencies.');
    process.exitCode = 1;
  });
}
