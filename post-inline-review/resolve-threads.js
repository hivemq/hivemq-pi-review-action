'use strict';

const { normalizePath } = require('../review-contract/render.js');

const MARKER = '<!-- pi-judge -->';

// Only threads this action wrote in: any bot comment carrying the marker
// itself (file-level comments) or in its parent review's body.
function isAuthored(thread) {
  return thread.comments.nodes.some((c) => c.author?.__typename === 'Bot'
    && [c.body, c.pullRequestReview?.body].some((b) => b?.includes(MARKER)));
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

// Same finding text, so a different finding on overlapping lines still posts.
function sameFinding(thread, issue) {
  return matches(thread, issue) && thread.comments.nodes.some((c) => c.author?.__typename === 'Bot'
    && c.body?.includes(issue.description));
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
// fresh holds the issues no open thread already posted, so a re-run posts no duplicates.
function partitionThreads(threads, issues) {
  const resolve = [];
  const keepOpen = [];
  for (const thread of threads) {
    if (thread.isResolved || !isAuthored(thread)) continue;
    (issues.some((issue) => matches(thread, issue)) ? keepOpen : resolve).push(thread);
  }
  const fresh = issues.filter((issue) => !keepOpen.some((thread) => sameFinding(thread, issue)));
  return { resolve, keepOpen, fresh };
}

// resolveOne returns false when the API call failed; that thread is still open.
async function resolveThreads({ resolve, keepOpen }, resolveOne) {
  let resolved = 0;
  for (const thread of resolve) if (await resolveOne(thread)) resolved++;
  return { resolved, open: keepOpen.length + resolve.length - resolved };
}

module.exports = { partitionThreads, resolveThreads };
