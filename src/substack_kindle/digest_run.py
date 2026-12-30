"""Per-user RSS digest runner.

    uv run substack-kindle-digest

Asks Convex (``digest:targets``) which users are due a digest. For each one it
reads their public feeds, keeps posts from the last ``LOOKBACK_DAYS`` that were
not already delivered to them, builds one EPUB, sends it from the user's own
sender address (``kindle+<token>@…``) to their Kindle, and records
post → content revision → delivery (``digest:recordDigest``). One user's
failure never stops the others, and a failed send is not recorded, so the next
run retries it.

Convex calls are public functions guarded by an HMAC over
``PIPELINE_SHARED_SECRET`` (see ``web/convex/digest.ts``); this process holds no
Convex admin key. Logs carry counts and Convex user ids only (the repo and its
Actions logs are public): never addresses, titles or bodies.

Required env: ``CONVEX_URL``, ``PIPELINE_SHARED_SECRET``, ``RESEND_API_KEY``.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import ipaddress
import json
import os
import sys
from bisect import bisect_right
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from functools import partial
from time import monotonic
from typing import Any, Protocol
from urllib.parse import urljoin, urlsplit

from . import http_transport, resend
from .cover import CoverPost, render_cover
from .job_epub import build_job_epub
from .rss_fetch import fetch_posts, parse_feed
from .size_budget import RESEND_MAX_MESSAGE_BYTES, plan_send
from .stored_text import load_posts, save_texts
from .whitelist_check import ensure_distinct_local_parts

LOOKBACK_DAYS = 7
MAX_POSTS = 25
MAX_REDIRECTS = 3
MAX_FEED_BYTES = 5 * 1024 * 1024  # 5 MiB; real RSS feeds are well under 1 MiB
_FEED_TIMEOUT = 20.0  # entire fetch, including DNS and redirects
_USER_FEED_BUDGET = 60.0  # stop starting feeds once one user has used their share
REQUIRED_ENV = ("CONVEX_URL", "PIPELINE_SHARED_SECRET", "RESEND_API_KEY")


class UnsafeUrlError(ValueError):
    """A feed URL is not a public https URL."""


class AlreadySent(Exception):
    """Resend already holds a send for this idempotency key (HTTP 409 on retry).

    Raised by the send function when a previous run's email went out but its
    delivery was not recorded; the runner then records it instead of failing.
    """


def is_already_sent(exc: Exception) -> bool:
    """True only for Resend's ``invalid_idempotent_request`` (409): the key was
    already used, with a different payload, by a request Resend accepted. Our
    retry rebuilds the EPUB, whose timestamps differ, so this means "sent".

    ``concurrent_idempotent_requests`` is also a 409 but means the first request
    is still in flight and may yet fail, so it stays a retryable failure.
    """
    return "invalid_idempotent_request" in str(exc)


class FeedsUnavailable(Exception):
    """None of a user's feeds could be read this run; retry next run."""


class DigestTooLarge(Exception):
    """A single post's EPUB exceeds the message cap even after compression."""


class Convex(Protocol):
    def query(self, path: str, args: dict[str, Any]) -> Any: ...
    def mutation(self, path: str, args: dict[str, Any]) -> Any: ...
    def action(self, path: str, args: dict[str, Any]) -> Any: ...


SendFn = Callable[..., str]


def sign(secret: str, message: str) -> str:
    """hex(HMAC-SHA256(secret, message)); must match ``hmacHex`` in digest.ts."""
    return hmac.new(secret.encode(), message.encode(), hashlib.sha256).hexdigest()


def _system_resolver(host: str) -> list[str]:
    import socket

    return [info[4][0] for info in socket.getaddrinfo(host, 443, proto=socket.IPPROTO_TCP)]


def check_public_https_url(url: str, *, resolve: Callable[[str], list[str]] | None = None) -> None:
    """Refuse anything but https to a public host (feeds are user-supplied: SSRF).

    Host names are resolved and every address must be public, so a public
    name pointing at a private or metadata address is refused. (A DNS answer
    that changes between this check and the connection is not covered.)
    """
    parts = urlsplit(url)
    host = (parts.hostname or "").lower()
    if parts.scheme != "https" or not host:
        raise UnsafeUrlError(f"not an https URL: {url!r}")
    if host == "localhost" or host.endswith((".localhost", ".local", ".internal")):
        raise UnsafeUrlError(f"local host: {url!r}")
    try:
        literal: str | None = str(ipaddress.ip_address(host))
    except ValueError:
        literal = None
    if literal is not None:
        addresses = [literal]
    else:
        if "." not in host:
            raise UnsafeUrlError(f"not a public host: {url!r}")
        try:
            addresses = (resolve or _system_resolver)(host)
        except OSError as exc:
            raise UnsafeUrlError(f"could not resolve {host!r}: {exc}") from None
        if not addresses:
            raise UnsafeUrlError(f"no addresses for {host!r}")
    for address in addresses:
        if not ipaddress.ip_address(address.split("%", 1)[0]).is_global:
            raise UnsafeUrlError(f"non-public address for {url!r}")


async def safe_http_get(
    url: str,
    *,
    open_stream: Callable[..., Any] | None = None,
    resolve: Callable[[str], list[str]] | None = None,
) -> bytes:
    """Read at most MAX_FEED_BYTES, under one deadline across DNS and all hops."""
    async def fetch(stream: Callable[..., Any]) -> bytes:
        current = url
        async with asyncio.timeout(_FEED_TIMEOUT):
            for _ in range(MAX_REDIRECTS + 1):
                await asyncio.to_thread(check_public_https_url, current, resolve=resolve)
                async with stream(current, timeout=_FEED_TIMEOUT, follow_redirects=False) as resp:
                    if resp.status_code in (301, 302, 303, 307, 308):
                        if location := resp.headers.get("location"):
                            current = urljoin(current, location)
                            continue
                    resp.raise_for_status()
                    buf = bytearray()
                    async for chunk in resp.aiter_bytes():
                        if len(buf) + len(chunk) > MAX_FEED_BYTES:
                            raise UnsafeUrlError("feed response exceeds size cap")
                        buf += chunk
                    return bytes(buf)
        raise UnsafeUrlError(f"too many redirects: {url!r}")

    if open_stream is not None:
        return await fetch(open_stream)

    import httpx

    async with httpx.AsyncClient(trust_env=False) as client:
        return await fetch(partial(client.stream, "GET"))


class ConvexHttp:
    """Minimal Convex HTTP API client (``POST /api/query``, ``mutation`` and ``action``)."""

    def __init__(self, url: str, post: Callable[..., Any]) -> None:
        self._base = url.rstrip("/")
        self._post = post

    def _call(self, kind: str, path: str, args: dict[str, Any]) -> Any:
        resp = self._post(
            f"{self._base}/api/{kind}",
            json={"path": path, "args": args, "format": "json"},
            timeout=30.0,
        )
        body = resp.json()
        if resp.status_code != 200 or body.get("status") != "success":
            raise RuntimeError(
                f"Convex {kind} {path} failed: {body.get('errorMessage', resp.status_code)}"
            )
        return body.get("value")

    def query(self, path: str, args: dict[str, Any]) -> Any:
        return self._call("query", path, args)

    def mutation(self, path: str, args: dict[str, Any]) -> Any:
        return self._call("mutation", path, args)

    def action(self, path: str, args: dict[str, Any]) -> Any:
        return self._call("action", path, args)


@dataclass
class DigestRunSummary:
    sent: int = 0
    empty: int = 0
    failed: int = 0


def _ms(dt: datetime) -> int:
    return int(dt.timestamp() * 1000)


WORDS_PER_MINUTE = 230


def _post_chunk_key(user_id: str, posts: list[Any]) -> str:
    """The idempotency key: one key per exact chunk, so other contents never share it."""
    contents = json.dumps([[p.guid, p.title, p.sender, p.markdown] for p in posts])
    return f"digest-{user_id}-{hashlib.sha256(contents.encode()).hexdigest()[:16]}"


def _epub_to_send(
    posts: list[Any],
    digest_key: str,
    now: datetime,
    max_message_bytes: int,
    note: str | None = None,
) -> tuple[bytes, str, str]:
    """Build an EPUB for posts and apply ZIP compression if it helps.

    Returns ``(send_bytes, filename, content_type)``.
    Raises DigestTooLarge if the EPUB still exceeds max_message_bytes after compression.
    """
    title = f"Substack Digest · {now:%a %d %b %Y}"
    publications = len({p.sender for p in posts})
    epub_bytes = build_job_epub(
        [p.to_section() for p in posts],
        book_title=title,
        identifier=f"urn:digest:{digest_key}",
        subtitle=note or f"{len(posts)} posts from {publications} publications",
        cover_image=_cover(posts, now, publications),
    )
    plan = plan_send(
        epub_bytes,
        filename=f"substack-digest-{now:%Y-%m-%d}.epub",
        max_message_bytes=max_message_bytes,
    )
    if plan.total_parts > 1:
        raise DigestTooLarge(
            f"EPUB {len(epub_bytes):,} bytes exceeds the message cap after compression"
        )
    return plan.parts[0], plan.filenames[0], plan.content_type


PostChunk = tuple[str, list[Any], tuple[bytes, str, str] | None]


def _build_post_chunks(
    posts: list[Any],
    user_id: str,
    now: datetime,
    max_message_bytes: int,
    note: str,
) -> list[PostChunk]:
    """Split posts at post boundaries until each EPUB fits within max_message_bytes.

    Each element contains the key, posts, and attachment.
    Raises DigestTooLarge if a single post's EPUB can't fit within the cap.
    """
    if not posts:
        return []
    digest_key = _post_chunk_key(user_id, posts)
    try:
        attachment = _epub_to_send(posts, digest_key, now, max_message_bytes, note)
        return [(digest_key, posts, attachment)]
    except DigestTooLarge:
        if len(posts) == 1:
            raise
        mid = len(posts) // 2
        left = _build_post_chunks(posts[:mid], user_id, now, max_message_bytes, note)
        right = _build_post_chunks(posts[mid:], user_id, now, max_message_bytes, note)
        return left + right


def _rebuild_pending(
    pending: dict[str, Any],
    load: Callable[[list[dict[str, Any]]], list[Any] | None],
    now: datetime,
    max_message_bytes: int,
) -> Iterator[PostChunk]:
    for chunk in (pending, *pending.get("remaining", [])):
        key = chunk["digestKey"]
        # Missing text is permanent: an empty chunk is recorded, which retires it.
        chunk_posts = load(chunk["posts"]) or []
        note = chunk.get("note")
        attachment = (
            _epub_to_send(chunk_posts, key, now, max_message_bytes, note) if chunk_posts else None
        )
        # Preserve the original key: Resend may have accepted an earlier attempt.
        yield key, chunk_posts, attachment


def _cover(posts: list[Any], now: datetime, publications: int) -> bytes | None:
    """Text cover (#78); newest post leads. A cover failure never blocks a digest."""
    try:
        newest_first = sorted(posts, key=lambda p: p.published, reverse=True)
        words = sum(len(p.markdown.split()) for p in posts)
        return render_cover(
            day=now.date(),
            posts=[CoverPost(title=p.title, publication=p.sender) for p in newest_first],
            publication_count=publications,
            minutes=max(1, round(words / WORDS_PER_MINUTE)),
        )
    except Exception as exc:
        print(f"digest: cover skipped: {type(exc).__name__}", file=sys.stderr)
        return None


def _readable_feeds(
    urls: list[str], http_get: Callable[[str], bytes | str]
) -> tuple[dict[str, bytes | str], str | None]:
    """Read a feed slice and return the last attempted URL if more remain."""
    good: dict[str, bytes | str] = {}
    deadline = monotonic() + _USER_FEED_BUDGET
    for index, url in enumerate(urls):
        try:
            body = http_get(url)
            parse_feed(body)
        except Exception as exc:
            print(f"digest: 1 feed skipped: {type(exc).__name__}", file=sys.stderr)
        else:
            good[url] = body
        if monotonic() >= deadline and index + 1 < len(urls):
            return good, url
    return good, None


def _completeness_line(found: int, held_over: int, unread: list[str], unchecked: int) -> str:
    """What the reader checks the digest against. Posts an earlier digest reported
    as waiting are "held over", never new again. Feeds are named by host only: a
    feed URL may carry a private token."""
    line = f"{found - held_over} new since your last digest"
    if held_over:
        line += f", {held_over} held over"
    line += f", {min(found, MAX_POSTS)} included"
    if found > MAX_POSTS:
        line += f", {found - MAX_POSTS} waiting"
    if unread:
        hosts = sorted({urlsplit(url).hostname or "?" for url in unread})
        line += f". Could not read: {', '.join(hosts)}"
    if unchecked:
        line += f". Not checked yet: {unchecked} feed{'s' if unchecked > 1 else ''}"
    return line


def _post_id(post: Any) -> str:
    """A short stand-in for the guid, which has no length limit."""
    return hashlib.sha256(post.guid.encode()).hexdigest()[:16]


def _carry(waiting: dict[str, int], unread: list[str]) -> str | None:
    """What the next run must know: posts already reported as waiting (id to
    published ms) and failed feeds no digest has named. Convex stores it as is."""
    if not waiting and not unread:
        return None
    return json.dumps({"waiting": waiting, "unread": unread}, separators=(",", ":"))


def _chunks_hash(chunks: list[dict[str, Any]]) -> str:
    """The hash ``beginDigest`` signs; ``int`` because JavaScript writes no ``.0``."""
    rows = [
        [c["digestKey"], [
            [r["key"], r["hash"], r["title"], r["publication"], int(r["published"])]
            for r in c["posts"]
        ], c.get("note", "")]
        for c in chunks
    ]
    encoded = json.dumps(rows, ensure_ascii=False, separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


def _with_state(
    message: str, args: dict[str, Any], resume_after: str | None, carry: str | None
) -> str:
    """Add the optional state for the next run to ``args`` and to the signed message."""
    for name, label, value in (
        ("resumeAfter", "resume-after", resume_after),
        ("carry", "carry", carry),
    ):
        if value is not None:
            args[name] = value
            message += f":{label}:{hashlib.sha256(value.encode()).hexdigest()}"
    return message


def _digest_one(
    target: dict[str, Any],
    *,
    convex: Convex,
    secret: str,
    http_get: Callable[[str], bytes | str],
    send: SendFn,
    now: datetime,
    clock: Callable[[], datetime],
    max_message_bytes: int = RESEND_MAX_MESSAGE_BYTES,
) -> str:
    user_id = str(target["userId"])
    ensure_distinct_local_parts(
        whitelist_email=target["sender"], kindle_email=target["kindleEmail"]
    )
    delivered = set(target.get("deliveredKeys") or [])
    pending = target.get("pendingDigest")
    cursor = target.get("feedResumeAfter")
    # A pending digest is rebuilt from stored text, so it reads no feeds.
    urls = [] if pending else sorted(target["feedUrls"])
    if cursor is not None:
        urls = urls[bisect_right(urls, cursor) :]
    signed = {"convex": convex, "secret": secret, "clock": clock}
    window_start = now - timedelta(days=LOOKBACK_DAYS)
    feeds, resume_after = _readable_feeds(urls, http_get)
    if urls and not feeds and resume_after is None and cursor is None:
        raise FeedsUnavailable("all feeds in this pass were unreadable")
    posts = (
        fetch_posts(
            feeds.__getitem__,
            feed_urls=list(feeds),
            window_start=window_start,
            window_end=now,
        )
        if feeds else []
    )
    if pending:
        chunks = _rebuild_pending(pending, partial(load_posts, **signed), now, max_message_bytes)
    else:
        fresh = []
        for post in posts:
            if post.guid not in delivered:
                delivered.add(post.guid)
                fresh.append(post)
        checked = urls[: bisect_right(urls, resume_after)] if resume_after else urls
        carried = json.loads(target.get("digestCarry") or "{}")
        waiting = {
            i: published for i, published in carried.get("waiting", {}).items()
            if published >= _ms(window_start)
        }
        still_unread = set(carried.get("unread", [])).intersection(target["feedUrls"])
        unread = sorted(still_unread.union(checked).difference(feeds))
        if not fresh:
            issued = _ms(clock())
            args: dict[str, Any] = {"userId": user_id, "issuedAt": float(issued)}
            message = f"no-digest:{user_id}:{issued}"
            args["signature"] = sign(
                secret, _with_state(message, args, resume_after, _carry(waiting, unread))
            )
            convex.mutation("digest:markNoDigest", args)
            return "empty"

        held_over = sum(_post_id(p) in waiting for p in fresh)
        note = _completeness_line(len(fresh), held_over, unread, len(urls) - len(checked))
        # Oldest first: the rest stay undelivered and lead the next digest.
        fresh.sort(key=lambda p: p.published)
        fresh, overflow = fresh[:MAX_POSTS], fresh[MAX_POSTS:]
        for post in fresh:
            waiting.pop(_post_id(post), None)
        waiting.update((_post_id(p), _ms(p.published)) for p in overflow)
        plan = _build_post_chunks(fresh, user_id, now, max_message_bytes, note)
        key = plan[0][0]
        # Every text is stored before the digest is begun, so a replay has all of it.
        saved = [
            {"digestKey": k, "posts": save_texts(c, **signed), "note": note} for k, c, _ in plan
        ]
        issued = _ms(clock())
        message = f"begin-digest:{user_id}:{key}:{issued}:{_chunks_hash(saved)}"
        args = {"userId": user_id, **saved[0], "issuedAt": float(issued)}
        if saved[1:]:
            args["remaining"] = saved[1:]
        args["signature"] = sign(
            secret, _with_state(message, args, resume_after, _carry(waiting, []))
        )
        convex.mutation("digest:beginDigest", args)
        chunks = iter(plan)

    def _record(digest_key: str, chunk_posts: list[Any]) -> None:
        issued = _ms(clock())
        args = {
            "userId": user_id,
            "digestKey": digest_key,
            "posts": [
                {
                    "key": p.guid,
                    **({"url": p.guid} if p.guid.startswith("https://") else {}),
                    "title": p.title,
                    "publication": p.sender,
                    "hash": hashlib.sha256(p.markdown.encode()).hexdigest(),
                }
                for p in chunk_posts
            ],
            "issuedAt": float(issued),
        }
        args["signature"] = sign(secret, f"record-digest:{user_id}:{digest_key}:{issued}")
        convex.mutation("digest:recordDigest", args)

    sent = False
    for digest_key, chunk_posts, attachment in chunks:
        if attachment is not None:
            send_bytes, filename, content_type = attachment
            try:
                send(
                    epub_bytes=send_bytes,
                    to=target["kindleEmail"],
                    from_=target["sender"],
                    filename=filename,
                    content_type=content_type,
                    idempotency_key=digest_key,
                )
            except AlreadySent:
                pass
            sent = True
        _record(digest_key, chunk_posts)
    return "sent" if sent else "empty"


def run_digests(
    *,
    convex: Convex,
    secret: str,
    http_get: Callable[[str], bytes | str],
    send: SendFn,
    now: datetime | None = None,
    clock: Callable[[], datetime] | None = None,
    max_message_bytes: int = RESEND_MAX_MESSAGE_BYTES,
) -> DigestRunSummary:
    clock = clock or (lambda: datetime.now(UTC))
    now = now or clock()  # the content window; signing uses clock() per call
    issued = _ms(clock())
    targets = convex.query(
        "digest:targets",
        {"issuedAt": float(issued), "signature": sign(secret, f"digest-targets:{issued}")},
    )
    summary = DigestRunSummary()
    for target in targets:
        try:
            outcome = _digest_one(
                target,
                convex=convex,
                secret=secret,
                http_get=http_get,
                send=send,
                now=now,
                clock=clock,
                max_message_bytes=max_message_bytes,
            )
        except Exception as exc:  # one user must not stop the rest
            summary.failed += 1
            print(
                f"digest: user {target.get('userId')} failed: {type(exc).__name__}",
                file=sys.stderr,
            )
            continue
        if outcome == "sent":
            summary.sent += 1
        else:
            summary.empty += 1
    return summary


def main(env: Mapping[str, str] | None = None) -> int:
    env = env if env is not None else os.environ
    missing = [k for k in REQUIRED_ENV if not env.get(k)]
    if missing:
        print(f"digest: missing env: {', '.join(missing)}", file=sys.stderr)
        return 2
    import httpx

    api_key = env["RESEND_API_KEY"]

    def send(**kwargs: Any) -> str:
        try:
            return resend.send_epub(
                api_key=api_key, http_post=http_transport.post, **kwargs
            ).message_id
        except resend.ResendError as exc:
            if is_already_sent(exc):
                raise AlreadySent() from None
            raise

    with asyncio.Runner() as feed_loop:
        summary = run_digests(
            convex=ConvexHttp(env["CONVEX_URL"], httpx.post),
            secret=env["PIPELINE_SHARED_SECRET"],
            http_get=lambda url: feed_loop.run(safe_http_get(url)),
            send=send,
        )
    print(f"digest: sent={summary.sent} empty={summary.empty} failed={summary.failed}")
    return 1 if summary.failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
