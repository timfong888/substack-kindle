#!/usr/bin/env bash
# SAT-330: posts from approved RSS feeds reach the Kindle as one EPUB (network faked).
set -euo pipefail
python3 -m pytest tests/test_rss_fetch.py tests/test_cli.py
