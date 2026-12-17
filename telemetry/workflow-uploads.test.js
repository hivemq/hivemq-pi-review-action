// Contract check on .github/workflows/pi-pr-review.yml: public callers keep
// only what later jobs need, for one day; private callers keep today's uploads.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'pi-pr-review.yml'), 'utf8');

// shortcut: line-based step split instead of a YAML parser (none is installed); upgrade if steps nest deeper.
const uploads = workflow
  .split(/\n(?=      - name: )/)
  .map((block) => block.split(/\n(?=  [a-z_]+:\n)/)[0])
  .filter((step) => step.includes('actions/upload-artifact@'))
  .map((step) => ({
    name: step.match(/- name: (.*)/)[1],
    if: (step.match(/\n        if: (.*)/) || [])[1] || '',
    paths: step.match(/\n          path: (?:\|\n((?:            .*\n?)+)|(.*))/).slice(1).join('').trim().split(/\s+/),
    retention: (step.match(/\n          retention-days: (.*)/) || [])[1],
  }));

const PUBLIC = '!github.event.repository.private';
const isPublic = (u) => u.if.includes(PUBLIC);
const isPrivate = (u) => !isPublic(u) && u.if.includes('github.event.repository.private');

test('every artifact upload is scoped to public or private callers', () => {
  assert.ok(uploads.length > 0);
  for (const u of uploads) assert.ok(isPublic(u) || isPrivate(u), `${u.name} has no caller-visibility guard`);
});

test('public callers upload only what later jobs need, kept for one day', () => {
  const pub = uploads.filter(isPublic);
  assert.deepStrictEqual(pub.flatMap((u) => u.paths).sort(),
    ['pi-judge-review.json', 'pi-output.md', 'thread-resolution.json']);
  for (const u of pub) assert.strictEqual(u.retention, '1', `${u.name} must set retention-days: 1`);
});

test('private callers keep today\'s uploads unchanged', () => {
  const priv = uploads.filter(isPrivate);
  assert.deepStrictEqual(priv.flatMap((u) => u.paths).sort(), [
    'judge-input.md', 'pi-judge-output.md', 'pi-judge-review.json', 'pi-output.md',
    'pi-review-plan.txt', 'pi-sessions/', 'pi-sessions/', 'thread-resolution.json',
  ]);
  for (const u of priv) assert.strictEqual(u.retention, undefined, `${u.name} must keep the default retention`);
});
