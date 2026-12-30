import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { assessPatient, buildAlerts } from '../src/scoring.js';

// All three fields valid and scoring 0, so each test changes only one thing.
const healthy = { patient_id: 'P1', blood_pressure: '110/70', temperature: 98.6, age: 30 };
const assess = (overrides) => assessPatient({ ...healthy, ...overrides });

describe('blood pressure stages', () => {
  const cases = [
    ['119/79', 0, 'top of normal'],
    ['120/79', 1, 'bottom of elevated'],
    ['129/79', 1, 'top of elevated'],
    ['130/79', 2, 'stage 1 by systolic'],
    ['139/79', 2, 'top of stage 1 systolic'],
    ['119/80', 2, 'stage 1 by diastolic'],
    ['119/89', 2, 'top of stage 1 diastolic'],
    ['140/79', 3, 'stage 2 by systolic'],
    ['119/90', 3, 'stage 2 by diastolic'],
  ];
  for (const [reading, expected, label] of cases) {
    test(`${reading} scores ${expected} (${label})`, () => {
      const result = assess({ blood_pressure: reading });
      assert.equal(result.scores.bloodPressure, expected);
      assert.deepEqual(result.invalidFields, []);
    });
  }
});

describe('mixed blood pressure readings use the higher stage', () => {
  const cases = [
    ['125/85', 2, 'elevated + stage 1'],
    ['125/95', 3, 'elevated + stage 2'],
    ['135/95', 3, 'stage 1 + stage 2'],
    ['145/85', 3, 'stage 2 + stage 1'],
    ['145/70', 3, 'stage 2 + normal'],
  ];
  for (const [reading, expected, label] of cases) {
    test(`${reading} scores ${expected} (${label})`, () => {
      assert.equal(assess({ blood_pressure: reading }).scores.bloodPressure, expected);
    });
  }
});

describe('temperature bands', () => {
  const cases = [
    [99.5, 0, false],
    [99.6, 1, true],
    [100.9, 1, true],
    [101, 2, true],
    ['101.0', 2, true],
  ];
  for (const [temperature, expected, fever] of cases) {
    test(`${JSON.stringify(temperature)} scores ${expected}, fever: ${fever}`, () => {
      const result = assess({ temperature });
      assert.equal(result.scores.temperature, expected);
      assert.equal(result.hasFever, fever);
      assert.deepEqual(result.invalidFields, []);
    });
  }
});

describe('age bands', () => {
  for (const [age, expected] of [[39, 0], [40, 1], [65, 1], [66, 2], ['66', 2], [0, 0]]) {
    test(`${JSON.stringify(age)} scores ${expected}`, () => {
      const result = assess({ age });
      assert.equal(result.scores.age, expected);
      assert.deepEqual(result.invalidFields, []);
    });
  }
});

describe('invalid values score 0 and are data quality issues', () => {
  const missing = [null, undefined, '', '   '];
  const invalid = {
    blood_pressure: [...missing, '150/', '/90', '/', 'INVALID', 'N/A', '150', '150/abc', '150/90/80', 150],
    temperature: [...missing, 'TEMP_ERROR', 'invalid', '101F', NaN, true, -1],
    age: [...missing, 'fifty-three', 'unknown', '70 years', NaN, [], -5],
  };
  const scoreKey = { blood_pressure: 'bloodPressure', temperature: 'temperature', age: 'age' };

  for (const [field, values] of Object.entries(invalid)) {
    for (const value of values) {
      test(`${field}: ${typeof value} ${String(value) || JSON.stringify(value)}`, () => {
        const result = assess({ [field]: value });
        assert.equal(result.scores[scoreKey[field]], 0);
        assert.deepEqual(result.invalidFields, [field]);
        assert.equal(result.hasFever, false);
      });
    }
    test(`${field}: key absent`, () => {
      const { [field]: _removed, ...patient } = healthy;
      assert.deepEqual(assessPatient(patient).invalidFields, [field]);
    });
  }
});

describe('totals and alert lists', () => {
  test('total is the sum of the three categories', () => {
    const result = assess({ blood_pressure: '140/90', temperature: 101, age: 66 });
    assert.equal(result.total, 7);
  });

  test('a total of 3 is not high risk and 4 is', () => {
    const three = assess({ patient_id: 'THREE', blood_pressure: '140/90' });
    const four = assess({ patient_id: 'FOUR', blood_pressure: '140/90', age: 40 });
    assert.deepEqual(buildAlerts([three, four]).high_risk_patients, ['FOUR']);
  });

  test('one patient can appear in all three lists', () => {
    const patient = assess({ blood_pressure: 'N/A', temperature: 102, age: 70 });
    assert.deepEqual(buildAlerts([patient]), {
      high_risk_patients: ['P1'],
      fever_patients: ['P1'],
      data_quality_issues: ['P1'],
    });
  });

  test('a healthy patient appears in no list', () => {
    assert.deepEqual(buildAlerts([assess({})]), {
      high_risk_patients: [],
      fever_patients: [],
      data_quality_issues: [],
    });
  });
});
