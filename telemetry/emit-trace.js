'use strict';

// Exports one OTLP/GenAI trace per pi-pr-review run attempt to Honeycomb.
//
// The review and judge jobs persist their pi sessions to a shared directory and
// upload it as artifacts alongside their outputs. This exporter reads those
// session files and maps them into spans: one `invoke_workflow` root span for
// the run attempt, one `invoke_agent` span per reviewer and judge job, and one
// `chat` span per model call, laid out from session message timestamps.
//
// Each model call's billed cost is resolved through OpenRouter's generation
// lookup with retries. When a generation stays unresolved past the retry
// budget, the span is still emitted — with its session-derived usage attributes
// and pi's catalog estimate tagged `pi_review.cost.source=catalog` — so cost is
// never under-counted and nothing is dropped.
//
// The exporter records no prompt, output or tool text: `gen_ai.input.messages`
// and `gen_ai.output.messages` stay unset, and only model ids, usage and cost
// attributes are attached. It exits zero as a no-op when there are no sessions
// or the Honeycomb key is unset, and an export failure is also non-fatal —
// telemetry is best effort and must never fail the review run it reports on.
//
// OTLP/JSON is POSTed over HTTP with Node built-ins only — the action ships no
// runtime dependencies.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_HONEYCOMB_URL = 'https://api.eu1.honeycomb.io/v1/traces';
const DEFAULT_OPENROUTER_URL = 'https://openrouter.ai/api/v1/generation';
const DEFAULT_GENERATION_RETRIES = 4;
const DEFAULT_GENERATION_RETRY_DELAY_MS = 2000;
const RETRY_BACKOFF = 2;
const SERVICE_NAME = 'pi-pr-review';
const SCOPE_NAME = 'pi-review-telemetry';

// ---------------------------------------------------------------------------
// Session parsing
// ---------------------------------------------------------------------------

// Recursively finds every `agent.json` the jobs wrote beside their sessions.
// The file anchors one agent tree: its directory holds one stage subdirectory
// per pi call (`plan`, `review`, `judge`), each containing session files.
function collectAgents(sessionsDir) {
  const agents = [];
  if (!fs.existsSync(sessionsDir)) return agents;
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const entry = path.join(dir, name);
      if (fs.statSync(entry).isDirectory()) {
        walk(entry);
      } else if (name === 'agent.json') {
        let meta = {};
        try {
          meta = JSON.parse(fs.readFileSync(entry, 'utf8'));
        } catch {
          // A truncated agent.json still leaves the sessions readable; treat
          // the tree as unnamed rather than dropping it.
        }
        agents.push({ agent: meta.agent || 'unknown', job: meta.job || 'unknown', root: path.dirname(entry) });
      }
    }
  };
  walk(sessionsDir);
  return agents;
}

function parseSessionFile(file) {
  const entries = [];
  let data;
  try {
    data = fs.readFileSync(file, 'utf8');
  } catch {
    return entries;
  }
  for (const line of data.split('\n')) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      // Skip a torn trailing line rather than dropping the whole session.
    }
  }
  return entries;
}

function toMs(entry) {
  const t = Date.parse(entry && entry.timestamp);
  if (Number.isFinite(t)) return t;
  const mt = entry && entry.message && entry.message.timestamp;
  if (typeof mt === 'number') return mt;
  return 0;
}

// Maps one session's assistant messages into chat spans. A chat span starts at
// the preceding entry's timestamp and ends at the assistant message's, which
// approximates the model call's wall time from session timestamps alone.
function chatSpansFromSession(entries, { agent, stage }) {
  const spans = [];
  let previousMs = null;
  let headerMs = null;
  for (const entry of entries) {
    if (entry.type === 'session') {
      headerMs = toMs(entry);
      continue;
    }
    if (entry.type !== 'message' || entry.message.role !== 'assistant') {
      previousMs = toMs(entry);
      continue;
    }
    const message = entry.message;
    if (!message.usage) {
      previousMs = toMs(entry);
      continue;
    }
    const end = toMs(entry);
    const start = previousMs != null && previousMs <= end ? previousMs : (headerMs != null && headerMs <= end ? headerMs : end);
    spans.push({
      agent,
      stage,
      provider: message.provider || 'unknown',
      model: message.model || 'unknown',
      responseModel: message.responseModel,
      responseId: message.responseId,
      usage: message.usage,
      startMs: start,
      endMs: end,
      catalogUsd: message.usage.cost && message.usage.cost.total,
    });
    previousMs = end;
  }
  return spans;
}

// A retry writes a new session with new generations, and OpenRouter bills
// both attempts, so both stay. The same responseId twice is one call.
function collectChatSpans(agents) {
  const spans = [];
  const seenResponseIds = new Set();
  for (const agentInfo of agents) {
    for (const name of fs.readdirSync(agentInfo.root, { withFileTypes: true })) {
      if (!name.isDirectory()) continue;
      const stageDir = path.join(agentInfo.root, name.name);
      for (const file of fs.readdirSync(stageDir)) {
        if (!file.endsWith('.jsonl')) continue;
        const entries = parseSessionFile(path.join(stageDir, file));
        const chats = chatSpansFromSession(entries, { agent: agentInfo.agent, stage: name.name });
        // The judge label can equal a reviewer's. Tie each chat to its agent
        // tree, not its name.
        for (const chat of chats) {
          if (chat.responseId) {
            if (seenResponseIds.has(chat.responseId)) continue;
            seenResponseIds.add(chat.responseId);
          }
          chat.owner = agentInfo;
          spans.push(chat);
        }
      }
    }
  }
  return spans;
}

// Finds and parses the first file with this name in the artifact tree;
// null when it is absent or unreadable.
function readArtifactJson(sessionsDir, fileName) {
  if (!fs.existsSync(sessionsDir)) return null;
  const stack = [sessionsDir];
  while (stack.length) {
    const dir = stack.pop();
    for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
      const entry = path.join(dir, name.name);
      if (name.isDirectory()) {
        stack.push(entry);
      } else if (name.name === fileName) {
        try {
          return JSON.parse(fs.readFileSync(entry, 'utf8'));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

// Counts the judge review's issues array — the same array
// review-contract/render.js renders findings from.
function countFindings(sessionsDir) {
  const review = readArtifactJson(sessionsDir, 'pi-judge-review.json');
  if (!review) return null;
  return Array.isArray(review.issues) ? review.issues.length : 0;
}

// ---------------------------------------------------------------------------
// OpenRouter billed-cost resolution
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Looks up a generation's billed cost. OpenRouter answers 404 (or `data: null`)
// while a generation is still indexing, so an unresolved lookup is retried
// until the retry budget is spent; the caller then falls back to the catalog.
async function fetchGenerationCost(id, apiKey, { url, retries, retryDelayMs }) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(`${url}?id=${encodeURIComponent(id)}`, {
        headers: { authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(10000),
      });
      if (res.ok) {
        const body = await res.json();
        const data = body && body.data;
        if (data && typeof data.total_cost === 'number') {
          return { totalCost: data.total_cost };
        }
      }
    } catch {
      // Network errors are retried the same as unresolved generations.
    }
    if (attempt >= retries) return null;
    await sleep(retryDelayMs * RETRY_BACKOFF ** attempt);
  }
}

// Each unresolved lookup waits about 30s on retries, so run them in parallel to
// stay well inside the telemetry job's timeout.
const LOOKUP_CONCURRENCY = 8;

async function resolveBilledCosts(chatSpans, { apiKey, url, retries, retryDelayMs }) {
  const resolveOne = async (span) => {
    let cost = null;
    if (apiKey && span.responseId) {
      cost = await fetchGenerationCost(span.responseId, apiKey, { url, retries, retryDelayMs });
    }
    if (cost) {
      span.source = 'billed';
      span.billedUsd = cost.totalCost;
    } else {
      span.source = 'catalog';
      span.billedUsd = span.catalogUsd;
    }
  };
  let next = 0;
  const worker = async () => {
    while (next < chatSpans.length) await resolveOne(chatSpans[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, chatSpans.length) }, worker));
}

// ---------------------------------------------------------------------------
// Span assembly
// ---------------------------------------------------------------------------

function s(key, value) {
  if (value === undefined || value === null || value === '') return null;
  return { key, value: { stringValue: String(value) } };
}

function i(key, value) {
  if (value === undefined || value === null || value === '') return null;
  return { key, value: { intValue: String(value) } };
}

function d(key, value) {
  if (value === undefined || value === null || value === '') return null;
  return { key, value: { doubleValue: Number(value) } };
}

function compact(attrs) {
  return attrs.filter(Boolean);
}

// The vcs.*, cicd.*, run-attempt and config dimensions shared by every span.
function sharedAttributes(env, config) {
  const repo = env.GITHUB_REPOSITORY || '';
  const server = (env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/$/, '');
  const runId = env.GITHUB_RUN_ID || '';
  return compact([
    s('vcs.repository.provider', 'github'),
    s('vcs.repository.name', repo),
    s('vcs.repository.url.full', repo ? `${server}/${repo}` : ''),
    s('vcs.change.id', env.PI_PR_NUMBER),
    s('cicd.pipeline.name', env.GITHUB_WORKFLOW),
    s('cicd.pipeline.run.id', runId),
    s('cicd.pipeline.run.url.full', runId ? `${server}/${repo}/actions/runs/${runId}` : ''),
    i('pi_review.run_attempt', env.GITHUB_RUN_ATTEMPT || 1),
    s('pi_review.config', config),
  ]);
}

function resourceAttributes(env) {
  return compact([
    s('service.name', SERVICE_NAME),
    s('service.version', env.PI_SERVICE_VERSION),
  ]);
}

function chatSpanAttributes(chat) {
  const usage = chat.usage || {};
  return compact([
    s('gen_ai.operation.name', 'chat'),
    s('gen_ai.system', chat.provider),
    s('gen_ai.request.model', `${chat.provider}/${chat.model}`),
    s('gen_ai.response.model', chat.responseModel),
    s('gen_ai.response.id', chat.responseId),
    i('gen_ai.usage.input_tokens', usage.input),
    i('gen_ai.usage.output_tokens', usage.output),
    i('gen_ai.usage.total_tokens', usage.totalTokens),
    usage.cacheRead > 0 ? i('gen_ai.usage.cache_read.input_tokens', usage.cacheRead) : null,
    usage.cacheWrite > 0 ? i('gen_ai.usage.cache_write.input_tokens', usage.cacheWrite) : null,
    typeof usage.reasoning === 'number' ? i('gen_ai.usage.reasoning_tokens', usage.reasoning) : null,
    s('pi_review.agent', chat.agent),
    s('pi_review.stage', chat.stage),
    s('pi_review.cost.source', chat.source),
    d('pi_review.cost.billed_usd', chat.billedUsd),
  ]);
}

function buildSpan({ traceId, parentSpanId, name, startMs, endMs, attributes }) {
  return {
    traceId,
    spanId: crypto.randomBytes(8).toString('hex'),
    ...(parentSpanId ? { parentSpanId } : {}),
    name,
    kind: 1,
    startTimeUnixNano: (BigInt(Math.max(0, Math.round(startMs))) * 1000000n).toString(),
    endTimeUnixNano: (BigInt(Math.max(0, Math.round(Math.max(startMs, endMs)))) * 1000000n).toString(),
    attributes,
    status: {},
  };
}

function buildSpans({ traceId, env, chatSpans, agents, findingsCount, threads }) {
  const configs = [...new Set(chatSpans.map((c) => `${c.provider}/${c.model}`))].sort();
  const totalUsd = chatSpans.reduce((sum, c) => sum + (c.billedUsd || 0), 0);
  const results = [env.PI_REVIEW_RESULT, env.PI_JUDGE_RESULT].filter(Boolean);
  const pipelineResult = results.includes('failure') ? 'failure'
    : results.includes('cancelled') ? 'cancelled'
      : results.includes('skipped') ? 'skipped' : 'success';

  const startMs = Math.min(...chatSpans.map((c) => c.startMs));
  const endMs = Math.max(...chatSpans.map((c) => c.endMs));

  const root = buildSpan({
    traceId,
    name: 'invoke_workflow',
    startMs,
    endMs,
    attributes: compact([
      s('gen_ai.operation.name', 'invoke_workflow'),
      s('gen_ai.workflow.name', env.PI_WORKFLOW_NAME || env.GITHUB_WORKFLOW || SERVICE_NAME),
      s('cicd.pipeline.result', pipelineResult),
      findingsCount != null ? i('pi_review.findings.count', findingsCount) : null,
      i('pi_review.threads.resolved', threads?.resolved),
      i('pi_review.threads.open', threads?.open),
      d('pi_review.cost.total_usd', totalUsd),
      ...sharedAttributes(env, configs.join(',')),
    ]),
  });

  const spans = [root];
  for (const agentInfo of agents) {
    const agentChats = chatSpans.filter((c) => c.owner === agentInfo);
    if (!agentChats.length) continue;
    const taskName = `${agentInfo.job === 'pi_judge' ? 'Pi Judge' : 'Pi Review'} (${agentInfo.agent})`;
    const agentSpan = buildSpan({
      traceId,
      parentSpanId: root.spanId,
      name: 'invoke_agent',
      startMs: Math.min(...agentChats.map((c) => c.startMs)),
      endMs: Math.max(...agentChats.map((c) => c.endMs)),
      attributes: compact([
        s('gen_ai.operation.name', 'invoke_agent'),
        s('gen_ai.agent.name', agentInfo.agent),
        s('pi_review.agent', agentInfo.agent),
        s('cicd.pipeline.task.name', taskName),
        ...sharedAttributes(env, [...new Set(agentChats.map((c) => `${c.provider}/${c.model}`))].sort().join(',')),
      ]),
    });
    spans.push(agentSpan);
    for (const chat of agentChats) {
      spans.push(buildSpan({
        traceId,
        parentSpanId: agentSpan.spanId,
        name: 'chat',
        startMs: chat.startMs,
        endMs: chat.endMs,
        attributes: compact([...chatSpanAttributes(chat), ...sharedAttributes(env, `${chat.provider}/${chat.model}`)]),
      }));
    }
  }
  return { spans, totalUsd };
}

function buildOtlpDocument({ env, spans }) {
  return {
    resourceSpans: [{
      resource: { attributes: resourceAttributes(env) },
      scopeSpans: [{
        scope: { name: SCOPE_NAME },
        spans,
      }],
    }],
  };
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

async function exportTrace(document, env) {
  const url = env.PI_HONEYCOMB_URL || DEFAULT_HONEYCOMB_URL;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-honeycomb-team': env.PI_HONEYCOMB_API_KEY,
    },
    body: JSON.stringify(document),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Honeycomb export failed with ${res.status}: ${body.slice(0, 500)}`);
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main(env = process.env) {
  if (!env.PI_HONEYCOMB_API_KEY) {
    console.log('PI_HONEYCOMB_API_KEY is unset; skipping telemetry export.');
    return 0;
  }

  const agents = collectAgents(env.PI_SESSIONS_DIR || 'sessions');
  const chatSpans = collectChatSpans(agents);
  if (!chatSpans.length) {
    console.log('No pi sessions found; nothing to export.');
    return 0;
  }

  await resolveBilledCosts(chatSpans, {
    apiKey: env.PI_OPENROUTER_API_KEY,
    url: env.PI_OPENROUTER_URL || DEFAULT_OPENROUTER_URL,
    retries: Number(env.PI_GENERATION_RETRIES || DEFAULT_GENERATION_RETRIES),
    retryDelayMs: Number(env.PI_GENERATION_RETRY_DELAY_MS || DEFAULT_GENERATION_RETRY_DELAY_MS),
  });

  const traceId = crypto.randomBytes(16).toString('hex');
  const { spans } = buildSpans({
    traceId,
    env,
    chatSpans,
    agents,
    findingsCount: countFindings(env.PI_SESSIONS_DIR || 'sessions'),
    // Written by post-inline-review; absent on global-style runs.
    threads: readArtifactJson(env.PI_SESSIONS_DIR || 'sessions', 'thread-resolution.json'),
  });

  // Export is best effort: a Honeycomb outage or a bad key must never fail
  // the workflow run the review and judge already concluded successfully.
  try {
    await exportTrace(buildOtlpDocument({ env, spans }), env);
  } catch (err) {
    console.error(err && err.stack || err);
    return 0;
  }
  console.log(`Exported ${spans.length} spans (${chatSpans.length} model calls) to Honeycomb.`);
  return 0;
}

module.exports = {
  SERVICE_NAME,
  buildSpans,
  main,
  chatSpansFromSession,
  collectAgents,
  collectChatSpans,
  countFindings,
  fetchGenerationCost,
  parseSessionFile,
  sharedAttributes,
};

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err && err.stack || err);
      process.exit(1);
    },
  );
}
