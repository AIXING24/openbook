import {gateCases} from '../diagnostics/gate-cases.mjs';
import {gateVariants, gateOutcome} from '../diagnostics/evidence-gate.mjs';
import {assessDateCachedEvidence} from '../diagnostics/date-evidence.mjs';

export default {fetch() {
  const cases = gateCases(100), mismatches = [];
  for (const {name, input} of cases) {
    const before = JSON.stringify(input), expected = JSON.stringify(gateOutcome(input, 'reference'));
    for (const variant of gateVariants.slice(1)) {
      if (JSON.stringify(gateOutcome(input, variant)) !== expected || JSON.stringify(input) !== before) mismatches.push({name, variant});
    }
    let cached;
    try {cached = {result: assessDateCachedEvidence(input)};} catch (error) {cached = {error: error.name, message: error.message};}
    if (JSON.stringify(cached) !== expected || JSON.stringify(input) !== before) mismatches.push({name, variant: 'minimal-date-only'});
  }
  return Response.json({synthetic: true, deployed: false, cases: cases.length, candidateComparisons: cases.length * gateVariants.length, mismatches, cpuMeasured: false});
}};
