#!/usr/bin/env bash
# A user who signs up gets one stable proxy address.
set -euo pipefail
cd web
npx --no-install vitest run convex/clerkWebhook.test.ts
