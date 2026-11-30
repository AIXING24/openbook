import {execFile} from 'node:child_process';
import {readFileSync, writeFileSync, renameSync, existsSync} from 'node:fs';
import {isIP} from 'node:net';
import assert from 'node:assert/strict';
import {packDiagnosticUpload} from '../diagnostics/evidence-upload.mjs';
import {mockMarketEvidence} from '../market-validation.mjs';
import {assessValuationEvidence} from '../market-evidence.mjs';

const prefix = 'market-upload-cloud-01', hostname = 'gaintrace-upload-validation.aixing24-gaintrace.workers.dev';
if (existsSync(prefix + '-checks-v0.3.6.json')) {
  console.error('Diagnostic report already exists; use a new reviewed namespace rather than overwriting evidence.');
  process.exit(1);
}
const report = {version: 'backend v0.3.6 bounded upload cloud', startedAt: new Date().toISOString(), syntheticOnly: true, sourceRequests: 0, firstRequestColdStartProven: false, mobileAccessProven: false, productionWrites: false, stages: [], runs: [], cpuMeasured: false, limitations: 'Diagnostic TLS-preserving DNS route and sequential client driver, not Cron scheduling, mobile access, multi-user or real source validation. D1 metadata only counts this instrumented worker; setup/control API queries reported separately.'};
const save = () => {report.updatedAt = new Date().toISOString(); const file = prefix + '-checks-v0.3.6.json'; writeFileSync(file + '.tmp', JSON.stringify(report, null, 2) + '\n'); renameSync(file + '.tmp', file);};
try {
  const session = JSON.parse(readFileSync('.upload-session.local.json', 'utf8'));
  if (session.name !== 'gaintrace-upload-validation' || session.dbName !== 'gaintrace-upload-validation-db' || !/^[a-f0-9]{64}$/.test(session.validationToken) || Date.now() >= Date.parse(session.expiresAt)) throw Error('Invalid isolated session');
  const response = await fetch('https://cloudflare-dns.com/dns-query?name=' + hostname + '&type=A', {headers: {accept: 'application/dns-json'}, redirect: 'error', signal: AbortSignal.timeout(20000)}), dns = await response.json();
  const address = dns.Answer?.find(answer => answer.type === 1 && answer.name.replace(/\.$/, '') === hostname && isIP(answer.data) === 4)?.data;
  if (!response.ok || !address) throw Error('Diagnostic route unavailable');
  async function call(action, fields = {}, owner = 'fixture-alice', authorized = true, expectedHttp = 200) {
    if (report.stages.length >= 1000 || Date.now() >= Date.parse(session.expiresAt)) throw Error('Diagnostic request budget reached');
    const sequence = report.stages.length + 1, startedAt = new Date().toISOString(), body = JSON.stringify({action, account: owner, ...fields});
    const config = 'url = "https://' + hostname + '/local-upload"\n' + (authorized ? 'header = "Authorization: Bearer ' + session.validationToken + '"\n' : '') + 'header = "Content-Type: application/json"\nheader = "X-Validation-Sequence: ' + sequence + '"\ndata = ' + JSON.stringify(body) + '\n';
    const result = await new Promise(resolve => {
      const child = execFile('/usr/bin/curl', ['--disable', '--config', '-', '--resolve', hostname + ':443:' + address, '--silent', '--show-error', '--max-time', '30', '--proto', '=https', '--max-redirs', '0', '--write-out', '\n%{http_code}\n%{time_total}\n%header{x-validation-db}\n%header{x-validation-sequence}'], {maxBuffer: 200000, timeout: 35000}, (error, stdout) => {
        if (error) return resolve({transportFailed: true});
        const lines = stdout.split('\n'), returnedSequence = lines.pop(), databaseText = lines.pop(), elapsedSeconds = Number(lines.pop()), httpStatus = Number(lines.pop());
        try {resolve({httpStatus, curlElapsedMs: elapsedSeconds * 1000, sequence: Number(returnedSequence), database: databaseText ? JSON.parse(databaseText) : null, payload: JSON.parse(lines.join('\n'))});} catch {resolve({httpStatus, nonJsonResponse: true});}
      });
      child.stdin.on('error', () => resolve({transportFailed: true})); child.stdin.end(config);
    });
    const passed = result.httpStatus === expectedHttp && (authorized ? result.sequence === sequence && result.database?.complete === true : true) && result.payload;
    report.stages.push({sequence, action, startedAt, completedAt: new Date().toISOString(), httpStatus: result.httpStatus ?? null, clientWallMs: Date.now() - Date.parse(startedAt), curlElapsedMs: result.curlElapsedMs ?? null, database: result.database ?? null, returnedStatus: result.payload?.status ?? null, transportFailed: result.transportFailed ?? false, passed: Boolean(passed)});
    save();
    assert.ok(passed, 'Cloud upload action failed');
    return result.payload;
  }
  for (const [index, count] of [5, 50, 50, 5, 5, 50].entries()) {
    const input = mockMarketEvidence(count), packed = await packDiagnosticUpload(input), first = report.stages.length, startedAt = new Date().toISOString();
    const {id} = await call('begin', {key: 'run-' + index, header: packed.header, version: 'cloud-fixture-' + index});
    for (const part of packed.parts) assert.equal((await call('append', {id, part})).status, 'accepted');
    assert.equal((await call('seal', {id})).status, 'sealed');
    let steps = 0;
    while (steps++ < 160) {
      const result = await call('step', {id});
      assert.ok((result.processed ?? 0) <= 1);
      if (result.status === 'finished') break;
      assert.equal(result.status, 'progress');
    }
    assert.ok(steps < 160);
    assert.deepEqual((await call('result', {id})).result, assessValuationEvidence(input));
    const stages = report.stages.slice(first), database = stages.reduce((sum, stage) => ({rowsRead: sum.rowsRead + stage.database.rowsRead, rowsWritten: sum.rowsWritten + stage.database.rowsWritten, queries: sum.queries + stage.database.queries}), {rowsRead: 0, rowsWritten: 0, queries: 0});
    report.runs.push({index, count, startedAt, completedAt: new Date().toISOString(), fullPathCalls: stages.length, processingSteps: steps, uploadedRecords: packed.parts.length, wallMs: Date.now() - Date.parse(startedAt), database, referenceMatches: true});
    save(); console.log(JSON.stringify({phase: 'run', index, count, calls: stages.length, wallMs: report.runs.at(-1).wallMs, database}));
  }
  await call('state', {id: 'not-a-job'}, 'fixture-alice', false, 401);
  await call('failure', {}, 'fixture-alice', true, 405);
  report.completedAt = new Date().toISOString(); report.complete = report.runs.length === 6 && report.stages.every(stage => stage.passed); save();
} catch {
  report.complete = false; report.completedAt = new Date().toISOString(); save();
  console.error('Cloud upload checks incomplete; sensitive response bodies and authorization withheld.'); process.exitCode = 1;
}
