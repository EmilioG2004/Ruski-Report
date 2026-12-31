'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const {bridge} = require('../rehearsal/bridge.cjs');

async function client(t,game) {
  const host = await bridge(game);
  t.after(()=>host.close());
  const request = (url,role,body,headers={}) => fetch('http://127.0.0.1:'+host.scorer.port+url,{
    method:body?'POST':'GET',
    body:body?JSON.stringify(body):undefined,
    headers:{...headers,'Content-Type':'application/json',
      ...(role?{Authorization:'Bearer '+host[role].token}:{})}
  });
  return {host,request};
}

const feed = '/api/scoring/v1/rehearsal';
const submit = '/api/scoring/v1/sessions/test/commands';
const score = () => ({sessionId:'test',status:'in_progress'});
test('anonymous, cross-role, web origin and public API requests fail closed',async t=>{
  let reads = 0;
  const {host,request} = await client(t,{score,preview:()=>{ reads++; return {checkpoint:10}; }});
  for (const url of ['/v1/score','/v1/forecast']) {
    for (const role of [null,'scorer']) assert.equal((await request(url,role)).status,403);
    assert.equal((await request(url,'spectator',null,{Origin:'https://example.invalid'})).status,403);
  }
  for (const role of [null,'spectator','scorer']) {
    assert.equal((await request('/api/v2/forecast',role)).status,403);
  }
  assert.equal((await request(feed,'spectator')).status,403);
  assert.equal((await request(submit,'spectator',{})).status,403);
  assert.equal(reads,0);
  const result = await request('/v1/forecast','spectator');
  assert.equal(result.headers.get('cache-control'),'no-store');
  assert.deepEqual(await result.json(),{schemaVersion:1,synthetic:true,forecast:{checkpoint:10}});
  host.display.unavailable = true;
  assert.equal((await request('/v1/forecast','spectator')).status,503);
  assert.deepEqual(await (await request('/v1/score','spectator')).json(),score());
  assert.equal(reads,1);
});

test('only the scripted command may be submitted and only a mapped receipt advances the driver',async t=>{
  const wire = {commandId:'one',acceptedVersion:1,projectionVersion:5,
    stateAfterCommand:{participants:[{teamId:'a',score:0},{teamId:'b',score:0}]}};
  let writes = 0;
  const {host,request} = await client(t,{score,commit:async()=>{ writes++; return wire; }});
  const command = {commandId:'one',expectedVersion:0,action:{kind:'start'}};
  assert.equal((await request(submit,'scorer',command)).status,409);
  const completed = host.send(command);
  const step = await (await request(feed,'scorer')).json();
  assert.deepEqual(step,{synthetic:true,sessionId:'test',command});
  assert.equal((await request(submit,'scorer',{...command,expectedVersion:1})).status,409);
  assert.equal(writes,0);
  for (let i=0;i<2;i++) assert.deepEqual(await (await request(submit,'scorer',command)).json(),wire);
  assert.equal(writes,1);
  const ack = {sessionId:'test',commandId:'one',version:1,projectionVersion:5,scores:{a:0,b:0}};
  assert.equal((await request(feed+'/ack','scorer',{...ack,version:0})).status,409);
  assert.equal((await request(feed+'/ack','scorer',ack)).status,200);
  assert.deepEqual(await completed,wire);
  assert.equal((await (await request(feed,'scorer')).json()).command,null);
});
