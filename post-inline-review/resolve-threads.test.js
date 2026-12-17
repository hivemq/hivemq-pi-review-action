'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { partitionThreads, resolveThreads } = require('./resolve-threads.js');

// Shaped like a GraphQL `reviewThreads` node.
function thread(id, { path = 'main.tf', line = 10, startLine = null, author = 'Bot', body = '**[high]** x', reviewBody = '<!-- pi-judge -->\nsummary', isResolved = false, replies = [] } = {}) {
  return {
    id, isResolved, path, line, startLine, originalLine: line, originalStartLine: startLine,
    comments: { nodes: [{ body, author: { __typename: author }, pullRequestReview: { body: reviewBody } }, ...replies] },
  };
}

const humanReply = { body: 'I disagree', author: { __typename: 'User' }, pullRequestReview: { body: '' } };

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

test('matches a whole-file finding only to file-level threads on the same path', () => {
  const threads = [thread('file', { line: null }), thread('lined', { line: 3 })];
  const issues = [{ file: 'main.tf', line: null, severity: 'low', description: 'x' }];
  const { resolve, keepOpen } = partitionThreads(threads, issues);
  assert.deepEqual(keepOpen.map((t) => t.id), ['file']);
  assert.deepEqual(resolve.map((t) => t.id), ['lined']);
});

test('a whole-file finding no longer keeps line threads on that file open', () => {
  const issues = [{ file: 'main.tf', line: null, severity: 'low', description: 'x' }];
  assert.deepEqual(partitionThreads([thread('lined', { line: 10 })], issues).resolve.map((t) => t.id), ['lined']);
});

test('a lined finding does not keep a file-level thread open', () => {
  const issues = [{ file: 'main.tf', line: 10, severity: 'low', description: 'x' }];
  assert.deepEqual(partitionThreads([thread('file', { line: null })], issues).resolve.map((t) => t.id), ['file']);
});

test('an off-diff lined finding posted as a file-level comment stays open across two runs', () => {
  const issue = { file: 'main.tf', line: 40, endLine: 42, severity: 'high', description: 'x' };
  const posted = thread('off-diff', { line: null, body: '**[high]** `main.tf:40-42` — x\n\n<!-- pi-judge -->', reviewBody: '' });
  const { resolve, keepOpen, fresh } = partitionThreads([posted], [{ ...issue, description: 'reworded' }]);
  assert.deepEqual(resolve, []);
  assert.deepEqual(keepOpen.map((x) => x.id), ['off-diff']);
  assert.deepEqual(fresh, []);
  assert.deepEqual(partitionThreads([posted], [{ ...issue, line: 90, endLine: 90 }]).resolve.map((x) => x.id), ['off-diff']);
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

test('keeps a bot thread with human replies open while its finding is reported, then resolves it once fixed', () => {
  const t = thread('discussed', { replies: [humanReply] });
  const issue = { file: 'main.tf', line: 10, severity: 'high', description: 'x' };
  assert.deepEqual(partitionThreads([t], [issue]).keepOpen.map((x) => x.id), ['discussed']);
  assert.deepEqual(partitionThreads([t], []).resolve.map((x) => x.id), ['discussed']);
});

test('treats a thread as ours when a later bot comment carries the marker', () => {
  const t = thread('late', {
    author: 'User', body: 'question', reviewBody: '',
    replies: [{ body: 'answer\n\n<!-- pi-judge -->', author: { __typename: 'Bot' }, pullRequestReview: { body: '' } }],
  });
  assert.deepEqual(partitionThreads([t], []).resolve.map((x) => x.id), ['late']);
});

test('does not treat a human reply quoting the marker as ours', () => {
  const t = thread('quoted', { author: 'User', body: 'hi', reviewBody: '', replies: [{ ...humanReply, body: '<!-- pi-judge -->' }] });
  assert.equal(partitionThreads([t], []).resolve.length, 0);
});

test('a repeat run posts only findings without an open thread', () => {
  const repeated = { file: 'main.tf', line: 10, severity: 'high', description: 'x' };
  const added = { file: 'main.tf', line: 50, severity: 'low', description: 'y' };
  const { keepOpen, fresh } = partitionThreads([thread('open', { line: 10 })], [repeated, added]);
  assert.deepEqual(keepOpen.map((x) => x.id), ['open']);
  assert.deepEqual(fresh, [added]);
});

test('a finding whose earlier thread was resolved is posted again', () => {
  const issue = { file: 'main.tf', line: 10, severity: 'high', description: 'x' };
  assert.deepEqual(partitionThreads([thread('done', { isResolved: true })], [issue]).fresh, [issue]);
});

test('does not post a different finding on lines that hold an open thread', () => {
  const changed = { file: 'main.tf', line: 9, endLine: 11, severity: 'high', description: 'new problem' };
  const { keepOpen, fresh } = partitionThreads([thread('open', { line: 10, body: '**[high]** old problem' })], [changed]);
  assert.deepEqual(keepOpen.map((x) => x.id), ['open']);
  assert.deepEqual(fresh, []);
});

test('a finding reworded across two runs posts nothing new and resolves nothing', () => {
  const first = { file: 'main.tf', line: 10, severity: 'high', description: 'Bucket is public' };
  const reworded = { file: 'main.tf', line: 10, endLine: 11, severity: 'high', description: 'The S3 bucket allows public reads' };
  const posted = thread('open', { line: 10, body: `**[high]** ${first.description}` });
  const { resolve, keepOpen, fresh } = partitionThreads([posted], [reworded]);
  assert.deepEqual(resolve, []);
  assert.deepEqual(keepOpen.map((x) => x.id), ['open']);
  assert.deepEqual(fresh, []);
});

test('does not repost a finding whose text is already in an open thread', () => {
  const same = { file: 'main.tf', line: 10, endLine: 12, severity: 'high', description: 'old problem' };
  const t = thread('open', { line: 10, startLine: 9, body: '**[high]** old problem\n\n**Fix:** y' });
  assert.deepEqual(partitionThreads([t], [same]).fresh, []);
});

test('counts a thread that failed to resolve as open', async () => {
  const counts = await resolveThreads(
    { resolve: [thread('ok'), thread('fails')], keepOpen: [thread('kept')] },
    async (t) => t.id === 'ok',
  );
  assert.deepEqual(counts, { resolved: 1, open: 2 });
});
