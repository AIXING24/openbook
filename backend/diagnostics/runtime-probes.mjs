export const runtimeKinds = ['baseline-5', 'dateonly-5', 'baseline-50', 'dateonly-50'];
export const originalGateHash = '23026240118998159573f87ac8f1d6388149892506e22a9a650bdd3c5527f822';
export const originalValidationHash = '434a9edb023cbf9951a69655a3a4160ff2cb3b88a923af7873ee70974f7b57af';

export function runtimePlan() {
  const plan = [];
  for (let replica = 1; replica <= 3; replica++) {
    const kinds = replica % 2 ? runtimeKinds : runtimeKinds.toReversed();
    for (const kind of kinds) {
      for (const path of ['gate', 'wrapped']) {
        for (const prewarm of [false, true]) plan.push({replica, kind, path, prewarm, jitless: false});
      }
      plan.push({replica, kind, path: 'gate', prewarm: true, jitless: true});
    }
    plan.push({replica, kind: 'control', path: 'wrapped', prewarm: false, jitless: false});
  }
  return plan;
}

export function sampleSummary(values) {
  if (!Array.isArray(values) || !values.length || values.some(value => !Number.isFinite(value) || value < 0)) throw Error('Invalid local timing samples');
  const sorted = values.toSorted((left, right) => left - right), middle = sorted.length / 2;
  return {count: values.length, min: sorted[0], median: sorted.length % 2 ? sorted[Math.floor(middle)] : (sorted[middle - 1] + sorted[middle]) / 2, p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted.at(-1)};
}

function safeFrame(frame = {}) {
  const allowed = ['market-evidence.mjs', 'date-evidence.mjs', 'validation.mjs', 'market-validation.mjs', 'market-date-validation.mjs'];
  const file = allowed.find(name => frame.url?.endsWith('/' + name));
  if (file) return {module: file, function: frame.functionName || '(anonymous)', line: frame.lineNumber + 1};
  if (frame.url?.startsWith('node:')) return {module: 'node-runtime', function: frame.functionName || '(anonymous)'};
  if (!frame.url && ['(garbage collector)', '(idle)', '(program)', '(root)'].includes(frame.functionName)) return {module: 'runtime', function: frame.functionName};
  return {module: 'harness-or-native', function: '(redacted)'};
}

export function summarizeCpuProfile(profile) {
  const nodes = new Map(profile.nodes.map(node => [node.id, node])), counts = new Map();
  for (const sample of profile.samples ?? []) {
    if (!nodes.has(sample)) throw Error('Unknown CPU profile node');
    const frame = safeFrame(nodes.get(sample).callFrame), key = JSON.stringify(frame);
    const row = counts.get(key) ?? {...frame, selfSamples: 0};
    row.selfSamples++;
    counts.set(key, row);
  }
  return {samples: profile.samples?.length ?? 0, intervalUs: 1000, attribution: 'Sample counts, not per-request CPU or billing milliseconds; idle and harness retained', frames: [...counts.values()].toSorted((left, right) => right.selfSamples - left.selfSamples)};
}

export function summarizeHeapProfile(profile) {
  const rows = new Map();
  function visit(node) {
    const frame = safeFrame(node.callFrame), key = JSON.stringify(frame), row = rows.get(key) ?? {...frame, sampledBytes: 0};
    row.sampledBytes += node.selfSize;
    rows.set(key, row);
    for (const child of node.children ?? []) visit(child);
  }
  visit(profile.head);
  const frames = [...rows.values()].filter(row => row.sampledBytes > 0).toSorted((left, right) => right.sampledBytes - left.sampledBytes);
  return {sampledBytes: frames.reduce((total, row) => total + row.sampledBytes, 0), attribution: 'Statistical allocation samples including collected objects when supported; not exact bytes allocated, retained heap or a leak proof', frames};
}

export function gcOverlap(samples, events) {
  return samples.flatMap((sample, index) => {
    const matching = events.filter(event => event.startMs < sample.endMs && event.startMs + event.durationMs > sample.startMs);
    return matching.length ? [{sample: index + 1, cpuMs: sample.cpuMs, wallMs: sample.wallMs, gcEvents: matching.length, gcWallMs: matching.reduce((total, event) => total + event.durationMs, 0)}] : [];
  });
}
