import {runBoundedPhaseClient, phaseCloudLifecycle} from './phase-probe-cloud-control.mjs';
import {safePhaseDiagnostic, unknownPhaseDiagnostic} from './phase-transport-diagnostics.mjs';

export class PhaseDiagnosticError extends Error {
  constructor(diagnostics) {
    super('Phase diagnostic checks did not pass; raw transfer withheld');
    this.name = 'PhaseDiagnosticError';
    const safe = safePhaseDiagnostic(diagnostics); Object.freeze(safe.headerPresence);
    Object.defineProperty(this, 'diagnostics', {value: Object.freeze(safe), enumerable: true});
  }
}

export async function runDiagnosedPhaseClient(session, {invoke, save, clock = Date.now, wait = async () => {}}) {
  const failures = new Map();
  try {
    return await runBoundedPhaseClient(session, {clock, wait,
      invoke: async selected => {
        try {
          const result = await invoke(selected);
          if (!result?.diagnostics || result.diagnostics.schema !== 1) throw new PhaseDiagnosticError(unknownPhaseDiagnostic());
          if (result.diagnostics.failureCategory) throw new PhaseDiagnosticError(result.diagnostics);
          return result;
        } catch (error) {
          const diagnostic = error instanceof PhaseDiagnosticError ? safePhaseDiagnostic(error.diagnostics) : unknownPhaseDiagnostic();
          failures.set(session.attempts, diagnostic); throw new PhaseDiagnosticError(diagnostic);
        }
      },
      save: async (report, currentSession) => {
        const latest = report.attempts.at(-1), diagnostic = failures.get(latest?.attempt);
        if (latest?.transportOrValidationFailed && diagnostic) {
          latest.failureDiagnostic = structuredClone(diagnostic);
          if (diagnostic.httpStatus !== null) latest.httpStatus = diagnostic.httpStatus;
          if (diagnostic.elapsedMs !== null) latest.elapsedMs = diagnostic.elapsedMs;
          latest.clientWallMs = clock() - Date.parse(latest.startedAt);
        }
        await save(report, currentSession);
      }});
  } catch (error) {
    if (failures.has(session.attempts)) throw new PhaseDiagnosticError(failures.get(session.attempts));
    throw error;
  }
}

export async function runDiagnosedPhaseLifecycle(callbacks, {save = async () => {}} = {}) {
  const report = {firstFailurePhase: null, cleanupFailurePhase: null, reportingFailurePhase: null, cleanupSucceeded: false, firstFailureDiagnostic: null, rawDataWithheld: true};
  async function checkpoint(stage) {
    try {await save(structuredClone(report));}
    catch {report.reportingFailurePhase ??= stage; throw Error('Diagnostic checkpoint failed; raw error withheld');}
  }
  const wrapped = Object.fromEntries(['deploy', 'execute', 'audit', 'observe', 'cleanup'].map(stage => [stage, async (...args) => {
    let result;
    try {
      result = await callbacks[stage](...args);
    } catch (error) {
      if (stage === 'cleanup') report.cleanupFailurePhase = 'cleanup';
      else if (report.firstFailurePhase === null) {
        report.firstFailurePhase = stage;
        if (error instanceof PhaseDiagnosticError) report.firstFailureDiagnostic = structuredClone(error.diagnostics);
      }
      await checkpoint(stage); throw Error('Diagnostic lifecycle phase failed; raw error withheld');
    }
    if (stage === 'cleanup') report.cleanupSucceeded = true;
    await checkpoint(stage); return result;
  }]));
  try {return await phaseCloudLifecycle(wrapped);}
  catch {
    const failure = Error('Diagnostic lifecycle incomplete; raw errors withheld');
    failure.name = 'PhaseLifecycleDiagnosticError';
    failure.report = structuredClone(report); throw failure;
  }
}
