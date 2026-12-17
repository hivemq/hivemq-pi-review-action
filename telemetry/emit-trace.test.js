const { test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.join(__dirname, 'emit-trace.js');

// Runs the exporter against a local capture server. The helper is async
// because spawnSync would block the test process's event loop, deadlocking
// the loop the server needs to answer the child.
function run(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

const PROMPT_TEXT = 'UNTRUSTED-PROMPT-TEXT-SHOULD-NOT-BE-EXPORTED';
const OUTPUT_TEXT = 'UNTRUSTED-OUTPUT-TEXT-SHOULD-NOT-BE-EXPORTED';
const TOOL_TEXT = 'UNTRUSTED-TOOL-TEXT-SHOULD-NOT-BE-EXPORTED';

// Records OTLP/JSON POST bodies so tests can assert on the emitted spans.
async function startCaptureServer() {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      bodies.push(JSON.parse(data));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"partialSuccess":{}}');
    });
  });
  const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  server.unref();
  return { server, port, bodies, close: () => new Promise((r) => server.close(r)) };
}

// Stands in for OpenRouter's generation lookup. `costs` maps a generation id
// to the total_cost to return; missing ids get a 404 (OpenRouter answers 404
// while a generation is still indexing).
async function startOpenRouterServer(costs, seen) {
  const server = http.createServer((req, res) => {
    const id = new URL(req.url, 'http://x').searchParams.get('id');
    if (seen) seen.push(id);
    if (id in costs) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: { id, total_cost: costs[id] } }));
    } else {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Generation not found' }));
    }
  });
  const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  server.unref();
  return { server, port, close: () => new Promise((r) => server.close(r)) };
}

function assistantEntries({ id, parentId, timestamp, model, responseId, usageCost }) {
  return {
    type: 'message',
    id,
    parentId,
    timestamp,
    message: {
      role: 'assistant',
      api: 'openai-completions',
      provider: 'openrouter',
      model,
      responseModel: model,
      responseId,
      content: [{ type: 'text', text: OUTPUT_TEXT }],
      usage: {
        input: 100, output: 50, cacheRead: 10, cacheWrite: 2, reasoning: 7,
        totalTokens: 169,
        cost: usageCost,
      },
      stopReason: 'stop',
      timestamp: 1767225600500,
    },
  };
}

// Writes one pi session file in the shape the session manager persists:
// a JSONL stream whose first entry is the session header.
function writeSession(dir, name, entries) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return file;
}

// Builds the artifact layout the telemetry job downloads:
//   sessions/<artifact>/pi-sessions/{agent.json,<stage>/*.jsonl}
function writeFixtureSessions(root, { billedGeneration = true, judgeAgent = 'judge' } = {}) {
  const reviewArt = path.join(root, 'sessions', 'pi-pr-review-gpt-6-sol-17-42', 'pi-sessions');
  fs.mkdirSync(reviewArt, { recursive: true });
  fs.writeFileSync(
    path.join(reviewArt, 'agent.json'),
    JSON.stringify({ agent: 'gpt-6-sol', job: 'pi_review' }),
  );

  writeSession(path.join(reviewArt, 'plan'), '0_plan.jsonl', [
    { type: 'session', version: 3, id: 'plan-s', timestamp: '2026-01-01T00:00:00.000Z', cwd: '/w' },
    { type: 'message', id: 'p1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: PROMPT_TEXT, timestamp: 1767225601000 } },
    assistantEntries({
      id: 'p2', parentId: 'p1', timestamp: '2026-01-01T00:00:05.000Z',
      model: 'openai/gpt-6-sol', responseId: billedGeneration ? 'gen-billed' : 'gen-missing',
      usageCost: { input: 0.0001, output: 0.0002, cacheRead: 0.00001, cacheWrite: 0.00002, total: 0.00033 },
    }),
  ]);

  writeSession(path.join(reviewArt, 'review'), '1_review.jsonl', [
    { type: 'session', version: 3, id: 'rev-s', timestamp: '2026-01-01T00:01:00.000Z', cwd: '/w' },
    { type: 'message', id: 'r1', parentId: null, timestamp: '2026-01-01T00:01:01.000Z', message: { role: 'user', content: PROMPT_TEXT, timestamp: 1767225661000 } },
    { type: 'message', id: 'r2', parentId: 'r1', timestamp: '2026-01-01T00:01:02.000Z', message: { role: 'toolResult', toolCallId: 't1', toolName: 'read', content: [{ type: 'text', text: TOOL_TEXT }], timestamp: 1767225662000 } },
    assistantEntries({
      id: 'r3', parentId: 'r2', timestamp: '2026-01-01T00:01:10.000Z',
      model: 'openai/gpt-6-sol', responseId: 'gen-missing',
      usageCost: { input: 0.0002, output: 0.0001, cacheRead: 0, cacheWrite: 0, total: 0.0003 },
    }),
  ]);

  const judgeArt = path.join(root, 'sessions', 'pi-judge-17-42', 'pi-sessions');
  fs.mkdirSync(judgeArt, { recursive: true });
  fs.writeFileSync(
    path.join(judgeArt, 'agent.json'),
    JSON.stringify({ agent: judgeAgent, job: 'pi_judge' }),
  );
  writeSession(path.join(judgeArt, 'judge'), '2_judge.jsonl', [
    { type: 'session', version: 3, id: 'judge-s', timestamp: '2026-01-01T00:02:00.000Z', cwd: '/w' },
    { type: 'message', id: 'j1', parentId: null, timestamp: '2026-01-01T00:02:01.000Z', message: { role: 'user', content: PROMPT_TEXT, timestamp: 1767225721000 } },
    assistantEntries({
      id: 'j2', parentId: 'j1', timestamp: '2026-01-01T00:02:30.000Z',
      model: 'anthropic/claude-opus-5.5', responseId: 'gen-judge',
      usageCost: { input: 0.0003, output: 0.0003, cacheRead: 0, cacheWrite: 0, total: 0.0006 },
    }),
  ]);

  fs.writeFileSync(
    path.join(root, 'sessions', 'pi-judge-17-42', 'pi-judge-review.json'),
    JSON.stringify({ summary: 'ok', issues: [{ file: 'a.ts', line: 1, severity: 'high', description: 'x' }, { file: 'b.ts', line: 2, severity: 'low', description: 'y' }] }),
  );
}

function baseEnv(overrides) {
  return {
    PI_HONEYCOMB_API_KEY: 'test-key',
    PI_HONEYCOMB_URL: overrides.honeycombUrl,
    PI_OPENROUTER_API_KEY: 'or-key',
    PI_OPENROUTER_URL: overrides.openrouterUrl,
    PI_GENERATION_RETRIES: '1',
    PI_GENERATION_RETRY_DELAY_MS: '10',
    PI_SESSIONS_DIR: overrides.sessionsDir,
    PI_PR_NUMBER: '17',
    PI_REVIEW_RESULT: 'success',
    PI_JUDGE_RESULT: 'success',
    PI_SERVICE_VERSION: 'v1',
    GITHUB_REPOSITORY: 'acme/widget',
    GITHUB_RUN_ID: '42',
    GITHUB_RUN_ATTEMPT: '2',
    GITHUB_WORKFLOW: 'Pi PR Review',
    GITHUB_SERVER_URL: 'https://github.com',
    PATH: process.env.PATH,
  };
}

function spansOf(otlpDoc) {
  const spans = [];
  for (const rs of otlpDoc.resourceSpans) {
    const resource = rs.resource.attributes;
    for (const ss of rs.scopeSpans) {
      for (const span of ss.spans) spans.push({ resource, span });
    }
  }
  return spans;
}

function attrMap(span) {
  const map = {};
  for (const a of span.attributes || []) {
    const v = a.value;
    // OTLP JSON encodes int64 values as strings; Honeycomb decodes them back
    // to numbers, so the assertions see the decoded value.
    map[a.key] = v.stringValue ?? (v.intValue != null ? Number(v.intValue) : v.doubleValue) ?? v.boolValue;
  }
  return map;
}

test('emits one trace with workflow, agent and chat spans and billed costs', async () => {
  const honeycomb = await startCaptureServer();
  const seen = [];
  const openrouter = await startOpenRouterServer({ 'gen-billed': 0.00123, 'gen-judge': 0.00077 }, seen);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-'));
  writeFixtureSessions(root, { billedGeneration: true });
  // pi_post's counts artifact, downloaded under sessions/ on inline runs.
  fs.mkdirSync(path.join(root, 'sessions', 'post'));
  fs.writeFileSync(path.join(root, 'sessions', 'post', 'thread-resolution.json'), JSON.stringify({ resolved: 3, open: 1 }));

  const env = baseEnv({
    honeycombUrl: `http://127.0.0.1:${honeycomb.port}/v1/traces`,
    openrouterUrl: `http://127.0.0.1:${openrouter.port}/api/v1/generation`,
    sessionsDir: path.join(root, 'sessions'),
  });
  const result = await run(env);
  assert.strictEqual(result.status, 0, result.stderr);

  assert.strictEqual(honeycomb.bodies.length, 1);

  const all = spansOf(honeycomb.bodies[0]);
  const names = all.map((s) => s.span.name);
  const roots = all.filter((s) => s.span.name === 'invoke_workflow');
  const agents = all.filter((s) => s.span.name === 'invoke_agent');
  const chats = all.filter((s) => s.span.name === 'chat');

  assert.strictEqual(roots.length, 1);
  assert.strictEqual(agents.length, 2);
  assert.strictEqual(chats.length, 3);

  const rootAttrs = attrMap(roots[0].span);
  assert.strictEqual(rootAttrs['gen_ai.workflow.name'], 'Pi PR Review');
  assert.strictEqual(rootAttrs['cicd.pipeline.result'], 'success');
  assert.strictEqual(rootAttrs['pi_review.findings.count'], 2);
  assert.strictEqual(rootAttrs['pi_review.threads.resolved'], 3);
  assert.strictEqual(rootAttrs['pi_review.threads.open'], 1);
  // Total is the sum of billed_usd over all chat spans, billed and catalog.
  assert.strictEqual(rootAttrs['pi_review.cost.total_usd'], 0.00123 + 0.0003 + 0.00077, JSON.stringify(roots[0].span.attributes));
  assert.strictEqual(rootAttrs['pi_review.run_attempt'], 2);
  assert.ok(rootAttrs['pi_review.config'].includes('openrouter/openai/gpt-6-sol'));

  // Resource attributes on every span.
  for (const { resource } of all) {
    const map = attrMap({ attributes: resource });
    assert.strictEqual(map['service.name'], 'pi-pr-review');
    assert.strictEqual(map['service.version'], 'v1');
  }

  // Shared dimensions on every span.
  for (const { span } of all) {
    const map = attrMap(span);
    assert.strictEqual(map['vcs.change.id'], '17');
    assert.strictEqual(map['vcs.repository.name'], 'acme/widget');
    assert.strictEqual(map['vcs.repository.url.full'], 'https://github.com/acme/widget');
    assert.strictEqual(map['cicd.pipeline.run.id'], '42');
    assert.strictEqual(map['pi_review.run_attempt'], 2);
    assert.ok(map['pi_review.config']);
  }

  // Parent structure: agents under the root, chats under their agent.
  const rootSpanId = roots[0].span.spanId;
  for (const a of agents) assert.strictEqual(a.span.parentSpanId, rootSpanId);
  const agentIds = new Map(agents.map((a) => [attrMap(a.span)['pi_review.agent'], a.span.spanId]));
  for (const c of chats) {
    assert.ok(agentIds.has(attrMap(c.span)['pi_review.agent']));
    assert.strictEqual(c.span.parentSpanId, agentIds.get(attrMap(c.span)['pi_review.agent']));
  }

  // Cost resolution: the resolved generation is billed, the unresolved one
  // falls back to the catalog estimate after the retry budget.
  const billed = chats.map((c) => attrMap(c.span)).filter((m) => m['pi_review.cost.source'] === 'billed');
  const catalog = chats.map((c) => attrMap(c.span)).filter((m) => m['pi_review.cost.source'] === 'catalog');
  assert.strictEqual(billed.length, 2);
  assert.strictEqual(catalog.length, 1);
  assert.strictEqual(billed.some((m) => m['pi_review.cost.billed_usd'] === 0.00123), true);
  assert.strictEqual(billed.some((m) => m['pi_review.cost.billed_usd'] === 0.00077), true);
  assert.strictEqual(catalog[0]['pi_review.cost.billed_usd'], 0.0003);
  // The unresolved generation was retried before falling back.
  assert.ok(seen.filter((id) => id === 'gen-missing').length > 1);

  // Usage attributes on chat spans, session-derived.
  const someChat = attrMap(chats[0].span);
  assert.strictEqual(someChat['gen_ai.usage.input_tokens'], 100);
  assert.strictEqual(someChat['gen_ai.usage.output_tokens'], 50);
  assert.strictEqual(someChat['gen_ai.usage.total_tokens'], 169);
  assert.strictEqual(someChat['gen_ai.usage.cache_read.input_tokens'], 10);
  assert.strictEqual(someChat['gen_ai.usage.cache_write.input_tokens'], 2);
  assert.strictEqual(someChat['gen_ai.usage.reasoning_tokens'], 7);

  // No span carries a job id: the lookup needs actions: read, which callers
  // don't grant.
  for (const { span } of all) {
    assert.strictEqual(attrMap(span)['cicd.pipeline.task.run.id'], undefined);
  }

  await honeycomb.close();
  await openrouter.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('keeps each chat under its own agent when two agents share a name', async () => {
  const honeycomb = await startCaptureServer();
  const openrouter = await startOpenRouterServer({ 'gen-billed': 0.00123, 'gen-judge': 0.00077 });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-'));
  // The workflow derives the judge label from a model id, so it can match a
  // reviewer's label.
  writeFixtureSessions(root, { judgeAgent: 'gpt-6-sol' });

  const result = await run(baseEnv({
    honeycombUrl: `http://127.0.0.1:${honeycomb.port}/v1/traces`,
    openrouterUrl: `http://127.0.0.1:${openrouter.port}/api/v1/generation`,
    sessionsDir: path.join(root, 'sessions'),
  }));
  assert.strictEqual(result.status, 0, result.stderr);

  const all = spansOf(honeycomb.bodies[0]);
  const agents = all.filter((s) => s.span.name === 'invoke_agent');
  const chats = all.filter((s) => s.span.name === 'chat');
  assert.strictEqual(agents.length, 2);
  assert.strictEqual(chats.length, 3);

  const byTask = new Map(agents.map((a) => [attrMap(a.span)['cicd.pipeline.task.name'], a.span.spanId]));
  const childStages = (task) => chats
    .filter((c) => c.span.parentSpanId === byTask.get(task))
    .map((c) => attrMap(c.span)['pi_review.stage'])
    .sort();
  assert.deepStrictEqual(childStages('Pi Review (gpt-6-sol)'), ['plan', 'review']);
  assert.deepStrictEqual(childStages('Pi Judge (gpt-6-sol)'), ['judge']);

  await honeycomb.close();
  await openrouter.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('counts both attempts of a retried call and one copy of a repeated generation', async () => {
  const honeycomb = await startCaptureServer();
  const openrouter = await startOpenRouterServer({ 'gen-billed': 0.00123, 'gen-judge': 0.00077, 'gen-judge-retry': 0.0005 });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-'));
  writeFixtureSessions(root);
  const judgeStage = path.join(root, 'sessions', 'pi-judge-17-42', 'pi-sessions', 'judge');
  // pi-run.sh retries with the same session dir, so the retry adds a second
  // session file with a new generation.
  writeSession(judgeStage, '3_judge_retry.jsonl', [
    { type: 'session', version: 3, id: 'judge-retry-s', timestamp: '2026-01-01T00:03:00.000Z', cwd: '/w' },
    assistantEntries({
      id: 'j3', parentId: null, timestamp: '2026-01-01T00:03:20.000Z',
      model: 'anthropic/claude-opus-5.5', responseId: 'gen-judge-retry',
      usageCost: { input: 0.0002, output: 0.0002, cacheRead: 0, cacheWrite: 0, total: 0.0004 },
    }),
  ]);
  // A file that repeats an earlier generation adds no cost.
  writeSession(judgeStage, '4_judge_copy.jsonl', [
    { type: 'session', version: 3, id: 'judge-copy-s', timestamp: '2026-01-01T00:04:00.000Z', cwd: '/w' },
    assistantEntries({
      id: 'j4', parentId: null, timestamp: '2026-01-01T00:04:20.000Z',
      model: 'anthropic/claude-opus-5.5', responseId: 'gen-judge',
      usageCost: { input: 0.0003, output: 0.0003, cacheRead: 0, cacheWrite: 0, total: 0.0006 },
    }),
  ]);

  const result = await run(baseEnv({
    honeycombUrl: `http://127.0.0.1:${honeycomb.port}/v1/traces`,
    openrouterUrl: `http://127.0.0.1:${openrouter.port}/api/v1/generation`,
    sessionsDir: path.join(root, 'sessions'),
  }));
  assert.strictEqual(result.status, 0, result.stderr);

  const all = spansOf(honeycomb.bodies[0]);
  const chats = all.filter((s) => s.span.name === 'chat').map((c) => attrMap(c.span));
  assert.deepStrictEqual(
    chats.map((m) => m['gen_ai.response.id']).sort(),
    ['gen-billed', 'gen-judge', 'gen-judge-retry', 'gen-missing'],
  );
  const rootAttrs = attrMap(all.find((s) => s.span.name === 'invoke_workflow').span);
  assert.ok(Math.abs(rootAttrs['pi_review.cost.total_usd'] - 0.0028) < 1e-12, String(rootAttrs['pi_review.cost.total_usd']));

  await honeycomb.close();
  await openrouter.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('reads the layout a one-reviewer run downloads', async () => {
  const honeycomb = await startCaptureServer();
  const openrouter = await startOpenRouterServer({ 'gen-billed': 0.00123, 'gen-judge': 0.00077 });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-'));
  writeFixtureSessions(root);
  // A pattern with one match extracts straight into its path, so each
  // download's files sit directly under sessions/review or sessions/judge.
  const sessions = path.join(root, 'sessions');
  fs.renameSync(path.join(sessions, 'pi-pr-review-gpt-6-sol-17-42'), path.join(sessions, 'review'));
  fs.renameSync(path.join(sessions, 'pi-judge-17-42'), path.join(sessions, 'judge'));

  const result = await run(baseEnv({
    honeycombUrl: `http://127.0.0.1:${honeycomb.port}/v1/traces`,
    openrouterUrl: `http://127.0.0.1:${openrouter.port}/api/v1/generation`,
    sessionsDir: sessions,
  }));
  assert.strictEqual(result.status, 0, result.stderr);

  const all = spansOf(honeycomb.bodies[0]);
  const agents = all.filter((s) => s.span.name === 'invoke_agent').map((a) => attrMap(a.span)['cicd.pipeline.task.name']).sort();
  assert.deepStrictEqual(agents, ['Pi Judge (judge)', 'Pi Review (gpt-6-sol)']);
  assert.strictEqual(all.filter((s) => s.span.name === 'chat').length, 3);
  const rootAttrs = attrMap(all.find((s) => s.span.name === 'invoke_workflow').span);
  assert.strictEqual(rootAttrs['pi_review.findings.count'], 2);
  // No counts artifact, as on a global-style run.
  assert.strictEqual(rootAttrs['pi_review.threads.resolved'], undefined);
  assert.strictEqual(rootAttrs['pi_review.threads.open'], undefined);

  await honeycomb.close();
  await openrouter.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('records no prompt, output or tool text on any span', async () => {
  const honeycomb = await startCaptureServer();
  const openrouter = await startOpenRouterServer({});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-'));
  writeFixtureSessions(root);

  const env = baseEnv({
    honeycombUrl: `http://127.0.0.1:${honeycomb.port}/v1/traces`,
    openrouterUrl: `http://127.0.0.1:${openrouter.port}/api/v1/generation`,
    sessionsDir: path.join(root, 'sessions'),
  });
  const result = await run(env);
  assert.strictEqual(result.status, 0, result.stderr);
  await honeycomb.close();
  await openrouter.close();

  const serialized = JSON.stringify(honeycomb.bodies[0]);
  for (const text of [PROMPT_TEXT, OUTPUT_TEXT, TOOL_TEXT]) {
    assert.strictEqual(serialized.includes(text), false, `leaked: ${text}`);
  }
  for (const { span } of spansOf(honeycomb.bodies[0])) {
    const map = attrMap(span);
    assert.strictEqual('gen_ai.input.messages' in map, false);
    assert.strictEqual('gen_ai.output.messages' in map, false);
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('exits zero as a no-op when there are no sessions', async () => {
  const honeycomb = await startCaptureServer();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-'));
  fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });

  const env = baseEnv({
    honeycombUrl: `http://127.0.0.1:${honeycomb.port}/v1/traces`,
    openrouterUrl: 'http://127.0.0.1:9',
    sessionsDir: path.join(root, 'sessions'),
  });
  const result = await run(env);
  assert.strictEqual(result.status, 0);
  assert.strictEqual(honeycomb.bodies.length, 0);
  await honeycomb.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('exits zero when the Honeycomb export fails', async () => {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      bodies.push(JSON.parse(data));
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"error":"overloaded"}');
    });
  });
  const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
  server.unref();

  const openrouter = await startOpenRouterServer({ 'gen-billed': 0.00123, 'gen-judge': 0.00077 });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-'));
  writeFixtureSessions(root);

  const env = baseEnv({
    honeycombUrl: `http://127.0.0.1:${port}/v1/traces`,
    openrouterUrl: `http://127.0.0.1:${openrouter.port}/api/v1/generation`,
    sessionsDir: path.join(root, 'sessions'),
  });
  const result = await run(env);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(bodies.length, 1);
  assert.ok(result.stderr.includes('Honeycomb export failed'), result.stderr);

  await server.close();
  await openrouter.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('exits zero as a no-op when the Honeycomb key is unset', async () => {
  const honeycomb = await startCaptureServer();
  const openrouter = await startOpenRouterServer({});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-'));
  writeFixtureSessions(root);

  const env = baseEnv({
    honeycombUrl: `http://127.0.0.1:${honeycomb.port}/v1/traces`,
    openrouterUrl: `http://127.0.0.1:${openrouter.port}/api/v1/generation`,
    sessionsDir: path.join(root, 'sessions'),
  });
  delete env.PI_HONEYCOMB_API_KEY;
  const result = await run(env);
  assert.strictEqual(result.status, 0);
  assert.strictEqual(honeycomb.bodies.length, 0);
  await honeycomb.close();
  await openrouter.close();
  fs.rmSync(root, { recursive: true, force: true });
});
