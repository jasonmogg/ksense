import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createClient } from './api.js';
import { assessPatient, buildAlerts } from './scoring.js';

const USAGE = `Usage:
  npm run report            Fetch patients, score them, save the alert lists
  npm run submit            Show the saved payload without sending it
  npm run submit:confirm    Send the saved payload (uses 1 of 3 attempts)`;

function loadDotEnv() {
  try {
    process.loadEnvFile(); // does not override variables that are already set
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function clientFromEnv() {
  const apiKey = process.env.KSENSE_API_KEY;
  if (!apiKey) throw new Error('KSENSE_API_KEY is not set. Copy .env.example to .env.');
  return createClient({
    apiKey,
    baseUrl: process.env.KSENSE_BASE_URL || undefined,
    log: (message) => console.error(message),
  });
}

function printAssessments(assessments) {
  console.table(
    assessments.map((a) => ({
      id: a.patientId,
      bp: a.raw.blood_pressure,
      temp: a.raw.temperature,
      age: a.raw.age,
      'bp+temp+age': `${a.scores.bloodPressure}+${a.scores.temperature}+${a.scores.age}`,
      total: a.total,
      fever: a.hasFever ? 'yes' : '',
      invalid: a.invalidFields.join(', '),
    })),
  );
}

async function report(reportFile) {
  // If this run fails, an older report must not be left behind to submit.
  await rm(reportFile, { force: true });

  const patients = await clientFromEnv().fetchAllPatients();
  if (patients.length === 0) throw new Error('The API returned no patients');

  const assessments = patients.map(assessPatient);
  const alerts = buildAlerts(assessments);

  await mkdir(path.dirname(reportFile), { recursive: true });
  await writeFile(reportFile, `${JSON.stringify({ alerts, assessments }, null, 2)}\n`);

  printAssessments(assessments);
  console.log(JSON.stringify(alerts, null, 2));
  console.log(`${patients.length} patients assessed. Saved to ${reportFile}`);
}

// Submits the saved report instead of fetching again, so that what was
// reviewed is exactly what is sent.
async function submit(reportFile, confirmed) {
  let saved;
  try {
    saved = JSON.parse(await readFile(reportFile, 'utf8'));
  } catch (cause) {
    throw new Error(`Cannot read ${reportFile}. Run "npm run report" first.`, { cause });
  }

  console.log(JSON.stringify(saved.alerts, null, 2));
  if (!confirmed) {
    console.log('Not sent. To use one of the 3 attempts: npm run submit:confirm');
    return;
  }
  const result = await clientFromEnv().submit(saved.alerts);
  console.log(JSON.stringify(result, null, 2));
}

async function main([command, ...flags]) {
  loadDotEnv();
  const reportFile = path.join(process.env.OUTPUT_DIR || 'output', 'report.json');
  if (command === 'report') return report(reportFile);
  if (command === 'submit') return submit(reportFile, flags.includes('--confirm'));
  throw new Error(USAGE);
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
