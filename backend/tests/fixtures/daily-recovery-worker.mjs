import worker from '../../worker.mjs';

async function gate(binding, phase) {
  const response = await binding.fetch('https://fixture.invalid/' + phase);
  if (!response.ok) throw new Error('Simulated lost D1 batch response');
}

export default {
  fetch: worker.fetch,
  scheduled(controller, env) {
    let firstBatch = true;
    return worker.scheduled(controller, {
      VALIDATION_MODE: env.VALIDATION_MODE,
      DB: {
        prepare: sql => env.DB.prepare(sql),
        async batch(statements) {
          if (!firstBatch) return env.DB.batch(statements);
          firstBatch = false;
          await gate(env.BATCH_GATE, 'before');
          const result = await env.DB.batch(statements);
          await gate(env.BATCH_GATE, 'after');
          return result;
        }
      }
    });
  }
};
