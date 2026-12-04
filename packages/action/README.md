# Marinate GitHub Action

Fail CI when a retired or breaking AI model configuration is about to ship.

```yaml
# .github/workflows/marinate.yml
name: Marinate
on: [pull_request]

permissions:
  contents: read

jobs:
  models:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: marinate-dev/marinate/packages/action@main
        with:
          fail-on: breaks        # breaks | upgrade | behavior | stale | none
          version: '0.1.0'       # pin in security-sensitive CI (recommended)
```

## Inputs

| Input | Default | Description |
|---|---|---|
| `path` | `.` | Directory to scan |
| `fail-on` | `breaks` | Fail the job at this severity or above |
| `version` | `latest` | `marinate-audit` version — **pin it** in sensitive CI |
| `comment` | `false` | Reserved for PR comments (needs `pull-requests: write`) |
| `prices-check` | `false` | Also run `marinate prices --check` against the committed `marinate.prices.lock.json` |

The action writes a findings table to the job summary and exits non-zero only when
findings meet the `fail-on` threshold. Marinate runs entirely locally — no code,
paths, or results leave the runner.

With `prices-check: 'true'` the action also compares each workflow's models and
published list rates with the lock file, adds what changed to the job summary, and
fails the job if anything moved (or if there is no lock yet). Accept a change by
running `marinate prices --update` and committing the lock. This suits a weekly
scheduled workflow; see "Prices by workflow" in the main README. It needs
`marinate-audit` 0.2.0 or later, so set `version` to `0.2.0` or newer (or leave it on `latest`).
