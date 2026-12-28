#!/usr/bin/env bash
# AC-14: one digest EPUB with a dated title page and a contents list grouped by publication.
set -euo pipefail
python3 -m pytest tests/acceptance/test_digest_epub.py tests/test_job_epub.py
