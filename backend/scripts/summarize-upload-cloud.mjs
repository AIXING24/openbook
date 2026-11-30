import {readFileSync, writeFileSync} from 'node:fs';
import {summarizeUploadCloud} from '../diagnostics/upload-cloud-summary.mjs';

const prefix = 'market-upload-cloud-01', load = suffix => JSON.parse(readFileSync(prefix + '-' + suffix + '-v0.3.6.json', 'utf8'));
const summary = summarizeUploadCloud(load('checks'), load('cpu'), load('deployment'), load('cleanup'));
summary.summarizedAt = new Date().toISOString();
summary.isolatedDatabaseAudit = load('audit');
writeFileSync(prefix + '-summary-v0.3.6.json', JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify(summary));
