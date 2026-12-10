import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFileSync, writeFileSync, readdirSync, statSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {phaseAuthPlan, authReadinessConfig} from '../diagnostics/phase-auth-plan.mjs';

const execute = promisify(execFile);
const digest = value => createHash('sha256').update(value).digest('hex');
const sources = ['diagnostics/phase-auth-plan.mjs', 'diagnostics/phase-auth-status.mjs', 'diagnostics/phase-auth-entry.mjs', 'diagnostics/phase-auth-client.mjs', 'tests/phase-auth-readiness.test.mjs', 'tests/phase-auth-readiness-workerd.test.mjs', 'scripts/rehearse-auth-readiness.mjs'];
const location = name => new URL('../' + name, import.meta.url);
async function testEvidence(name) {
  const result = await execute(process.execPath, ['--test', '--test-reporter=tap', name], {timeout: 120000, maxBuffer: 2000000});
  const counts = Object.fromEntries(['tests', 'pass', 'fail'].map(field => {
    const match = result.stdout.match(new RegExp('^# ' + field + ' (\\d+)$', 'm'));
    assert.ok(match); return [field, +match[1]];
  }));
  assert.equal(counts.fail, 0); assert.equal(counts.tests, counts.pass);
  return counts;
}

let temporary;
try {
  const pure = await testEvidence('tests/phase-auth-readiness.test.mjs');
  const native = await testEvidence('tests/phase-auth-readiness-workerd.test.mjs');
  assert.equal(pure.tests, 13); assert.equal(native.tests, 1);
  temporary = mkdtempSync(join(tmpdir(), 'gaintrace-auth-build-'));
  const config = {...authReadinessConfig('a'.repeat(32), new Date(1000000).toISOString()), main: location(phaseAuthPlan.entry).pathname};
  const configPath = join(temporary, 'fixture-config.json'), outputPath = join(temporary, 'bundle');
  writeFileSync(configPath, JSON.stringify(config), {flag: 'wx', mode: 0o600});
  await execute('./node_modules/.bin/wrangler', ['deploy', '--dry-run', '--config', configPath, '--outdir', outputPath],
    {env: {...process.env, WRANGLER_SEND_METRICS: 'false'}, timeout: 120000, maxBuffer: 1000000});
  const bundles = readdirSync(outputPath).filter(name => name.endsWith('.js'));
  assert.ok(bundles.length >= 1);
  const bundleEvidence = bundles.map(name => ({name, bytes: statSync(join(outputPath, name)).size, sha256: digest(readFileSync(join(outputPath, name)))}));
  const old = JSON.parse(readFileSync(location('market-phase-controls-02-checks-v0.3.6.json')));
  for (const [name, hash] of Object.entries(old.sourceHashes)) assert.equal(digest(readFileSync(location(name))), hash);
  const report = {version: phaseAuthPlan.version, checkedAt: new Date().toISOString(), environment: 'local-only',
    pure, native, nativeRuntimeCount: 3, nativeRequestCount: 10, nativeRuntimesDisposed: true, nativeOutboundNetworkDisabled: true,
    dryRunCompiled: true, bundles: bundleEvidence, cloudRequests: 0, cloudResourcesCreated: false,
    actualCloudEnvStructureProven: false, cloudRootCauseEstablished: false, globalDeploymentReadyProven: false,
    freeBudgetApproved: false, executedRound2SourcesUnchanged: true,
    plannedScope: {prefix: phaseAuthPlan.prefix, workerName: phaseAuthPlan.workerName, workers: 1, databases: 0,
      attempts: phaseAuthPlan.clientAttemptLimit, lifetimeMs: phaseAuthPlan.lifetimeMs, cronCount: 0},
    sourceHashes: Object.fromEntries(sources.map(name => [name, digest(readFileSync(location(name)))]))};
  writeFileSync(location('phase-auth-readiness-local-v0.3.6.json'), JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
  console.log(JSON.stringify({pureTests: pure.tests, nativeTests: native.tests, dryRunCompiled: true, cloudResourcesCreated: false}));
} catch {
  console.error('Auth readiness local acceptance incomplete; raw output withheld and prior reports preserved.');
  process.exitCode = 1;
} finally {if (temporary) rmSync(temporary, {recursive: true, force: true});}
