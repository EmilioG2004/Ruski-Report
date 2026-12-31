'use strict';

const {createServer} = require('node:http');
const {randomBytes} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const {once} = require('node:events');

async function body(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') return null;
  const bytes = [];
  let size = 0;
  for await (const part of request) {
    size += part.length;
    if (size > 4096) return null;
    bytes.push(part);
  }
  return JSON.parse(Buffer.concat(bytes).toString('utf8'));
}

// The two local test builds have disjoint capabilities. Neither an admin
// session nor the production API participates. Only the driver can queue a
// synthetic action, override a display fixture or simulate unavailability.
async function bridge(game) {
  const scorer = randomBytes(32).toString('hex');
  const spectator = randomBytes(32).toString('hex');
  const feed = '/api/scoring/v1/rehearsal';
  const {sessionId} = game.score();
  const submit = '/api/scoring/v1/sessions/' + sessionId + '/commands';
  const display = {score:null, unavailable:false};
  let pending;
  const server = createServer({requestTimeout:5000, maxHeaderSize:4096}, async (request,response) => {
    const reply = (status, data = null) => {
      response.writeHead(status, {'Content-Type':'application/json','Cache-Control':'no-store'});
      response.end(JSON.stringify(data));
    };
    try {
      const {url, method, headers} = request;
      if (headers.origin || headers.host !== '127.0.0.1:' + server.address()?.port) return reply(403);
      if (headers.authorization === 'Bearer ' + spectator && method === 'GET') {
        if (url === '/v1/score') return reply(200,display.score ?? game.score());
        if (url === '/v1/forecast') return display.unavailable ? reply(503) :
          reply(200,{schemaVersion:1, synthetic:true, forecast:game.preview()});
      }
      if (headers.authorization !== 'Bearer ' + scorer) return reply(403);
      const step = pending;
      if (method === 'GET' && url === feed) {
        return reply(200,{synthetic:true, sessionId, command:step?.command ?? null});
      }
      if (method !== 'POST' || (url !== submit && url !== feed + '/ack')) return reply(403);
      const input = await body(request);
      if (!step || step !== pending || !input) return reply(409);
      if (url === submit) {
        if (!isDeepStrictEqual(input,step.command)) return reply(409);
        step.result ??= game.commit(input);
        try {
          return reply(200, await step.result);
        } catch (error) {
          clearTimeout(step.timer);
          if (step === pending) pending = undefined;
          step.reject(error);
          return reply(409);
        }
      }
      if (!step.result) return reply(409);
      const wire = await step.result;
      const state = wire.stateAfterCommand;
      const scores = Object.fromEntries(state.participants.map(team => [team.teamId,team.score]));
      if (!isDeepStrictEqual(input,{sessionId, commandId:wire.commandId, scores,
        version:wire.acceptedVersion, projectionVersion:wire.projectionVersion})) return reply(409);
      clearTimeout(step.timer);
      pending = undefined;
      step.resolve(wire);
      return reply(200,true);
    } catch {
      return reply(400);
    }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const {port} = server.address();
  return {
    display, scorer:{port,token:scorer}, spectator:{port,token:spectator},
    send(command) {
      if (pending) throw new Error('Previous action still in flight');
      return new Promise((resolve,reject) => {
        const timer = setTimeout(() => {
          const message = pending.result ? 'Missing native acknowledgement' : 'Missing native submission';
          pending = undefined;
          reject(new Error(message + ' at version ' + command.expectedVersion));
        },30000);
        pending = {command, resolve, reject, timer};
      });
    },
    async close() {
      if (pending) {
        clearTimeout(pending.timer);
        pending.reject(new Error('Rehearsal closed'));
        pending = undefined;
      }
      server.close();
      server.closeAllConnections();
      await once(server,'close');
    }
  };
}
module.exports = {bridge};
