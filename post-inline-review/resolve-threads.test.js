'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { partitionThreads } = require('./resolve-threads.js');

// Shaped like a GraphQL `reviewThreads` node.
function thread(id, { path = 'main.tf', line = 10, startLine = null, author = 'Bot', body = '**[high]** x', reviewBody = '<!-- pi-judge -->\nsummary', isResolved = false } = {}) {
  return {
    id, isResolved, path, line, startLine, originalLine: line, originalStartLine: startLine,
    comments: { nodes: [{ body, author: { __typename: author }, pullRequestReview: { body: reviewBody } }] },
  };
}

test('resolves the thread of a fixed finding and keeps a repeated finding open', () => {
  const threads = [thread('fixed', { line: 40 }), thread('repeated', { line: 10 })];
  const issues = [{ file: './main.tf', line: 9, endLine: 11, severity: 'high', description: 'x' }];
  const { resolve, keepOpen } = partitionThreads(threads, issues);
  assert.deepEqual(resolve.map((t) => t.id), ['fixed']);
  assert.deepEqual(keepOpen.map((t) => t.id), ['repeated']);
});

test('keeps a thread open when its line range overlaps a current finding', () => {
  const threads = [thread('t', { startLine: 5, line: 12 })];
  const issues = [{ file: 'main.tf', line: 12, severity: 'low', description: 'x' }];
  assert.deepEqual(partitionThreads(threads, issues).keepOpen.map((t) => t.id), ['t']);
});

test('resolves a thread whose path no longer has a finding', () => {
  const threads = [thread('t', { path: 'old.tf' })];
  const issues = [{ file: 'main.tf', line: 10, severity: 'low', description: 'x' }];
  assert.deepEqual(partitionThreads(threads, issues).resolve.map((t) => t.id), ['t']);
});

test('matches file-level threads and whole-file findings on path alone', () => {
  const threads = [thread('file', { line: null }), thread('lined', { path: 'b.tf', line: 3 })];
  const issues = [
    { file: 'main.tf', line: 99, severity: 'low', description: 'x' },
    { file: 'b.tf', line: null, severity: 'low', description: 'y' },
  ];
  assert.deepEqual(partitionThreads(threads, issues).keepOpen.map((t) => t.id), ['file', 'lined']);
});

test('leaves threads without the pi-judge marker untouched', () => {
  const threads = [
    thread('human', { author: 'User', reviewBody: 'lgtm' }),
    thread('other-bot', { reviewBody: 'another bot' }),
  ];
  const { resolve, keepOpen } = partitionThreads(threads, []);
  assert.equal(resolve.length, 0);
  assert.equal(keepOpen.length, 0);
});

test('treats a marker in a non-bot comment as not authored by the action', () => {
  const { resolve } = partitionThreads([thread('spoof', { author: 'User', body: '<!-- pi-judge -->' })], []);
  assert.equal(resolve.length, 0);
});

test('recognises a file-level comment that carries the marker in its own body', () => {
  const t = thread('file-level', { line: null, body: 'x\n\n<!-- pi-judge -->', reviewBody: '' });
  assert.deepEqual(partitionThreads([t], []).resolve.map((x) => x.id), ['file-level']);
});

test('ignores threads that are already resolved', () => {
  const { resolve, keepOpen } = partitionThreads([thread('done', { isResolved: true })], []);
  assert.equal(resolve.length + keepOpen.length, 0);
});

test('falls back to the original line when an outdated thread has none', () => {
  const t = { ...thread('outdated'), line: null, originalLine: 10 };
  const issues = [{ file: 'main.tf', line: 10, severity: 'low', description: 'x' }];
  assert.deepEqual(partitionThreads([t], issues).keepOpen.map((x) => x.id), ['outdated']);
});
