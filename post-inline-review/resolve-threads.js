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
// A file-level thread has no line, but an off-diff finding posted as one records
// its `path:start-end` ref in the body (render.js formatFileLevelBody).
function threadRange(thread) {
  const line = thread.line ?? thread.originalLine;
  if (line == null) {
    const ref = thread.comments.nodes[0]?.body?.match(/^\*\*\[\w+\]\*\* `[^`]*:(\d+)(?:-(\d+))?`/);
    return ref ? [Number(ref[1]), Number(ref[2] ?? ref[1])] : null;
  }
  return [thread.startLine ?? thread.originalStartLine ?? line, line];
}

function issueRange(issue) {
  if (issue.line == null) return null;
  return [issue.line, issue.endLine || issue.line];
}

// Whole-file threads and findings only match each other on the same path.
function matches(thread, issue) {
  if (thread.path !== normalizePath(issue.file)) return false;
  const a = threadRange(thread);
  const b = issueRange(issue);
  if (!a || !b) return !a && !b;
  return a[0] <= b[1] && b[0] <= a[1];
}

// Splits the action's own unresolved threads into those whose finding the
// current review no longer reports (resolve) and those it still does (keepOpen).
// fresh holds the issues with no open thread at their location; the judge rewords
// findings between runs, so location, not text, decides what was already posted.
function partitionThreads(threads, issues) {
  const resolve = [];
  const keepOpen = [];
  for (const thread of threads) {
    if (thread.isResolved || !isAuthored(thread)) continue;
    (issues.some((issue) => matches(thread, issue)) ? keepOpen : resolve).push(thread);
  }
  const fresh = issues.filter((issue) => !keepOpen.some((thread) => matches(thread, issue)));
  return { resolve, keepOpen, fresh };
}

// resolveOne returns false when the API call failed; that thread is still open.
async function resolveThreads({ resolve, keepOpen }, resolveOne) {
  let resolved = 0;
  for (const thread of resolve) if (await resolveOne(thread)) resolved++;
  return { resolved, open: keepOpen.length + resolve.length - resolved };
}

module.exports = { partitionThreads, resolveThreads };
