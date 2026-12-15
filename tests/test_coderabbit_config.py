"""Regression test: review_status must be disabled (false) in .coderabbit.yaml.

Fails on main (review_status: true); passes after the fix in
feature/disable-coderabbit-review-status.
"""
from pathlib import Path


def _load_config() -> str:
    return (Path(__file__).parent.parent / ".coderabbit.yaml").read_text()


def test_review_status_disabled():
    config = _load_config()
    assert "review_status: false" in config, (
        "review_status must be false — the 'Review skipped' noise was disabled "
        "in feature/disable-coderabbit-review-status (PR #62)"
    )


def test_path_instructions_present():
    config = _load_config()
    assert "path_instructions" in config, (
        "path_instructions block must be present (merged from main)"
    )
