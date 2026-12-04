# Catalog refresh — the procedure

The catalog is only worth anything while it is current. This is the whole loop,
for a person or for the weekly cloud routine ("Marinate catalog refresh"). Every
number in `data/catalog/*.json` must come from a live provider page you read
during the refresh, cited in that entry's `sources`, and stamped `verifiedAt`.
Never patch from memory, a changelog summary, or another catalog.

## 1. Find out what moved

```bash
node scripts/watch-sources.mjs        # which cited pages changed since the baseline
node scripts/check-models-api.mjs     # which served IDs the catalog does not know (needs provider keys)
```

Both exit 1 on drift by design. If both are clean, stop: no release.

## 2. Read the pages, then edit the data

For each provider with drift, read the live pages the catalog cites (Anthropic:
models overview, pricing, model deprecations, effort, prompt caching, release
notes, migration guide; Claude Code model-config for the `opus`/`sonnet`/`fable`
aliases; Amazon: the Bedrock model card, which carries the model IDs, inference
profiles and the pricing table) and apply only what the page says:

- **New model** → a new entry: `id`, `aliases` (the id itself, plus any documented
  alias), `family`, `generation`, `released`, `status: active`, `pricing`
  (base input/output per MTok — not batch, not cache), `capabilities`
  (`samplingParams`, `budgetTokens`, `adaptiveThinking`, `prefill`, `effort`
  levels, `cacheMinTokens`), `sources`, `verifiedAt`. Place it after the model
  it supersedes.
- **Superseded model** → `successor` on the old entry.
- **Deprecated / retired** → `status`, `retiresAt`, `successor` from the
  deprecations page. Retired means the publisher returns an error.
- **Price change** → `pricing`, and re-read the footnotes (introductory prices
  that became permanent, cache-read multipliers).
- **Price re-read** → whenever you read a model's price off the live pricing page,
  set `pricing.verifiedAt` to that day and `pricing.source` to the page you read it
  on (the final URL after any redirect). Do this even when the number did not
  change. Leave the entry's own `verifiedAt` alone unless you also re-checked its
  lifecycle (status, retirement date, successor); the two dates mean different
  things. `marinate prices` flags any price whose `pricing.verifiedAt` (or, when
  absent, the entry's `verifiedAt`) is more than 60 days old.
- **Dated temporary price** (an introductory rate with a stated end date) →
  keep `inPerMTok`/`outPerMTok` as the durable rate that applies after it ends,
  and add `pricing.timeBound: { inPerMTok, outPerMTok, through }`, where `through`
  is the last day the temporary rate applies, as the page states it. Successor
  price context keeps using the durable rate; `marinate prices` shows the rate in
  effect on the day it runs and warns before it ends. When the temporary rate
  ends, or the page says it is now the standard price, remove `timeBound`.
- **Per-profile or per-platform prices** (for example Amazon Bedrock's US vs
  Global inference profiles) → put the rate the catalog uses in `pricing` and
  state the others in `platformNotes.<platform>.note`; `marinate prices` prints
  that note next to the rate.
- **Floating alias moved** → `currently` in `floating-aliases.json`.
- Bump `data/version.json` to `YYYY.MM.DD.N` (N = 1 for the first release that day).
- Bump `packages/cli/package.json` `version` (patch): the bundled data ships
  with the CLI, and the version bump is what triggers publish-on-merge.

Things the schema cannot yet express (note them in the PR instead of inventing
fields): forced `tool_choice` support, whether thinking can be disabled,
context window and max output.

## 3. Prove it

```bash
pnpm test                                   # 150+ tests incl. the data invariants
pnpm build && node packages/cli/dist/index.js check tests/fixtures
node scripts/watch-sources.mjs --update     # accept the new baseline, only after the review
```

## 4. Open the PR

Branch `data/YYYY-MM-DD`, title `Data release YYYY.MM.DD.N: <what changed>`.
The body lists every changed value with the source URL and the sentence on the
page that supports it, plus the unknown IDs from the models-API check that were
NOT added and why. A reviewer must be able to check each number in under a
minute without leaving the PR.

## 5. After the merge

`.github/workflows/release.yml` publishes `marinate-audit` (and the engine, if
its version changed) to npm with provenance. It skips versions already on npm.
It needs, once, either npm trusted publishing linked to this repo and workflow,
or an `NPM_TOKEN` automation-token secret.
