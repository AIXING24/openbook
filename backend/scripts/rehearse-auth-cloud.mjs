import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {rehearseAuthCloud} from '../diagnostics/phase-auth-rehearsal.mjs';

const execute = promisify(execFile), hash = value => createHash('sha256').update(value).digest('hex');
try {
  const output = await execute(process.execPath, ['--test', '--test-reporter=tap', 'tests/phase-auth-cloud.test.mjs'], {timeout: 120000, maxBuffer: 1000000});
  assert.match(output.stdout, /^# tests 10$/m); assert.match(output.stdout, /^# pass 10$/m); assert.match(output.stdout, /^# fail 0$/m);
  const models = [];
  for (const name of ['success', 'lag', 'transport', 'wrong-version', 'deploy-failure', 'existing', 'report-failure', 'expired', 'wrong-owner', 'cleanup-failure']) models.push(await rehearseAuthCloud(name));
  const names = ['diagnostics/phase-auth-cloud.mjs', 'diagnostics/phase-auth-rehearsal.mjs', 'scripts/cloud-auth-readiness.mjs', 'scripts/rehearse-auth-cloud.mjs', 'tests/phase-auth-cloud.test.mjs'];
  const location = name => new URL('../' + name, import.meta.url);
  const entryReport = readFileSync(location('phase-auth-readiness-local-v0.3.6.json'));
  for (const [name, digest] of Object.entries(JSON.parse(entryReport).sourceHashes)) assert.equal(hash(readFileSync(location(name))), digest);
  const report = {version: 'backend v0.3.6 auth cloud executor local candidate', checkedAt: new Date().toISOString(), environment: 'local-model-only',
    tests: 10, models, mockedDeploymentAndManagement: true, cloudRequests: 0, cloudResourcesCreated: false,
    actualCloudEnvStructureProven: false, rootCauseEstablished: false, globalDeploymentReadyProven: false, freeBudgetApproved: false,
    entryAcceptanceHash: hash(entryReport), sourceHashes: Object.fromEntries(names.map(name => [name, hash(readFileSync(location(name)))]))};
  assert.doesNotMatch(JSON.stringify(report), /Bearer |a{64}|validationToken|PRIVATE_VALUE|private fixture|@qq\.com/);
  writeFileSync(location('phase-auth-cloud-local-v0.3.6-r2.json'), JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
  console.log(JSON.stringify({tests: 10, models: models.length, cloudRequests: 0, cloudResourcesCreated: false}));
} catch {
  console.error('Auth executor local rehearsal incomplete; raw details withheld and prior reports preserved.'); process.exitCode = 1;
}
