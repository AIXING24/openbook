const encoder = new TextEncoder();
const phases = ['uploading', 'assemble', 'closes', 'instruments', 'finalize', 'finished'];
const jsonColumns = ['payload', 'metadata', 'header', 'result'];

export function utf8JsonBytes(value) {
  const text = JSON.stringify(value);
  if (text === undefined) throw Error('JSON byte measurement unavailable');
  return encoder.encode(text).byteLength;
}

export function profileUploadDatabase(database) {
  const originals = new WeakMap(), profile = {sdkCalls: 0, sqlStatements: 0, batchCalls: 0, phaseAtEntry: null, bytesComplete: true, calls: []};
  function size(value) {
    try {return utf8JsonBytes(value);} catch {profile.bytesComplete = false; return null;}
  }
  function identify(sql, bound) {
    const verb = /^(SELECT|INSERT|UPDATE|DELETE)\b/i.exec(sql)?.[1]?.toUpperCase() ?? 'other';
    const table = /\b(?:FROM|INTO|UPDATE)\s+(diag_[a-z_]+)\b/i.exec(sql)?.[1] ?? 'other';
    return {verb, table, sqlBytes: encoder.encode(sql).byteLength, boundJsonBytes: size(bound)};
  }
  function describe(result, identity, first = false) {
    const rows = first ? result === null ? [] : [result] : result?.results ?? [];
    if (!Array.isArray(rows)) profile.bytesComplete = false;
    const columns = Object.fromEntries(jsonColumns.map(name => [name, 0]));
    let stringCellBytes = 0;
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!profile.phaseAtEntry && phases.includes(row?.phase)) profile.phaseAtEntry = row.phase;
      for (const [name, value] of Object.entries(row ?? {})) if (typeof value === 'string') {
        const bytes = encoder.encode(value).byteLength;
        stringCellBytes += bytes;
        if (Object.hasOwn(columns, name)) columns[name] += bytes;
      }
    }
    return {...identity, returnedRows: Array.isArray(rows) ? rows.length : null, rowJsonBytes: size(rows), sdkJsonBytes: size(result), stringCellBytes, jsonColumnBytes: columns};
  }
  function record(operation, descriptors, result) {
    profile.sdkCalls++; profile.sqlStatements += descriptors.length;
    if (operation === 'batch') profile.batchCalls++;
    const results = operation === 'batch' ? result : [result];
    if (!Array.isArray(results) || results.length !== descriptors.length) profile.bytesComplete = false;
    const statements = descriptors.map((identity, index) => describe(results?.[index], identity, operation === 'first'));
    const rowBytes = statements.map(statement => statement.rowJsonBytes);
    profile.calls.push({operation, statements, sdkJsonBytes: size(result), rowJsonBytes: rowBytes.some(value => value === null) ? null : rowBytes.reduce((sum, value) => sum + value, 0)});
  }
  function wrap(sql, bound = [], raw = database.prepare(sql)) {
    const identity = identify(sql, bound);
    const query = {
      bind(...values) {return wrap(sql, values, raw.bind(...values));},
      async first(...values) {const result = await raw.first(...values); record('first', [identity], result); return result;},
      async all() {const result = await raw.all(); record('all', [identity], result); return result;},
      async run() {const result = await raw.run(); record('run', [identity], result); return result;}
    };
    originals.set(query, {raw, identity}); return query;
  }
  return {profile, database: {prepare: wrap, async batch(queries) {
    const descriptors = queries.map(query => originals.get(query));
    if (descriptors.some(value => !value)) throw Error('Profile batch requires its own prepared statements');
    const result = await database.batch(descriptors.map(value => value.raw));
    record('batch', descriptors.map(value => value.identity), result); return result;
  }}};
}

export function summarizeUploadIo(samples) {
  const groups = new Map();
  for (const sample of samples) {
    const profile = sample.profile;
    if (!profile.bytesComplete || profile.calls.length !== profile.sdkCalls || profile.sqlStatements !== profile.calls.reduce((sum, call) => sum + call.statements.length, 0)) throw Error('Incomplete IO evidence');
    const stage = sample.action === 'step' ? profile.phaseAtEntry : sample.action;
    if (!stage || sample.action === 'step' && stage !== sample.returnedPhase) throw Error('Server phase mismatch');
    const current = {sdkCalls: profile.sdkCalls, sqlStatements: profile.sqlStatements, batchCalls: profile.batchCalls, rowJsonBytes: 0, sdkJsonBytes: 0, maxReadRowJsonBytes: 0, maxSdkReadRowJsonBytes: 0, maxSdkReadJsonBytes: 0, maxRecordReadRowJsonBytes: 0, maxRecordSdkReadRowJsonBytes: 0, sqlBytes: 0, boundJsonBytes: 0, metadataBytes: 0, headerBytes: 0, resultBytes: 0, payloadBytes: 0};
    for (const call of profile.calls) {
      if (![call.sdkJsonBytes, call.rowJsonBytes].every(value => Number.isSafeInteger(value) && value >= 0)) throw Error('Unknown IO byte size');
      current.rowJsonBytes += call.rowJsonBytes; current.sdkJsonBytes += call.sdkJsonBytes;
      if (call.statements.every(statement => statement.verb === 'SELECT')) {
        current.maxSdkReadRowJsonBytes = Math.max(current.maxSdkReadRowJsonBytes, call.rowJsonBytes);
        current.maxSdkReadJsonBytes = Math.max(current.maxSdkReadJsonBytes, call.sdkJsonBytes);
        if (call.statements.every(statement => statement.table === 'diag_records')) current.maxRecordSdkReadRowJsonBytes = Math.max(current.maxRecordSdkReadRowJsonBytes, call.rowJsonBytes);
      }
      for (const statement of call.statements) {
        if (![statement.sqlBytes, statement.boundJsonBytes, statement.rowJsonBytes].every(value => Number.isSafeInteger(value) && value >= 0)) throw Error('Unknown statement byte size');
        current.sqlBytes += statement.sqlBytes; current.boundJsonBytes += statement.boundJsonBytes;
        if (statement.verb === 'SELECT') current.maxReadRowJsonBytes = Math.max(current.maxReadRowJsonBytes, statement.rowJsonBytes);
        if (statement.verb === 'SELECT' && statement.table === 'diag_records') current.maxRecordReadRowJsonBytes = Math.max(current.maxRecordReadRowJsonBytes, statement.rowJsonBytes);
        for (const name of jsonColumns) current[name + 'Bytes'] += statement.jsonColumnBytes[name];
      }
    }
    if (!groups.has(stage)) groups.set(stage, {stage, requests: 0, totals: Object.fromEntries(Object.keys(current).map(name => [name, 0])), perRequest: Object.fromEntries(Object.keys(current).map(name => [name, {min: Infinity, max: 0}]))});
    const group = groups.get(stage); group.requests++;
    for (const [name, value] of Object.entries(current)) {
      group.totals[name] = name.startsWith('max') ? Math.max(group.totals[name], value) : group.totals[name] + value;
      group.perRequest[name].min = Math.min(group.perRequest[name].min, value); group.perRequest[name].max = Math.max(group.perRequest[name].max, value);
    }
  }
  return [...groups.values()];
}
