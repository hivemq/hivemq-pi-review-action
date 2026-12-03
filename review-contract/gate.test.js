'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gate } = require('./gate');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
test.after(() => fs.rmSync(dir, { recursive: true }));

const file = path.join(dir, 'review.json');
function conclude(failOn, ...severities) {
  const issues = severities.map((severity) => ({ severity, file: 'a.js', line: 1, description: 'x' }));
  fs.writeFileSync(file, JSON.stringify({ summary: 's', issues, questions: [] }));
  return gate(file, failOn).conclusion;
}

// Severities that fail the gate at each threshold; the rest pass.
const failing = {
  critical: ['critical'],
  high: ['critical', 'high'],
  medium: ['critical', 'high', 'medium'],
  low: ['critical', 'high', 'medium', 'low'],
};

for (const [failOn, severities] of Object.entries(failing)) {
  test(`fail-on: ${failOn}`, () => {
    for (const severity of failing.low) {
      assert.strictEqual(conclude(failOn, severity), severities.includes(severity) ? 'failure' : 'success', severity);
    }
    assert.strictEqual(conclude(failOn), 'success', 'no findings');
    assert.strictEqual(conclude(failOn, 'low', 'critical'), 'failure', 'worst finding decides');
  });
}

test('a missing review fails', () => {
  assert.strictEqual(gate(path.join(dir, 'absent.json'), 'high').conclusion, 'failure');
});

test('an unparsable or invalid review fails', () => {
  for (const body of ['{', '{}', 'null']) {
    fs.writeFileSync(file, body);
    assert.strictEqual(gate(file, 'high').conclusion, 'failure', body);
  }
});

test('an unknown threshold fails', () => {
  assert.strictEqual(conclude('hihg'), 'failure');
});
