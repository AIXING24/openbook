import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync, readFileSync, writeFileSync, readdirSync, unlinkSync, mkdtempSync, rmSync, lstatSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {isIP} from 'node:net';
import {pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {assemblyCloudPlan as plan} from '../diagnostics/version-hash-plan-06.mjs';
import {createAssemblyCloudEngine} from '../diagnostics/version-hash-engine-06.mjs';
import {collectVersionHashTelemetry} from '../diagnostics/version-hash-telemetry-06.mjs';
import {createAssemblyTransport, captureAssemblyTransfer, assemblyReadinessTransfer, splitVersionTransfer} from '../diagnostics/version-hash-transport-06.mjs';
import {analyzePhaseTransfer, phaseResponseMarker, unknownPhaseDiagnostic} from '../diagnostics/version-hash-transfer-analysis-06.mjs';
import {PhaseDiagnosticError} from '../diagnostics/phase-client-diagnostics.mjs';
import {loadCloudflareAuthorities} from './with-cloudflare-trust.mjs';
import {phaseCloudHash} from '../diagnostics/phase-probe-cloud-control.mjs';
import {assertPairAbOriginal} from '../diagnostics/pair-ab-control.mjs';
import {deployWorkerArtifact, setWorkerArtifactSecret, buildWorkerUpload} from '../diagnostics/worker-upload-artifact.mjs';

const execute = promisify(execFile);
const {execute: executeAssembly, assertSession: assertRound3Session} = createAssemblyCloudEngine(plan);
export async function runAssemblyCloud(command, confirmation) {
  assert.ok(['all', 'cleanup'].includes(command)); assert.equal(confirmation, '--confirm-scope=' + plan.prefix);
  const original = assertPairAbOriginal(JSON.parse(readFileSync('wrangler.local.json'))), accountPath = '/accounts/' + original.account_id;
  const files = ['diagnostics/version-hash-plan-06.mjs', 'diagnostics/version-hash-entry-06.mjs', 'diagnostics/version-hash-cache.mjs', 'diagnostics/assembly-cloud-preparation.mjs', 'diagnostics/pair-ab-control.mjs', 'scripts/cloud-phase-probe-control.mjs', 'scripts/with-cloudflare-trust.mjs', 'diagnostics/version-hash-engine-06.mjs', 'diagnostics/version-hash-client-06.mjs', 'diagnostics/version-hash-preparation-06.mjs', 'diagnostics/version-hash-transport-06.mjs', 'diagnostics/version-hash-transfer-analysis-06.mjs', 'diagnostics/assembly-join.mjs', 'diagnostics/worker-upload-artifact.mjs', 'diagnostics/stage-readiness.mjs', 'diagnostics/stage-readiness-client.mjs', 'diagnostics/phase-version-proof.mjs', 'diagnostics/phase-auth-status.mjs', 'diagnostics/stage-telemetry.mjs', 'diagnostics/version-hash-telemetry-06.mjs', 'diagnostics/phase-probe-entry.mjs', 'diagnostics/phase-probe-preparation.mjs', 'diagnostics/phase-client-diagnostics.mjs', 'diagnostics/evidence-upload.mjs', 'diagnostics/evidence-shards.mjs', 'scripts/cloud-version-hash-06.mjs', 'market-evidence.mjs', 'market-validation.mjs'];
  const sourceHashes = Object.fromEntries(files.map(name => [name, phaseCloudHash(readFileSync(name))]));
  assert.equal(sourceHashes['market-evidence.mjs'], '23026240118998159573f87ac8f1d6388149892506e22a9a650bdd3c5527f822');
  assert.equal(sourceHashes['market-validation.mjs'], '434a9edb023cbf9951a69655a3a4160ff2cb3b88a923af7873ee70974f7b57af');
  let directory, token, cliEnvironment, savedSession;
  const written = new Set();
  const recoveryTag = command === 'cleanup' ? 'recovery-' + Date.now() + '-' : '';
  const store = {
    files: async () => readdirSync('.'),
    async publish(suffix, data) {
      const name = plan.prefix + '-' + recoveryTag + suffix + '-v0.3.6.json';
      writeFileSync(name, JSON.stringify({...data, sourceHashes}, null, 2) + '\n', {flag: written.has(name) ? 'w' : 'wx'}); written.add(name);
      console.log(JSON.stringify({stage: suffix, clientComplete: data.complete ?? null, attempts: data.attempts?.length ?? data.attempts ?? null}));
    },
    async createPrivate(session) {writeFileSync(plan.sessionFile, JSON.stringify(session), {flag: 'wx', mode: 0o600}); savedSession = session;},
    async privateSave(session) {
      assertRound3Session(original, session);
      const info = lstatSync(plan.sessionFile); assert.ok(info.isFile() && !info.isSymbolicLink() && (info.mode & 0o777) === 0o600);
      const current = JSON.parse(readFileSync(plan.sessionFile)); assert.equal(current.validationToken, session.validationToken); assert.equal(current.startedAt, session.startedAt); assert.ok(session.attempts >= current.attempts && session.readyAttempts >= current.readyAttempts);
      writeFileSync(plan.sessionFile, JSON.stringify(session), {mode: 0o600}); savedSession = session;
    },
    async removePrivate() {
      const info = lstatSync(plan.sessionFile); assert.ok(info.isFile() && !info.isSymbolicLink() && (info.mode & 0o777) === 0o600);
      const current = JSON.parse(readFileSync(plan.sessionFile)); assertRound3Session(original, current);
      assert.equal(current.validationToken, savedSession.validationToken); assert.equal(current.startedAt, savedSession.startedAt);
      for (const name of [plan.configFile, plan.sessionFile]) if (existsSync(name)) unlinkSync(name);
    }
  };
  async function dataRequest(url, method = 'GET', body, authenticated = true, contentType = 'application/json') {
    const config = 'url = ' + JSON.stringify(url) + '\nrequest = ' + JSON.stringify(method) + '\n' +
      (authenticated ? 'header = ' + JSON.stringify('Authorization: Bearer ' + token) + '\nheader = ' + JSON.stringify('Content-Type: ' + contentType) + '\n' : 'header = "Accept: application/dns-json"\n') +
      (body ? 'data = ' + JSON.stringify(contentType === 'application/json' ? JSON.stringify(body) : body) + '\n' : '');
    const transfer = splitVersionTransfer(await captureAssemblyTransfer(config)).transfer;
    let result = analyzePhaseTransfer(transfer, {kind: 'management', expectedStatus: 200});
    if (result.httpStatus >= 201 && result.httpStatus <= 299 && result.diagnostics.failureCategory === 'http-unexpected-status') result = analyzePhaseTransfer(transfer, {kind: 'management', expectedStatus: result.httpStatus});
    if (result.diagnostics.failureCategory) throw new PhaseDiagnosticError(result.diagnostics);
    const bytes = Buffer.isBuffer(transfer.stdout) ? transfer.stdout : Buffer.from(transfer.stdout);
    const index = bytes.lastIndexOf(Buffer.from(phaseResponseMarker));
    const data = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes.subarray(0, index)));
    if (data.success === false || data.errors?.length) throw new PhaseDiagnosticError({...result.diagnostics, failureCategory: 'response-protocol', failureStage: 'protocol'});
    return data;
  }
  const api = (path, method, body) => {assert.ok(path.startsWith(accountPath + '/') || path === '/graphql'); return dataRequest('https://api.cloudflare.com/client/v4' + path, method, body);};
  const operator = {
    async deploy(config) {
      writeFileSync(plan.configFile, JSON.stringify(config), {flag: 'wx', mode: 0o600});
      const result = await deployWorkerArtifact(config, plan, {
        build: input => buildWorkerUpload(input, {environment: cliEnvironment}),
        upload: (path, artifact) => {
          assert.equal(path, accountPath + '/workers/scripts/' + plan.workerName);
          return dataRequest('https://api.cloudflare.com/client/v4' + path, 'PUT', artifact.text, true, artifact.contentType);
        }, api});
      await store.publish('upload-artifact', {officialDryRun: true, legacyScriptApi: true, ...result});
    },
    async secret(config, value) {await setWorkerArtifactSecret(config, plan, value, api);}
  };
  async function resolveAddress(hostname) {
    assert.match(hostname, /^gaintrace-phase-controls-06\.[a-z0-9-]+\.workers\.dev$/);
    const observations = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      for (const [resolver, base] of [['cloudflare', 'https://cloudflare-dns.com/dns-query?name='], ['google', 'https://dns.google/resolve?name=']]) {
        try {
          const data = await dataRequest(base + encodeURIComponent(hostname) + '&type=A', 'GET', undefined, false);
          const address = data.Answer?.find(answer => answer.type === 1 && answer.name.replace(/\.$/, '') === hostname && isIP(answer.data) === 4)?.data;
          observations.push({attempt, resolver, ipv4Present: Boolean(address), dnsStatus: data.Status});
          await store.publish('dns', {observations, tlsVerified: true}); if (data.Status === 0 && address) return address;
        } catch (error) {observations.push({attempt, resolver, diagnostic: error instanceof PhaseDiagnosticError ? error.diagnostics : unknownPhaseDiagnostic()}); await store.publish('dns', {observations, tlsVerified: true});}
      }
      if (attempt < 3) await sleep(30000);
    }
    throw new PhaseDiagnosticError(unknownPhaseDiagnostic());
  }
  try {
    assert.notEqual(process.env.NODE_TLS_REJECT_UNAUTHORIZED, '0');
    directory = mkdtempSync(join(tmpdir(), 'gaintrace-assembly-ca-'));
    const bundle = join(directory, 'verified-ca.pem'); writeFileSync(bundle, (await loadCloudflareAuthorities()).join('\n') + '\n', {flag: 'wx', mode: 0o600});
    cliEnvironment = {...process.env, NODE_EXTRA_CA_CERTS: bundle};
    const credentials = await execute('./node_modules/.bin/wrangler', ['auth', 'token', '--json', '--config', 'wrangler.local.json'], {env: cliEnvironment, maxBuffer: 100000, timeout: 30000});
    token = JSON.parse(credentials.stdout).token; assert.ok(typeof token === 'string' && token.length > 20);
    if (command === 'cleanup') {
      const info = lstatSync(plan.sessionFile); assert.ok(info.isFile() && !info.isSymbolicLink() && (info.mode & 0o777) === 0o600);
      savedSession = JSON.parse(readFileSync(plan.sessionFile));
    }
    await executeAssembly({original, api, operator, store, resolveAddress, transfer: (session, descriptor) => createAssemblyTransport(session)(descriptor), pause: sleep,
      environment: 'cloud-authorized', readinessTransfer: (session, descriptor) => assemblyReadinessTransfer(session, descriptor),
      observeTelemetry: async ({session, readinessReport, checks, call, pause, publish}) => {
        const expected = readinessReport.attempts.map(record => ({clientAttempt: record.attempt, kind: 'readiness', sequence: record.sequence, httpStatus: record.httpStatus, expectedVersionHash: session.expectedVersionHash, versionPolicy: 'fresh', cacheHit: false}));
        for (const record of checks.attempts) expected.push({clientAttempt: session.readyAttempts + record.attempt, kind: record.kind, sequence: record.sequence, mode: record.mode, padded: record.padded, round: record.round, httpStatus: record.httpStatus, stages: record.stages, expectedVersionHash: session.expectedVersionHash, versionPolicy: record.versionPolicy, cacheHit: record.versionProof?.cacheHit});
        await collectVersionHashTelemetry({api: call, account: original.account_id, workerName: plan.workerName,
          from: Date.parse(readinessReport.attempts[0].startedAt) - 2000, to: Date.parse(checks.completedAt) + 2000, expected, pause,
          publish: data => publish('telemetry-' + data.sample, data)});
      }, ...(command === 'cleanup' ? {recoverySession: savedSession} : {})});
  } finally {if (directory) rmSync(directory, {recursive: true, force: true});}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {assert.equal(process.argv.length, 4); await runAssemblyCloud(process.argv[2], process.argv[3]);}
  catch {console.error('Assembly comparison execution incomplete; raw credentials/responses withheld. Check independent cleanup records; do not rerun a consumed namespace.'); process.exitCode = 1;}
}
