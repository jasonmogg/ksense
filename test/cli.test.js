// Runs the real CLI in a child process against a flaky local HTTP server.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const API_KEY = 'cli-test-key';

// 45 healthy patients plus 5 notable ones, spread over 3 pages.
const PATIENTS = Array.from({ length: 50 }, (_, i) => ({
  patient_id: `T${String(i + 1).padStart(3, '0')}`,
  blood_pressure: '110/70',
  temperature: 98.6,
  age: 30,
}));
Object.assign(PATIENTS[0], { blood_pressure: '145/85', age: 50 }); // 3+0+1
Object.assign(PATIENTS[1], { temperature: 99.6 });
Object.assign(PATIENTS[21], { blood_pressure: '150/' });
Object.assign(PATIENTS[22], { temperature: 'TEMP_ERROR', age: 'unknown' });
Object.assign(PATIENTS[49], { blood_pressure: null, temperature: 102, age: 80 }); // 0+2+2

const EXPECTED = {
  high_risk_patients: ['T001', 'T050'],
  fever_patients: ['T002', 'T050'],
  data_quality_issues: ['T022', 'T023', 'T050'],
};

let server;
let baseUrl;
let outputDir;
let requests;
let submissions;

before(async () => {
  server = createServer(async (req, res) => {
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url, 'http://localhost');
    requests += 1;
    if (req.headers['x-api-key'] !== API_KEY) return send(401, { error: 'bad key' });

    if (url.pathname === '/submit-assessment') {
      let body = '';
      for await (const chunk of req) body += chunk;
      submissions.push(JSON.parse(body));
      return send(200, { success: true });
    }
    if (requests === 1) return send(429, { error: 'slow down' }, { 'retry-after': '0' });
    if (requests === 3) return send(503, { error: 'unavailable' });

    const page = Number(url.searchParams.get('page'));
    const limit = Number(url.searchParams.get('limit'));
    const rows = PATIENTS.slice((page - 1) * limit, page * limit);
    // Page 2 arrives in a different shape.
    if (page === 2) return send(200, { patients: rows, total_records: PATIENTS.length });
    return send(200, { data: rows, pagination: { total: PATIENTS.length } });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  outputDir = await mkdtemp(path.join(tmpdir(), 'ksense-'));
});

beforeEach(() => {
  requests = 0;
  submissions = [];
});

after(async () => {
  server.close();
  await rm(outputDir, { recursive: true, force: true });
});

const run = (args, env = {}) =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      {
        cwd: outputDir, // keeps a developer's real .env out of the test
        env: {
          PATH: process.env.PATH,
          KSENSE_API_KEY: API_KEY,
          KSENSE_BASE_URL: baseUrl,
          OUTPUT_DIR: outputDir,
          ...env,
        },
      },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }),
    );
  });

test('report, dry run, then confirmed submission', async () => {
  const report = await run(['report']);
  assert.equal(report.code, 0, report.stderr);
  assert.match(report.stdout, /50 patients assessed/);
  assert.match(report.stderr, /HTTP 429/);
  assert.match(report.stderr, /HTTP 503/);
  assert.equal(submissions.length, 0);

  const dryRun = await run(['submit']);
  assert.equal(dryRun.code, 0, dryRun.stderr);
  assert.match(dryRun.stdout, /Not sent/);
  assert.equal(submissions.length, 0);

  const confirmed = await run(['submit', '--confirm']);
  assert.equal(confirmed.code, 0, confirmed.stderr);
  assert.deepEqual(submissions, [EXPECTED]);

  for (const { stdout, stderr } of [report, dryRun, confirmed]) {
    assert.ok(!`${stdout}${stderr}`.includes(API_KEY), 'the API key must never be printed');
  }
});

test('a failed report cannot leave an older one behind to submit', async () => {
  assert.equal((await run(['report'])).code, 0);
  assert.equal((await run(['report'], { KSENSE_API_KEY: 'wrong' })).code, 1);

  const submit = await run(['submit', '--confirm']);
  assert.equal(submit.code, 1);
  assert.equal(submissions.length, 0);
});

test('fails clearly without a key or a saved report', async () => {
  const noKey = await run(['report'], { KSENSE_API_KEY: '' });
  assert.equal(noKey.code, 1);
  assert.match(noKey.stderr, /KSENSE_API_KEY is not set/);

  const noReport = await run(['submit', '--confirm'], { OUTPUT_DIR: path.join(outputDir, 'none') });
  assert.equal(noReport.code, 1);
  assert.match(noReport.stderr, /npm run report/);
  assert.equal(submissions.length, 0);
});
