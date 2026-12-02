import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFileSync, writeFileSync, existsSync, unlinkSync, readdirSync, mkdtempSync, rmSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {isIP} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {loadCloudflareAuthorities} from './with-cloudflare-trust.mjs';
import {phaseProbePlan} from '../diagnostics/phase-probe-plan.mjs';
import {preparePhaseProbeFixtures, seedPhaseProbe, checkPhaseProbeCommit} from '../diagnostics/phase-probe-preparation.mjs';
import {assertPairAbOriginal, assertPairAbBindings} from '../diagnostics/pair-ab-control.mjs';
import {assessCpuObservation} from '../market-cpu-repeat.mjs';
import {phaseCloudVersion, phaseCloudHash, phaseSessionFile, phaseConfigFile, assertFreshPhaseCloud, assertPhaseCloudSession, phaseCloudConfig, runBoundedPhaseClient, phaseCloudLifecycle} from '../diagnostics/phase-probe-cloud-control.mjs';

const execute = promisify(execFile);

export function cloudSetupAdapter(query) {
  function prepare(sql, values = []) {
    return {sql, values, bind(...bound) {return prepare(sql, bound);}, async all() {const result = await query(sql, values); assert.equal(result.length, 1); return result[0];}, async first() {return (await this.all()).results[0] ?? null;}, async run() {return this.all();}};
  }
  return {prepare, async exec(schema) {
    for (const sql of schema.split(';').map(text => text.trim()).filter(Boolean)) {
      assert.match(sql, /^CREATE (?:TABLE|(?:UNIQUE )?INDEX) diag_/); await query(sql, []);
    }
  }, async batch(statements) {
    assert.ok(statements.length > 0 && statements.length <= 50);
    const groups = new Map();
    for (const statement of statements) {
      assert.match(statement.sql, /^INSERT INTO diag_[a-z_]+\([a-z_,]+\) VALUES\((?:\?,)*\?\)$/);
      assert.ok(statement.values.length > 0 && statement.values.length <= 100);
      assert.equal((statement.sql.match(/\?/g) ?? []).length, statement.values.length);
      if (!groups.has(statement.sql)) groups.set(statement.sql, []);
      groups.get(statement.sql).push(statement.values);
    }
    const results = [];
    for (const [template, rows] of groups) {
      const width = rows[0].length, count = Math.floor(100 / width), prefix = template.slice(0, template.indexOf(' VALUES'));
      for (let offset = 0; offset < rows.length; offset += count) {
        const selected = rows.slice(offset, offset + count);
        const sql = prefix + ' VALUES' + selected.map(() => '(' + rows[0].map(() => '?').join(',') + ')').join(',');
        results.push(...await query(sql, selected.flat()));
      }
    }
    return results;
  }};
}

export function curlProbeInput(session, selected) {
  const url = new URL(session.url);
  assert.equal(url.protocol, 'https:'); assert.equal(url.username, ''); assert.equal(url.password, ''); assert.equal(url.search, ''); assert.equal(url.hash, ''); assert.equal(url.pathname, '/');
  assert.match(url.hostname, /^gaintrace-phase-controls-01\.[a-z0-9-]+\.workers\.dev$/);
  assert.ok(['/phase-probe', '/not-phase-probe'].includes(selected.path));
  assert.equal(isIP(session.address), 4);
  const body = typeof selected.body === 'string' ? selected.body : JSON.stringify(selected.body);
  return {hostname: url.hostname, config: 'url = ' + JSON.stringify(url.origin + selected.path) + '\n' +
    (selected.authorized ? 'header = ' + JSON.stringify('Authorization: Bearer ' + session.validationToken) + '\n' : '') +
    'header = "Content-Type: application/json"\nheader = ' + JSON.stringify('X-Probe-Sequence: ' + selected.sequence) + '\n' +
    'data = ' + JSON.stringify(body) + '\n'};
}

async function curl(config, args = []) {
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/curl', ['--disable', '--config', '-', '--silent', '--show-error', '--max-time', '30', '--proto', '=https', '--max-redirs', '0', ...args], {maxBuffer: 2000000, timeout: 35000}, (error, stdout) => error ? reject(Error('Bounded HTTPS transport failed')) : resolve(stdout));
    child.stdin.on('error', () => reject(Error('Bounded HTTPS stdin failed'))); child.stdin.end(config);
  });
}

export async function runPhaseCloud(command) {
  assert.ok(['all', 'cleanup', 'cpu'].includes(command));
  const original = assertPairAbOriginal(JSON.parse(readFileSync('wrangler.local.json', 'utf8'))), accountPath = '/accounts/' + original.account_id;
  const sourceFiles = ['diagnostics/phase-probe-plan.mjs', 'diagnostics/phase-probe-entry.mjs', 'diagnostics/phase-probe-cloud-control.mjs', 'diagnostics/phase-probe-preparation.mjs', 'diagnostics/evidence-upload.mjs', 'diagnostics/evidence-shards.mjs', 'diagnostics/prepared-evidence.mjs', 'diagnostics/shard-schema.sql', 'scripts/cloud-phase-probe-control.mjs', 'scripts/with-cloudflare-trust.mjs', 'market-evidence.mjs', 'market-validation.mjs'];
  const sourceHashes = Object.fromEntries(sourceFiles.map(file => [file, phaseCloudHash(readFileSync(file))]));
  assert.equal(sourceHashes['market-evidence.mjs'], '23026240118998159573f87ac8f1d6388149892506e22a9a650bdd3c5527f822');
  assert.equal(sourceHashes['market-validation.mjs'], '434a9edb023cbf9951a69655a3a4160ff2cb3b88a923af7873ee70974f7b57af');
  let session, token, ownsSession = false, phase = 'official-cli-auth', caDirectory;
  const written = new Set(), file = suffix => phaseProbePlan.prefix + '-' + suffix + '-v0.3.6.json';
  function save(suffix, report) {
    const location = file(suffix);
    writeFileSync(location, JSON.stringify(report, null, 2) + '\n', {flag: written.has(location) ? 'w' : 'wx'}); written.add(location);
  }
  function privateSave() {assertPhaseCloudSession(original, session); writeFileSync(phaseSessionFile, JSON.stringify(session), {mode: 0o600});}
  async function api(path, method = 'GET', body) {
    assert.ok(path.startsWith(accountPath + '/') || path === '/graphql');
    if (ownsSession && phase !== 'cleanup') assert.ok(Date.now() < Date.parse(session.expiresAt) - 30000, 'Probe lifetime nearly exhausted');
    const config = 'url = ' + JSON.stringify('https://api.cloudflare.com/client/v4' + path) + '\nrequest = ' + JSON.stringify(method) + '\nheader = ' + JSON.stringify('Authorization: Bearer ' + token) + '\nheader = "Content-Type: application/json"\n' + (body ? 'data = ' + JSON.stringify(JSON.stringify(body)) + '\n' : '');
    const output = await curl(config, ['--write-out', '\n%{http_code}']);
    const split = output.lastIndexOf('\n'), status = Number(output.slice(split + 1)), data = JSON.parse(output.slice(0, split));
    assert.ok(status >= 200 && status < 300 && data.success !== false && !data.errors?.length, 'Official Cloudflare API failed');
    return data;
  }
  async function resources() {
    const workers = await api(accountPath + '/workers/scripts'), databases = await api(accountPath + '/d1/database?per_page=100');
    assert.ok(Array.isArray(workers.result) && Array.isArray(databases.result));
    assert.ok((databases.result_info?.total_pages ?? 1) <= 1 && databases.result.length < 100);
    return {workers: workers.result, databases: databases.result};
  }
  async function originalState() {
    const settings = await api(accountPath + '/workers/scripts/' + original.name + '/settings'), schedules = await api(accountPath + '/workers/scripts/' + original.name + '/schedules');
    assert.deepEqual(schedules.result?.schedules, []); return {hash: phaseCloudHash(settings.result), cronCount: 0};
  }
  const controlMeta = {setup: {queries: 0, rowsRead: 0, rowsWritten: 0}, audit: {queries: 0, rowsRead: 0, rowsWritten: 0}};
  async function query(sql, params = []) {
    assertPhaseCloudSession(original, session); assert.ok(session.databaseId); assert.ok(params.length <= 100);
    const data = await api(accountPath + '/d1/database/' + session.databaseId + '/query', 'POST', {sql, params});
    assert.ok(Array.isArray(data.result) && data.result.length > 0);
    for (const result of data.result) {
      assert.equal(result.success, true);
      assert.ok(Number.isSafeInteger(result.meta?.rows_read) && result.meta.rows_read >= 0 && Number.isSafeInteger(result.meta?.rows_written) && result.meta.rows_written >= 0);
      const group = phase === 'audit' ? controlMeta.audit : controlMeta.setup;
      group.queries++; group.rowsRead += result.meta.rows_read; group.rowsWritten += result.meta.rows_written;
    }
    return data.result;
  }
  let cliEnvironment;
  async function deploy() {
    phase = 'preflight';
    const listed = await resources(); assertFreshPhaseCloud(original, readdirSync('.'), listed);
    const baseline = await originalState();
    save('preflight', {version: phaseCloudVersion, checkedAt: new Date().toISOString(), freshIsolation: true, originalSettingsHash: baseline.hash, originalCronCount: 0, sourceHashes, paymentOrPlanChange: false, productionChanged: false});
    const startedAt = new Date().toISOString();
    session = {prefix: phaseProbePlan.prefix, account: original.account_id, workerName: phaseProbePlan.workerName, databaseName: phaseProbePlan.databaseName,
      originalSettingsHash: baseline.hash, freshIsolation: true, attempts: 0, databaseId: null, databaseCreationAttempted: false, workerCreationAttempted: false,
      startedAt, expiresAt: new Date(Date.now() + phaseProbePlan.lifetimeMs).toISOString(), validationToken: randomBytes(32).toString('hex')};
    writeFileSync(phaseSessionFile, JSON.stringify(session), {flag: 'wx', mode: 0o600}); ownsSession = true;
    phase = 'create-database'; session.databaseCreationAttempted = true; privateSave();
    const database = await api(accountPath + '/d1/database', 'POST', {name: phaseProbePlan.databaseName});
    assert.equal(database.result.name, phaseProbePlan.databaseName); session.databaseId = database.result.uuid; privateSave();
    phase = 'seed'; const fixtures = await preparePhaseProbeFixtures();
    session.fixtureManifest = fixtures.business.map(fixture => ({id: fixture.id, selected: fixture.selected, expected: fixture.expected})); privateSave();
    const seededRows = await seedPhaseProbe(cloudSetupAdapter(query), fixtures);
    save('seed', {version: phaseCloudVersion, checkedAt: new Date().toISOString(), seededRows, seedJsonBytes: Buffer.byteLength(JSON.stringify(fixtures.tables)), seedSha256: phaseCloudHash(fixtures.tables), controlApiD1Meta: controlMeta.setup, syntheticOnly: true, notWorkerCpu: true});
    const config = phaseCloudConfig(original, session);
    writeFileSync(phaseConfigFile, JSON.stringify(config), {flag: 'wx', mode: 0o600});
    phase = 'deploy-worker'; session.workerCreationAttempted = true; privateSave();
    await execute('./node_modules/.bin/wrangler', ['deploy', '--config', phaseConfigFile], {env: cliEnvironment, maxBuffer: 1000000, timeout: 120000});
    await new Promise((resolve, reject) => {
      const child = execFile('./node_modules/.bin/wrangler', ['secret', 'bulk', '--config', phaseConfigFile], {env: cliEnvironment, maxBuffer: 100000, timeout: 120000}, error => error ? reject(Error('Temporary probe secret setup failed')) : resolve());
      child.stdin.on('error', () => reject(Error('Probe secret stdin failed'))); child.stdin.end(JSON.stringify({VALIDATION_TOKEN: session.validationToken}));
    });
    const settings = await api(accountPath + '/workers/scripts/' + session.workerName + '/settings'), schedules = await api(accountPath + '/workers/scripts/' + session.workerName + '/schedules');
    assertPairAbBindings(config, settings, schedules);
    const subdomain = await api(accountPath + '/workers/subdomain'); assert.match(subdomain.result.subdomain, /^[a-z0-9-]+$/);
    session.url = 'https://' + session.workerName + '.' + subdomain.result.subdomain + '.workers.dev/'; privateSave();
    save('deployment', {version: phaseCloudVersion, deployedAt: new Date().toISOString(), startedAt: session.startedAt, expiresAt: session.expiresAt, workerName: session.workerName, databaseName: session.databaseName, databaseId: session.databaseId, sourceHashes, complete: true, bindingsVerified: true, cronCount: 0, syntheticOnly: true, productionChanged: false});
    console.log(JSON.stringify({phase, deployed: true, seededRows, workerName: session.workerName, cronCount: 0})); return session;
  }
  async function resolveProbeAddress(hostname) {
    const observations = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      for (const [resolver, base] of [['cloudflare', 'https://cloudflare-dns.com/dns-query?name='], ['google', 'https://dns.google/resolve?name=']]) {
        try {
          const data = JSON.parse(await curl('url = ' + JSON.stringify(base + encodeURIComponent(hostname) + '&type=A') + '\nheader = "Accept: application/dns-json"\n'));
          const address = data.Answer?.find(answer => answer.type === 1 && answer.name.replace(/\.$/, '') === hostname && isIP(answer.data) === 4)?.data;
          observations.push({resolver, attempt, checkedAt: new Date().toISOString(), dnsStatus: data.Status, ipv4Present: Boolean(address)});
          save('dns', {version: phaseCloudVersion, observations, hostnameTlsVerificationPreserved: true});
          if (data.Status === 0 && address) return address;
        } catch {observations.push({resolver, attempt, checkedAt: new Date().toISOString(), transportFailed: true});}
      }
      if (attempt < 3) await sleep(30000);
    }
    throw Error('Test hostname resolution unavailable');
  }
  async function checks() {
    phase = 'dns'; session.address = await resolveProbeAddress(new URL(session.url).hostname); privateSave();
    phase = 'client-checks';
    return runBoundedPhaseClient(session, {save: async report => {privateSave(); save('checks', report);}, wait: () => sleep(1200), invoke: async selected => {
      const input = curlProbeInput(session, selected);
      const output = await curl(input.config, ['--resolve', input.hostname + ':443:' + session.address, '--write-out', '\n%{http_code}\n%{time_total}\n%header{x-probe-sequence}\n%header{x-probe-mode}\n%header{x-probe-meta}\n%header{cf-ray}']);
      const lines = output.split('\n'), ray = lines.pop(), metadata = lines.pop(), returnedMode = lines.pop(), returnedSequenceText = lines.pop(), elapsedMs = Number(lines.pop()) * 1000, httpStatus = Number(lines.pop()), payload = JSON.parse(lines.join('\n'));
      return {httpStatus, elapsedMs, ray, returnedMode, returnedSequence: returnedSequenceText ? Number(returnedSequenceText) : null, stages: metadata ? JSON.parse(metadata) : null, ok: payload.ok === true};
    }});
  }
  async function audit(currentSession, client) {
    phase = 'audit'; const database = cloudSetupAdapter(query);
    const passed = new Set(client.attempts.filter(attempt => attempt.passed && attempt.kind === 'probe').map(attempt => attempt.sequence));
    const verified = session.fixtureManifest.filter(fixture => passed.has(fixture.selected.sequence));
    for (const fixture of verified) await checkPhaseProbeCommit(database, fixture);
    const slots = await database.prepare('SELECT count(*) total FROM diag_phase_slots WHERE used=1').first(), budget = await database.prepare('SELECT active_token FROM diag_phase_budget WHERE id=1').first(), tables = await database.prepare("SELECT count(*) total FROM sqlite_master WHERE type='table' AND name GLOB 'gt_*'").first();
    if (client.complete) {assert.equal(slots.total, 36); assert.equal(budget.active_token, null); assert.equal(verified.length, 18);}
    assert.equal(tables.total, 0);
    save('audit', {version: phaseCloudVersion, checkedAt: new Date().toISOString(), consumedSlots: slots.total, leaseReleased: budget.active_token === null, originalCommitMatches: verified.length, productionTables: tables.total, allClientRequestsPassed: client.complete, controlApiD1Meta: controlMeta.audit, notWorkerCpu: true, complete: client.complete === true});
    console.log(JSON.stringify({phase, commitsVerified: verified.length, consumedSlots: slots.total, controlApiD1Meta: controlMeta}));
  }
  async function observe(client, suffix = 'cpu') {
    phase = 'cpu'; if (!client.attempts.length) return;
    const start = new Date(Math.floor(Date.parse(client.startedAt) / 60000) * 60000).toISOString(), end = new Date(Math.ceil(Date.parse(client.completedAt) / 60000) * 60000).toISOString();
    const graph = 'query($accountTag:string,$start:string,$end:string,$scriptName:string){viewer{accounts(filter:{accountTag:$accountTag}){workersInvocationsAdaptive(limit:1000,filter:{scriptName:$scriptName,datetime_geq:$start,datetime_leq:$end}){sum{requests errors subrequests cpuTimeUs} max{cpuTime} quantiles{cpuTimeP50 cpuTimeP99} dimensions{datetime scriptName status}}}}}';
    for (let attempt = 1; attempt <= 3; attempt++) {
      const data = await api('/graphql', 'POST', {query: graph, variables: {accountTag: original.account_id, start, end, scriptName: phaseProbePlan.workerName}});
      const buckets = data.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
      assert.ok(Array.isArray(buckets) && buckets.length < 1000 && buckets.every(bucket => bucket.dimensions.scriptName === phaseProbePlan.workerName));
      const condition = {scriptName: phaseProbePlan.workerName, expectedClientRequests: client.attempts.length, buckets}, observation = assessCpuObservation(condition);
      const report = {version: phaseCloudVersion, queriedAt: new Date().toISOString(), timeRange: {start, end}, condition, observation, units: 'Official GraphQL microseconds; observation converted to ms', individualInvocationCpuProven: false, phaseAttributionProven: false, coldStartsProven: false, freeBudgetApproved: false, productionChanged: false};
      save(suffix + '-sample-' + attempt, report);
      console.log(JSON.stringify({phase, sample: attempt, ...observation}));
      if (observation.countsMatched || attempt === 3) break;
      await sleep(60000);
    }
  }
  async function cleanup() {
    if (!ownsSession) return;
    phase = 'cleanup'; assertPhaseCloudSession(original, session);
    const failures = [];
    try {
      const listed = await resources();
      if (session.workerCreationAttempted && listed.workers.some(worker => worker.id === session.workerName)) await api(accountPath + '/workers/scripts/' + session.workerName, 'DELETE');
    } catch {failures.push('worker-deletion');}
    try {
      const listed = await resources(), matches = listed.databases.filter(database => database.name === session.databaseName);
      assert.ok(matches.length <= 1);
      if (session.databaseCreationAttempted && matches.length) {
        const id = matches[0].uuid;
        assert.ok(!original.d1_databases.some(binding => binding.database_id === id));
        if (session.databaseId) assert.equal(id, session.databaseId);
        await api(accountPath + '/d1/database/' + id, 'DELETE');
      }
    } catch {failures.push('database-deletion');}
    let resourcesRemoved = false, originalUnchanged = false;
    try {
      const listed = await resources(), after = await originalState();
      resourcesRemoved = !listed.workers.some(worker => worker.id === session.workerName) && !listed.databases.some(database => database.name === session.databaseName);
      originalUnchanged = after.hash === session.originalSettingsHash && listed.workers.some(worker => worker.id === original.name);
    } catch {failures.push('cleanup-verification');}
    const algorithmsUnchanged = ['market-evidence.mjs', 'market-validation.mjs'].every(name => phaseCloudHash(readFileSync(name)) === sourceHashes[name]);
    const complete = resourcesRemoved && originalUnchanged && algorithmsUnchanged && failures.length === 0;
    if (complete) for (const location of [phaseConfigFile, phaseSessionFile]) if (existsSync(location)) unlinkSync(location);
    save('cleanup', {version: phaseCloudVersion, checkedAt: new Date().toISOString(), workerName: session.workerName, databaseName: session.databaseName, databaseId: session.databaseId, complete, resourcesRemoved, originalSettingsUnchanged: originalUnchanged, originalCronCount: 0, algorithmsUnchanged, isolatedSecretRemovedWithWorker: resourcesRemoved, privateSessionRemoved: complete, failures, productionChanged: false});
    console.log(JSON.stringify({phase, complete, resourcesRemoved, originalUnchanged})); assert.ok(complete, 'Independent cleanup incomplete');
  }
  try {
    assert.notEqual(process.env.NODE_TLS_REJECT_UNAUTHORIZED, '0');
    caDirectory = mkdtempSync(join(tmpdir(), 'gaintrace-phase-cloud-ca-'));
    const authorities = await loadCloudflareAuthorities(), caFile = join(caDirectory, 'verified-ca.pem');
    writeFileSync(caFile, authorities.join('\n') + '\n', {flag: 'wx', mode: 0o600}); cliEnvironment = {...process.env, NODE_EXTRA_CA_CERTS: caFile};
    const credentials = await execute('./node_modules/.bin/wrangler', ['auth', 'token', '--json', '--config', 'wrangler.local.json'], {env: cliEnvironment, maxBuffer: 100000, timeout: 30000});
    token = JSON.parse(credentials.stdout).token; assert.ok(typeof token === 'string' && token.length > 20);
    if (command === 'all') await phaseCloudLifecycle({deploy, execute: async () => {
      try {return await checks();}
      catch {
        if (existsSync(file('checks'))) {
          const partial = JSON.parse(readFileSync(file('checks')));
          try {await audit(session, partial);} catch {save('partial-audit-failure', {version: phaseCloudVersion, checkedAt: new Date().toISOString(), incomplete: true, rawDataWithheld: true});}
          try {await observe(partial);} catch {save('partial-cpu-failure', {version: phaseCloudVersion, checkedAt: new Date().toISOString(), incomplete: true, rawDataWithheld: true});}
        }
        throw Error('Bounded client incomplete; partial evidence retained');
      }
    }, audit, observe, cleanup});
    if (command === 'cleanup') {session = JSON.parse(readFileSync(phaseSessionFile)); ownsSession = true; await cleanup();}
    if (command === 'cpu') {
      const client = JSON.parse(readFileSync(file('checks')));
      let revision = 1; while (existsSync(file('cpu-recheck-' + revision + '-sample-1'))) revision++;
      await observe(client, 'cpu-recheck-' + revision);
    }
  } catch {
    const failurePhase = phase;
    const suffix = existsSync(file('failure')) ? 'failure-followup-' + Date.now() : 'failure';
    save(suffix, {version: phaseCloudVersion, checkedAt: new Date().toISOString(), phase: failurePhase, attempts: session?.attempts ?? 0, controlApiD1Meta: controlMeta, cloudRunIncomplete: true, rawDataWithheld: true, sourceHashes});
    console.error('Bounded phase verification incomplete at ' + failurePhase + '; credentials and raw API/CLI responses withheld. Do not rerun this namespace.');
    throw Error('Bounded phase verification incomplete');
  } finally {if (caDirectory) rmSync(caDirectory, {recursive: true, force: true});}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {assert.equal(process.argv.length, 3); await runPhaseCloud(process.argv[2]);}
  catch {process.exitCode = 1;}
}
