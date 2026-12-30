// Pure parsing and scoring rules. No I/O.
//
// Each parser returns a usable value, or null when the field is missing or
// malformed. Null always means "0 points and a data quality issue".

export const HIGH_RISK_THRESHOLD = 4;
export const FEVER_THRESHOLD_F = 99.6;
const HIGH_FEVER_THRESHOLD_F = 101;

// Digits with an optional decimal part. Deliberately stricter than Number() or
// parseFloat(), which accept "", "0x10" and "98.6abc".
const NUMERIC = /^\d+(\.\d+)?$/;

/** Accepts non-negative numbers and clean numeric strings such as "98.6". */
export function parseNumber(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && NUMERIC.test(value.trim())) {
    return Number(value.trim());
  }
  return null;
}

/** Parses "systolic/diastolic". Both halves must be valid. */
export function parseBloodPressure(value) {
  if (typeof value !== 'string') return null;
  const parts = value.split('/');
  if (parts.length !== 2) return null;
  const [systolic, diastolic] = parts.map(parseNumber);
  if (systolic === null || diastolic === null) return null;
  return { systolic, diastolic };
}

/** Checks run from the highest stage down, so mixed readings get the higher one. */
export function scoreBloodPressure(bp) {
  if (bp === null) return 0;
  const { systolic, diastolic } = bp;
  if (systolic >= 140 || diastolic >= 90) return 3;
  if (systolic >= 130 || diastolic >= 80) return 2;
  if (systolic >= 120) return 1;
  return 0;
}

export function scoreTemperature(temperature) {
  if (temperature === null) return 0;
  if (temperature >= HIGH_FEVER_THRESHOLD_F) return 2;
  if (temperature >= FEVER_THRESHOLD_F) return 1;
  return 0;
}

export function scoreAge(age) {
  if (age === null) return 0;
  if (age > 65) return 2;
  if (age >= 40) return 1;
  return 0;
}

export function assessPatient(patient) {
  const bp = parseBloodPressure(patient.blood_pressure);
  const temperature = parseNumber(patient.temperature);
  const age = parseNumber(patient.age);

  const scores = {
    bloodPressure: scoreBloodPressure(bp),
    temperature: scoreTemperature(temperature),
    age: scoreAge(age),
  };

  const invalidFields = [];
  if (bp === null) invalidFields.push('blood_pressure');
  if (temperature === null) invalidFields.push('temperature');
  if (age === null) invalidFields.push('age');

  return {
    patientId: patient.patient_id,
    raw: {
      blood_pressure: patient.blood_pressure,
      temperature: patient.temperature,
      age: patient.age,
    },
    scores,
    total: scores.bloodPressure + scores.temperature + scores.age,
    hasFever: temperature !== null && temperature >= FEVER_THRESHOLD_F,
    invalidFields,
  };
}

/** Builds the exact request body that the submission endpoint expects. */
export function buildAlerts(assessments) {
  const idsWhere = (predicate) =>
    assessments.filter(predicate).map((a) => a.patientId).sort();
  return {
    high_risk_patients: idsWhere((a) => a.total >= HIGH_RISK_THRESHOLD),
    fever_patients: idsWhere((a) => a.hasFever),
    data_quality_issues: idsWhere((a) => a.invalidFields.length > 0),
  };
}
