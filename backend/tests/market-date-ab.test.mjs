import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {assessDateCachedEvidence} from '../diagnostics/date-evidence.mjs';
import {assessValuationEvidence} from '../market-evidence.mjs';
import {marketValidation, mockMarketEvidence} from '../market-validation.mjs';
import {marketDateValidation} from '../market-date-validation.mjs';
import {dateAbMarketKinds, dateAbKinds, dateAbResultPassed, summarizeDateAb} from '../market-date-ab.mjs';
import {parseValidationRun, repeatedMarketKinds} from '../market-cpu-repeat.mjs';
import {gateCases} from '../diagnostics/gate-cases.mjs';
import {analyzeHistoricalWindow} from '../market-history-telemetry.mjs';

const outcome = (assess, input) => {try {return {result: assess(input)};} catch (error) {return {error: error.name, message: error.message};}};
const now = Date.parse('2026-11-26T08:00:00Z'), token = 'e'.repeat(64);
const env = {VALIDATION_MODE: 'isolated-market-only', VALIDATION_STARTED_AT: new Date(now - 1000).toISOString(), VALIDATION_EXPIRES_AT: new Date(now + 600000).toISOString(), VALIDATION_TOKEN: token};
const request = (kind, options = {}) => new Request('https://fixture.invalid/validation/market?kind=' + kind, {headers: {authorization: 'Bearer ' + token}, ...options});

test('date-only gate source differs only by a request-local date validation closure', () => {
  const original = readFileSync(new URL('../market-evidence.mjs', import.meta.url), 'utf8'), candidate = readFileSync(new URL('../diagnostics/date-evidence.mjs', import.meta.url), 'utf8');
  const originalBody = original.slice(original.indexOf('export function assessValuationEvidence('));
  const candidateBody = candidate.slice(candidate.indexOf('export function assessDateCachedEvidence('));
  const addition = "  const dateChecks=new Map();\n  const validDate=value=>{\n    if(typeof value!=='string')return parseDate(value);\n    if(!dateChecks.has(value))dateChecks.set(value,parseDate(value));\n    return dateChecks.get(value);\n  };\n";
  assert.ok(candidateBody.includes(addition));
  assert.equal(candidateBody.replace(addition, '').replace('assessDateCachedEvidence(', 'assessValuationEvidence('), originalBody);
  for (const name of ['profiles', 'httpsUrl', 'approved']) assert.equal(candidate.match(new RegExp('^const ' + name + '=.*$', 'm'))[0], original.match(new RegExp('^const ' + name + '=.*$', 'm'))[0]);
  assert.ok(candidate.includes("import {marketCloseAt} from '../market-evidence.mjs'"));
});

test('minimal date candidate matches every complete outcome and does not mutate fixed or seeded inputs', () => {
  for (const {name, input} of gateCases()) {
    const before = structuredClone(input);
    assert.deepEqual(outcome(assessDateCachedEvidence, input), outcome(assessValuationEvidence, input), name);
    assert.deepEqual(input, before, name);
  }
});

test('date-only caches cannot preserve approvals, dates or readiness from a prior call', () => {
  const input = mockMarketEvidence(5);
  assert.equal(assessDateCachedEvidence(input).status, 'verified-candidate');
  input.date = '2026-02-30';
  assert.throws(() => assessDateCachedEvidence(input), /Invalid valuation date/);
  const restored = mockMarketEvidence(5);
  restored.approvedProviders['isolated-fixture'] = false;
  assert.equal(assessDateCachedEvidence(restored).status, 'pending');
  restored.approvedProviders['isolated-fixture'] = true;
  restored.now -= 14400000;
  assert.equal(assessDateCachedEvidence(restored).status, 'pending');
});

test('fixed A/B plan contains six samples per condition in both orders and only twenty-six calls', () => {
  const plan = dateAbMarketKinds('cpu-date-ab-01');
  assert.equal(plan.length, 26);
  for (const kind of dateAbKinds) assert.equal(plan.filter(selected => selected === kind).length, 6);
  assert.deepEqual(plan.slice(0, 4), dateAbKinds);
  assert.deepEqual(plan.slice(4, 8), dateAbKinds.toReversed());
  assert.deepEqual(plan.slice(-2), ['unauthorized', 'blocked-source']);
  assert.equal(parseValidationRun(['--mock-only', '--run-id=cpu-date-ab-01']).withSourceKey, false);
  assert.throws(() => parseValidationRun(['--with-massive-secret', '--run-id=cpu-date-ab-01']));
  assert.throws(() => repeatedMarketKinds('cpu-date-ab-01'));
});

test('shared HTTP wrapper returns equivalent compact evidence and blocks all upstream routes', async () => {
  let sourceCalls = 0;
  const worker = marketDateValidation(marketValidation({clock: () => now, fetchSource: () => {sourceCalls++; throw Error('Unexpected source');}}));
  for (const kind of dateAbKinds) {
    const response = await worker.fetch(request(kind), env);
    assert.equal(dateAbResultPassed(kind, {httpStatus: response.status, payload: await response.json()}), true);
  }
  for (const kind of ['summary', 'history', 'fx', 'today-readiness']) assert.equal((await worker.fetch(request(kind), {...env, MASSIVE_API_KEY: 'accidental-test-secret-only'})).status, 404);
  for (const kind of dateAbKinds) {
    assert.equal((await worker.fetch(request(kind, {headers: {}}), env)).status, 401);
    assert.equal((await worker.fetch(request(kind, {method: 'POST'}), env)).status, 405);
    assert.equal((await worker.fetch(request(kind), {...env, VALIDATION_EXPIRES_AT: new Date(now).toISOString()})).status, 401);
  }
  assert.equal(sourceCalls, 0);
});

test('A/B correlation and summaries preserve missing data and independent variant peaks', () => {
  const stages = dateAbMarketKinds('cpu-date-ab-01').map((kind, index) => ({kind, startedAt: new Date(now + index * 3000).toISOString(), completedAt: new Date(now + index * 3000 + 500).toISOString(), httpStatus: kind === 'unauthorized' ? 401 : kind === 'blocked-source' ? 404 : 200}));
  const rows = stages.map(stage => [stage.completedAt, stage.kind === 'unauthorized' ? 'baseline-5' : stage.kind === 'blocked-source' ? 'summary' : stage.kind, 1, 'info', 'ok']);
  const buckets = stages.map((stage, index) => ({dimensions: {datetime: stage.startedAt, scriptName: 'gaintrace-market-validation'}, sum: {requests: 1}, max: {cpuTime: index === 1 ? 10754 : 1000}}));
  const complete = analyzeHistoricalWindow(rows, {runId: 'cpu-date-ab-01', stages}, {buckets}), result = summarizeDateAb(complete);
  assert.equal(complete.bucketCorrelationComplete, true);
  assert.equal(result.groups.find(group => group.kind === 'dateonly-5').status, 'peak-reproduced');
  assert.equal(result.groups.find(group => group.kind === 'baseline-5').status, 'no-peak-observed');
  assert.equal(result.pairs.length, 12);
  assert.equal(result.pairs[0].candidateMinusBaselineMs, 9.754);
  const missing = analyzeHistoricalWindow(rows, {runId: 'cpu-date-ab-01', stages}, {buckets: buckets.slice(1)});
  assert.equal(summarizeDateAb(missing).groups.find(group => group.kind === 'baseline-5').status, 'inconclusive');
  assert.equal(result.universalFreeHeadroomProven, false);
  assert.equal(result.rootCauseProven, false);
});

test('recorded cloud comparison keeps both date-only peaks red after complete call correlation', () => {
  const read = kind => JSON.parse(readFileSync(new URL('../market-cpu-date-ab-01-' + kind + '-v0.3.6.json', import.meta.url), 'utf8'));
  const result = analyzeHistoricalWindow(read('dashboard').rows, read('checks'), read('cpu'));
  assert.equal(result.calls.length, 26);
  assert.equal(result.sequenceComplete, true);
  assert.equal(result.bucketCorrelationComplete, true);
  assert.equal(result.status, 'peak-reproduced');
  const comparison = summarizeDateAb(result);
  const fifty = comparison.groups.find(group => group.kind === 'dateonly-50');
  assert.equal(fifty.maxCpuMs, 12.217);
  assert.equal(fifty.samplesMs.filter(value => value > 10).length, 2);
  assert.ok(fifty.samplesMs.includes(10.481));
  assert.equal(fifty.status, 'peak-reproduced');
  assert.equal(comparison.groups.find(group => group.kind === 'baseline-50').maxCpuMs, 6.689);
  assert.equal(comparison.pairs.filter(pair => pair.candidateMinusBaselineMs < 0).length, 4);
  assert.equal(comparison.universalFreeHeadroomProven, false);
  assert.equal(comparison.rootCauseProven, false);
});

test('initial twenty-four-bucket result remains incomplete rather than silently replaced by final telemetry', () => {
  const read = kind => JSON.parse(readFileSync(new URL('../market-cpu-date-ab-01-' + kind + '-v0.3.6.json', import.meta.url), 'utf8'));
  const initial = read('cpu-initial');
  assert.equal(initial.observedRequests, 24);
  const result = analyzeHistoricalWindow(read('dashboard').rows, read('checks'), initial);
  assert.equal(result.sequenceComplete, true);
  assert.equal(result.bucketCorrelationComplete, false);
  assert.deepEqual(result.missingBucketCorrelations.map(call => call.clientSequence), [23, 26]);
  const comparison = summarizeDateAb(result);
  assert.equal(comparison.groups.find(group => group.kind === 'dateonly-5').status, 'inconclusive');
  assert.equal(comparison.groups.find(group => group.kind === 'dateonly-50').status, 'peak-reproduced');
});
