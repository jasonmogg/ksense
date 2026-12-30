import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createClient, normalizePage, parseRetryAfter } from '../src/api.js';

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const patients = (...ids) => ids.map((id) => ({ patient_id: id }));

/** Plays back one step per call; the last step repeats. Records calls and waits. */
function setup(steps, options = {}) {
  const calls = [];
  const waits = [];
  const client = createClient({
    apiKey: 'test-key',
    baseUrl: 'http://mock',
    random: () => 1, // jitter at its maximum, so waits are exact
    sleep: async (ms) => waits.push(ms),
    fetch: async (url, init) => {
      const step = steps[Math.min(calls.length, steps.length - 1)];
      calls.push({ url, ...init });
      return step();
    },
    ...options,
  });
  return { client, calls, waits };
}

const ids = async (client) => (await client.fetchAllPatients()).map((p) => p.patient_id);

describe('pagination', () => {
  test('collects every page, sends the key and stops at the reported total', async () => {
    const { client, calls } = setup([
      () => json({ data: patients('A', 'B'), pagination: { total: 3 } }),
      () => json({ data: patients('C'), pagination: { total: 3 } }),
    ]);
    assert.deepEqual(await ids(client), ['A', 'B', 'C']);
    assert.deepEqual(calls.map((c) => c.url), [
      'http://mock/patients?page=1&limit=20',
      'http://mock/patients?page=2&limit=20',
    ]);
    assert.ok(calls.every((c) => c.headers['x-api-key'] === 'test-key'));
  });

  test('stops at hasNext: false when no total is given', async () => {
    const { client, calls } = setup([
      () => json({ data: patients('A'), pagination: { hasNext: true } }),
      () => json({ data: patients('B'), pagination: { hasNext: false } }),
    ]);
    assert.deepEqual(await ids(client), ['A', 'B']);
    assert.equal(calls.length, 2);
  });

  test('without metadata, reads until an empty page', async () => {
    const { client, calls } = setup([
      () => json({ data: patients('A', 'B') }),
      () => json({ data: patients('C') }),
      () => json({ data: [] }),
    ]);
    assert.deepEqual(await ids(client), ['A', 'B', 'C']);
    assert.equal(calls.length, 3);
  });

  test('stops when the API keeps repeating its last page', async () => {
    const { client, calls } = setup([() => json({ data: patients('A') })]);
    assert.deepEqual(await ids(client), ['A']);
    assert.equal(calls.length, 2);
  });

  test('remembers the total when a later page omits it', async () => {
    const { client } = setup([
      () => json({ data: patients('A'), pagination: { total: 2 } }),
      () => json({ patients: patients('B') }),
    ]);
    assert.deepEqual(await ids(client), ['A', 'B']);
  });

  test('throws instead of returning a partial list', async () => {
    const { client } = setup([
      () => json({ data: patients('A'), pagination: { total: 5 } }),
      () => json({ data: [], pagination: { total: 5 } }),
    ]);
    await assert.rejects(client.fetchAllPatients(), /Incomplete data.*5 patients but returned 1/);
  });

  test('throws when overlapping pages hide a missing patient', async () => {
    const { client } = setup([
      () => json({ data: patients('A', 'B'), pagination: { total: 4 } }),
      () => json({ data: patients('B', 'C'), pagination: { total: 4 } }),
      () => json({ data: [], pagination: { total: 4 } }),
    ]);
    await assert.rejects(client.fetchAllPatients(), /Incomplete data.*4 patients but returned 3/);
  });

  test('throws when a record cannot be identified', async () => {
    const { client } = setup([() => json({ data: [{ age: 50 }] })]);
    await assert.rejects(client.fetchAllPatients(), /no patient_id/);
  });
});

describe('response shapes', () => {
  const list = patients('A');
  for (const [label, body] of [
    ['data', { data: list }],
    ['patients', { patients: list }],
    ['data.patients', { data: { patients: list } }],
    ['bare array', list],
  ]) {
    test(`accepts ${label}`, () => assert.deepEqual(normalizePage(body).patients, list));
  }

  for (const body of [null, 'text', {}, { data: null }]) {
    test(`rejects ${JSON.stringify(body)}`, () => assert.equal(normalizePage(body), null));
  }
});

describe('retries', () => {
  const ok = () => json({ data: patients('A'), pagination: { total: 1 } });

  for (const status of [429, 500, 503]) {
    test(`recovers from ${status}`, async () => {
      const { client, calls } = setup([() => json({}, status), ok]);
      assert.deepEqual(await ids(client), ['A']);
      assert.equal(calls.length, 2);
    });
  }

  test('recovers from network failures, bad JSON and an unknown body', async () => {
    const { client, calls } = setup([
      () => { throw new TypeError('fetch failed'); },
      () => new Response('<html>oops'),
      () => json({ message: 'no list here' }),
      ok,
    ]);
    assert.deepEqual(await ids(client), ['A']);
    assert.equal(calls.length, 4);
  });

  test('backs off exponentially', async () => {
    const fail = () => json({}, 500);
    const { client, waits } = setup([fail, fail, fail, ok]);
    await client.fetchAllPatients();
    assert.deepEqual(waits, [500, 1000, 2000]);
  });

  test('waits at least as long as Retry-After', async () => {
    const { client, waits } = setup([() => json({}, 429, { 'retry-after': '7' }), ok]);
    await client.fetchAllPatients();
    assert.deepEqual(waits, [7000]);
  });

  test('gives up after maxAttempts', async () => {
    const { client, calls } = setup([() => json({}, 503)], { maxAttempts: 3 });
    await assert.rejects(client.fetchAllPatients(), { status: 503 });
    assert.equal(calls.length, 3);
  });

  test('does not retry a rejected key', async () => {
    const { client, calls } = setup([() => json({}, 401)]);
    await assert.rejects(client.fetchAllPatients(), { status: 401 });
    assert.equal(calls.length, 1);
  });

  test('parses Retry-After as seconds, as a date, and ignores junk', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    assert.equal(parseRetryAfter('2', now), 2000);
    assert.equal(parseRetryAfter('Thu, 01 Jan 2026 00:00:05 GMT', now), 5000);
    assert.equal(parseRetryAfter('soon', now), undefined);
    assert.equal(parseRetryAfter(null, now), undefined);
  });
});

describe('submission', () => {
  const alerts = { high_risk_patients: ['A'], fever_patients: [], data_quality_issues: [] };

  test('posts the alert lists as JSON', async () => {
    const { client, calls } = setup([() => json({ success: true })]);
    assert.deepEqual(await client.submit(alerts), { success: true });
    assert.equal(calls[0].url, 'http://mock/submit-assessment');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(calls[0].body), alerts);
  });

  test('retries a 429, which was rejected before processing', async () => {
    const { client, calls } = setup([() => json({}, 429), () => json({ success: true })]);
    await client.submit(alerts);
    assert.equal(calls.length, 2);
  });

  test('never resends after a 500, which may have used an attempt', async () => {
    const { client, calls } = setup([() => json({}, 500)]);
    await assert.rejects(client.submit(alerts), { status: 500 });
    assert.equal(calls.length, 1);
  });
});
