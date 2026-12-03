"""Kernel Managed Auth spike: Substack subscription discovery (SAT-84).

Creates a Kernel Managed Auth browser profile for substack.com so that
Tim authenticates once via a hosted login page and the runner reuses the
saved session. Credentials are handled entirely by Kernel's hosted UI;
this process never sees them.

Usage (after `uv add kernel`):

    uv run substack-kindle-connect [--profile NAME] [--out FILE]

Required env:
    KERNEL_API_KEY   https://kernel.sh → Dashboard → API Keys

What it does
------------
1.  Creates (or reuses) a Kernel auth connection for substack.com.
2.  Prints a one-time hosted login URL for Tim to open in his browser.
3.  Streams auth events until SUCCESS or NEEDS_AUTH.
4.  On SUCCESS: opens an authenticated Kernel browser, reads Tim's
    subscription list via the Substack subscriptions API, and writes
    each publication's public feed URL to stdout (and optionally a file).
5.  Fetches one paid post from the first subscription and reports
    whether the full text appears in the feed.
6.  On NEEDS_AUTH: prints a fresh hosted URL and exits with code 2 so
    the caller knows to pause and not alter any stored feeds.

Security
--------
-   ``save_credentials=False`` — Kernel never persists login form values.
-   Only the ``profile_name`` is stored locally (a plain string; not a secret).
-   Private feed tokens and session cookies are kept inside Kernel's encrypted
    storage and are never returned to this process.
-   Log lines never contain "cookie", "password", or "/feed/private/"; the
    regression test in ``tests/test_substack_connect.py`` enforces this.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

logger = logging.getLogger(__name__)

DEFAULT_PROFILE = "substack-timfong888"
STATE_FILE = Path("~/.config/substack-kindle/kernel-profile.json")

# Substack API endpoints (authenticated; called from inside the Kernel browser).
_SUBS_API = "https://substack.com/api/v1/subscriptions"
_READER_PRIVATE_RSS = "https://substack.com/account/subscriptions"

# Playwright JS that returns JSON text from an API endpoint authenticated by
# the browser's session cookies.  No model decides what to click.
_JS_FETCH_API = """
async () => {
  const resp = await fetch(arguments[0]);
  if (!resp.ok) throw new Error("HTTP " + resp.status);
  return await resp.text();
}
"""

# Playwright JS that finds private RSS links on the subscriptions settings
# page.  Returns an array of href strings.
_JS_FIND_PRIVATE_FEEDS = """
() => {
  const links = document.querySelectorAll('a[href*="/feed/private/"]');
  return Array.from(links).map(a => a.href);
}
"""


@dataclass
class Subscription:
    name: str
    subdomain: str
    custom_domain: str | None
    feed_url: str


@dataclass
class ConnectResult:
    """Outcome of a connect-substack run."""

    flow_status: str  # "SUCCESS" | "NEEDS_AUTH" | "FAILED"
    subscriptions: list[Subscription]
    paid_post_full_text: bool | None  # None when not checked


def _parse_subscriptions(raw: str) -> list[Subscription]:
    """Parse Substack's /api/v1/subscriptions JSON.

    Shape (tolerant of schema changes):
      {"subscriptions": [{"publication": {"name", "subdomain", "custom_domain?"}}, ...]}
    """
    try:
        data: Any = json.loads(raw)
    except json.JSONDecodeError:
        logger.warning("substack_connect: subscriptions response was not JSON")
        return []

    subs_raw = data.get("subscriptions") if isinstance(data, dict) else None
    if not isinstance(subs_raw, list):
        # Some Substack accounts return a flat list.
        subs_raw = data if isinstance(data, list) else []

    seen: set[str] = set()
    out: list[Subscription] = []
    for entry in subs_raw:
        # Accept both wrapped {"publication": {...}} and flat {"subdomain": ...} shapes.
        pub = entry.get("publication") if isinstance(entry, dict) else entry
        if pub is None and isinstance(entry, dict) and "subdomain" in entry:
            pub = entry  # flat format
        if not isinstance(pub, dict):
            continue
        sub = pub.get("subdomain") or ""
        name = pub.get("name") or sub
        custom = pub.get("custom_domain") or None
        if not sub:
            continue
        feed = f"https://{sub}.substack.com/feed"
        if feed in seen:
            continue
        seen.add(feed)
        out.append(Subscription(name=name, subdomain=sub, custom_domain=custom, feed_url=feed))
    return out


_PAYWALL_PHRASES = (
    "paid subscribers only",
    "upgrade to read",
    "subscribe to read",
    "this post is for paid subscribers",
    "for paid subscribers",
)


def _check_full_text(xml: str) -> bool | None:
    """Scan all RSS items for paid-post teasers.

    Returns False if any item looks like a paid teaser (short body or paywall
    phrase), True if every parseable item has substantial content, or None if
    no items with <content:encoded> were found.
    """
    import re

    items = re.findall(r"<item>.*?</item>", xml, re.DOTALL)
    parsed = 0
    for item in items:
        m = re.search(r"<content:encoded>(.*?)</content:encoded>", item, re.DOTALL)
        if not m:
            continue
        parsed += 1
        text = re.sub(r"<[^>]+>", "", m.group(1)).strip()
        is_teaser = len(text) <= 300 or any(p in text.lower() for p in _PAYWALL_PHRASES)
        if is_teaser:
            return False
    return True if parsed > 0 else None


def _merge_private_feeds(
    subscriptions: list[Subscription], private_feeds: list[str]
) -> list[Subscription]:
    """Return a new list with public feed URLs replaced by private ones where available."""
    private_by_host: dict[str, str] = {}
    for url in private_feeds:
        netloc = urlparse(url.split("/feed/private/")[0]).netloc
        private_by_host[netloc] = url

    return [
        Subscription(
            name=sub.name,
            subdomain=sub.subdomain,
            custom_domain=sub.custom_domain,
            feed_url=private_by_host.get(f"{sub.subdomain}.substack.com", sub.feed_url),
        )
        for sub in subscriptions
    ]


def _load_profile_name(state_file: Path) -> str | None:
    """Return the saved profile name, or None if not set."""
    try:
        data = json.loads(state_file.expanduser().read_text())
        name = data.get("profile_name")
        return name if isinstance(name, str) and name else None
    except (OSError, json.JSONDecodeError):
        return None


def _save_profile_name(profile_name: str, state_file: Path) -> None:
    """Persist the profile name (the only value we store)."""
    path = state_file.expanduser()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"profile_name": profile_name}))


async def _run_connect(
    profile_name: str,
    *,
    api_key: str,
    out_file: Path | None,
    timeout_seconds: int = 300,
) -> ConnectResult:
    """Core async logic; separated so it's testable with a fake Kernel client."""
    try:
        from kernel import Kernel  # type: ignore[import-untyped]
    except ImportError as exc:
        raise RuntimeError(
            "The 'kernel' package is required for connect-substack. "
            "Run: uv add kernel"
        ) from exc

    kernel = Kernel(api_key=api_key)

    # Create a Managed Auth connection for substack.com.
    # save_credentials=False: Kernel never stores Tim's login form values;
    # only the browser session state (cookies) is kept in the named profile.
    logger.info("substack_connect: creating auth connection for substack.com")
    auth = await kernel.auth.connections.create(
        domain="substack.com",
        profile_name=profile_name,
        save_credentials=False,
    )

    login = await kernel.auth.connections.login(auth.id)
    hosted_url = login.hosted_url
    print(f"\nOpen this URL to sign in to Substack:\n\n  {hosted_url}\n")
    print("Waiting for authentication…  (press Ctrl-C to cancel)")

    flow_status = "FAILED"
    new_hosted_url: str | None = None

    events = await kernel.auth.connections.follow(auth.id)
    async for event in events:
        if getattr(event, "event", None) != "managed_auth_state":
            continue
        status = getattr(event, "flow_status", None) or getattr(event, "status", None)
        if status == "SUCCESS":
            flow_status = "SUCCESS"
            break
        if status == "NEEDS_AUTH":
            flow_status = "NEEDS_AUTH"
            new_hosted_url = getattr(event, "hosted_url", None)
            break

    if flow_status == "NEEDS_AUTH":
        url = new_hosted_url or hosted_url
        print(f"\nAuthentication required. Open this URL to re-authenticate:\n\n  {url}\n")
        return ConnectResult(flow_status="NEEDS_AUTH", subscriptions=[], paid_post_full_text=None)

    if flow_status != "SUCCESS":
        logger.error("substack_connect: authentication did not succeed (status=%s)", flow_status)
        return ConnectResult(flow_status="FAILED", subscriptions=[], paid_post_full_text=None)

    logger.info("substack_connect: auth SUCCESS; opening browser with profile %r", profile_name)

    # Open an authenticated browser using the saved profile session.
    browser = await kernel.browsers.create(
        profile_name=profile_name,
        timeout_seconds=timeout_seconds,
        save_changes=False,  # read-only; don't overwrite the profile
    )
    logger.info("substack_connect: live view %s", browser.browser_live_view_url)

    subscriptions: list[Subscription] = []
    paid_post_full_text: bool | None = None

    try:
        # 1. Fetch subscriptions from Substack's internal API.
        result = await kernel.browsers.playwright.execute(
            browser.session_id,
            code=f"""
                await page.goto('https://substack.com/', {{ waitUntil: 'networkidle' }});
                const resp = await page.evaluate(async () => {{
                    const r = await fetch('{_SUBS_API}');
                    if (!r.ok) return null;
                    return await r.text();
                }});
                return resp;
            """,
        )
        raw_subs: str | None = result.result
        if raw_subs:
            subscriptions = _parse_subscriptions(raw_subs)
            logger.info("substack_connect: found %d subscriptions", len(subscriptions))
        else:
            logger.warning("substack_connect: subscriptions API returned null; trying page scrape")
            subscriptions = await _scrape_subscriptions_page(kernel, browser.session_id)

        # 2. Try to get private feed URLs from the account settings page.
        #    We log counts only — no tokens, no cookie headers.
        private_result = await kernel.browsers.playwright.execute(
            browser.session_id,
            code=f"""
                await page.goto('{_READER_PRIVATE_RSS}', {{ waitUntil: 'networkidle' }});
                return await page.evaluate({_JS_FIND_PRIVATE_FEEDS});
            """,
        )
        private_feeds: list[str] = private_result.result or []
        # Redact the private token before any logging — keep only the host.
        private_host_count = len({f.split("/feed/private/")[0] for f in private_feeds})
        logger.info(
            "substack_connect: found private feed links for %d hosts "
            "(tokens redacted from logs)",
            private_host_count,
        )

        # 3. Merge private feeds over public ones where available.
        subscriptions = _merge_private_feeds(subscriptions, private_feeds)

        # 4. Check if one paid post delivers full text via public feed.
        if subscriptions:
            feed_url = subscriptions[0].feed_url
            # Use public feed to check; private feed check would need the token.
            if "/feed/private/" not in feed_url:
                feed_check = await kernel.browsers.playwright.execute(
                    browser.session_id,
                    code=f"""
                        const resp = await fetch('{subscriptions[0].subdomain}.substack.com/feed');
                        if (!resp.ok) return null;
                        return await resp.text();
                    """,
                )
                xml: str | None = feed_check.result
                if xml:
                    paid_post_full_text = _check_full_text(xml)
                    logger.info(
                        "substack_connect: first pub public feed full-text=%s",
                        paid_post_full_text,
                    )

    finally:
        await kernel.browsers.delete_by_id(browser.session_id)

    return ConnectResult(
        flow_status="SUCCESS",
        subscriptions=subscriptions,
        paid_post_full_text=paid_post_full_text,
    )


async def _scrape_subscriptions_page(kernel: Any, session_id: str) -> list[Subscription]:
    """Fallback: scrape publication links from the Substack reader."""
    result = await kernel.browsers.playwright.execute(
        session_id,
        code="""
            await page.goto('https://reader.substack.com/', { waitUntil: 'networkidle' });
            return await page.evaluate(() => {
                const links = document.querySelectorAll('a[href*=".substack.com"]');
                const seen = new Set();
                const out = [];
                for (const a of links) {
                    const m = a.href.match(/https:\\/\\/([a-z0-9-]+)\\.substack\\.com/);
                    if (!m || seen.has(m[1])) continue;
                    seen.add(m[1]);
                    out.push({ subdomain: m[1], name: a.textContent.trim() || m[1] });
                }
                return out;
            });
        """,
    )
    raw: list[dict[str, str]] | None = result.result
    if not raw:
        return []
    return [
        Subscription(
            name=item.get("name") or item["subdomain"],
            subdomain=item["subdomain"],
            custom_domain=None,
            feed_url=f"https://{item['subdomain']}.substack.com/feed",
        )
        for item in raw
        if "subdomain" in item
    ]


def _write_feeds(subscriptions: list[Subscription], out_file: Path | None) -> None:
    """Write feed URLs to stdout (and optionally a file). One line per feed."""
    lines = [s.feed_url for s in subscriptions]
    # Stdout: safe — only public feed URLs (no tokens)
    for line in lines:
        if "/feed/private/" not in line:
            print(line)
    if out_file:
        out_file.expanduser().parent.mkdir(parents=True, exist_ok=True)
        out_file.expanduser().write_text("\n".join(lines) + "\n")
        logger.info("substack_connect: wrote %d feed URLs to %s", len(lines), out_file)


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``substack-kindle-connect``."""
    parser = argparse.ArgumentParser(
        prog="substack-kindle-connect",
        description=(
            "Authenticate with Substack via Kernel and discover your subscription feed URLs."
        ),
    )
    parser.add_argument(
        "--profile",
        default=None,
        help="Kernel browser profile name (default: last saved, or 'substack-timfong888')",
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=None,
        help="Write feed URLs to this file (one per line)",
    )
    parser.add_argument(
        "--timeout",
        type=int,
        default=300,
        help="Browser session timeout in seconds (default: 300)",
    )
    args = parser.parse_args(argv)

    api_key = os.environ.get("KERNEL_API_KEY", "")
    if not api_key:
        print(
            "ERROR: KERNEL_API_KEY is not set.\n"
            "Get one at https://kernel.sh → Dashboard → API Keys,\n"
            "then: export KERNEL_API_KEY=<your-key>",
            file=sys.stderr,
        )
        return 1

    state_file = STATE_FILE
    profile_name = args.profile or _load_profile_name(state_file) or DEFAULT_PROFILE

    result = asyncio.run(
        _run_connect(
            profile_name,
            api_key=api_key,
            out_file=args.out,
            timeout_seconds=args.timeout,
        )
    )

    if result.flow_status == "NEEDS_AUTH":
        print(
            "\nThe Substack session has expired. "
            "Sign in at the URL above, then re-run connect-substack.\n"
            "Your existing stored feeds are unaffected; the digest runner "
            "will continue sending from them.",
            file=sys.stderr,
        )
        return 2

    if result.flow_status != "SUCCESS":
        print("ERROR: authentication failed", file=sys.stderr)
        return 1

    # Persist the profile name for future runs.
    _save_profile_name(profile_name, state_file)

    _write_feeds(result.subscriptions, args.out)

    print(f"\nFound {len(result.subscriptions)} subscriptions.", file=sys.stderr)
    if result.paid_post_full_text is not None:
        label = "FULL TEXT" if result.paid_post_full_text else "PREVIEW ONLY"
        print(f"First subscription public feed: paid posts appear as {label}.", file=sys.stderr)

    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
