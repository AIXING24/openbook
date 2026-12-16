import assert from 'node:assert/strict';
import {prepareAssemblyFixtures as previousFixtures} from './assembly-cloud-preparation.mjs';
import {seedPhaseProbe, checkPhaseProbeCommit} from './phase-probe-preparation.mjs';
import {assemblyCloudRequests} from './version-hash-plan-06.mjs';

export async function prepareAssemblyFixtures() {
  const previous = await previousFixtures(), requests = assemblyCloudRequests(), business = [];
  for (const selected of requests.filter(item => item.mode !== 'control')) {
    const source = previous.business.find(item => item.selected.mode === selected.mode && item.selected.padded === selected.padded && item.selected.round === selected.round);
    assert.ok(source);
    const id = crypto.randomUUID();
    const fixture = JSON.parse(JSON.stringify(source).split(source.id).join(id));
    for (const upload of fixture.tables.diag_uploads) upload.upload_key = 'version-hash-slot-' + String(selected.sequence).padStart(2, '0');
    fixture.selected = selected; business.push(fixture);
  }
  const tables = Object.fromEntries(['diag_jobs', 'diag_closes', 'diag_inputs', 'diag_uploads', 'diag_records'].map(table => [table, business.flatMap(item => item.tables[table])]));
  tables.diag_contexts = [business[0].context]; tables.diag_phase_budget = [{id: 1, active_token: null}];
  tables.diag_phase_slots = requests.map(selected => ({sequence: selected.sequence, mode: selected.mode, padded: Number(selected.padded),
    job: business.find(item => item.selected.sequence === selected.sequence)?.id ?? null, used: 0, claim_token: null}));
  tables.diag_phase_payloads = [];
  assert.equal(business.length, 24);
  assert.equal(new Set(business.map(item => item.id)).size, 24);
  assert.equal(Object.values(tables).reduce((count, rows) => count + rows.length, 0), 662);
  return {business, tables};
}
export const seedAssemblyFixtures = seedPhaseProbe;
export const checkAssemblyCommit = checkPhaseProbeCommit;
