'use strict';

const {execFileSync} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const {mkdirSync, writeFileSync, readFileSync, rmSync} = require('node:fs');
const {join} = require('node:path');
const {isDeepStrictEqual} = require('node:util');
const {setTimeout: wait} = require('node:timers/promises');
const {play} = require('./play.cjs');
const {bridge} = require('./bridge.cjs');

const [root,compact,large,...modes] = process.argv.slice(2);
const sim = (...args) => execFileSync('xcrun',['simctl',...args],{
  encoding:'utf8', stdio:['ignore','pipe','pipe'],timeout:45000
}).trim();

function connect(size,mode) {
  return async game => {
    const host = await bridge(game);
    const apps = [];
    const directory = join(root,'evidence',size + '-' + mode);
    mkdirSync(directory,{recursive:true});
    async function launch(app) {
      if (app.signal) rmSync(app.signal,{force:true});
      for (let i=0;i<3;i++) {
        try {
          sim('launch','--terminate-running-process',app.id,app.bundle,...(app.signal?['-ghost-observe']:[]));
          return;
        } catch (error) {
          if (i===2) throw error;
          await wait(1000);
        }
      }
    }
    async function install(id,role,file) {
      const bundle = 'com.emiliogarcia.ruskireport.' + role;
      sim('install',id,join(root,role,'Build/Products/Debug-iphonesimulator/Ruski Report.app'));
      const cache = join(sim('get_app_container',id,bundle,'data'),'Library/Caches');
      mkdirSync(cache,{recursive:true});
      const app = {id,bundle,file:join(cache,file),
        signal:role==='spectator'?join(cache,'ghost-displayed.json'):null};
      apps.push(app);
      writeFileSync(app.file,JSON.stringify(host[role]),{mode:0o600});
      await launch(app);
      return app;
    }
    async function close() {
      for (const app of apps) {
        try { sim('terminate',app.id,app.bundle); } catch { /* already exited */ }
        rmSync(app.file,{force:true});
        if (app.signal) rmSync(app.signal,{force:true});
      }
      await host.close();
    }

    try {
      const scorer = await install(size==='compact'?large:compact,'scorer','scoring-rehearsal.json');
      const viewer = await install(size==='compact'?compact:large,'spectator','ghost-preview.json');
      async function observe(label,score,forecast) {
        const {tournamentId,matchId,projectionVersion,sessionVersion,status,teams,winnerTeamId} = score;
        const expected = {tournamentId,matchId,projectionVersion,sessionVersion,status,
          teamIds:teams.map(t=>t.id), scores:teams.map(t=>t.score),
          probabilities:forecast?.probabilities ?? [], historyAttempts:forecast?.historyAttempts ?? []};
        if (winnerTeamId) expected.winnerTeamId = winnerTeamId;
        if (forecast) expected.checkpoint = forecast.checkpoint;
        const until = Date.now()+30000;
        while (true) {
          let state;
          try { state = JSON.parse(readFileSync(viewer.signal,'utf8')); } catch { /* initial launch */ }
          if (isDeepStrictEqual(state,expected)) break;
          if (Date.now()>until) {
            const fields = Object.keys({...state,...expected}).filter(k=>!isDeepStrictEqual(state?.[k],expected[k]));
            throw new Error('Display mismatch at ' + label + ' (' + fields.join(',') + ')');
          }
          await wait(100);
        }
        console.log(size,mode,label,status,sessionVersion,projectionVersion,
          expected.scores.join('-'),expected.probabilities.map(p=>Math.round(p*100)).join('/'));
        if (mode==='on' || ['start','slow','ten','twenty','final','corrected'].includes(label)) {
          await wait(250);
          sim('io',viewer.id,'screenshot',join(directory,label+'.png'));
          if (label==='twenty' || label==='final') sim('io',scorer.id,'screenshot',join(directory,'scorer-'+label+'.png'));
        }
      }
      async function fixtures(score,forecast) {
        // Swap only the test display. The old forecast remains on the wire
        // to check that the view refuses a different tournament's prediction.
        host.display.unavailable = true;
        await observe('forecast-unavailable',score,null);
        host.display.unavailable = false;
        const other = {...score,tournamentId:randomUUID()};
        for (const status of ['in_progress','cancelled','forfeited','bye','final']) {
          const teams = other.teams.slice(0,status==='bye'?1:2).map(team=>({...team,score:null}));
          const live = status==='in_progress';
          host.display.score = {...other,status,teams:live?other.teams:teams,
            scoreAvailability:live?'partial':'unavailable',
            winnerTeamId:['forfeited','bye'].includes(status)?teams[0].id:null};
          await observe(live?'tournament-switch':status==='final'?'score-unavailable':status,host.display.score,null);
        }
        sim('ui',viewer.id,'appearance','dark');
        sim('ui',viewer.id,'content_size','accessibility-extra-large');
        host.display.score = {...score,teams:score.teams.map(t=>({...t,name:t.name+' · First Year Tournament Champions'}))};
        await observe('long-names-accessibility',host.display.score,forecast);
        sim('ui',viewer.id,'content_size','large');
        sim('ui',viewer.id,'appearance','light');
        host.display.score = null;
      }
      return {
        send:host.send, close,
        async reconnect() {
          for (const app of apps) sim('terminate',app.id,app.bundle);
          await wait(600);
          for (const app of apps) await launch(app);
        },
        async observe(label,score,forecast) {
          await observe(label,score,forecast);
          if (mode==='on' && label==='start') await fixtures(score,forecast);
        }
      };
    } catch (error) {
      await close();
      throw error;
    }
  };
}

(async () => {
  if (!root || !compact || !large || compact===large) throw new Error('Two disposable simulators required');
  for (const size of ['compact','large']) {
    for (const mode of modes.length ? modes : ['on','off','faults']) {
      const result = await play(mode,connect(size,mode));
      console.log(size,JSON.stringify(result));
    }
  }
})().catch(error => {
  // No raw HTTP/SQL errors, app containers or capability values in the report.
  if (/^(Display mismatch|Missing native)/.test(error.message)) console.error(error.message);
  const code = /^SCOR(ING|ER)_[A-Z_]+$/.test(error.code) ? error.code : error.name;
  console.error('Rehearsal failed',code,error.stack.split('\n').filter(s=>s.includes('/rehearsal/')).slice(0,3));
  process.exitCode = 1;
});
