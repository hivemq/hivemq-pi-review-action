'use strict';

const { normalizePath } = require('../review-contract/render.js');

const MARKER = '<!-- pi-judge -->';

// Only threads this action opened: a bot-authored first comment carrying the
// marker itself (file-level comments) or in its parent review's body.
function isAuthored(thread) {
  const first = thread.comments.nodes[0];
  return first?.author?.__typename === 'Bot'
    && [first.body, first.pullRequestReview?.body].some((b) => b?.includes(MARKER));
}

// An outdated thread loses its current line, so fall back to the original.
// shortcut: line numbers that shifted between heads read as a fixed finding; upgrade to content matching if wrong resolves show up.
function threadRange(thread) {
  const line = thread.line ?? thread.originalLine;
  if (line == null) return null;
  return [thread.startLine ?? thread.originalStartLine ?? line, line];
}

function issueRange(issue) {
  if (issue.line == null) return null;
  return [issue.line, issue.endLine || issue.line];
}

// A whole-file thread or finding matches anything on the same path.
function matches(thread, issue) {
  if (thread.path !== normalizePath(issue.file)) return false;
  const a = threadRange(thread);
  const b = issueRange(issue);
  return !a || !b || (a[0] <= b[1] && b[0] <= a[1]);
}

// Splits the action's own unresolved threads into those whose finding the
// current review no longer reports (resolve) and those it still does (keepOpen).
function partitionThreads(threads, issues) {
  const resolve = [];
  const keepOpen = [];
  for (const thread of threads) {
    if (thread.isResolved || !isAuthored(thread)) continue;
    (issues.some((issue) => matches(thread, issue)) ? keepOpen : resolve).push(thread);
  }
  return { resolve, keepOpen };
}

module.exports = { partitionThreads };
