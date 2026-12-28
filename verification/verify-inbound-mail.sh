#!/usr/bin/env bash
# Mail sent to a user's proxy address is stored for that user only.
set -euo pipefail
cd web
npx --no-install vitest run convex/resendWebhook.test.ts
