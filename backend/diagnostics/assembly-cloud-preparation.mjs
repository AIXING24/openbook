import assert from 'node:assert/strict';
import {preparePhaseProbeFixtures, seedPhaseProbe, checkPhaseProbeCommit} from './phase-probe-preparation.mjs';
import {assemblyCloudRequests, assemblyCloudPlan as plan} from './assembly-cloud-plan.mjs';

export async function prepareAssemblyFixtures() {
  const original = await preparePhaseProbeFixtures();
  const requests = assemblyCloudRequests(), business = [];
  for (const selected of requests.filter(request => request.mode !== 'control')) {
    const source = original.business.find(fixture => fixture.selected.mode === 'assemble' && fixture.selected.padded === selected.padded && fixture.selected.round === selected.round);
    assert.ok(source);
    const id = crypto.randomUUID();
    const fixture = JSON.parse(JSON.stringify(source).split(source.id).join(id));
    for (const upload of fixture.tables.diag_uploads) upload.upload_key = 'assembly-cloud-slot-' + selected.sequence;
    fixture.selected = selected; business.push(fixture);
  }
  assert.equal(business.length, plan.seededBusinessJobs);
  assert.equal(new Set(business.map(fixture => fixture.id)).size, plan.seededBusinessJobs);
  const tables = Object.fromEntries(['diag_jobs', 'diag_closes', 'diag_inputs', 'diag_uploads', 'diag_records'].map(table => [table, business.flatMap(fixture => fixture.tables[table])]));
  tables.diag_contexts = [business[0].context];
  tables.diag_phase_budget = [{id: 1, active_token: null}];
  tables.diag_phase_slots = requests.map(selected => ({sequence: selected.sequence, mode: selected.mode, padded: Number(selected.padded),
    job: business.find(fixture => fixture.selected.sequence === selected.sequence)?.id ?? null, used: 0, claim_token: null}));
  tables.diag_phase_payloads = [];
  return {business, tables};
}

export const seedAssemblyFixtures = seedPhaseProbe;
export const checkAssemblyCommit = checkPhaseProbeCommit;
