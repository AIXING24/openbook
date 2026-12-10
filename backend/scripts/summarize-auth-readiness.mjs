import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {summarizeAuthReadiness} from '../diagnostics/phase-auth-summary.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const names = ['preflight', 'deployment', 'checks', 'result', 'cleanup'];
const bytes = Object.fromEntries(names.map(name => [name, readFileSync(new URL('../market-auth-readiness-01-' + name + '-v0.3.6.json', import.meta.url))]));
const summary = summarizeAuthReadiness(Object.fromEntries(Object.entries(bytes).map(([name, content]) => [name, JSON.parse(content)])));
summary.inputHashes = Object.fromEntries(Object.entries(bytes).map(([name, content]) => [name, hash(content)]));
summary.summarySourceHashes = Object.fromEntries(['diagnostics/phase-auth-summary.mjs', 'scripts/summarize-auth-readiness.mjs'].map(name => [name, hash(readFileSync(new URL('../' + name, import.meta.url)))]));
writeFileSync(new URL('../market-auth-readiness-01-summary-v0.3.6.json', import.meta.url), JSON.stringify(summary, null, 2) + '\n', {flag: 'wx'});
console.log(JSON.stringify({requests: summary.attempts, authPassed: summary.successfulAuthObservations, resourcesRemoved: summary.resourcesRemoved, historicalRootCauseProven: false}));
