# substack-kindle

## PRD
The official PRD is here: https://docs.google.com/document/d/1F4qPDcvFxCcXtYPgc2ClKo57AFJbjyIQfp5dCQ6EhGE/edit?tab=t.0#heading=h.bfjlevvhxo1q

Newsletter-to-Kindle service. Reads free Substacks from their canonical RSS feeds,
converts them to EPUB deterministically, and delivers them to a Kindle via Resend.

> **Status:** MVP scaffold. See the planning docs (PRD, system design, user stories)
> in the owner's vault and the Linear project **Newsletter-to-Kindle** (team `SAT`).

## Architecture (summary)

A single window-parameterized pipeline runs for both scheduled and on-demand
(backfill) jobs:

```
trigger → resolve [start,end] → collect posts from approved RSS feeds → dedup
        → parse to Markdown → build one EPUB (TOC) → send via Resend → notify → record
```

- **Compute:** Claude Managed Agents (short, per-run sessions).
- **Body conversion is deterministic (no LLM on newsletter text)** — keeps per-run
  cost roughly constant regardless of newsletter size.
- **Multi-tenant from day one** — per-customer config, shared sending identity.

## Development

```bash
uv sync          # installs runtime + dev deps (PEP 735 dependency-groups; plain pip cannot resolve them)
pytest           # run tests (TDD: tests first)
ruff check .     # lint
pre-commit install   # enable the secret-scan hook
```

### Merge gate

A change reaches `main` only after: **CI tests pass** + **CodeRabbit review complete**
+ **PR approved**. No direct pushes to `main`. Every story ships with its tests.

## Security

This is a **public repository**. Never commit secrets. See [SECURITY.md](SECURITY.md).
