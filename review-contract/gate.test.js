'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  GATE_CHECK_NAME,
  BLOCKING_SEVERITIES,
  gateConclusion,
  parseReview,
  checkRunOutput,
  newestGateCheck,
  escapeWorkflowCommandValue,
  sanitizeLogText,
} = require('./gate');

const review = (overrides = {}) => ({
  summary: 'Looks fine.',
  issues: [],
  questions: [],
  ...overrides,
});

const issue = (overrides = {}) => ({
  severity: 'high',
  file: 'src/db.ts',
  line: 10,
  endLine: null,
  description: 'N+1 query.',
  source: ['gpt-6-sol'],
  fix: 'Batch it.',
  ...overrides,
});

test('the gate check is named Pi gate', () => {
  assert.strictEqual(GATE_CHECK_NAME, 'Pi gate');
});

test('critical and high are the blocking severities per schema.js', () => {
  assert.deepStrictEqual(BLOCKING_SEVERITIES, ['critical', 'high']);
});

// --- severity-to-conclusion mapping ---

test('a review with no issues passes the gate', () => {
  assert.strictEqual(gateConclusion(review()), 'success');
});

test('medium and low findings do not block the gate', () => {
  assert.strictEqual(
    gateConclusion(review({ issues: [issue({ severity: 'medium' }), issue({ severity: 'low' })] })),
    'success',
  );
});

test('a single critical finding fails the gate', () => {
  assert.strictEqual(gateConclusion(review({ issues: [issue({ severity: 'critical' })] })), 'failure');
});

test('a single high finding fails the gate', () => {
  assert.strictEqual(gateConclusion(review({ issues: [issue({ severity: 'high' })] })), 'failure');
});

test('blocking findings among otherwise clean ones still fail the gate', () => {
  assert.strictEqual(
    gateConclusion(review({
      issues: [issue({ severity: 'low' }), issue({ severity: 'critical' }), issue({ severity: 'medium' })],
    })),
    'failure',
  );
});

// --- fail closed on a missing or malformed artifact ---

test('a missing review fails the gate', () => {
  assert.strictEqual(gateConclusion(null), 'failure');
});

test('a review without an issues array fails the gate', () => {
  assert.strictEqual(gateConclusion({ summary: 'drifted' }), 'failure');
});

test('an empty artifact parses to no review', () => {
  assert.strictEqual(parseReview(''), null);
  assert.strictEqual(parseReview('   \n  '), null);
});

test('a malformed artifact parses to no review', () => {
  assert.strictEqual(parseReview('::error::not json'), null);
});

test('a valid artifact parses to the review', () => {
  assert.deepStrictEqual(
    parseReview('{"summary":"ok","issues":[],"questions":[]}'),
    { summary: 'ok', issues: [], questions: [] },
  );
});

test('a malformed artifact therefore fails the gate', () => {
  assert.strictEqual(gateConclusion(parseReview('not json')), 'failure');
});

test('a parseable-but-malformed artifact fails the gate without an issues array', () => {
  assert.strictEqual(gateConclusion({ summary: 'drifted' }), 'failure');
  assert.strictEqual(gateConclusion(5), 'failure');
});

// --- check-run output ---

test('the output of a passing gate reports no blocking findings', () => {
  const out = checkRunOutput(review());
  assert.strictEqual(out.summary, 'No critical or high findings.');
});

test('the output of a failing gate lists the blocking findings', () => {
  const out = checkRunOutput(review({
    issues: [issue({ severity: 'critical' }), issue({ severity: 'high', file: 'src/x.ts', line: 3 })],
  }));
  assert.match(out.summary, /2 blocking finding/);
  assert.match(out.text, /critical.*src\/db\.ts:10/);
  assert.match(out.text, /high.*src\/x\.ts:3/);
});

test('a missing review produces a fail-closed summary', () => {
  const out = checkRunOutput(null);
  assert.match(out.summary, /missing or unreadable/);
});

// parseReview returns any JSON that parses, so a valid-JSON artifact without an
// issues array must produce fail-closed output, not crash the publish step.
test('a parseable-but-malformed artifact produces fail-closed output, not a crash', () => {
  for (const bad of [{ summary: 'drifted' }, { issues: 'drifted' }, 5]) {
    const out = checkRunOutput(bad);
    assert.match(out.summary, /missing or unreadable/);
    assert.match(out.title, /failed closed/);
  }
});

test('a missing review honors a custom fail-closed reason', () => {
  const out = checkRunOutput(null, 'No prior Pi gate result for head abc123.');
  assert.strictEqual(out.summary, 'No prior Pi gate result for head abc123.');
});

test('check-run output never leaves a line starting with a :: command', () => {
  const out = checkRunOutput(review({
    issues: [issue({ description: 'normal\n::error file=app.js::injected' })],
  }));
  assert.ok(out.text.split('\n').every((line) => !line.startsWith('::')));
});

// --- reuse path: pick the newest Pi gate run for the head ---

const checkRun = (overrides = {}) => ({
  name: GATE_CHECK_NAME,
  conclusion: 'success',
  started_at: '2024-01-01T00:00:00Z',
  ...overrides,
});

test('newestGateCheck returns the newest Pi gate run', () => {
  const prior = newestGateCheck([
    checkRun({ started_at: '2024-01-02T00:00:00Z' }),
    checkRun({ started_at: '2024-01-03T00:00:00Z', conclusion: 'failure' }),
    checkRun({ started_at: '2024-01-01T00:00:00Z' }),
  ]);
  assert.strictEqual(prior.conclusion, 'failure');
});

test('newestGateCheck ignores checks with other names', () => {
  assert.strictEqual(
    newestGateCheck([checkRun({ name: 'build' }), checkRun({ name: 'test' })]),
    null,
  );
});

test('newestGateCheck returns null when the head has no Pi gate run', () => {
  assert.strictEqual(newestGateCheck([]), null);
});

// --- escaping judge-derived text ---

test('workflow command values percent-encode every reserved character', () => {
  assert.strictEqual(
    escapeWorkflowCommandValue('50% of: a,b\r\ntail'),
    '50%25 of%3A a%2Cb%0D%0Atail',
  );
});

test('workflow command values stringify non-strings', () => {
  assert.strictEqual(escapeWorkflowCommandValue(3), '3');
});

test('sanitizeLogText breaks a leading :: command on the first line', () => {
  const out = sanitizeLogText('::error file=a.js::boom');
  assert.ok(!out.startsWith('::'));
  assert.match(out, /::error file=a\.js::boom/);
});

test('sanitizeLogText breaks :: commands at the start of every line', () => {
  const out = sanitizeLogText('fine\n::warning::sneaky\r\n::notice::sneakier');
  for (const line of out.split(/\r?\n/)) {
    assert.ok(!line.startsWith('::'), `line still starts with '::': ${line}`);
  }
});

test('sanitizeLogText leaves ordinary text untouched', () => {
  const text = 'It works: a, b — no commands here.\nsecond line';
  assert.strictEqual(sanitizeLogText(text), text);
});

test('sanitizeLogText keeps a single colon intact', () => {
  assert.strictEqual(sanitizeLogText(':not-a-command'), ':not-a-command');
});
