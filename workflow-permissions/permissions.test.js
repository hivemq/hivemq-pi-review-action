const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

// GitHub fails a reusable-workflow call when any job asks for more than the
// caller grants, even a job the run would skip. A write scope in the called
// workflow would force every caller to grant it, whatever inputs they set.
test('the reusable workflow requests no write scope', () => {
  const file = path.join(__dirname, '../.github/workflows/pi-pr-review.yml');
  const writes = fs.readFileSync(file, 'utf8').split('\n')
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => /^\s+[a-z-]+:\s*write\s*(#.*)?$/.test(line));
  assert.deepStrictEqual(writes, []);
});
