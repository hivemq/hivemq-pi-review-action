# hivemq-pi-review-action

AI-powered pull request reviews using multiple models in parallel, with a judge step that synthesizes results.

## Features

- **Multi-model review**: Runs 3 AI models in parallel (GPT-5.6 Sol, Claude Opus 5, GLM 5.3 Flash)
- **Judge synthesis**: A judge model verifies issues against actual code, deduplicates, and produces a final consensus
  review
- **PR comment upsert**: Posts/updates a single judge comment on the PR (with `<!-- pi-judge -->` marker)
- **Inline review comments**: Optionally posts findings as line-level PR review comments instead of a single global
  comment, with off-diff findings attached as file-level comments
- **Pi gate**: Optionally publishes a required `Pi gate` check run from the judge result, so rulesets can block merges
  while any `critical` or `high` finding is open — no label or comment required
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
    # checks: write is required of EVERY caller, gate on or off: GitHub caps a
    # called workflow by its caller's grant, and the reusable workflow declares
    # checks: write on its pi_gate job even when the gate input stays off.
    permissions:
      contents: read
      issues: write
      pull-requests: write
      checks: write
    # Pin to a reviewed commit SHA (with a `# v1` comment) and pass the same SHA
    # as `action-ref`, so the prompts and scripts the jobs run follow the pin.
    uses: hivemq/hivemq-pi-review-action/.github/workflows/pi-pr-review.yml@v1
    with:
      pr-number: ${{ fromJson(needs.resolve.outputs.pr-number) }}
      post-comment: ${{ fromJson(needs.resolve.outputs.post-comment) }}
    secrets:
      PI_OPENROUTER_API_KEY: ${{ secrets.PI_OPENROUTER_API_KEY }}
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
| `pi_gate`   | metadata only | no            | yes (`checks`) |

- **Fork PRs are refused.** `setup` fails when the PR head is not in the base
  repository, whatever the trigger. A fork PR is content from someone without
  write access.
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
- **Injected text can still shape the review's wording.** It cannot reach the
  token or the keys through `pi_post` or `pi_gate`. `pi_gate` escapes anything
  judge-derived before it reaches a workflow command or check-run output
  (`review-contract/gate.js`), and fails closed when the judge artifact is
  missing or malformed.

## Pi gate

Set `gate: true` on both the composite action and the reusable workflow to make
the review a merge requirement. A ruleset on `master`, `master-4.28` or
`master-4.55` can then require the `Pi gate` check: it fails while any `critical`
or `high` finding is open, passes once none remain, and fails closed when the
judge artifact is missing or malformed.

The gate itself defaults off: gate behavior (push triggers, gate reuse, check
publication) only exists when `gate: true`. One thing does change for every
caller, though: the job that calls this workflow must now grant `checks: write`,
because GitHub statically caps a called workflow's permissions by its caller's
grant and the reusable workflow declares `checks: write` on `pi_gate` even when
that job will never run. Existing callers must add that grant as part of the
upgrade, before or with this release.

Composite action classification with `gate: true`:

| Event                                          | `should-run` | `gate-reuse` |
|------------------------------------------------|--------------|--------------|
| `pull_request` `opened`/`reopened`/`synchronize` (non-draft) | `true` | `false` |
| `pull_request` `labeled` with another label     | `false`      | `true`       |
| `pull_request` `labeled` with `review`/`manual-review` | as before | `false`  |
| everything else                                 | as before    | `false`      |

The reuse path exists so that labeling a PR (say, for triage) does not invalidate
an already-green gate: the `pi_gate` job re-publishes the newest `Pi gate` result
for the current PR head SHA instead of re-evaluating. The lookup matches the
current head SHA only, so a push after the last green gate fails closed until a
fresh review runs — pushes (`synchronize`) always trigger a fresh review. Draft
PRs are skipped on the push path (they cannot merge, so a gate run would be
wasted spend); `manual-review` remains the opt-in trigger for a draft.

Caller wiring with the gate on:

```yaml
  review:
    needs: resolve
    if: needs.resolve.outputs.should-run == 'true' || needs.resolve.outputs.gate-reuse == 'true'
    permissions:
      contents: read
      issues: write
      pull-requests: write
      checks: write
    uses: hivemq/hivemq-pi-review-action/.github/workflows/pi-pr-review.yml@v1
    with:
      pr-number: ${{ fromJson(needs.resolve.outputs.pr-number) }}
      post-comment: ${{ fromJson(needs.resolve.outputs.post-comment) }}
      gate: true
      gate-reuse: ${{ fromJson(needs.resolve.outputs.gate-reuse) }}
```

The calling job must grant `checks: write` whether or not it passes `gate: true`:
a called workflow may not request more permissions than its caller grants, and
the reusable workflow declares `checks: write` on `pi_gate` unconditionally, so
GitHub rejects the call from a caller that lacks the grant.

## Composite Action Inputs

| Input                        | Required | Default                     | Description                                                                                  |
|------------------------------|----------|-----------------------------|----------------------------------------------------------------------------------------------|
| `allowed-comment-associations` | no       | `OWNER,MEMBER,COLLABORATOR` | Comma-separated author associations allowed to trigger `/review`. Empty = allow anyone. |
| `gate`                       | no       | `false`                     | Gate mode: pushes to open PRs trigger a review and unrelated labels request gate reuse.       |

## Composite Action Outputs

| Output         | Description                                          |
|----------------|------------------------------------------------------|
| `should-run`   | Whether the review should run (`true`/`false`)       |
| `pr-number`    | The PR number to review                              |
| `post-comment` | Whether to post/update a PR comment (`true`/`false`) |
| `gate-reuse`   | Whether the newest `Pi gate` result should be re-published instead of re-reviewing |

## Reusable Workflow Inputs

| Input           | Type      | Required | Default  | Description                                            |
|-----------------|-----------|----------|----------|--------------------------------------------------------|
| `pr-number`     | `number`  | yes      | n/a      | PR number to review                                    |
| `post-comment`  | `boolean` | no       | `true`   | Post/update PR comment with judge results              |
| `comment-style` | `string`  | no       | `global` | `global` for a single PR comment, `inline` for line-level review comments |
| `runner-label`  | `string`  | no       | `pi`     | Runner label for review/judge jobs                     |
| `action-ref`    | `string`  | no       | `v1`     | Git ref of this action to check out for prompt files   |
| `gate`          | `boolean` | no       | `false`  | Publish the required `Pi gate` check run from the judge result |
| `gate-reuse`    | `boolean` | no       | `false`  | Re-publish the newest `Pi gate` result for the PR head instead of re-reviewing |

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
- On re-runs, previous bot reviews are cleaned up (inline comments deleted, body replaced with a superseded notice)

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

`PI_OPENAI_API_KEY`, `PI_ANTHROPIC_API_KEY`, `PI_DEEPSEEK_API_KEY` and `PI_ZAI_API_KEY` are
deprecated. The workflow still accepts them so existing callers keep working, but no job reads them.
Drop them from your `secrets:` block.

## Model Configuration

The review and judge models are configured via the `PI_REVIEW_MODELS` repository or organization variable. If not set,
the following defaults are used:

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
are inherited from OpenRouter's other models. `routing`, `max-tokens` and `compat` still apply on top:

```json
{ "model": "openrouter/deepseek/deepseek-v4.1-flash", "thinking": "xhigh", "label": "deepseek-v4.1-flash",
  "routing": { "order": ["deepseek", "novita"], "allow_fallbacks": false }, "max-tokens": 384000,
  "define": { "reasoning": true, "contextWindow": 1048576,
    "thinkingLevelMap": { "off": "none", "high": "high", "xhigh": "xhigh" } } }
```

## Event Handling

Without the gate, the composite action handles three event types:

| Event               | Condition                              | post-comment                  |
|---------------------|----------------------------------------|-------------------------------|
| `workflow_dispatch` | Always runs                            | From input (default: `false`) |
| `issue_comment`     | PR comment starting with `/review` by allowed author association | `true`                        |
| `pull_request`      | Non-draft PR with `review` label added, or any PR (incl. drafts) with `manual-review` label added | `true`                        |

## License

Apache License 2.0 - see [LICENSE](LICENSE) for details.
