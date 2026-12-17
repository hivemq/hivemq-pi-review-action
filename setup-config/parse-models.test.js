// The setup job's model-config parser lives inline in the workflow YAML, so the
// tests extract that exact script and run it against a stubbed github-script
// `core`. No second copy to drift out of sync.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WORKFLOW = path.join(__dirname, '..', '.github', 'workflows', 'pi-pr-review.yml');

function extractParseScript() {
  const lines = fs.readFileSync(WORKFLOW, 'utf8').split('\n');
  const start = lines.findIndex((l, i) => l.trim() === 'script: |' && lines.slice(0, i).some((p) => p.trim() === 'id: parse'));
  assert.notStrictEqual(start, -1, 'could not find the parse step script block');

  const indent = lines[start].indexOf('script:') + 2;
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== '' && !line.startsWith(' '.repeat(indent))) break;
    body.push(line.slice(indent));
  }
  return body.join('\n');
}

const SCRIPT = extractParseScript();

// Runs the parse script with PI_REVIEW_MODELS set to `raw` and the `models`
// input set to `input`, returning the outputs it set plus any setFailed message.
function run(raw, input) {
  const outputs = {};
  let failed = null;
  const core = {
    setOutput: (k, v) => { outputs[k] = v; },
    setFailed: (m) => { failed = m; },
    warning: () => {},
  };
  const env = raw === undefined ? {} : { PI_REVIEW_MODELS: raw };
  if (input !== undefined) env.PI_REVIEW_MODELS_INPUT = input;
  vm.runInNewContext(`(function (core, process) {\n${SCRIPT}\n})(core, proc)`, {
    core,
    proc: { env },
    JSON,
    Array,
    Object,
  });
  return { outputs, failed };
}

const GLM_CONFIG = {
  review: [
    { model: 'openai/gpt-5.6-sol', thinking: 'medium', label: 'gpt-5.6-sol' },
    {
      model: 'openrouter/z-ai/glm-5.3',
      thinking: 'max',
      label: 'glm-5.3',
      routing: { order: ['z-ai', 'novita'], allow_fallbacks: false },
    },
  ],
  judge: {
    model: 'openrouter/z-ai/glm-5.3-flash',
    thinking: 'max',
    routing: { order: ['baseten', 'z-ai'], allow_fallbacks: false },
  },
};

// The action's former built-in default: three routed reviewers, and a judge
// that is the same model as reviewer 1.
const ROUTED_CONFIG = {
  review: [
    { model: 'openrouter/openai/gpt-6-sol', thinking: 'medium', label: 'gpt-6-sol',
      routing: { order: ['openai', 'azure'], allow_fallbacks: false } },
    { model: 'openrouter/anthropic/claude-opus-5.5', thinking: 'medium', label: 'claude-opus-5.5',
      routing: { order: ['anthropic', 'amazon-bedrock'], allow_fallbacks: false } },
    { model: 'openrouter/z-ai/glm-5.3-flash', thinking: 'max', label: 'glm-5.3-flash',
      routing: { order: ['baseten', 'z-ai'], allow_fallbacks: false }, 'max-tokens': 131072 },
  ],
  judge: { model: 'openrouter/openai/gpt-6-sol', thinking: 'medium',
    routing: { order: ['openai', 'azure'], allow_fallbacks: false } },
};

test('fails clearly when neither the models input nor PI_REVIEW_MODELS is set', () => {
  for (const raw of [undefined, '', '  ']) {
    for (const input of [undefined, '', '  ']) {
      const { outputs, failed } = run(raw, input);
      assert.match(failed ?? '', /neither the 'models' input nor the PI_REVIEW_MODELS variable is set/);
      assert.match(failed, /hivemq\/github/);
      assert.deepStrictEqual(outputs, {});
    }
  }
});

test('the models input overrides PI_REVIEW_MODELS', () => {
  const { outputs, failed } = run(JSON.stringify(ROUTED_CONFIG), JSON.stringify(GLM_CONFIG));
  assert.strictEqual(failed, null);
  assert.strictEqual(outputs['judge-model'], 'openrouter/z-ai/glm-5.3-flash');
});

test('an empty models input falls back to PI_REVIEW_MODELS', () => {
  const { outputs, failed } = run(JSON.stringify(ROUTED_CONFIG), ' ');
  assert.strictEqual(failed, null);
  assert.strictEqual(outputs['judge-model'], 'openrouter/openai/gpt-6-sol');
});

test('validation errors name the source that failed', () => {
  assert.match(run(undefined, '{').failed ?? '', /^The 'models' input is not valid JSON/);
  assert.match(run('{').failed ?? '', /^The PI_REVIEW_MODELS variable is not valid JSON/);
  assert.match(run(undefined, '{"review":[]}').failed ?? '', /^inputs\.models\.review must be a non-empty array/);
  assert.match(run('{"review":[{"label":"x"}]}').failed ?? '', /^vars\.PI_REVIEW_MODELS\.review\[0\] is missing required field 'model'/);
  // A broken input fails even when the variable is valid: no silent fallback.
  assert.match(run(JSON.stringify(GLM_CONFIG), '{"review":[{"model":"m","label":"l"}]}').failed ?? '',
    /^inputs\.models\.judge\.model is required/);
});

test('builds the routing overlay and a routing-free matrix', () => {
  const { outputs, failed } = run(JSON.stringify(ROUTED_CONFIG));
  assert.strictEqual(failed, null);

  const matrix = JSON.parse(outputs['review-matrix']);
  assert.strictEqual(matrix.length, 3);
  assert.ok(matrix.every((e) => !('routing' in e)), 'routing must not leak into the matrix');

  const overrides = JSON.parse(outputs['models-json']).providers.openrouter.modelOverrides;
  assert.deepStrictEqual(Object.keys(overrides).sort(), [
    'anthropic/claude-opus-5.5',
    'openai/gpt-6-sol',
    'z-ai/glm-5.3-flash',
  ]);
  assert.deepStrictEqual(overrides['anthropic/claude-opus-5.5'], {
    compat: { openRouterRouting: { order: ['anthropic', 'amazon-bedrock'], allow_fallbacks: false } },
  });
  assert.deepStrictEqual(overrides['z-ai/glm-5.3-flash'], {
    compat: { openRouterRouting: { order: ['baseten', 'z-ai'], allow_fallbacks: false } },
    maxTokens: 131072,
  });
  // Reviewer 1 and the judge are the same model, so the overlay must collapse to
  // one entry rather than fail the conflict guard.
  assert.deepStrictEqual(overrides['openai/gpt-6-sol'], {
    compat: { openRouterRouting: { order: ['openai', 'azure'], allow_fallbacks: false } },
  });
});

test('passes compat through on its own and merges it with routing', () => {
  const { outputs, failed } = run(JSON.stringify({
    review: [
      { model: 'openrouter/anthropic/claude-opus-5', label: 'opus', compat: { supportsMidConvoEffort: false } },
      { model: 'openrouter/z-ai/glm-5.3-flash', label: 'glm', compat: { supportsStore: true }, routing: { order: ['baseten'] } },
    ],
    judge: { model: 'openai/gpt-5.6-sol' },
  }));
  assert.strictEqual(failed, null);
  const overrides = JSON.parse(outputs['models-json']).providers.openrouter.modelOverrides;
  assert.deepStrictEqual(overrides['anthropic/claude-opus-5'], {
    compat: { supportsMidConvoEffort: false },
  });
  assert.deepStrictEqual(overrides['z-ai/glm-5.3-flash'], {
    compat: { supportsStore: true, openRouterRouting: { order: ['baseten'] } },
  });
  assert.ok(!('compat' in JSON.parse(outputs['review-matrix'])[0]), 'compat must not leak into the matrix');
});

test('fails when compat is set on a non-openrouter model', () => {
  const { failed } = run(JSON.stringify({
    review: [{ model: 'anthropic/claude-opus-5', label: 'opus', compat: { supportsMidConvoEffort: false } }],
    judge: { model: 'openai/gpt-5.6-sol' },
  }));
  assert.match(failed ?? '', /OpenRouter-only.*anthropic\/claude-opus-5/);
});

// DeepSeek's own endpoint rejects a completion budget above 384000, but pi's
// catalog reads maxTokens off the most permissive endpoint. Without the cap the
// request 400s before any provider serves it.
test('carries max-tokens into the overlay on its own', () => {
  const { outputs, failed } = run(JSON.stringify({
    review: [{ model: 'openrouter/deepseek/deepseek-v4-flash-0731', label: 'ds', 'max-tokens': 384000 }],
    judge: { model: 'openai/gpt-5.6-sol' },
  }));
  assert.strictEqual(failed, null);
  const overrides = JSON.parse(outputs['models-json']).providers.openrouter.modelOverrides;
  assert.deepStrictEqual(overrides['deepseek/deepseek-v4-flash-0731'], { maxTokens: 384000 });
  assert.ok(!('max-tokens' in JSON.parse(outputs['review-matrix'])[0]), 'max-tokens must not leak into the matrix');
});

test('fails when the same model disagrees on max-tokens', () => {
  const routing = { order: ['deepseek'] };
  const { failed } = run(JSON.stringify({
    review: [{ model: 'openrouter/deepseek/deepseek-v4-flash-0731', label: 'ds', routing, 'max-tokens': 384000 }],
    judge: { model: 'openrouter/deepseek/deepseek-v4-flash-0731', routing, 'max-tokens': 943718 },
  }));
  assert.match(failed ?? '', /conflicting 'routing'\/'max-tokens'/);
});

test('emits no overlay when no entry sets routing', () => {
  const { outputs, failed } = run(JSON.stringify({
    review: [{ model: 'openai/gpt-5.6-sol', label: 'gpt-5.6-sol' }],
    judge: { model: 'openai/gpt-5.6-sol' },
  }));
  assert.strictEqual(failed, null);
  assert.strictEqual(outputs['models-json'], '');
});

test('collects routing from review entries and the judge into one overlay', () => {
  const { outputs, failed } = run(JSON.stringify(GLM_CONFIG));
  assert.strictEqual(failed, null);

  const overrides = JSON.parse(outputs['models-json']).providers.openrouter.modelOverrides;
  assert.deepStrictEqual(Object.keys(overrides).sort(), ['z-ai/glm-5.3', 'z-ai/glm-5.3-flash']);
  assert.deepStrictEqual(overrides['z-ai/glm-5.3'].compat.openRouterRouting, {
    order: ['z-ai', 'novita'],
    allow_fallbacks: false,
  });
  assert.deepStrictEqual(overrides['z-ai/glm-5.3-flash'].compat.openRouterRouting, {
    order: ['baseten', 'z-ai'],
    allow_fallbacks: false,
  });
});

test('strips routing from the review matrix but keeps the model untouched', () => {
  const { outputs } = run(JSON.stringify(GLM_CONFIG));
  const matrix = JSON.parse(outputs['review-matrix']);
  assert.deepStrictEqual(matrix, [
    { model: 'openai/gpt-5.6-sol', thinking: 'medium', label: 'gpt-5.6-sol' },
    { model: 'openrouter/z-ai/glm-5.3', thinking: 'max', label: 'glm-5.3' },
  ]);
  assert.strictEqual(outputs['judge-model'], 'openrouter/z-ai/glm-5.3-flash');
  assert.strictEqual(outputs['judge-thinking'], 'max');
});

test('labels the judge by the model\'s last path segment, or an explicit label', () => {
  assert.strictEqual(run(JSON.stringify(GLM_CONFIG)).outputs['judge-label'], 'glm-5.3-flash');
  assert.strictEqual(run(JSON.stringify(ROUTED_CONFIG)).outputs['judge-label'], 'gpt-6-sol');

  const labelled = run(JSON.stringify({
    review: [{ model: 'openai/gpt-5.6-sol', label: 'gpt-5.6-sol' }],
    judge: { model: 'openrouter/z-ai/glm-5.3-flash', label: 'flash-judge' },
  }));
  assert.strictEqual(labelled.outputs['judge-label'], 'flash-judge');
});

test('allows one model as both reviewer and judge when the routing agrees', () => {
  const routing = { order: ['baseten', 'z-ai'], allow_fallbacks: false };
  const { outputs, failed } = run(JSON.stringify({
    review: [{ model: 'openrouter/z-ai/glm-5.3-flash', label: 'glm-5.3-flash', routing }],
    judge: { model: 'openrouter/z-ai/glm-5.3-flash', routing },
  }));
  assert.strictEqual(failed, null);
  const overrides = JSON.parse(outputs['models-json']).providers.openrouter.modelOverrides;
  assert.deepStrictEqual(Object.keys(overrides), ['z-ai/glm-5.3-flash']);
  assert.deepStrictEqual(overrides['z-ai/glm-5.3-flash'].compat.openRouterRouting, routing);
});

test('fails rather than silently dropping one routing when the same model disagrees', () => {
  const { failed } = run(JSON.stringify({
    review: [{
      model: 'openrouter/z-ai/glm-5.3-flash',
      label: 'glm-5.3-flash',
      routing: { order: ['z-ai', 'novita'] },
    }],
    judge: { model: 'openrouter/z-ai/glm-5.3-flash', routing: { order: ['baseten', 'z-ai'] } },
  }));
  assert.match(failed ?? '', /used more than once with conflicting 'routing'/);
});

test('fails when routing is set on a non-openrouter model', () => {
  const { failed } = run(JSON.stringify({
    review: [{ model: 'zai/glm-5.3', label: 'glm-5.3', routing: { order: ['z-ai'] } }],
    judge: { model: 'openai/gpt-5.6-sol' },
  }));
  assert.match(failed ?? '', /OpenRouter-only.*zai\/glm-5\.3/);
});

// pi's modelOverrides only patch models already in its catalog, so for a model
// it has never seen they are dropped without a word and the model resolves
// against the provider default's metadata — wrong context window, wrong routing.
// A `models` entry upserts, which is why `define` emits one instead.
test('define emits a full models entry instead of an override', () => {
  const { outputs, failed } = run(JSON.stringify({
    review: [{
      model: 'openrouter/deepseek/deepseek-v4.1-flash-1017',
      label: 'ds41',
      thinking: 'xhigh',
      routing: { order: ['deepseek', 'novita'], allow_fallbacks: false },
      'max-tokens': 384000,
      define: {
        reasoning: true,
        contextWindow: 1048576,
        thinkingLevelMap: { off: 'none', high: 'high', xhigh: 'xhigh' },
        compat: { thinkingFormat: 'openrouter' },
      },
    }],
    judge: { model: 'openai/gpt-5.6-sol' },
  }));
  assert.strictEqual(failed, null);
  const openrouter = JSON.parse(outputs['models-json']).providers.openrouter;
  assert.ok(!openrouter.modelOverrides, 'a defined model must not also emit an override');
  assert.deepStrictEqual(openrouter.models, [{
    id: 'deepseek/deepseek-v4.1-flash-1017',
    reasoning: true,
    contextWindow: 1048576,
    thinkingLevelMap: { off: 'none', high: 'high', xhigh: 'xhigh' },
    compat: {
      thinkingFormat: 'openrouter',
      openRouterRouting: { order: ['deepseek', 'novita'], allow_fallbacks: false },
    },
    maxTokens: 384000,
  }]);
  assert.ok(!('define' in JSON.parse(outputs['review-matrix'])[0]), 'define must not leak into the matrix');
});

test('defined and catalog models coexist in one overlay', () => {
  const { outputs, failed } = run(JSON.stringify({
    review: [
      { model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', label: 'ds41', define: { reasoning: true } },
      { model: 'openrouter/z-ai/glm-5.3-flash', label: 'glm', routing: { order: ['baseten'] } },
    ],
    judge: { model: 'openai/gpt-5.6-sol' },
  }));
  assert.strictEqual(failed, null);
  const openrouter = JSON.parse(outputs['models-json']).providers.openrouter;
  assert.deepStrictEqual(openrouter.models, [{ id: 'deepseek/deepseek-v4.1-flash-1017', reasoning: true }]);
  assert.deepStrictEqual(Object.keys(openrouter.modelOverrides), ['z-ai/glm-5.3-flash']);
});

test('fails when define is set on a non-openrouter model', () => {
  const { failed } = run(JSON.stringify({
    review: [{ model: 'openai/gpt-5.6-sol', label: 'sol', define: { reasoning: true } }],
    judge: { model: 'openai/gpt-5.6-sol' },
  }));
  assert.match(failed ?? '', /OpenRouter-only/);
});

test('fails when the same model disagrees on define', () => {
  const { failed } = run(JSON.stringify({
    review: [{ model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', label: 'ds41', define: { contextWindow: 1048576 } }],
    judge: { model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', define: { contextWindow: 262144 } },
  }));
  assert.match(failed ?? '', /conflicting/);
});
