import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFileSync, writeFileSync, readdirSync, mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {assemblyCloudPlan as plan} from '../diagnostics/assembly-cloud-plan.mjs';
import {createAssemblyCloudEngine} from '../diagnostics/assembly-cloud-engine.mjs';
import {rehearseAssemblyCloud, assemblyFixtureOriginal} from '../diagnostics/assembly-cloud-rehearsal.mjs';

const execute = promisify(execFile), hash = value => createHash('sha256').update(value).digest('hex');
const location = name => new URL('../' + name, import.meta.url);
let temporary;
try {
  const pure = await execute(process.execPath, ['--test', '--test-reporter=tap', 'tests/assembly-cloud.test.mjs', 'tests/stage-telemetry.test.mjs'], {timeout: 120000, maxBuffer: 1000000});
  assert.match(pure.stdout, /^# tests 13$/m); assert.match(pure.stdout, /^# pass 13$/m); assert.match(pure.stdout, /^# fail 0$/m);
  const native = await rehearseAssemblyCloud({native: true}); assert.equal(native.failure, null); assert.equal(native.nativeRuntimeDisposed, true);
  const models = [];
  for (const scenario of ['success', 'http-html', 'http2-stream', 'deploy-failure', 'lost-create-response', 'cleanup-failure', 'reporting-failure', 'expired', 'existing-target', 'ready-version-mismatch', 'ready-missing-token']) models.push(await rehearseAssemblyCloud({scenario}));
  temporary = mkdtempSync(join(tmpdir(), 'gaintrace-assembly-build-'));
  const session = {account: assemblyFixtureOriginal.account_id, prefix: plan.prefix, workerName: plan.workerName, databaseName: plan.databaseName,
    freshIsolation: true, originalSettingsHash: 'b'.repeat(64), validationToken: 'a'.repeat(64), attempts: 0, readyAttempts: 0,
    startedAt: new Date(1000000).toISOString(), expiresAt: new Date(1000000 + plan.lifetimeMs).toISOString(), databaseCreationAttempted: true, workerCreationAttempted: false, databaseId: '22222222-2222-4222-8222-222222222222'};
  const config = {...createAssemblyCloudEngine(plan).config(assemblyFixtureOriginal, session), main: location(plan.entry).pathname};
  const configPath = join(temporary, 'fixture-config.json'), output = join(temporary, 'bundle');
  writeFileSync(configPath, JSON.stringify(config), {flag: 'wx', mode: 0o600});
  await execute('./node_modules/.bin/wrangler', ['deploy', '--dry-run', '--config', configPath, '--outdir', output], {env: {...process.env, WRANGLER_SEND_METRICS: 'false'}, timeout: 120000, maxBuffer: 1000000});
  const bundle = readdirSync(output).find(name => name.endsWith('.js')); assert.ok(bundle);
  const sources = ['diagnostics/assembly-cloud-plan.mjs', 'diagnostics/assembly-cloud-entry.mjs', 'diagnostics/assembly-cloud-transport.mjs', 'diagnostics/assembly-cloud-rehearsal.mjs', 'diagnostics/assembly-cloud-engine.mjs', 'diagnostics/assembly-cloud-client.mjs', 'diagnostics/assembly-cloud-preparation.mjs', 'diagnostics/assembly-transfer-analysis.mjs', 'diagnostics/stage-readiness.mjs', 'diagnostics/stage-readiness-client.mjs', 'diagnostics/phase-version-proof.mjs', 'diagnostics/stage-telemetry.mjs', 'scripts/cloud-assembly-query.mjs', 'scripts/rehearse-assembly-cloud.mjs', 'scripts/rehearse-assembly-cloud-r2.mjs', 'tests/assembly-cloud.test.mjs', 'tests/stage-telemetry.test.mjs'];
  const report = {version: plan.version, checkedAt: new Date().toISOString(), environment: 'local-only', pureTests: 13, nativeTests: 1,
    native, models, nativeVersionMetadataIsFixture: true, mockedControlPlane: true, dryRunCompiled: true, bundleBytes: readFileSync(join(output, bundle)).length,
    bundleHash: hash(readFileSync(join(output, bundle))), cloudRequests: 0, cloudResourcesCreated: false, cpuMeasured: false, freeBudgetApproved: false,
    sourceHashes: Object.fromEntries(sources.map(name => [name, hash(readFileSync(location(name)))]))};
  assert.doesNotMatch(JSON.stringify(report), /Bearer |validationToken|a{64}|@qq\.com|private-fixture/);
  writeFileSync(location('assembly-cloud-preparation-local-r2-v0.3.6.json'), JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
  console.log(JSON.stringify({pureTests: 13, nativeTests: 1, nativeRequests: native.readinessAttempts + native.probeAttempts, originalCommits: native.reports.audit.originalCommitMatches, dryRunCompiled: true}));
} catch {console.error('Assembly cloud local acceptance incomplete; raw output withheld and prior records preserved.'); process.exitCode = 1;}
finally {if (temporary) rmSync(temporary, {recursive: true, force: true});}
