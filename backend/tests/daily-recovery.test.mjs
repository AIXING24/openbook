import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {marketValidation} from '../market-validation.mjs';
import {finishDate, fixture, runtime, upload} from './runtime.mjs';

const previousDay = '2026-11-24';
const nextDay = '2026-11-25';
const clock = Date.parse('2026-11-26T00:30:00Z');
const faultWorker = fileURLToPath(new URL('./fixtures/daily-recovery-worker.mjs', import.meta.url));

async function history(instance) {
  const response = await instance.call('alice', '/history');
  assert.equal(response.status, 200);
  return response.body.points;
}

async function checkpoint(instance) {
  return instance.db.prepare(
    'SELECT id,phase,cursor,previous_date,(SELECT count(*) FROM gt_positions WHERE job=gt_jobs.id AND valuation IS NOT NULL) valued FROM gt_jobs WHERE account=? AND date=?'
  ).bind('alice', nextDay).first();
}

async function writes(instance) {
  return (await instance.db.prepare(
    'SELECT kind,item,count(*) AS writes FROM recovery_test_writes GROUP BY kind,item ORDER BY kind,item'
  ).all()).results;
}

async function setup(context, {gate, missingQuote = false} = {}) {
  const path = await mkdtemp(join(tmpdir(), 'gaintrace-recovery-'));
  const instances = new Set();
  context.after(async () => {
    try {
      await Promise.all([...instances].map(instance => instance.close()));
    } finally {
      await rm(path, {recursive: true, force: true});
    }
  });
  const open = async (injectFaults = false) => {
    const instance = await runtime({
      d1Persist: path,
      ...(injectFaults ? {scriptPath: faultWorker, serviceBindings: {BATCH_GATE: gate}} : {})
    });
    instances.add(instance);
    return instance;
  };
  const stop = async instance => {
    await instance.close();
    instances.delete(instance);
  };
  const current = await open(Boolean(gate));
  const backup = await fixture(24, 12);
  const symbols = [...new Set(backup.trades.map(trade => trade.tc))].sort();
  assert.equal(symbols.length, 12);
  await upload(current, 'alice', backup);
  const missing = symbols.at(-1);

  for (const [date, price] of [[previousDay, 115], [nextDay, 125]]) {
    const response = await current.call('admin', '/validation/seed', {
      date, symbols, price, ...(missingQuote && date === nextDay ? {missing} : {})
    });
    assert.equal(response.status, 200);
  }
  const previousRun = await finishDate(current, 'alice', previousDay);
  assert.equal(previousRun.at(-1).status, 'confirmed');
  const oldHistory = await history(current);
  // The regular history endpoint also exposes the two migrated fixture snapshots.
  assert.deepEqual(oldHistory.slice(0, -1), backup.pnlHistory.snapshots.map(point => ({...point, status: 'legacy'})));
  const previous = oldHistory.at(-1);
  assert.equal(previous.date, previousDay);
  assert.equal(previous.status, 'confirmed');

  await current.db.batch([
    current.db.prepare("INSERT INTO gt_control VALUES('mock-calendar-enabled','1')"),
    current.db.prepare('INSERT INTO gt_mock_schedule_targets VALUES(?,?)').bind('alice', nextDay),
    current.db.prepare('INSERT INTO gt_mock_schedule_days VALUES(?,?,1)').bind(nextDay, clock)
  ]);
  await current.db.exec([
    'CREATE TABLE recovery_test_writes (kind TEXT NOT NULL,item TEXT NOT NULL);',
    "CREATE TRIGGER recovery_insert_value AFTER INSERT ON gt_positions WHEN NEW.valuation IS NOT NULL BEGIN INSERT INTO recovery_test_writes VALUES('value',NEW.tc); END;",
    "CREATE TRIGGER recovery_value AFTER UPDATE OF valuation ON gt_positions WHEN NEW.valuation IS NOT NULL BEGIN INSERT INTO recovery_test_writes VALUES('value',NEW.tc); END;",
    "CREATE TRIGGER recovery_publish AFTER INSERT ON gt_daily BEGIN INSERT INTO recovery_test_writes VALUES('publish',NEW.date); END;",
    "CREATE TRIGGER recovery_republish AFTER UPDATE ON gt_daily BEGIN INSERT INTO recovery_test_writes VALUES('publish',NEW.date); END;"
  ].join('\n'));
  return {current, open, stop, oldHistory, symbols, missing};
}

async function schedule(instance) {
  const worker = await instance.mf.getWorker();
  return worker.scheduled({scheduledTime: clock, cron: '* * * * *'});
}

async function advanceToFirstCheckpoint(instance, setupData) {
  for (let step = 0; step < 3; step++) await schedule(instance);
  const first = await checkpoint(instance);
  assert.equal(first.previous_date, previousDay);
  assert.equal(first.phase, 'value');
  assert.equal(first.cursor, setupData.symbols[4]);
  assert.equal(first.valued, 5);
  assert.deepEqual(await history(instance), setupData.oldHistory);
  return first;
}

async function finishAndVerify(instance, {oldHistory, symbols}, jobId) {
  for (let step = 0; step < 8; step++) await schedule(instance);
  const after = await history(instance);
  assert.deepEqual(after.slice(0, -1), oldHistory);
  const previous = oldHistory.at(-1);
  const published = after.at(-1);
  assert.equal(published.date, nextDay);
  assert.equal(published.status, 'confirmed');
  assert.deepEqual(
    published.positions.map(({tc, cur, shares, cost, px}) => ({tc, cur, shares, cost, px})),
    previous.positions.map(({tc, cur, shares, cost}) => ({tc, cur, shares, cost, px: 125}))
  );
  assert.deepEqual(published.purchases, previous.purchases);
  for (const [currency, amounts] of Object.entries(previous.amounts)) {
    const shares = previous.positions.filter(position => position.cur === currency)
      .reduce((total, position) => total + position.shares, 0);
    assert.equal(published.amounts[currency].realized, amounts.realized);
    assert.ok(Math.abs(published.amounts[currency].unrealized - amounts.unrealized - shares * 10) < 1e-8);
  }
  assert.deepEqual(await checkpoint(instance), {
    id: jobId, phase: 'done', cursor: '', previous_date: previousDay, valued: symbols.length
  });
  const expectedWrites = [
    {kind: 'publish', item: nextDay, writes: 1},
    ...symbols.map(tc => ({kind: 'value', item: tc, writes: 1}))
  ];
  assert.deepEqual(await writes(instance), expectedWrites);
  const response = await instance.call('admin', '/validation/step', {account: 'alice', date: nextDay});
  assert.equal(response.status, 200);
  assert.equal(response.body.status, 'already-confirmed');
  assert.deepEqual(await history(instance), after);
  assert.deepEqual(await writes(instance), expectedWrites);
}

test('terminating an in-flight Workerd preserves the last confirmed day and resumes the durable cursor', {timeout: 20000}, async context => {
  let halt = false;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  context.after(() => release.resolve());
  const data = await setup(context, {gate: async request => {
    if (halt && new URL(request.url).pathname === '/before') {
      entered.resolve();
      await release.promise;
    }
    return new Response(null, {status: 204});
  }});
  const first = await advanceToFirstCheckpoint(data.current, data);
  const writesBefore = await writes(data.current);
  halt = true;
  const invocation = schedule(data.current).then(
    result => ({result}),
    error => ({error})
  );
  await Promise.race([
    entered.promise,
    invocation.then(() => assert.fail('Scheduled invocation exited before the pending D1 batch'))
  ]);
  assert.deepEqual(await history(data.current), data.oldHistory);

  // Miniflare terminates its native workerd process while the scheduled handler is parked.
  try {
    await data.stop(data.current);
    assert.ok((await invocation).error, 'The interrupted invocation must not acknowledge success');
  } finally {
    release.resolve();
  }
  const reopened = await data.open();
  assert.deepEqual(await history(reopened), data.oldHistory);
  assert.deepEqual(await checkpoint(reopened), first);
  assert.deepEqual(await writes(reopened), writesBefore);
  await schedule(reopened);
  const resumed = await checkpoint(reopened);
  assert.equal(resumed.id, first.id);
  assert.equal(resumed.cursor, data.symbols[9]);
  assert.equal(resumed.valued, 10);
  await finishAndVerify(reopened, data, first.id);
});

test('a source timeout leaves the day pending and the next quote completes from the saved cursor', {timeout: 20000}, async context => {
  const data = await setup(context, {missingQuote: true});
  const first = await advanceToFirstCheckpoint(data.current, data);
  await schedule(data.current);
  const beforeTimeout = await checkpoint(data.current);
  assert.equal(beforeTimeout.cursor, data.symbols[9]);
  assert.equal(beforeTimeout.valued, 10);

  // Exercise the isolated source candidate's timeout handling without a real provider.
  const requests = [];
  const secret = 'synthetic-price-key';
  const token = 'a'.repeat(64);
  const source = marketValidation({clock: () => clock, async fetchSource(url, {signal}) {
    requests.push({url, signal});
    throw new DOMException('Synthetic upstream deadline exceeded', 'TimeoutError');
  }});
  const sourceResult = await source.fetch(new Request('https://fixture.invalid/validation/market?kind=summary', {
    headers: {authorization: 'Bearer ' + token}
  }), {
    VALIDATION_MODE: 'isolated-market-only',
    VALIDATION_TOKEN: token,
    VALIDATION_STARTED_AT: new Date(clock - 1000).toISOString(),
    VALIDATION_EXPIRES_AT: new Date(clock + 60000).toISOString(),
    MASSIVE_API_KEY: secret
  });
  assert.equal(sourceResult.status, 200);
  assert.equal(requests.length, 1);
  assert.equal(new URL(requests[0].url).hostname, 'api.massive.com');
  assert.ok(requests[0].signal instanceof AbortSignal);
  const pending = await sourceResult.json();
  assert.equal(pending.status, 'pending');
  assert.equal(pending.reason, 'source-network-or-evidence-unavailable');
  assert.equal(pending.sourcePhase, 'fetch');
  assert.equal(pending.realLedgerWrites, false);

  // The mocked source supplied no new quote. Run the real scheduler with the evidence gap.
  const writesBeforeTimeout = await writes(data.current);
  for (let attempt = 0; attempt < 2; attempt++) await schedule(data.current);
  const run = await data.current.db.prepare("SELECT value FROM gt_control WHERE key='mock-last-scheduled'").first();
  assert.deepEqual(JSON.parse(run.value).result, {status: 'pending', reason: 'quotes'});
  assert.deepEqual(await history(data.current), data.oldHistory);
  assert.deepEqual(await checkpoint(data.current), beforeTimeout);
  assert.deepEqual(await writes(data.current), writesBeforeTimeout);

  // Supply just the missing, now-final quote to the local evidence cache.
  await data.current.db.prepare('INSERT INTO gt_prices VALUES(?,?,?,1)').bind(nextDay, data.missing, 125).run();
  await schedule(data.current);
  const resumed = await checkpoint(data.current);
  assert.equal(resumed.id, first.id);
  assert.equal(resumed.cursor, data.missing);
  assert.equal(resumed.valued, 12);
  assert.deepEqual(await history(data.current), data.oldHistory);
  await finishAndVerify(data.current, data, first.id);
});

test('lost acknowledgements after a checkpoint and after publication cannot reapply committed writes', {timeout: 20000}, async context => {
  let drop = false;
  let dropped = 0;
  const data = await setup(context, {gate: request => {
    if (drop && new URL(request.url).pathname === '/after') {
      drop = false;
      dropped++;
      return new Response(null, {status: 503});
    }
    return new Response(null, {status: 204});
  }});
  const first = await advanceToFirstCheckpoint(data.current, data);
  const loseAcknowledgement = async () => {
    drop = true;
    const result = await schedule(data.current).catch(error => error);
    assert.ok(result instanceof Error || result?.outcome === 'exception', 'The scheduler must observe the lost acknowledgement');
  };

  await loseAcknowledgement();
  assert.equal(dropped, 1);
  const committed = await checkpoint(data.current);
  assert.equal(committed.id, first.id);
  assert.equal(committed.cursor, data.symbols[9]);
  assert.equal(committed.valued, 10);
  assert.deepEqual(await history(data.current), data.oldHistory);
  const committedWrites = await writes(data.current);

  await schedule(data.current);
  assert.equal((await checkpoint(data.current)).valued, 12);
  const newWrites = await writes(data.current);
  assert.deepEqual(newWrites.slice(0, committedWrites.length), committedWrites);
  assert.equal(newWrites.length, committedWrites.length + 2);
  await schedule(data.current);
  assert.equal((await checkpoint(data.current)).phase, 'finalize');
  assert.deepEqual(await history(data.current), data.oldHistory);

  await loseAcknowledgement();
  assert.equal(dropped, 2);
  const published = await history(data.current);
  assert.deepEqual(published.slice(0, -1), data.oldHistory);
  assert.equal(published.at(-1).date, nextDay);
  assert.equal(published.at(-1).status, 'confirmed');
  const publishedWrites = await writes(data.current);
  await data.stop(data.current);
  const reopened = await data.open();
  await finishAndVerify(reopened, data, first.id);
  assert.deepEqual(await history(reopened), published);
  assert.deepEqual(await writes(reopened), publishedWrites);
});
