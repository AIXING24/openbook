export function summarizeUploadCloud(checks, cpu, deployment, cleanup) {
  if (!Array.isArray(checks.stages) || !Array.isArray(checks.runs)) throw Error('Invalid cloud flow evidence');
  let metadataComplete = true;
  const totals = {rowsRead: 0, rowsWritten: 0, queries: 0};
  for (const [index, stage] of checks.stages.entries()) {
    if (stage.sequence !== index + 1) throw Error('Duplicate or missing client sequence');
    if (stage.httpStatus === 401 && stage.database === null) continue;
    if (!stage.database?.complete || !['rowsRead', 'rowsWritten', 'queries'].every(key => Number.isSafeInteger(stage.database[key]) && stage.database[key] >= 0)) {metadataComplete = false; continue;}
    for (const key of Object.keys(totals)) totals[key] += stage.database[key];
  }
  const grouped = [5, 50].map(count => {
    const runs = checks.runs.filter(run => run.count === count);
    if (!runs.length) return {count, completedRuns: 0};
    const maxRowsWritten = Math.max(...runs.map(run => run.database.rowsWritten)), maxRowsRead = Math.max(...runs.map(run => run.database.rowsRead)), maxCalls = Math.max(...runs.map(run => run.fullPathCalls));
    return {count, completedRuns: runs.length, fullPathCalls: runs.map(run => run.fullPathCalls), processingSteps: runs.map(run => run.processingSteps), wallMs: runs.map(run => run.wallMs), rowsRead: runs.map(run => run.database.rowsRead), rowsWritten: runs.map(run => run.database.rowsWritten), freePlanDailyQuotaShareForOneRun: {requestsPercent: maxCalls / 100000 * 100, readsPercent: maxRowsRead / 5000000 * 100, writesPercent: maxRowsWritten / 100000 * 100}, gateOnlyTheoreticalDailyRunsByWriteQuota: Math.floor(100000 / maxRowsWritten), remainingProductCostsExcluded: true, capacityGuarantee: false};
  });
  const complete = checks.complete === true && checks.runs.length === 6 && checks.runs.every(run => run.referenceMatches) && checks.stages.every(stage => stage.passed);
  return {version: 'backend v0.3.6 bounded upload cloud summary', functionalComplete: complete, measuredCalls: checks.stages.length, flowCalls: checks.runs.reduce((total, run) => total + run.fullPathCalls, 0), sdkD1Meta: {...totals, complete: metadataComplete}, setupD1Meta: deployment.setupD1Meta, controlApiAndExistingAccountUsageExcluded: true, groups: grouped, cpuObservation: cpu?.observation ?? {status: 'unavailable'}, authoritativeCpuAvailable: Boolean(cpu?.observation), allInvocationsIndividuallyProven: false, coldStartsProven: false, freeBudgetApproved: false, originalCloudFailuresSuperseded: false, cleanupVerified: cleanup?.isolatedWorkerRemoved === true && cleanup?.isolatedDatabaseRemoved === true && cleanup?.originalWorkerPresent === true && cleanup?.originalCronCount === 0, realSourceOrDailyLedgerActivated: false, scheduledCompletionTested: false, minimumSerialProcessingMinutesAtOneStepPerMinute: grouped.find(group => group.count === 50)?.processingSteps?.[0] ?? null, syntheticJobExpiryMinutes: 10, freePlanReference: {workersRequestsPerDay: 100000, workersCpuMsPerInvocation: 10, d1RowsReadPerDay: 5000000, d1RowsWrittenPerDay: 100000, d1TotalStorageGb: 5, pricePagesCheckedOn: '2026-11-26'}, limitations: 'Quota shares describe only this evidence gate. They omit daily ledger computation, authentication, source fetches, retention/cleanup, backfill, other account traffic and logging. Client wall time includes client launch, TLS, D1 wait and local report writes; it is neither CPU nor scheduled end-to-end completion. Matching adaptive CPU request totals does not prove individual samples or cold isolates.'};
}
