const fields = ['VALIDATION_MODE', 'PHASE_PROBE_PREFIX', 'VALIDATION_STARTED_AT', 'VALIDATION_EXPIRES_AT', 'VALIDATION_TOKEN', 'AUTH_PROBE_RELEASE'];
export const phaseAuthCheckFields = Object.freeze(['modeMatches', 'namespaceMatches', 'releaseMatches', 'clockValid', 'datesValid', 'lifetimeValid', 'started', 'unexpired', 'tokenFormatValid', 'headerFormatValid', 'tokenMatches']);
export function readPhaseAuthEnvironment(environment) {
  const values = {};
  let ownFields = 0, enumerableFields = 0, readFailures = 0;
  for (const field of fields) {
    try {
      values[field] = environment?.[field];
      ownFields += Number(Object.prototype.hasOwnProperty.call(environment ?? {}, field));
      enumerableFields += Number(Object.prototype.propertyIsEnumerable.call(environment ?? {}, field));
    } catch {values[field] = undefined; readFailures++;}
  }
  return {values, shape: {ownFields, enumerableFields, readFailures}};
}

export function phaseAuthStatus(request, values, now, policy) {
  const start = typeof values.VALIDATION_STARTED_AT === 'string' ? Date.parse(values.VALIDATION_STARTED_AT) : NaN;
  const expiry = typeof values.VALIDATION_EXPIRES_AT === 'string' ? Date.parse(values.VALIDATION_EXPIRES_AT) : NaN;
  const header = request.headers.get('authorization');
  const checks = {
    modeMatches: values.VALIDATION_MODE === policy.mode,
    namespaceMatches: values.PHASE_PROBE_PREFIX === policy.prefix,
    releaseMatches: policy.release === undefined || values.AUTH_PROBE_RELEASE === policy.release,
    clockValid: Number.isFinite(now), datesValid: Number.isFinite(start) && Number.isFinite(expiry),
    lifetimeValid: Number.isFinite(start) && Number.isFinite(expiry) && expiry > start && expiry - start <= policy.lifetimeMs,
    started: Number.isFinite(now) && now >= start, unexpired: Number.isFinite(now) && now < expiry,
    tokenFormatValid: typeof values.VALIDATION_TOKEN === 'string' && /^[a-f0-9]{64}$/.test(values.VALIDATION_TOKEN),
    headerFormatValid: typeof header === 'string' && /^Bearer [a-f0-9]{64}$/.test(header),
    tokenMatches: typeof values.VALIDATION_TOKEN === 'string' && header === 'Bearer ' + values.VALIDATION_TOKEN,
  };
  const failed = Object.entries(checks).find(([, passed]) => !passed);
  return {authorized: !failed, reason: failed?.[0] ?? 'ready', checks};
}

export function projectPhaseEnvironment(values, database) {
  return {VALIDATION_MODE: values.VALIDATION_MODE, PHASE_PROBE_PREFIX: values.PHASE_PROBE_PREFIX,
    VALIDATION_STARTED_AT: values.VALIDATION_STARTED_AT, VALIDATION_EXPIRES_AT: values.VALIDATION_EXPIRES_AT,
    VALIDATION_TOKEN: values.VALIDATION_TOKEN, DB: database};
}
