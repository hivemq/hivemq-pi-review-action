# hivemq-pi-review-action

AI-powered pull request reviews using multiple models in parallel, with a judge step that synthesizes results.

## Features

- **Multi-model review**: Runs 3 AI models in parallel (GPT-5.6 Sol, Claude Opus 5, GLM 5.3 Flash)
- **Judge synthesis**: A judge model verifies issues against actual code, deduplicates, and produces a final consensus
  review
- **PR comment upsert**: Posts/updates a single judge comment on the PR (with `<!-- pi-judge -->` marker)
- **Inline review comments**: Optionally posts findings as line-level PR review comments instead of a single global
  comment, with off-diff findings attached as file-level comments
- **Flexible triggers**: Supports `pull_request` (label), `issue_comment` (`/review`), and `workflow_dispatch`

## Judge output contract

The judge does not write its review as prose. It calls a `submit_review` tool,
registered by the pi extension in `review-contract/extension.mjs` and loaded with
`pi -e`. Pi validates the tool arguments against `review-contract/schema.js`
before invoking it, and feeds any validation error back to the model as a tool
error, so a malformed review costs a retry instead of being silently discarded.
The tool also rejects invalid line-range relationships before writing output.
It writes the validated JSON to `$PI_REVIEW_OUTPUT` and ends the turn
(`terminate: true`), which skips a follow-up model call.

The PR comment and the inline comments are both rendered from that JSON by
`review-contract/render.js`. Nothing parses the model's prose.

## Telemetry

The review, judge and plan pi calls persist their sessions, and an always-running
`pi_telemetry` job exports one OpenTelemetry GenAI trace per run attempt to
Honeycomb: one `invoke_workflow` root span, one `invoke_agent` span per reviewer
and judge job, and one `chat` span per model call. Each chat span carries the
`gen_ai.usage.*` token attributes and a cost: `pi_review.cost.billed_usd` resolved
from OpenRouter's generation lookup, tagged `pi_review.cost.source=billed`, or, when
the lookup stays unresolved after the retry budget, pi's catalog estimate tagged
`pi_review.cost.source=catalog`. The root span carries `pi_review.findings.count`
and `pi_review.cost.total_usd`, the sum of the chat spans' `pi_review.cost.billed_usd`.
On `inline` runs it also carries `pi_review.threads.resolved` and `pi_review.threads.open`.
No prompt, output or tool text is ever exported. Without `PI_HONEYCOMB_API_KEY` the
job is a no-op and the workflow still concludes success.

## Architecture

Two components work together:

1. **Composite action** (`action.yml`): Resolves GitHub event context in the caller's workflow. Determines whether to
   run, extracts the PR number, and resolves the post-comment flag.
2. **Reusable workflow** (`.github/workflows/pi-pr-review.yml`): Performs the actual review. Runs a matrix of 3 models,
   then a judge job that synthesizes results, then a posting job that writes the result to the PR. See
   [Security model](#security-model).

This split is necessary because matrix strategy and multi-job workflows require a reusable workflow, while event
analysis (`github.event.*`) is only available in the caller's context.

## Usage

Create `.github/workflows/pi-pr-review.yml` in your repository:

```yaml
name: Pi PR review

on:
  pull_request:
    types: [ labeled ]
  issue_comment:
    types: [ created ]
  workflow_dispatch:
    inputs:
      pr_number:
        description: Pull request number to review
        required: true
        type: number
      post_comment:
        description: Post or update PR comment with results
        required: false
        default: false
        type: boolean

# Least privilege: the token only needs to read by default. Only the `review`
# job below grants write, and it is a ceiling; the reusable workflow gives write
# to its posting job alone.
permissions:
  contents: read

jobs:
  resolve:
    runs-on: [pi]
    outputs:
      should-run: ${{ steps.resolve.outputs.should-run }}
      pr-number: ${{ steps.resolve.outputs.pr-number }}
      post-comment: ${{ steps.resolve.outputs.post-comment }}
    steps:
      - id: resolve
        uses: hivemq/hivemq-pi-review-action@v1

  review:
    needs: resolve
    if: needs.resolve.outputs.should-run == 'true'
    permissions:
      contents: read
      issues: write
      pull-requests: write
    # Pin to a reviewed commit SHA (with a `# v1` comment) and pass the same SHA
    # as `action-ref`, so the prompts and scripts the jobs run follow the pin.
    uses: hivemq/hivemq-pi-review-action/.github/workflows/pi-pr-review.yml@v1
    with:
      pr-number: ${{ fromJson(needs.resolve.outputs.pr-number) }}
      post-comment: ${{ fromJson(needs.resolve.outputs.post-comment) }}
    secrets:
      PI_OPENROUTER_API_KEY: ${{ secrets.PI_OPENROUTER_API_KEY }}
      PI_HONEYCOMB_API_KEY: ${{ secrets.PI_HONEYCOMB_API_KEY }}
```

## Security model

The review runs a model over PR content, with API keys in the environment.
Content that a model reads can carry instructions, so the workflow gives each
job only what it needs:

| Job         | Reads the PR | Model API keys | Write token |
|-------------|--------------|----------------|-------------|
| `setup`     | metadata only | no            | no          |
| `pi_review` | yes          | yes            | no          |
| `pi_judge`  | yes          | yes            | no          |
| `pi_post`   | no (JSON review only) | no    | yes         |
| `pi_gate`   | no (JSON review only) | no    | all the caller grants |
| `pi_telemetry` | no (session files only) | OpenRouter, cost lookup only | no       |

- **Fork PRs are refused.** `setup` fails when the PR head is not in the base
  repository, whatever the trigger. A fork PR is content from someone without
  write access.
- **Public callers keep almost nothing.** When the calling repository is
  public, the workflow uploads only what later jobs read: `pi-output.md`,
  `pi-judge-review.json` and `thread-resolution.json`, each kept for one day.
  It uploads no Pi sessions, review plan, judge input or judge output, so
  `pi_telemetry` exports no trace for a public caller. Private callers keep
  every artifact for the repository's default retention.
- **The model jobs cannot write to the PR.** A model that follows an injected
  instruction has no token to misuse. `pi_post` runs no model. It validates the
  judge's JSON review again, then renders the comment from that JSON.
- **Same-repository authors are trusted at write level.** Anyone who can push a
  branch here can already edit a workflow and read the secrets it receives. The
  trigger is the boundary: labeling needs triage access and `/review` needs one
  of `allowed-comment-associations`. Do not widen either.
- **API keys are still visible to the model jobs.** Use keys with a spend limit,
  and prefer ephemeral runners. A persistent self-hosted runner keeps state
  between jobs.
- **Injected text can still shape the review's wording.** With `fail-on` set, it
  can also shape the `Pi gate` result. It cannot reach the token or the keys
  through `pi_post` or `pi_gate`.

## Composite Action Inputs

| Input                        | Required | Default                     | Description                                                                                  |
|------------------------------|----------|-----------------------------|----------------------------------------------------------------------------------------------|
| `allowed-comment-associations` | no       | `OWNER,MEMBER,COLLABORATOR` | Comma-separated author associations allowed to trigger `/review`. Empty = allow anyone. |

## Composite Action Outputs

| Output         | Description                                          |
|----------------|------------------------------------------------------|
| `should-run`   | Whether the review should run (`true`/`false`)       |
| `pr-number`    | The PR number to review                              |
| `post-comment` | Whether to post/update a PR comment (`true`/`false`) |

## Reusable Workflow Inputs

| Input           | Type      | Required | Default  | Description                                            |
|-----------------|-----------|----------|----------|--------------------------------------------------------|
| `pr-number`     | `number`  | yes      | n/a      | PR number to review                                    |
| `post-comment`  | `boolean` | no       | `true`   | Post/update PR comment with judge results              |
| `comment-style` | `string`  | no       | `global` | `global` for a single PR comment, `inline` for line-level review comments |
| `runner-label`  | `string`  | no       | `pi`     | Runner label for review/judge jobs                     |
| `action-ref`    | `string`  | no       | `v1`     | Git ref of this action to check out for prompt files   |
| `fail-on`       | `string`  | no       | `none`   | Lowest severity that fails the `Pi gate` check: `critical`, `high`, `medium` or `low`. `none` publishes no check |
| `honeycomb-url` | `string`  | no       | `https://api.eu1.honeycomb.io/v1/traces` | Honeycomb OTLP traces endpoint. A US1 team sets `https://api.honeycomb.io/v1/traces` |
| `models`        | `string`  | no       | `''`     | Model config JSON. Overrides the `PI_REVIEW_MODELS` variable when set. See [Model Configuration](#model-configuration) |

## Pi gate

Set `fail-on` to publish a check run named `Pi gate` on the PR's head commit. A ruleset can require that check. It fails
when the review has a finding at that severity or above, or when the judge produced no review. A run that does not
review the PR publishes nothing, so the last result stands. Each new commit needs its own review.

The calling job must also grant `checks: write`:

```yaml
  review:
    permissions:
      contents: read
      issues: write
      pull-requests: write
      checks: write
    uses: hivemq/hivemq-pi-review-action/.github/workflows/pi-pr-review.yml@v1
    with:
      pr-number: ...
      fail-on: high
```

The job that publishes the check holds every permission the caller grants. A fixed `checks: write` request in the
workflow would break callers that do not use the gate. Grant only the permissions shown here.

## Comment Styles

The `comment-style` input controls how the judge's findings are posted to the PR.

### `global` (default)

Posts a single top-level PR comment containing the full judge review. The comment is upserted on re-runs (identified by
the `<!-- pi-judge -->` marker). This is the original behavior.

### `inline`

Posts findings as line-level review comments via the GitHub Pull Request Reviews API:

- **On-diff findings** are posted as inline comments on the relevant lines in the Files Changed tab
- **Off-diff findings** (referencing lines outside the PR diff) are posted as file-level comments
- **Questions** from the judge are included in the review body
- A severity summary line (e.g. `1 critical · 2 high · 3 medium`) is shown in the review body
- On re-runs, the action resolves its own review threads whose finding (same path, overlapping lines) the new
  review no longer reports, without posting a reply, and leaves the rest open. It does not post a finding on lines
  that already hold one of its open threads, whatever the wording; a whole-file finding matches only whole-file
  threads. It never touches threads it did not write in
- On re-runs, previous bot review bodies are replaced with a superseded notice; their inline comments stay

To opt in, pass `comment-style: inline` in the caller workflow:

```yaml
  review:
    uses: hivemq/hivemq-pi-review-action/.github/workflows/pi-pr-review.yml@v1
    with:
      pr-number: ...
      post-comment: true
      comment-style: inline
```

## Required Secrets

| Secret                  | Description                                                    |
|-------------------------|----------------------------------------------------------------|
| `PI_OPENROUTER_API_KEY` | OpenRouter API key. Every model, the judge included, runs through OpenRouter. |
| `PI_HONEYCOMB_API_KEY`  | Honeycomb ingest key for the prod environment. When set, an always-running telemetry job exports one OpenTelemetry GenAI trace per run attempt (spans per reviewer/judge job and per model call, with token usage and billed cost). Leave it unset and the job no-ops: the run still concludes success. |

`PI_OPENAI_API_KEY`, `PI_ANTHROPIC_API_KEY`, `PI_DEEPSEEK_API_KEY` and `PI_ZAI_API_KEY` are
deprecated. The workflow still accepts them so existing callers keep working, but no job reads them.
Drop them from your `secrets:` block.

## Model Configuration

The review and judge models come from the `models` workflow input or the `PI_REVIEW_MODELS` repository or organization
variable. One of them is required: the action has no built-in models and fails if both are unset or empty. HiveMQ repos
declare the variable in `hivemq/github` (`models/@hivemq/github/actions/variables/`). An example:

```json
{
  "review": [
    { "model": "openrouter/openai/gpt-6-sol", "thinking": "medium", "label": "gpt-6-sol",
      "routing": { "order": ["openai", "azure"], "allow_fallbacks": false } },
    { "model": "openrouter/anthropic/claude-opus-5.5", "thinking": "medium", "label": "claude-opus-5.5",
      "routing": { "order": ["anthropic", "amazon-bedrock"], "allow_fallbacks": false } },
    { "model": "openrouter/z-ai/glm-5.3-flash", "thinking": "max", "label": "glm-5.3-flash",
      "routing": { "order": ["baseten", "z-ai"], "allow_fallbacks": false }, "max-tokens": 131072 }
  ],
  "judge": { "model": "openrouter/openai/gpt-6-sol", "thinking": "medium",
    "routing": { "order": ["openai", "azure"], "allow_fallbacks": false } }
}
```

A non-empty `models` input overrides the variable for that call. It takes the same JSON and the same checks. Use it to
run a different model set from one caller, such as a scheduled comparison run:

```yaml
    uses: hivemq/hivemq-pi-review-action/.github/workflows/pi-pr-review.yml@v1
    with:
      pr-number: ${{ fromJson(needs.resolve.outputs.pr-number) }}
      models: ${{ vars.PI_REVIEW_MODELS_CANARY }}
```

Each review entry requires `model` and `label`. The `thinking` field is optional. The `judge` object requires `model`;
`thinking` and `label` are optional, with `label` defaulting to the model's last path segment and naming the judge job.

Review and judge entries also accept four optional `openrouter/*`-only fields. `compat` is merged into the model's
pi compat block, for working around provider quirks. `routing` is sent as-is in the
[OpenRouter `provider` field](https://openrouter.ai/docs/guides/routing/provider-selection) to pin which upstream
providers serve the model, and `max-tokens` caps the completion budget for endpoints that accept less than pi's
catalog advertises:

```json
{ "model": "openrouter/z-ai/glm-5.3", "thinking": "max", "label": "glm-5.3",
  "routing": { "order": ["z-ai", "novita"], "allow_fallbacks": false }, "max-tokens": 384000 }
```

`define` describes a model pi's catalog does not carry yet, such as one released after the installed pi version. The
other three fields patch an existing catalog entry, and pi drops such a patch for an unknown model without warning,
resolving it against the provider default's metadata instead — wrong context window, and no routing. `define` instead
supplies the catalog fields itself (`reasoning`, `thinkingLevelMap`, `contextWindow`, `cost`, ...); `api` and `baseUrl`
are inherited from OpenRouter's other models. `routing`, `max-tokens` and `compat` still apply on top. In this example,
pi 0.99.2's catalog carries `deepseek-v4.1-flash` but not its dated snapshot `deepseek-v4.1-flash-1017`:

```json
{ "model": "openrouter/deepseek/deepseek-v4.1-flash-1017", "thinking": "xhigh", "label": "deepseek-v4.1-flash-1017",
  "routing": { "order": ["deepseek", "novita"], "allow_fallbacks": false }, "max-tokens": 384000,
  "define": { "reasoning": true, "contextWindow": 1048576,
    "thinkingLevelMap": { "off": "none", "high": "high", "xhigh": "xhigh" } } }
```

## Event Handling

The composite action handles three event types:

| Event               | Condition                              | post-comment                  |
|---------------------|----------------------------------------|-------------------------------|
| `workflow_dispatch` | Always runs                            | From input (default: `false`) |
| `issue_comment`     | PR comment starting with `/review` by allowed author association | `true`                        |
| `pull_request`      | Non-draft PR with `review` label added, or any PR (incl. drafts) with `manual-review` label added | `true`                        |

## License

Apache License 2.0 - see [LICENSE](LICENSE) for details.
