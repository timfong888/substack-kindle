"""Acceptance tests for issue 104: the shared story verification contract.

https://github.com/timfong888/substack-kindle/issues/104
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
RUNNER = "bash scripts/run-verifications.sh ."
COMMANDS = (
    "ruff check .",
    "pytest",
    "npm run codegen:offline",
    "npm run typecheck",
    "npx vitest run",
    "pytest tests/test_e2e_live_account.py",
)


def _stories() -> list[str]:
    return sorted(p.name for p in (ROOT / "verification").glob("verify-*.sh"))


def _job(name: str) -> str:
    ci = (ROOT / ".github/workflows/ci.yml").read_text()
    blocks = re.split(r"\n(?= {2}[\w-]+:\n)", ci)
    return next((b for b in blocks if b.startswith(f"  {name}:\n")), "")


def _run_suite(tmp_path: Path, fail_on: str = "") -> subprocess.CompletedProcess[str]:
    """Run the real runner and story scripts, with the test tools replaced by a stub."""
    repo = tmp_path / (fail_on or "passing").replace("/", "-")
    shutil.copytree(ROOT / "verification", repo / "verification")
    (repo / "scripts").mkdir()
    shutil.copy(ROOT / "scripts/run-verifications.sh", repo / "scripts")
    (repo / "web").mkdir()
    for tool in ("python3", "npx"):
        stub = repo / tool
        stub.write_text(
            '#!/bin/sh\n[ -z "$FAIL_ON" ] && exit 0\n'
            'case "$*" in *"$FAIL_ON"*) exit 1 ;; esac\n'
        )
        stub.chmod(0o755)
    env = {"PATH": f"{repo}{os.pathsep}{os.environ['PATH']}", "FAIL_ON": fail_on}
    return subprocess.run(
        RUNNER.split(), cwd=repo, env=env, capture_output=True, text=True, check=False
    )


def test_104_c1_commands_are_inventoried_and_mapped_to_story_scripts():
    doc = (ROOT / "docs/verification.md").read_text()
    for command in COMMANDS:
        assert f"`{command}`" in doc
    for name in _stories():
        assert name in doc
        body = (ROOT / "verification" / name).read_text()
        files = re.findall(r"(?:tests|convex)/\S+\.(?:py|ts)", body)
        assert files, name
        for file in files:
            base = ROOT / "web" if file.startswith("convex/") else ROOT
            assert (base / file).is_file(), f"{name}: {file}"


def test_104_c2_shared_runner_runs_every_story_script_without_secrets(tmp_path):
    result = _run_suite(tmp_path)
    assert result.returncode == 0, result.stderr
    assert _stories()
    for name in _stories():
        assert f"passed {name}" in result.stdout


def test_104_c3_ci_runs_the_runner_and_keeps_existing_checks():
    assert f"run: {RUNNER}" in _job("verification")
    assert "secrets." not in _job("verification")
    for command in ("run: ruff check .", "run: pytest"):
        assert command in _job("test")
    for command in ("npm run codegen:offline", "run: npm run typecheck", "run: npx vitest run"):
        assert command in _job("web")


def test_104_c4_a_failing_story_fails_the_step_and_a_passing_suite_does_not(tmp_path):
    failed = _run_suite(tmp_path, fail_on="test_rss_fetch.py")
    assert failed.returncode == 1
    assert "failed verify-feed-digest.sh" in failed.stderr
    for name in _stories():
        if name != "verify-feed-digest.sh":
            assert f"passed {name}" in failed.stdout
    assert not re.search(r"continue-on-error|\|\| true", _job("verification") or "|| true")
    assert _run_suite(tmp_path).returncode == 0
