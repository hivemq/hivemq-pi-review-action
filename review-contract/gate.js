'use strict';

// The Pi gate: turns the judge's review JSON into a required check-run
// conclusion so the hivemq/github master* rulesets can block merges on it.
//
// The check must fail closed: a missing, empty or malformed judge artifact
// counts as a blocking finding, never as a pass — a gate that opens on a bad
// artifact is worse than no gate. Judge text is untrusted model output, so
// anything derived from it is escaped before it reaches a workflow command or
// check-run output.

const GATE_CHECK_NAME = 'Pi gate';

// Matches the blocking subset of SEVERITIES in review-contract/schema.js.
const BLOCKING_SEVERITIES = ['critical', 'high'];

function gateConclusion(review) {
  if (!review || !Array.isArray(review.issues)) return 'failure';
  return review.issues.some((issue) => BLOCKING_SEVERITIES.includes(issue.severity))
    ? 'failure'
    : 'success';
}

// The judge job uploads no artifact when it had nothing to judge, and a drifted
// judge can still exit successfully, so the caller feeds the file's text here:
// null means "no artifact" and never passes the gate.
function parseReview(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

function formatFinding(issue) {
  const line = issue.endLine && issue.endLine !== issue.line
    ? `${issue.line}-${issue.endLine}`
    : issue.line;
  const ref = issue.line == null ? issue.file : `${issue.file}:${line}`;
  return `- **[${issue.severity}]** ${ref} — ${sanitizeLogText(issue.description)}`;
}

// Shapes the check run's output block. `missingReason` overrides the default
// fail-closed summary, e.g. on the reuse path when no prior result exists.
function checkRunOutput(review, missingReason) {
  // parseReview returns any JSON that parses, so a truthy review can still lack
  // an issues array; it gets the same fail-closed treatment as no review at all.
  if (!review || !Array.isArray(review.issues)) {
    return {
      title: `${GATE_CHECK_NAME}: failed closed`,
      summary: missingReason ?? 'The judge artifact is missing or unreadable; failing closed.',
      text: '',
    };
  }

  const blocking = review.issues.filter((issue) => BLOCKING_SEVERITIES.includes(issue.severity));
  if (!blocking.length) {
    return {
      title: `${GATE_CHECK_NAME}: passed`,
      summary: `No ${BLOCKING_SEVERITIES.join(' or ')} findings.`,
      text: sanitizeLogText(review.summary ?? ''),
    };
  }

  return {
    title: `${GATE_CHECK_NAME}: ${blocking.length} blocking finding${blocking.length === 1 ? '' : 's'}`,
    summary: `${blocking.length} blocking finding(s) with severity ${BLOCKING_SEVERITIES.join(' or ')}.`,
    text: blocking.map(formatFinding).join('\n'),
  };
}

// The reuse path re-publishes the newest Pi gate result for the current head
// instead of re-running the review. Lookup keys on the head SHA, so a push
// after the last green gate finds nothing here and fails closed.
function newestGateCheck(checkRuns) {
  return checkRuns
    .filter((checkRun) => checkRun.name === GATE_CHECK_NAME)
    .sort((a, b) => new Date(b.started_at) - new Date(a.started_at))[0] ?? null;
}

// Percent-encodes a value used as data in a GitHub workflow command, per
// GitHub's documented escaping rules for `::command prop=value::data`.
function escapeWorkflowCommandValue(value) {
  return String(value)
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A')
    .replaceAll(':', '%3A')
    .replaceAll(',', '%2C');
}

// Neutralizes `::command::` sequences at line starts before judge-derived text
// is echoed to the job log or written into check-run output. A zero-width space
// after the first colon breaks the parser's match without changing visible text.
function sanitizeLogText(text) {
  return String(text).replace(/(^|\r?\n)::/g, (match, newline) => `${newline}\u200B::`);
}

module.exports = {
  GATE_CHECK_NAME,
  BLOCKING_SEVERITIES,
  gateConclusion,
  parseReview,
  checkRunOutput,
  newestGateCheck,
  escapeWorkflowCommandValue,
  sanitizeLogText,
};
