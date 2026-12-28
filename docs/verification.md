# Story verification

Each covered User Story has a script, `verification/verify-<ticket-or-slug>.sh`, that runs the
story's tests. This follows the shared
[verification contract](https://github.com/timfong888/orchestrator/blob/main/docs/verification-contract.md);
`scripts/run-verifications.sh` is a copy of the orchestrator's runner.

```sh
uv sync && npm ci --prefix web
uv run bash scripts/run-verifications.sh .
```

The runner runs every script, and fails if any fails or if there are none. CI runs it in the
`verification` job. A script needs no account secrets and makes no live calls.

A feature with no script here is not covered by this job. When you add a User Story, add its
script and a row below.

## Story scripts

| Script | Story |
| --- | --- |
| `verify-ac14-digest-epub.sh` | AC-14: digest EPUB structure |
| `verify-feed-digest.sh` | RSS posts reach the Kindle as one EPUB (network faked) |
| `verify-inbound-mail.sh` | Mail to a proxy address is stored for that user only |
| `verify-readable-newsletter.sh` | Newsletters render readably on the Kindle |
| `verify-signup-address.sh` | Signing up gives a stable proxy address |

## Command inventory

The `test` and `web` CI jobs still run the whole suites. Story scripts run only their own files.

| Command | Checks | Story scripts |
| --- | --- | --- |
| `pytest` | `tests/`, including `tests/acceptance/` | `verify-ac14-digest-epub.sh`, `verify-feed-digest.sh`, `verify-readable-newsletter.sh` |
| `npx vitest run` (in `web/`) | Convex tests | `verify-inbound-mail.sh`, `verify-signup-address.sh` |
| `ruff check .` | Python lint | none: not tied to one story (`test` job) |
| `npm run codegen:offline` (in `web/`) | Committed Convex code is current | none: not tied to one story (`web` job) |
| `npm run typecheck` (in `web/`) | Types | none: not tied to one story (`web` job) |
| `pytest tests/test_e2e_live_account.py` | Real feeds and a real Kindle send | none: needs account secrets and sends mail (manual `live-e2e` workflow) |
