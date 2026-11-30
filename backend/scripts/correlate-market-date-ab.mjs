import {readFileSync, writeFileSync} from 'node:fs';
import {analyzeHistoricalWindow} from '../market-history-telemetry.mjs';
import {dateAbMarketKinds, summarizeDateAb} from '../market-date-ab.mjs';

const prefix = 'market-cpu-date-ab-01';
const read = kind => JSON.parse(readFileSync(prefix + '-' + kind + '-v0.3.6.json', 'utf8'));
const checks = read('checks'), cpu = read('cpu'), dashboard = read('dashboard');
if (checks.runId !== 'cpu-date-ab-01' || JSON.stringify(checks.stages.map(stage => stage.kind)) !== JSON.stringify(dateAbMarketKinds(checks.runId)) || !checks.stages.every(stage => stage.passed) || dashboard.runId !== checks.runId || dashboard.timeRange.start !== cpu.timeRange.start || dashboard.timeRange.end !== cpu.timeRange.end) throw Error('Unexpected synthetic comparison window');
const result = analyzeHistoricalWindow(dashboard.rows, checks, cpu);
const report = {version: 'backend v0.3.6 candidate', runId: checks.runId, source: 'Offline correlation of sanitized visible Workers Logs, known client stages and official single-request CPU buckets', limitations: checks.comparisonLimitations, ...result, comparison: summarizeDateAb(result)};
writeFileSync(prefix + '-correlation-v0.3.6.json', JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({...report, calls: undefined}, null, 2));
