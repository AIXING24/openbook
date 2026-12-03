import {readFileSync} from 'node:fs';

const scenario = process.argv[2], chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const config = Buffer.concat(chunks).toString('utf8');
if (!config.includes('Content-Type: application/json') || !config.includes('X-Probe-Sequence: 1')) process.exit(2);
const reference = JSON.parse(readFileSync(new URL('../../market-phase-probe-preparation-v0.3.6.json', import.meta.url))).nativeEvidence.calls[0];
const status = scenario === 'http-html' ? 502 : 200;
const body = scenario === 'http-html' ? '<html>private-fixture body</html>' : '{"ok":true}';
process.stdout.write(body + '\n__GAINTRACE_PHASE_RESPONSE_V1__\n' + [status, '0.001', 1, 'control', JSON.stringify(reference.stages), 'abcdef0123456789-TEST'].join('\n'));
if (scenario !== 'success') process.stderr.write('private-fixture stderr; Authorization: Bearer ' + 'a'.repeat(64));
process.exitCode = scenario === 'http2-exit' ? 92 : 0;
