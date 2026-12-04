# Marinate

**Finds retired, stale, and upgrade-breaking AI model configurations before they reach production.**

Model IDs and request parameters are spreading across application code, config files, and AI frameworks — and almost nobody re-checks a pin after writing it. Meanwhile releases ship every few weeks across Anthropic, OpenAI, Google, xAI, and Mistral. Repos silently end up stale (a documented successor exists, often better *and* cheaper at published rates), broken on upgrade (parameters that are now documented-rejected, tool versions that must change in pairs, retired model IDs), or silently degraded (cache minimums move and caching turns off with no error).

Provider migration tools stop at their own ecosystem. **Marinate is one neutral, local compatibility check across providers and repositories.**

```bash
npx marinate-audit check
```

> **Status: public alpha.** Lifecycle findings across five providers — retired, deprecated, superseded and floating-alias model pins, with the documented source and date behind every finding. `marinate prices` shows each workflow's model and published rate and alerts when they move. Parameter rules ("this will break when you upgrade") are the next increment and are deliberately not shipped yet.
>
> What it does **not** claim: which model is best for your task, what you're actually paying, or that a cross-provider swap is safe. Every finding cites a provider doc and the date it was checked.
>
> Providers: Anthropic, OpenAI, Google, xAI and Mistral are catalogued in full. From Amazon, only Ergo is catalogued; Amazon Nova and Titan IDs are recognised but not catalogued, so a pin to one is reported as an unknown model rather than passing silently. Meta Llama IDs are treated the same way.

## Privacy

Marinate analyzes source locally. It does not upload source code, prompts, file paths, credentials, model configurations, or scan results. Catalog and rule data ship bundled inside the package — the CLI makes no network requests of its own.

## How Marinate compares

Several open-source tools now check model IDs against retirement dates. Pick the one that fits. Each line below is taken from the project's own README or listing, read on 2026-10-15.

| Tool | What it offers that Marinate doesn't |
|---|---|
| [llm-sunset](https://github.com/Ashveil1/llm-sunset) | Checks against a daily-updated list of official notices; SARIF output for GitHub code scanning; `fix` rewrites IDs; also covers Groq and Cohere |
| [Sunset](https://github.com/AppliedBenchmark/sunset) | Quotes each provider's official dates from a remote registry; covers Bedrock, Azure deployments, Vertex AI, and OpenRouter / Vercel AI Gateway slugs; PR comments |
| [LLM Status](https://llmstatus.ai/) (`mm`) | Registry of 16 providers updated every 6 hours with signed snapshots; `mm fix`; a GitHub App that fails PRs and can open a fix PR; RSS and JSON feeds |
| [LLM Model Deprecation Check](https://github.com/marketplace/actions/llm-model-deprecation-check) | GitHub Action backed by a hosted data repository, with replacement suggestions |
| [Chowkidar](https://github.com/bhav09/chowkidar) | Also audits environment variables, GitHub Secrets and cloud secret stores; Slack and Discord alerts before a sunset |
| [tracking-llm-discontinued](https://github.com/Baseline-quebec/tracking-llm-discontinued) | Composite Action that opens a GitHub issue per deprecated model |
| [model-eol](https://github.com/thossullivan/model-eol) | Proposes a machine-readable deprecation feed format, with sourced feeds for six providers, a PR-diff gate and SBOM output |

Where Marinate differs:

- **Agent and tool configs.** It reads `.claude/settings.json` and `.claude/agents/*.md` frontmatter, and tracks floating aliases such as Claude Code's `opus`, `sonnet` and `haiku`: what each resolves to today and when it last moved.
- **No network at scan time.** The catalog ships inside the package, so a scan is offline and repeatable. The trade-off: findings are only as current as the version you installed, while several tools above fetch a fresher registry.
- **Price context.** When a documented successor exists, the finding says whether it costs more or less at published list rates.
- **Prices by workflow.** `marinate prices` groups model pins by the job they do and keeps a lock file, so CI can tell you when a rate, a model or a dated price change moves.
- **Data that checks itself.** CI fails on a retirement date that has passed, a successor with no entry, or a catalogued ID the scanner can't match.

Not yet: parameter rules, automatic fixes, SARIF, and providers beyond these five plus Amazon Ergo.

## Prices by workflow

A workflow is a named job in your app, such as "chat" or "news ranking". `marinate prices` shows, for each one, which model it runs and where, the publisher's list rate in effect today, a blended rate at a stated input:output mix, the model's lifecycle status, and any dated price change the publisher has already announced. If you name models to watch, it shows their rates next to yours. It also lists up to three newer models with a lower list rate. Every rate comes with the pricing page it was read from and the day it was checked, and a rate checked more than 60 days ago is flagged.

Name your workflows in `marinate.config.json`:

```json
{
  "workflows": {
    "chat": {
      "paths": ["api/chat/**"],
      "watch": ["claude-haiku-5-5", "gpt-6-luna"]
    },
    "news ranking": {
      "keys": ["RANK_MODEL"],
      "mix": { "in": 10, "out": 1 },
      "usage": { "inTok": 42000000, "outTok": 3000000, "days": 30, "asOf": "2026-12-01", "source": "provider dashboard" }
    },
    "agent": {
      "model": "claude-sonnet-5-5"
    }
  }
}
```

- `paths` are globs and `keys` are strings that must appear on the same line as the model ID. Give either or both; with both, both must match. A model reference joins the first workflow that matches, in the order you wrote them.
- `model` is for a workflow whose real model lives in an environment variable the scanner can't see. When it is set, Marinate uses it and does not scan for that workflow.
- `mix` is the input:output weighting for the blended rate. It defaults to 3:1 and is printed next to every blended number.
- `watch` takes catalog model IDs. An ID the catalog doesn't know is a configuration error.
- `usage` is token counts you measured yourself. You can also pass them with `--usage usage.json`, keyed by workflow name; the file wins over the config. Only with measured usage does Marinate print dollars, and those are dollars per 30 days at list rate, before caching, batch or discounts.

Without a `workflows` section, Marinate names workflows after the variable on the same line as the model ID, such as `CLAUDE_CHAT_MODEL` or `ranking_model`, and marks them as auto-detected. Model IDs on lines without such a name, and mentions in documentation, are counted but not grouped.

The three commands:

```bash
npx marinate-audit prices              # show every workflow
npx marinate-audit prices --update     # record today's models and rates in marinate.prices.lock.json
npx marinate-audit prices --check      # compare with the lock; exit 1 if anything moved, 2 if there is no lock
```

`--check` reports a rate that differs from the lock, a dated rate change coming within 45 days (`--horizon` changes this), a workflow whose models changed, a workflow that appeared or disappeared, and a cheaper model released since the lock date. A coming rate change fails the check once: `--update` records it, and after that every run lists it under "Coming up" without failing, until the day it happens. Run `marinate --explain PW-RATE-CHANGED` (or any other rule id it prints) for what each one means.

The lock sits beside the config. With `--config ../ops/app.marinate.config.json` it is `../ops/app.marinate.prices.lock.json`, so the config and lock can live outside the repository you scan.

To check weekly in GitHub Actions, commit the lock and add:

```yaml
# .github/workflows/model-prices.yml
name: Model prices
on:
  schedule:
    - cron: '0 9 * * 1'   # Mondays 09:00 UTC
  workflow_dispatch:

permissions:
  contents: read

jobs:
  prices:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: marinate-dev/marinate/packages/action@main
        with:
          fail-on: none
          prices-check: 'true'
          version: '0.2.0'
```

The job fails when something moved and writes the changes to the job summary. To accept them, run `marinate prices --update` and commit the new lock.

What it does not do: it doesn't compare quality or capability, so a cheaper model is never a recommendation to switch. It doesn't know your discounts, caching or batch pricing, and it doesn't read your bill or call any provider. Rates are as current as the installed package's catalog; a newer catalog arrives with a new version.

## Development

Requires Node ≥22 and pnpm.

```bash
pnpm install
pnpm build      # tsc project references, engine then cli
pnpm test       # vitest
pnpm typecheck

node packages/cli/dist/index.js check .
```

### Layout

| Path | Purpose |
|---|---|
| `packages/engine` | **Pure** analysis core — no filesystem, no network, no `process`. Enforced by a test. |
| `packages/cli` | `marinate` binary — walking, git index, rendering. Only package allowed Node APIs. |
| `data/` | Catalog + rules, bundled into the CLI at build time |
| `tests/fixtures/` | Regression corpus; also generates the canonical demo output |
| `.claude/agents/` | Model/effort routing for the build itself (PLAN.md §6.1) |

Engine purity is load-bearing: it keeps analysis deterministic and testable, and lets the same code later run in a browser playground or an MCP server with no refactor.

## License

MIT
