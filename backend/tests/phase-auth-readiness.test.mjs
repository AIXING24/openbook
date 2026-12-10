import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRound2Probe} from '../diagnostics/phase-round2-entry.mjs';
import {createPhaseProbe} from '../diagnostics/phase-probe-entry.mjs';
import {phaseRound2Plan} from '../diagnostics/phase-round2-plan.mjs';
import {phaseProbePlan} from '../diagnostics/phase-probe-plan.mjs';
import {phaseAuthPlan as plan, authReadinessConfig} from '../diagnostics/phase-auth-plan.mjs';
import {readPhaseAuthEnvironment, projectPhaseEnvironment, phaseAuthStatus} from '../diagnostics/phase-auth-status.mjs';
import {createAuthReadinessProbe} from '../diagnostics/phase-auth-entry.mjs';
import {runAuthReadinessClient} from '../diagnostics/phase-auth-client.mjs';

const time = 1000000, token = 'a'.repeat(64);
const versionId = '11111111-1111-4111-8111-111111111111';
const expectedVersionHash = createHash('sha256').update(versionId).digest('hex');
const environment = () => ({VALIDATION_MODE: plan.mode, PHASE_PROBE_PREFIX: plan.prefix, AUTH_PROBE_RELEASE: plan.release,
  VALIDATION_STARTED_AT: new Date(time).toISOString(), VALIDATION_EXPIRES_AT: new Date(time + plan.lifetimeMs).toISOString(), VALIDATION_TOKEN: token, AUTH_VERSION: {id: versionId}});
const request = (sequence = 1, path = plan.path, authorization = 'Bearer ' + token, body) => new Request('https://fixture.invalid' + path, {method: 'POST', headers: {'content-type': 'application/json', 'x-auth-sequence': String(sequence), ...(authorization ? {authorization} : {})}, body: body ?? JSON.stringify({probe: 'fixed-auth-readiness', sequence})});
const hidden = values => Object.defineProperties({}, Object.fromEntries(Object.entries(values).map(([key, value]) => [key, {value, enumerable: false}])));

test('actual legacy wrapper drops non-enumerable fields while explicit projection preserves authorization', async () => {
  const values = {...environment(), VALIDATION_MODE: 'isolated-phase-probes-only', PHASE_PROBE_PREFIX: phaseRound2Plan.prefix};
  const old = await createRound2Probe({clock: () => time, onEvent() {}}).fetch(request(1, '/wrong'), hidden(values));
  assert.equal(old.status, 401);
  const read = readPhaseAuthEnvironment(hidden(values));
  const projected = projectPhaseEnvironment(read.values, undefined);
  projected.PHASE_PROBE_PREFIX = phaseProbePlan.prefix;
  const result = await createPhaseProbe({clock: () => time, onEvent() {}}).fetch(request(1, '/wrong'), projected);
  assert.equal(result.status, 400); assert.equal(values.PHASE_PROBE_PREFIX, phaseRound2Plan.prefix);
  if (process.env.AUTH_READINESS_REFERENCE === 'legacy') assert.equal(old.status, 400);
});

test('readiness accepts own, inherited and non-enumerable bindings without reading DB', async () => {
  for (const fields of [environment(), hidden(environment()), Object.create(environment())]) {
    Object.defineProperty(fields, 'DB', {get() {throw Error('DB must not be read');}});
    const result = await createAuthReadinessProbe({clock: () => time, onEvent() {}}).fetch(request(), fields);
    assert.equal(result.status, 200); const body = await result.json();
    assert.equal(body.ready, true); assert.equal(body.databaseAccessed, false); assert.equal(body.globalDeploymentReadyProven, false);
  }
});

test('auth condition flags distinguish malformed token, mismatch, future, expired and excessive lifetime', async () => {
  const worker = createAuthReadinessProbe({clock: () => time, onEvent() {}});
  for (const [patch, reason] of [
    [{VALIDATION_TOKEN: 'bad'}, 'tokenFormatValid'],
    [{VALIDATION_TOKEN: 'b'.repeat(64)}, 'tokenMatches'],
    [{VALIDATION_STARTED_AT: new Date(time + 1).toISOString()}, 'started'],
    [{VALIDATION_STARTED_AT: new Date(time - 1000).toISOString(), VALIDATION_EXPIRES_AT: new Date(time).toISOString()}, 'unexpired'],
    [{VALIDATION_EXPIRES_AT: new Date(time + plan.lifetimeMs + 1).toISOString()}, 'lifetimeValid'],
  ]) {
    const result = await worker.fetch(request(), {...environment(), ...patch});
    assert.equal(result.status, 401); assert.equal((await result.json()).reason, reason);
  }
});

test('namespace, mode and release gates reject before exposing diagnostic flags', async () => {
  for (const patch of [{PHASE_PROBE_PREFIX: phaseProbePlan.prefix}, {VALIDATION_MODE: 'production'}, {AUTH_PROBE_RELEASE: 'old-release'}]) {
    const response = await createAuthReadinessProbe({clock: () => time, onEvent() {}}).fetch(request(), {...environment(), ...patch});
    assert.equal(response.status, 401); assert.equal((await response.json()).checks, undefined);
  }
});

test('invalid route, sequence, extra body keys and oversized stream never trigger auth event', async () => {
  let events = 0; const worker = createAuthReadinessProbe({clock: () => time, onEvent() {events++;}});
  for (const invalid of [request(1, '/wrong'), request(9), request(1, plan.path, 'Bearer ' + token, '{"probe":"fixed-auth-readiness","sequence":1,"extra":1}'), request(1, plan.path, 'Bearer ' + token, 'x'.repeat(513))]) assert.equal((await worker.fetch(invalid, environment())).status, 400);
  assert.equal(events, 0);
});

test('safe response and event omit credential values and unknown environment fields', async () => {
  const events = [], fields = {...environment(), PRIVATE_VALUE: 'must-not-appear'};
  const result = await createAuthReadinessProbe({clock: () => time, onEvent: value => events.push(value)}).fetch(request(), fields);
  const text = JSON.stringify({body: await result.json(), events});
  assert.doesNotMatch(text, /a{64}|Bearer |must-not-appear|VALIDATION_TOKEN|PRIVATE_VALUE/);
});

test('diagnosis matches legacy authorization decisions on comparable valid and invalid configurations', async () => {
  const values = {...environment(), VALIDATION_MODE: 'isolated-phase-probes-only', PHASE_PROBE_PREFIX: phaseProbePlan.prefix};
  const policy = {mode: values.VALIDATION_MODE, prefix: phaseProbePlan.prefix, lifetimeMs: phaseProbePlan.lifetimeMs};
  for (const patch of [{}, {VALIDATION_TOKEN: 'bad'}, {VALIDATION_EXPIRES_AT: new Date(time).toISOString()}, {VALIDATION_MODE: 'wrong'}]) {
    const fields = {...values, ...patch}, status = phaseAuthStatus(request(), fields, time, policy);
    const response = await createPhaseProbe({clock: () => time, onEvent() {}}).fetch(request(1, '/wrong'), projectPhaseEnvironment(fields, undefined));
    assert.equal(response.status, status.authorized ? 400 : 401);
  }
});

test('eight unique readiness observations include propagation convergence and two negative boundaries', async () => {
  let now = time, called = 0; const worker = createAuthReadinessProbe({clock: () => now, onEvent() {}});
  const session = {prefix: plan.prefix, workerName: plan.workerName, validationToken: token, expectedVersionHash, startedAt: new Date(time).toISOString(), expiresAt: new Date(time + plan.lifetimeMs).toISOString(), attempts: 0};
  const report = await runAuthReadinessClient(session, {clock: () => now, pause: async amount => {now += amount;}, save: async () => {}, invoke: async descriptor => {
    called++; const fields = {...environment(), ...(called < 3 ? {VALIDATION_TOKEN: undefined} : {})};
    const response = await worker.fetch(request(descriptor.sequence, descriptor.path, descriptor.authorized ? 'Bearer ' + token : null), fields);
    return {httpStatus: response.status, body: await response.json()};
  }});
  assert.equal(called, 8); assert.equal(report.complete, true); assert.equal(report.ready, true);
  assert.equal(report.attempts[0].httpStatus, 401); assert.equal(report.attempts[6].httpStatus, 401); assert.equal(report.attempts[7].httpStatus, 400);
  assert.equal(report.globalDeploymentReadyProven, false);
  assert.equal(report.expectedVersionChecked, true); assert.equal(report.attempts[5].status.versionMatched, true);
  await assert.rejects(() => runAuthReadinessClient(session, {}));
});

test('client stops after transport failure and preserves charged count without retry', async () => {
  let called = 0, saved;
  const session = {prefix: plan.prefix, workerName: plan.workerName, validationToken: token, startedAt: new Date(time).toISOString(), expiresAt: new Date(time + plan.lifetimeMs).toISOString(), attempts: 0};
  await assert.rejects(() => runAuthReadinessClient(session, {clock: () => time, pause: async () => {}, save: async report => {saved = structuredClone(report);}, invoke: async () => {called++; throw Error('private fixture');}}));
  assert.equal(called, 1); assert.equal(session.attempts, 1); assert.equal(saved.attempts[0].failed, true);
  assert.doesNotMatch(JSON.stringify(saved), /private fixture|a{64}/);
});

test('new configuration has no D1, no Cron and a bounded ten-minute lifetime', () => {
  const config = authReadinessConfig('a'.repeat(32), new Date(time).toISOString());
  assert.equal(config.name, plan.workerName); assert.equal(config.d1_databases, undefined);
  assert.deepEqual(config.triggers.crons, []);
  assert.equal(Date.parse(config.vars.VALIDATION_EXPIRES_AT) - Date.parse(config.vars.VALIDATION_STARTED_AT), 600000);
});

test('protocol failure preserves HTTP502 and does not retain unknown raw response content', async () => {
  let saved;
  const session = {prefix: plan.prefix, workerName: plan.workerName, validationToken: token, startedAt: new Date(time).toISOString(), expiresAt: new Date(time + plan.lifetimeMs).toISOString(), attempts: 0};
  await assert.rejects(() => runAuthReadinessClient(session, {clock: () => time, pause: async () => {}, save: async report => {saved = structuredClone(report);}, invoke: async () => ({httpStatus: 502, body: {private: token}})}));
  assert.equal(saved.attempts[0].httpStatus, 502); assert.equal(saved.attempts[0].failureCategory, 'response-protocol');
  assert.doesNotMatch(JSON.stringify(saved), /a{64}|private/);
});

test('last readiness observations must both pass and malformed diagnostics never count as ready', async () => {
  for (const malformed of [false, true]) {
    let now = time, called = 0;
    const session = {prefix: plan.prefix, workerName: plan.workerName, validationToken: token, startedAt: new Date(time).toISOString(), expiresAt: new Date(time + plan.lifetimeMs).toISOString(), attempts: 0};
    const worker = createAuthReadinessProbe({clock: () => now, onEvent() {}});
    const run = () => runAuthReadinessClient(session, {clock: () => now, pause: async value => {now += value;}, save: async () => {}, invoke: async selected => {
      called++; const response = await worker.fetch(request(selected.sequence, selected.path, selected.authorized ? 'Bearer ' + token : null), {...environment(), ...(called === 6 ? {VALIDATION_TOKEN: undefined} : {})});
      const body = await response.json();
      if (malformed && called === 1) body.checks.extra = true;
      return {httpStatus: response.status, body};
    }});
    if (malformed) {await assert.rejects(run); assert.equal(called, 1);}
    else {const report = await run(); assert.equal(report.complete, true); assert.equal(report.ready, false);}
  }
});

test('valid auth cannot prove deployment ready without a matching expected version', async () => {
  for (const expected of [undefined, 'b'.repeat(64)]) {
    let now = time;
    const session = {prefix: plan.prefix, workerName: plan.workerName, validationToken: token, startedAt: new Date(time).toISOString(), expiresAt: new Date(time + plan.lifetimeMs).toISOString(), attempts: 0, ...(expected === undefined ? {} : {expectedVersionHash: expected})};
    const worker = createAuthReadinessProbe({clock: () => now, onEvent() {}});
    const report = await runAuthReadinessClient(session, {clock: () => now, pause: async value => {now += value;}, save: async () => {}, invoke: async selected => {
      const response = await worker.fetch(request(selected.sequence, selected.path, selected.authorized ? 'Bearer ' + token : null), environment());
      return {httpStatus: response.status, body: await response.json()};
    }});
    assert.equal(report.authReady, true); assert.equal(report.ready, false);
  }
});
