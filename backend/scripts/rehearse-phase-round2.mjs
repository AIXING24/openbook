import assert from 'node:assert/strict';
import {existsSync, writeFileSync} from 'node:fs';
import {rehearseRound2, round2SourceHashes} from '../diagnostics/phase-round2-rehearsal.mjs';

const location = new URL('../phase-round2-preparation-local-v0.3.6.json', import.meta.url);
try {
  assert.equal(process.argv.length, 2); assert.equal(existsSync(location), false);
  const models = [];
  for (const scenario of ['success', 'http-html', 'http2-stream', 'deploy-failure', 'lost-create-response', 'cleanup-failure', 'reporting-failure', 'expired', 'existing-target']) models.push(await rehearseRound2({scenario}));
  const native = await rehearseRound2({native: true});
  assert.equal(native.failure, null); assert.equal(native.probeAttempts, 40); assert.equal(native.reports.audit.originalCommitMatches, 18);
  assert.equal(native.nativeRuntimeDisposed, true); assert.equal(native.privateSessionRemoved, true);
  const report = {version: 'backend v0.3.6 diagnosed round2 local acceptance', checkedAt: new Date().toISOString(), complete: true,
    prefixReservedNotConsumed: 'market-phase-controls-02', cloudRequests: 0, cloudResourcesCreated: false, cpuMeasured: false, freeBudgetApproved: false,
    oldSecondFailureDiagnosed: false, actualCurlTransfersExecuted: false, modeledControlPlane: true, controlPlaneAuthorizationObtained: false,
    sourceHashes: round2SourceHashes(), models, native};
  assert.doesNotMatch(JSON.stringify(report), /a{64}|Bearer |private-fixture|@qq\.com|active_token|claim_token/);
  writeFileSync(location, JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
  console.log(JSON.stringify({complete: true, modelScenarios: models.length, nativeRequests: native.probeAttempts, nativeCommits: native.reports.audit.originalCommitMatches, nativeDisposed: true, cloudRequests: 0}));
} catch {console.error('Round2 local acceptance incomplete; raw fixtures and old reports withheld, no cloud run started.'); process.exitCode = 1;}
