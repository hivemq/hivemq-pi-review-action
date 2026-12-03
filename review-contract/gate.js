'use strict';

const fs = require('node:fs');
const { SEVERITIES } = require('./schema');
const { validateReview } = require('./validate');

// Never throws: anything short of a valid review fails the gate.
function gate(reviewFile, failOn) {
  try {
    const threshold = SEVERITIES.indexOf(failOn);
    if (threshold === -1) throw new Error(`fail-on must be none, ${SEVERITIES.join(', ')}`);
    const review = JSON.parse(fs.readFileSync(reviewFile, 'utf8'));
    validateReview(review);
    const blocking = review.issues.filter((i) => SEVERITIES.indexOf(i.severity) <= threshold).length;
    return {
      conclusion: blocking ? 'failure' : 'success',
      summary: `Findings at severity ${failOn} or above: ${blocking}`,
    };
  } catch (err) {
    // The API rejects an oversized summary, which would leave no check at all.
    return { conclusion: 'failure', summary: `No usable review: ${err.message}`.slice(0, 1000) };
  }
}

module.exports = { gate };
