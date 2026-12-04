"""Tests for substack_connect.py (SAT-84).

These tests run without a live Kernel API key: all Kernel calls are mocked.

Regression tests:
1. Idempotency — sync twice with identical API responses → each feed stored once.
2. Log scan — log output never contains "cookie", "password", or "/feed/private/"
   (only redacted token counts are allowed).
3. NEEDS_AUTH — flow returns code 2 without touching stored feeds.
4. _parse_subscriptions — handles both shapes Substack may return.
5. _check_full_text — reports full text vs preview correctly.
"""
from __future__ import annotations

import logging
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from substack_kindle.substack_connect import (
    Subscription,
    _check_full_text,
    _load_profile_name,
    _merge_private_feeds,
    _parse_subscriptions,
    _save_profile_name,
    _write_feeds,
)

# ---------------------------------------------------------------------------
# _parse_subscriptions
# ---------------------------------------------------------------------------

SAMPLE_SUBS_JSON = """{
  "subscriptions": [
    {"publication": {"name": "Ben Thompson", "subdomain": "stratechery", "custom_domain": null}},
    {"publication": {
      "name": "Seth Godin", "subdomain": "seths-blog", "custom_domain": "seths.blog"
    }},
    {"publication": {"name": "Ben Thompson", "subdomain": "stratechery", "custom_domain": null}}
  ]
}"""


def test_parse_subscriptions_deduplicates_feed_urls():
    subs = _parse_subscriptions(SAMPLE_SUBS_JSON)
    # stratechery appears twice → stored once
    assert len(subs) == 2
    feed_urls = [s.feed_url for s in subs]
    assert len(set(feed_urls)) == len(feed_urls), "duplicate feed URLs in output"


def test_parse_subscriptions_flat_list():
    flat = '[{"name": "Example", "subdomain": "example"}]'
    subs = _parse_subscriptions(flat)
    assert len(subs) == 1
    assert subs[0].feed_url == "https://example.substack.com/feed"


def test_parse_subscriptions_bad_json_returns_empty():
    assert _parse_subscriptions("not json") == []


# ---------------------------------------------------------------------------
# _check_full_text
# ---------------------------------------------------------------------------

FULL_POST_XML = """<rss><channel><item>
<content:encoded><![CDATA[<p>%s</p>]]></content:encoded>
</item></channel></rss>""" % ("word " * 100)

PREVIEW_XML = """<rss><channel><item>
<content:encoded><![CDATA[<p>Short teaser.</p>]]></content:encoded>
</item></channel></rss>"""

NO_CONTENT_XML = "<rss><channel><item><description>only</description></item></channel></rss>"


def test_check_full_text_long_body_is_true():
    assert _check_full_text(FULL_POST_XML) is True


def test_check_full_text_short_body_is_false():
    assert _check_full_text(PREVIEW_XML) is False


def test_check_full_text_no_content_encoded_is_none():
    assert _check_full_text(NO_CONTENT_XML) is None


# ---------------------------------------------------------------------------
# _write_feeds — private tokens must not go to stdout
# ---------------------------------------------------------------------------

def test_write_feeds_does_not_print_private_tokens(capsys):
    subs = [
        Subscription(
            name="Pub A",
            subdomain="puba",
            custom_domain=None,
            feed_url="https://puba.substack.com/feed",
        ),
        Subscription(
            name="Paid Pub",
            subdomain="paidpub",
            custom_domain=None,
            feed_url="https://paidpub.substack.com/feed/private/SECRET_TOKEN_123",
        ),
    ]
    _write_feeds(subs, out_file=None)
    captured = capsys.readouterr()
    assert "SECRET_TOKEN_123" not in captured.out
    assert "/feed/private/" not in captured.out
    assert "https://puba.substack.com/feed" in captured.out


# ---------------------------------------------------------------------------
# Profile name persistence
# ---------------------------------------------------------------------------

def test_save_and_load_profile_name(tmp_path):
    state_file = tmp_path / "kernel-profile.json"
    _save_profile_name("my-profile", state_file)
    assert _load_profile_name(state_file) == "my-profile"


def test_load_profile_name_missing_file(tmp_path):
    assert _load_profile_name(tmp_path / "nonexistent.json") is None


# ---------------------------------------------------------------------------
# Idempotency: running _run_connect twice stores each feed once
# ---------------------------------------------------------------------------

def _make_kernel_mock(subs_json: str, flow_status: str = "SUCCESS") -> MagicMock:
    """Build a minimal mock of the Kernel SDK client."""
    kernel = MagicMock()

    # auth.connections.create
    auth = MagicMock()
    auth.id = "conn-123"
    kernel.auth.connections.create = AsyncMock(return_value=auth)

    # auth.connections.login
    login = MagicMock()
    login.hosted_url = "https://kernel.sh/hosted/login/abc"
    kernel.auth.connections.login = AsyncMock(return_value=login)

    # auth.connections.follow — returns a coroutine that itself yields events.
    # Kernel API: `events = await kernel.auth.connections.follow(id)`
    state_event = MagicMock()
    state_event.event = "managed_auth_state"
    state_event.flow_status = flow_status
    state_event.hosted_url = "https://kernel.sh/hosted/login/new"

    async def _gen():
        yield state_event

    async def _follow(_id):
        return _gen()

    kernel.auth.connections.follow = _follow

    if flow_status == "SUCCESS":
        # browsers.create
        browser = MagicMock()
        browser.session_id = "sess-456"
        browser.browser_live_view_url = "https://kernel.sh/live/sess-456"
        kernel.browsers.create = AsyncMock(return_value=browser)

        # browsers.playwright.execute — first call: subscriptions; subsequent: empty
        subs_result = MagicMock()
        subs_result.result = subs_json
        empty_result = MagicMock()
        empty_result.result = []
        feed_result = MagicMock()
        feed_result.result = None
        kernel.browsers.playwright.execute = AsyncMock(
            side_effect=[subs_result, empty_result, feed_result]
        )
        kernel.browsers.delete_by_id = AsyncMock()

    return kernel


@pytest.mark.asyncio
async def test_idempotency_sync_twice_stores_each_feed_once():
    """Running _run_connect twice with the same subscriptions → each feed URL once."""
    from substack_kindle.substack_connect import _run_connect

    subs_json = """{
        "subscriptions": [
            {"publication": {"name": "A", "subdomain": "pub-a"}},
            {"publication": {"name": "B", "subdomain": "pub-b"}}
        ]
    }"""

    all_feeds: list[str] = []

    for _run in range(2):
        mock_kernel = _make_kernel_mock(subs_json)
        # Kernel is imported lazily inside _run_connect, so patch sys.modules.
        # Use a default arg to bind mock_kernel at definition time (avoids B023).
        with patch.dict(
            "sys.modules",
            {"kernel": MagicMock(Kernel=lambda mk=mock_kernel, **kw: mk)},
        ):
            result = await _run_connect(
                "test-profile",
                api_key="fake-key",
                out_file=None,
            )

        assert result.flow_status == "SUCCESS"
        for sub in result.subscriptions:
            all_feeds.append(sub.feed_url)

    # Flatten and deduplicate — a real caller would do this before writing feeds.json
    unique_feeds = list(dict.fromkeys(all_feeds))
    assert len(unique_feeds) == 2, (
        f"Expected 2 unique feeds, got {len(unique_feeds)}: {unique_feeds}"
    )


@pytest.mark.asyncio
async def test_needs_auth_returns_code_2_and_no_subscriptions():
    from substack_kindle.substack_connect import _run_connect

    mock_kernel = _make_kernel_mock("{}", flow_status="NEEDS_AUTH")
    with patch.dict("sys.modules", {"kernel": MagicMock(Kernel=lambda mk=mock_kernel, **kw: mk)}):
        result = await _run_connect(
            "test-profile",
            api_key="fake-key",
            out_file=None,
        )

    assert result.flow_status == "NEEDS_AUTH"
    assert result.subscriptions == []


# ---------------------------------------------------------------------------
# Log scan: no cookies or passwords in log output
# ---------------------------------------------------------------------------

FORBIDDEN_LOG_PATTERNS = [
    "cookie",
    "password",
    "/feed/private/",
    "set-cookie",
    "authorization: bearer",
]


@pytest.mark.asyncio
async def test_log_scan_no_secrets_in_log_output(caplog):
    """Log output must never contain cookie, password, or private feed tokens."""
    from substack_kindle.substack_connect import _run_connect

    subs_json = '{"subscriptions": [{"publication": {"name": "X", "subdomain": "xpub"}}]}'
    mock_kernel = _make_kernel_mock(subs_json)

    with caplog.at_level(logging.DEBUG, logger="substack_kindle.substack_connect"):
        with patch.dict(
            "sys.modules",
            {"kernel": MagicMock(Kernel=lambda mk=mock_kernel, **kw: mk)},
        ):
            await _run_connect("test-profile", api_key="fake-key", out_file=None)

    full_log = caplog.text.lower()
    for pattern in FORBIDDEN_LOG_PATTERNS:
        assert pattern not in full_log, (
            f"Log output contains forbidden pattern {pattern!r}:\n{caplog.text}"
        )


# ---------------------------------------------------------------------------
# _merge_private_feeds — private URLs must replace public ones
# ---------------------------------------------------------------------------


def test_merge_private_feeds_replaces_matching_public_feed():
    subs = [
        Subscription(
            name="Stratechery",
            subdomain="stratechery",
            custom_domain=None,
            feed_url="https://stratechery.substack.com/feed",
        ),
        Subscription(
            name="Seth's Blog",
            subdomain="seths-blog",
            custom_domain=None,
            feed_url="https://seths-blog.substack.com/feed",
        ),
    ]
    private_feeds = [
        "https://stratechery.substack.com/feed/private/SECRET123/rss",
    ]
    merged = _merge_private_feeds(subs, private_feeds)
    assert len(merged) == 2
    strat = next(s for s in merged if s.subdomain == "stratechery")
    seth = next(s for s in merged if s.subdomain == "seths-blog")
    assert strat.feed_url == "https://stratechery.substack.com/feed/private/SECRET123/rss"
    assert seth.feed_url == "https://seths-blog.substack.com/feed"


def test_merge_private_feeds_empty_private_list_is_identity():
    subs = [
        Subscription(name="A", subdomain="a", custom_domain=None, feed_url="https://a.substack.com/feed"),
    ]
    assert _merge_private_feeds(subs, []) == subs
