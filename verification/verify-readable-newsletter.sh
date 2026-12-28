#!/usr/bin/env bash
# GH #57: newsletters render readably, with no empty tables or Substack chrome.
set -euo pipefail
python3 -m pytest tests/test_acceptance_edge_cases.py
