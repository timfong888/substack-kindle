"""Tests for the per-user RSS digest runner.

The runner asks Convex which users are due a digest, reads each user's public
feeds, drops posts already delivered to them, builds one EPUB, sends it from the
user's own sender address, and records post → revision → delivery in Convex.
Every collaborator is injected; fixtures use example.com feeds.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import random
import zipfile
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from io import BytesIO

import pytest

from substack_kindle import digest_run
from substack_kindle.digest_run import (
    MAX_FEED_BYTES,
    AlreadySent,
    ConvexHttp,
    UnsafeUrlError,
    check_public_https_url,
    is_already_sent,
    run_digests,
    safe_http_get,
    sign,
)

SECRET = "pipeline-test-secret-not-real"
NOW = datetime(2026, 11, 17, 6, 0, tzinfo=UTC)

FEED_A = b"""<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>Example A</title>
    <item>
      <title>Fresh post</title>
      <link>https://a.example.com/p/fresh</link>
      <guid>https://a.example.com/p/fresh</guid>
      <pubDate>Mon, 16 Nov 2026 12:00:00 GMT</pubDate>
      <content:encoded><![CDATA[<p>Fresh body.</p>]]></content:encoded>
    </item>
    <item>
      <title>Already sent</title>
      <guid>https://a.example.com/p/old</guid>
      <pubDate>Sun, 15 Nov 2026 12:00:00 GMT</pubDate>
      <content:encoded><![CDATA[<p>Old body.</p>]]></content:encoded>
    </item>
    <item>
      <title>Too old</title>
      <guid>https://a.example.com/p/ancient</guid>
      <pubDate>Mon, 02 Nov 2026 12:00:00 GMT</pubDate>
      <content:encoded><![CDATA[<p>Ancient.</p>]]></content:encoded>
    </item>
  </channel>
</rss>"""


def _target(**overrides):
    base = {
        "userId": "user1",
        "kindleEmail": "reader@kindle.com",
        "sender": "kindle+abcdefghijklmnopqrstuvwxyz@mail.example.com",
        "feedUrls": ["https://a.example.com/feed"],
        "deliveredKeys": ["https://a.example.com/p/old"],
        "lastDigestAt": None,
    }
    base.update(overrides)
    return base


class FakeConvex:
    def __init__(self, targets):
        self.targets = targets
        self.queries: list[tuple[str, dict]] = []
        self.mutations: list[tuple[str, dict]] = []
        self.texts: dict[str, str] = {}
        self.log: list[str] = []

    def action(self, path, args):
        self.log.append(path)
        if path == "newsletterText:signedStore":
            digest = hashlib.sha256(args["markdown"].encode()).hexdigest()
            self.texts[digest] = args["markdown"]
            return digest
        assert path == "newsletterText:signedReplay"
        if any(h not in self.texts for h in args["hashes"]):
            return None
        return [self.texts[h] for h in args["hashes"]]

    def stored(self, key, markdown="Stored body."):
        """Keep a text as an earlier run would have, and return its ref."""
        digest = hashlib.sha256(markdown.encode()).hexdigest()
        self.texts[digest] = markdown
        meta = {"title": "T", "publication": "A", "published": 1794895200000.0}
        return {"key": key, "hash": digest, **meta}

    def query(self, path, args):
        self.queries.append((path, args))
        return self.targets

    def mutation(self, path, args):
        self.log.append(path)
        self.mutations.append((path, args))
        return None


class FakeSender:
    def __init__(self, fail=False):
        self.calls: list[dict] = []
        self.fail = fail

    def __call__(self, **kwargs):
        self.calls.append(kwargs)
        if self.fail:
            raise RuntimeError("Resend returned HTTP 500")
        return "em_123"


def _run(convex, send, feeds=None):
    feeds = feeds or {"https://a.example.com/feed": FEED_A}
    return run_digests(
        convex=convex,
        secret=SECRET,
        http_get=lambda url: feeds[url],
        send=send,
        now=NOW,
        clock=lambda: NOW,
    )


# ---------------------------------------------------------------- signing


def test_sign_matches_the_shared_cross_language_vector():
    # Same vector as web/convex/digest.test.ts.
    assert (
        sign(SECRET, "digest-targets:1794900000000")
        == "06551f9c89e38106dcbf0eb1af9cb5ff8b1b5d7b75db5f842fedf98e1f998595"
    )


def test_targets_query_is_signed_with_issued_at():
    convex = FakeConvex([])
    _run(convex, FakeSender())
    path, args = convex.queries[0]
    assert path == "digest:targets"
    issued = int(args["issuedAt"])
    assert args["signature"] == sign(SECRET, f"digest-targets:{issued}")
    assert issued == int(NOW.timestamp() * 1000)


# ---------------------------------------------------------------- digest


def test_sends_only_new_posts_inside_the_window_from_the_users_sender():
    convex = FakeConvex([_target()])
    send = FakeSender()
    summary = _run(convex, send)

    assert summary.sent == 1 and summary.empty == 0 and summary.failed == 0
    call = send.calls[0]
    assert call["to"] == "reader@kindle.com"
    assert call["from_"] == "kindle+abcdefghijklmnopqrstuvwxyz@mail.example.com"
    assert call["epub_bytes"][:2] == b"PK"  # an EPUB (zip)
    import io
    import zipfile

    names = zipfile.ZipFile(io.BytesIO(call["epub_bytes"])).namelist()
    assert any(n.endswith("cover.jpg") for n in names)  # per-send cover (#78)
    assert call["idempotency_key"].startswith("digest-user1-")

    assert [m[0] for m in convex.mutations] == ["digest:beginDigest", "digest:recordDigest"]
    begin = convex.mutations[0][1]
    assert [ref["key"] for ref in begin["posts"]] == ["https://a.example.com/p/fresh"]
    path, args = convex.mutations[1]
    assert begin["digestKey"] == args["digestKey"]
    assert [p["key"] for p in args["posts"]] == ["https://a.example.com/p/fresh"]
    post = args["posts"][0]
    assert post["publication"] == "Example A"
    assert post["url"] == "https://a.example.com/p/fresh"
    assert len(post["hash"]) == 64
    issued = int(args["issuedAt"])
    expected = sign(SECRET, f"record-digest:user1:{args['digestKey']}:{issued}")
    assert args["signature"] == expected
    assert args["digestKey"] == call["idempotency_key"]


def test_nothing_new_marks_the_user_without_sending():
    convex = FakeConvex(
        [_target(deliveredKeys=["https://a.example.com/p/fresh", "https://a.example.com/p/old"])]
    )
    send = FakeSender()
    summary = _run(convex, send)
    assert summary.empty == 1 and send.calls == []
    path, args = convex.mutations[0]
    assert path == "digest:markNoDigest"
    assert args["signature"] == sign(SECRET, f"no-digest:user1:{int(args['issuedAt'])}")


def test_one_users_failure_does_not_stop_the_others_and_is_not_recorded():
    convex = FakeConvex([_target(), _target(userId="user2")])
    send = FakeSender(fail=True)
    summary = _run(convex, send)
    assert summary.failed == 2 and summary.sent == 0
    # A failed send is never recorded as delivered; only the pending marker is
    # written, so the next run retries this exact digest.
    assert {m[0] for m in convex.mutations} == {"digest:beginDigest"}


def test_digest_key_changes_when_the_post_set_changes():
    send = FakeSender()
    _run(FakeConvex([_target()]), send)
    _run(FakeConvex([_target(deliveredKeys=[])]), send)
    assert send.calls[0]["idempotency_key"] != send.calls[1]["idempotency_key"]


def test_refuses_a_sender_whose_local_part_matches_the_kindle_address():
    convex = FakeConvex([_target(sender="reader@mail.example.com")])
    summary = _run(convex, FakeSender())
    assert summary.failed == 1


def test_unreadable_feed_is_skipped_not_fatal():
    convex = FakeConvex(
        [_target(feedUrls=["https://a.example.com/feed", "https://b.example.com/feed"])]
    )
    send = FakeSender()
    feeds = {
        "https://a.example.com/feed": FEED_A,
        "https://b.example.com/feed": b"<html>not a feed",
    }
    summary = _run(convex, send, feeds)
    assert summary.sent == 1


# ---------------------------------------------------------------- URL safety


@pytest.mark.parametrize(
    "url",
    [
        "http://a.example.com/feed",
        "https://localhost/feed",
        "https://127.0.0.1/feed",
        "https://10.1.2.3/feed",
        "https://169.254.169.254/latest",
        "https://[::1]/feed",
        "file:///etc/passwd",
    ],
)
def test_unsafe_urls_are_refused(url):
    with pytest.raises(UnsafeUrlError):
        check_public_https_url(url, resolve=lambda host: ["93.184.216.34"])


def test_public_https_url_passes():
    check_public_https_url(
        "https://blog.bytebytego.com/feed", resolve=lambda host: ["93.184.216.34"]
    )


@pytest.mark.parametrize("address", ["169.254.169.254", "10.0.0.7", "127.0.0.1", "::1", "fd00::1"])
def test_a_public_name_that_resolves_to_a_private_address_is_refused(address):
    with pytest.raises(UnsafeUrlError, match="non-public"):
        check_public_https_url(
            "https://metadata.example.com/feed", resolve=lambda host: ["93.184.216.34", address]
        )


def test_an_unresolvable_host_is_refused():
    def fail(host):
        raise OSError("Name or service not known")

    with pytest.raises(UnsafeUrlError, match="resolve"):
        check_public_https_url("https://nope.example.com/feed", resolve=fail)


# ---------------------------------------------------------------- Convex HTTP


class _Resp:
    def __init__(self, status_code, body):
        self.status_code = status_code
        self._body = body

    def json(self):
        return self._body


def test_convex_http_posts_to_the_query_endpoint_and_unwraps_the_value():
    seen = {}

    def post(url, json, timeout):
        seen.update(url=url, json=json)
        return _Resp(200, {"status": "success", "value": [1, 2]})

    client = ConvexHttp("https://happy-otter-123.convex.cloud/", post)
    assert client.query("digest:targets", {"a": 1}) == [1, 2]
    assert seen["url"] == "https://happy-otter-123.convex.cloud/api/query"
    assert seen["json"] == {"path": "digest:targets", "args": {"a": 1}, "format": "json"}


def test_convex_http_raises_on_an_error_status():
    client = ConvexHttp(
        "https://x.convex.cloud",
        lambda url, json, timeout: _Resp(200, {"status": "error", "errorMessage": "Unauthorized"}),
    )
    with pytest.raises(RuntimeError, match="Unauthorized"):
        client.mutation("digest:recordDigest", {})


# ---------------------------------------------------------------- resilience


def test_all_feeds_unreadable_is_a_failure_not_an_empty_digest():
    convex = FakeConvex([_target()])
    send = FakeSender()

    def down(url):
        raise TimeoutError("timed out")

    summary = run_digests(
        convex=convex, secret=SECRET, http_get=down, send=send, now=NOW, clock=lambda: NOW
    )
    assert summary.failed == 1 and summary.empty == 0
    assert convex.mutations == []  # request and daily slot stay open for a retry


def test_feed_failures_never_log_the_url_or_error_text(capsys):
    secret_url = "https://b.example.com/feed?token=private-value"
    convex = FakeConvex([_target(feedUrls=["https://a.example.com/feed", secret_url])])

    def get(url):
        if url == secret_url:
            raise RuntimeError(f"boom {url}")
        return FEED_A

    run_digests(
        convex=convex, secret=SECRET, http_get=get, send=FakeSender(), now=NOW, clock=lambda: NOW
    )
    err = capsys.readouterr()
    assert "RuntimeError" in err.err
    assert "b.example.com" not in err.err + err.out
    assert "private-value" not in err.err + err.out
    assert "?token" not in err.err + err.out


def test_signatures_use_the_time_of_each_call_not_the_batch_start():
    convex = FakeConvex([_target()])
    ticks = iter([NOW, NOW, NOW, NOW.replace(minute=30)])  # targets, save, begin, record

    run_digests(
        convex=convex,
        secret=SECRET,
        http_get=lambda url: FEED_A,
        send=FakeSender(),
        now=NOW,
        clock=lambda: next(ticks),
    )
    _, args = convex.mutations[-1]
    later = int(NOW.replace(minute=30).timestamp() * 1000)
    assert int(args["issuedAt"]) == later
    assert args["signature"] == sign(SECRET, f"record-digest:user1:{args['digestKey']}:{later}")


def test_an_email_already_sent_on_an_earlier_run_is_recorded_not_failed():
    convex = FakeConvex([_target()])

    def send(**kwargs):
        raise AlreadySent()

    summary = _run(convex, send)
    assert summary.sent == 1 and summary.failed == 0
    assert convex.mutations[-1][0] == "digest:recordDigest"


def test_only_a_completed_idempotent_send_counts_as_already_sent():
    from substack_kindle.resend import ResendError

    assert is_already_sent(
        ResendError("Resend returned HTTP 409: invalid_idempotent_request: key reused")
    )
    # Still in flight: may yet fail, so it must stay a retryable failure.
    assert not is_already_sent(
        ResendError("Resend returned HTTP 409: concurrent_idempotent_requests: retry later")
    )
    assert not is_already_sent(ResendError("Resend returned HTTP 500: internal_server_error"))


NO_FEEDS = {"unused": b""}  # a replay that reads any feed fails on the missing URL


def test_texts_are_stored_before_the_digest_is_begun_and_the_refs_are_signed():
    convex = FakeConvex([_target()])
    _run(convex, FakeSender())

    assert convex.log == [
        "newsletterText:signedStore",
        "digest:beginDigest",
        "digest:recordDigest",
    ]
    args = convex.mutations[0][1]
    assert convex.texts[args["posts"][0]["hash"]].strip() == "Fresh body."
    key, issued = args["digestKey"], int(args["issuedAt"])
    signed = f"begin-digest:user1:{key}:{issued}:{digest_run._chunks_hash([args])}"
    assert args["signature"] == sign(SECRET, signed)
    # Same vector as web/convex/digest.test.ts.
    ref = {"key": "k", "hash": "h1", "title": 'café "☕"\u2028', "publication": "A"}
    chunk = {"digestKey": "d", "posts": [{**ref, "published": 1798374600123.0}]}
    vector = "223f7c12dd7be7e8e1b742a4e43ffaa7ae2a5c9fb887a92236f3239cba059c2f"
    assert digest_run._chunks_hash([chunk]) == vector


def test_a_failed_text_save_begins_and_sends_nothing():
    class Broken(FakeConvex):
        def action(self, path, args):
            raise RuntimeError("storage down")

    convex, send = Broken([_target()]), FakeSender()
    assert _run(convex, send).failed == 1
    assert (convex.mutations, send.calls) == ([], [])


def test_a_pending_digest_replays_its_stored_chunks_without_reading_feeds():
    convex = FakeConvex([])
    refs = [convex.stored("post-two", "Two."), convex.stored("post-one", "One.")]
    pending = {
        "digestKey": "saved-first",
        "posts": refs[:1],
        "remaining": [{"digestKey": "saved-second", "posts": refs[1:]}],
    }
    convex.targets = [_target(pendingDigest=pending)]
    send = FakeSender()

    assert _run(convex, send, NO_FEEDS).sent == 1
    assert [call["idempotency_key"] for call in send.calls] == ["saved-first", "saved-second"]
    assert [
        (path, [(p["key"], p["hash"]) for p in args["posts"]]) for path, args in convex.mutations
    ] == [
        ("digest:recordDigest", [("post-two", refs[0]["hash"])]),
        ("digest:recordDigest", [("post-one", refs[1]["hash"])]),
    ]


def test_a_replay_with_a_failing_feed_never_sends_a_saved_post_again():
    a, b = "https://a.example.com/feed", "https://b.example.com/feed"
    feed_b = FEED_A.replace(b"a.example.com", b"b.example.com")
    fresh = {"https://a.example.com/p/fresh", "https://b.example.com/p/fresh"}
    old = ["https://a.example.com/p/old", "https://b.example.com/p/old"]

    class RecordLost(FakeConvex):
        def mutation(self, path, args):
            super().mutation(path, args)
            if path == "digest:recordDigest" and len(self.mutations) == 2:
                raise RuntimeError("not committed")

    convex = RecordLost([_target(feedUrls=[a, b], deliveredKeys=old)])
    accepted: list[str] = []

    def send(*, idempotency_key, **kwargs):
        if idempotency_key in accepted:
            raise AlreadySent()
        accepted.append(idempotency_key)

    assert _run(convex, send, {a: FEED_A, b: feed_b}).failed == 1
    begun = convex.mutations[0][1]

    pending = {k: v for k, v in begun.items() if k not in ("userId", "issuedAt", "signature")}
    convex.targets = [_target(feedUrls=[a, b], deliveredKeys=old, pendingDigest=pending)]
    assert _run(convex, send, {a: FEED_A, b: b"<html>"}).sent == 1
    recorded = {p["key"] for p in convex.mutations[-1][1]["posts"]}
    assert recorded == fresh

    convex.targets = [_target(feedUrls=[a, b], deliveredKeys=[*old, *recorded])]
    assert _run(convex, send, {a: FEED_A, b: feed_b}).empty == 1
    assert accepted == [begun["digestKey"]]


def test_the_idempotency_key_changes_when_a_posts_text_changes():
    send = FakeSender()
    for feed in (FEED_A, FEED_A, FEED_A.replace(b"Fresh body.", b"Corrected body.")):
        _run(FakeConvex([_target()]), send, {"https://a.example.com/feed": feed})
    first, same, edited = [call["idempotency_key"] for call in send.calls]
    assert first == same != edited


def test_a_chunk_with_missing_text_is_retired_unsent_and_later_chunks_still_go():
    convex = FakeConvex([])
    gone = convex.stored("gone", "Purged.")
    pending = {
        "digestKey": "saved",
        "posts": [convex.stored("kept", "Kept."), gone],
        "remaining": [{"digestKey": "later", "posts": [convex.stored("last", "Last.")]}],
    }
    del convex.texts[gone["hash"]]
    convex.targets = [_target(pendingDigest=pending)]
    send = FakeSender()

    assert _run(convex, send, NO_FEEDS).sent == 1
    assert [call["idempotency_key"] for call in send.calls] == ["later"]
    assert [
        (args["digestKey"], [p["key"] for p in args["posts"]]) for _, args in convex.mutations
    ] == [("saved", []), ("later", ["last"])]


# ---------------------------------------------------------------- size budget


def test_epub_above_size_cap_fails_without_recording_delivery():
    """A single-post EPUB that still doesn't fit after compression must not be sent
    and must not record delivery — the post is retried on the next run.
    """
    convex = FakeConvex([_target()])
    send = FakeSender()
    # 512 bytes is smaller than any EPUB, so plan_send returns total_parts > 1.
    summary = run_digests(
        convex=convex,
        secret=SECRET,
        http_get=lambda url: FEED_A,
        send=send,
        now=NOW,
        clock=lambda: NOW,
        max_message_bytes=512,
    )
    assert summary.failed == 1
    assert summary.sent == 0
    assert len(send.calls) == 0
    recorded = [m for m in convex.mutations if m[0] == "digest:recordDigest"]
    assert len(recorded) == 0


FEED_TWO_FRESH = b"""<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>Example A</title>
    <item>
      <title>Post One</title>
      <link>https://a.example.com/p/post-one</link>
      <guid>https://a.example.com/p/post-one</guid>
      <pubDate>Mon, 16 Nov 2026 12:00:00 GMT</pubDate>
      <content:encoded><![CDATA[<p>Body one.</p>]]></content:encoded>
    </item>
    <item>
      <title>Post Two</title>
      <link>https://a.example.com/p/post-two</link>
      <guid>https://a.example.com/p/post-two</guid>
      <pubDate>Sun, 15 Nov 2026 12:00:00 GMT</pubDate>
      <content:encoded><![CDATA[<p>Body two.</p>]]></content:encoded>
    </item>
  </channel>
</rss>"""


def test_oversized_epub_is_split_at_post_boundaries_into_separate_valid_digests():
    """When multiple posts together exceed the message cap but each half fits, the
    runner sends them as two independent valid EPUBs (not byte fragments), each with
    its own delivery record, and checkpoints the entire sequence before any send.
    """
    from datetime import timedelta

    from substack_kindle.digest_run import _epub_to_send, _post_chunk_key
    from substack_kindle.rss_fetch import fetch_posts
    from substack_kindle.size_budget import ZIP_CONTENT_TYPE, _zip_bytes, base64_encoded_size

    # Independent bodies keep the joint book larger even after ZIP compression.
    rng = random.Random(77)
    feed = FEED_TWO_FRESH.replace(b"Body one.", rng.randbytes(8192).hex().encode()).replace(
        b"Body two.", rng.randbytes(8192).hex().encode()
    )
    posts = fetch_posts(
        lambda url: feed,
        feed_urls=["https://a.example.com/feed"],
        window_start=NOW - timedelta(days=7),
        window_end=NOW,
    )
    assert len(posts) == 2, "setup: need exactly two fresh posts"

    def smallest_encoded_size(chunk):
        key = _post_chunk_key("user1", chunk)
        epub, filename, _ = _epub_to_send(chunk, key, NOW, 100 * 1024 * 1024)
        return base64_encoded_size(min(len(epub), len(_zip_bytes(epub, filename))))

    single_size = max(smallest_encoded_size([p]) for p in posts)
    joint_size = smallest_encoded_size(posts)
    cap = (single_size + joint_size) // 2
    assert single_size < cap < joint_size

    convex = FakeConvex([_target(feedUrls=["https://a.example.com/feed"], deliveredKeys=[])])
    send = FakeSender()
    summary = run_digests(
        convex=convex,
        secret=SECRET,
        http_get=lambda url: feed,
        send=send,
        now=NOW,
        clock=lambda: NOW,
        max_message_bytes=cap,
    )

    assert summary.sent == 1 and summary.failed == 0
    # Two valid EPUBs sent — not byte-fragment filenames
    assert len(send.calls) == 2
    for call in send.calls:
        payload = call["epub_bytes"]
        assert base64_encoded_size(len(payload)) <= cap
        if call["content_type"] == ZIP_CONTENT_TYPE:
            assert call["filename"].endswith(".epub.zip")
            with zipfile.ZipFile(BytesIO(payload)) as archive:
                payload = archive.read(call["filename"].removesuffix(".zip"))
        else:
            assert call["filename"].endswith(".epub")
        with zipfile.ZipFile(BytesIO(payload)) as archive:
            assert archive.read("mimetype") == b"application/epub+zip"
    begins = [m for m in convex.mutations if m[0] == "digest:beginDigest"]
    records = [m for m in convex.mutations if m[0] == "digest:recordDigest"]
    assert len(begins) == 1 and len(records) == 2
    assert begins[0][1]["digestKey"] == send.calls[0]["idempotency_key"]
    [rest] = begins[0][1]["remaining"]
    assert rest["digestKey"] == send.calls[1]["idempotency_key"]
    assert [ref["key"] for ref in rest["posts"]] == ["https://a.example.com/p/post-one"]
    # Every post recorded exactly once across both chunks
    recorded_keys = {p["key"] for r in records for p in r[1]["posts"]}
    assert recorded_keys == {
        "https://a.example.com/p/post-one",
        "https://a.example.com/p/post-two",
    }


# ---------------------------------------------------------------- byte cap (finding #5)


_PUBLIC_RESOLVE = lambda host: ["93.184.216.34"]  # noqa: E731  — stub for SSRF check in tests


def _stream_resp(body: bytes):
    """Return a context-manager callable that yields a fake streaming response."""

    @asynccontextmanager
    async def _open_stream(url, *, timeout, follow_redirects):
        class _Resp:
            status_code = 200
            headers = {}

            def raise_for_status(self):
                pass

            async def aiter_bytes(self):
                yield body

        yield _Resp()

    return _open_stream


def test_safe_http_get_aborts_feed_mid_stream_not_after_full_buffer():
    """The cap is enforced incrementally: once MAX_FEED_BYTES cumulative bytes are
    received, the iterator is abandoned immediately — not after the full response
    is buffered.  A third chunk of 1 MiB must never be consumed."""
    third_chunk_requested = False

    @asynccontextmanager
    async def _oversized_chunked_stream(url, *, timeout, follow_redirects):
        nonlocal third_chunk_requested

        class _Resp:
            status_code = 200
            headers = {}

            def raise_for_status(self):
                pass

            async def aiter_bytes(self):
                yield b"x" * MAX_FEED_BYTES  # chunk 1 — at the cap
                yield b"x"  # chunk 2 — one byte over; must trigger abort here
                nonlocal third_chunk_requested
                third_chunk_requested = True  # pragma: no cover — must not reach
                yield b"x" * 1_000_000  # chunk 3 — must never be downloaded

        yield _Resp()

    with pytest.raises(UnsafeUrlError, match="size cap"):
        asyncio.run(
            safe_http_get(
                "https://feeds.example.com/rss",
                open_stream=_oversized_chunked_stream,
                resolve=_PUBLIC_RESOLVE,
            )
        )

    assert not third_chunk_requested, "streaming must abort before the third chunk"


def test_safe_http_get_rejects_a_response_exceeding_the_byte_cap():
    """A feed response larger than MAX_FEED_BYTES must raise UnsafeUrlError."""
    with pytest.raises(UnsafeUrlError, match="size cap"):
        asyncio.run(
            safe_http_get(
                "https://feeds.example.com/rss",
                open_stream=_stream_resp(b"x" * (MAX_FEED_BYTES + 1)),
                resolve=_PUBLIC_RESOLVE,
            )
        )


def test_safe_http_get_accepts_a_response_exactly_at_the_byte_cap():
    """A response exactly at the cap is allowed (boundary condition)."""
    result = asyncio.run(
        safe_http_get(
            "https://feeds.example.com/rss",
            open_stream=_stream_resp(b"x" * MAX_FEED_BYTES),
            resolve=_PUBLIC_RESOLVE,
        )
    )
    assert len(result) == MAX_FEED_BYTES


def test_safe_http_get_cancels_a_stalled_stream_and_closes_it(monkeypatch):
    monkeypatch.setattr(digest_run, "_FEED_TIMEOUT", 0.25)
    closed = False

    @asynccontextmanager
    async def stream(url, **kwargs):
        class Response:
            status_code = 200

            def raise_for_status(self):
                pass

            async def aiter_bytes(self):
                yield b"x"
                await asyncio.Event().wait()

        try:
            yield Response()
        finally:
            nonlocal closed
            closed = True

    with pytest.raises(TimeoutError):
        asyncio.run(
            safe_http_get(
                "https://feeds.example.com/rss", open_stream=stream, resolve=_PUBLIC_RESOLVE
            )
        )
    assert closed


def test_feed_budget_keeps_last_success_and_resumes_unchecked_feeds_next_run(monkeypatch):
    a, b = ("https://a.example.com/feed", "https://b.example.com/feed")
    ticks = iter([0, 60, 0, 60])
    monkeypatch.setattr(digest_run, "monotonic", lambda: next(ticks))
    convex = FakeConvex([_target(feedUrls=[b, a])])
    send = FakeSender()
    fetched = []

    def get(url):
        fetched.append(url)
        return FEED_A if url == a else FEED_TWO_FRESH

    def run():
        return run_digests(convex=convex, secret=SECRET, http_get=get, send=send, now=NOW)

    assert run().sent == 1
    assert fetched == [a]
    [(begin, args), (record, delivery)] = convex.mutations
    assert (begin, args["resumeAfter"], record) == ("digest:beginDigest", a, "digest:recordDigest")
    assert [p["key"] for p in delivery["posts"]] == ["https://a.example.com/p/fresh"]

    convex.targets = [_target(feedUrls=[b, a], feedResumeAfter=args["resumeAfter"])]
    convex.mutations.clear()
    assert run().sent == 1
    assert fetched == [a, b]
    assert "resumeAfter" not in convex.mutations[0][1]
    assert len(send.calls) == 2


# ---------------------------------------------------------------- content type (finding #7)


def test_send_receives_content_type_from_plan_send():
    """The content_type from plan_send must flow through to the send call.

    When the EPUB is small it stays as an EPUB, so content_type should be
    ``application/epub+zip``.  The key check is that the kwarg is present —
    the caller must not hard-code it.
    """
    from substack_kindle.size_budget import EPUB_CONTENT_TYPE

    convex = FakeConvex([_target()])
    send = FakeSender()

    _run(convex, send)

    assert send.calls, "expected at least one send call"
    call = send.calls[0]
    assert "content_type" in call, "send must receive a content_type kwarg"
    assert call["content_type"] == EPUB_CONTENT_TYPE


# ---------------------------------------------------------------- completeness line (SK-13)


def _feed(*posts):
    items = "".join(
        f"<item><title>{guid}</title><guid>{guid}</guid><pubDate>{date}</pubDate>"
        f"<description>Body {guid}.</description></item>"
        for guid, date in posts
    )
    return f'<rss version="2.0"><channel><title>A</title>{items}</channel></rss>'.encode()


def _front_page(call):
    with zipfile.ZipFile(BytesIO(call["epub_bytes"])) as book:
        return book.read("EPUB/frontmatter.xhtml").decode()


def test_line_counts_a_duplicate_once_and_a_paid_preview_as_a_post():
    feed = _feed(
        ("free", "Mon, 16 Nov 2026 01:00:00 GMT"),
        ("free", "Mon, 16 Nov 2026 01:00:00 GMT"),
        ("paid-preview", "Mon, 16 Nov 2026 02:00:00 GMT"),
    )
    convex, send = FakeConvex([_target(deliveredKeys=[])]), FakeSender()
    _run(convex, send, {"https://a.example.com/feed": feed})

    line = "2 new since your last digest, 2 included"
    assert line in _front_page(send.calls[0])
    assert convex.mutations[0][1]["note"] == line


def test_line_names_a_failed_feed_by_host_and_keeps_its_token_out(capsys):
    broken = "https://b.example.com/feed?token=private-value"
    convex = FakeConvex([_target(feedUrls=["https://a.example.com/feed", broken])])
    send = FakeSender()
    _run(convex, send, {"https://a.example.com/feed": FEED_A, broken: b"<html>"})

    page = _front_page(send.calls[0])
    assert "Could not read: b.example.com" in page and "private-value" not in page
    assert "b.example.com" not in capsys.readouterr().err


def test_posts_beyond_the_cap_wait_and_go_next_time_in_order():
    feed = _feed(*[(f"p{i:02}", f"Mon, 16 Nov 2026 00:{i:02}:00 GMT") for i in range(30)])
    feeds = {"https://a.example.com/feed": feed}
    convex, send = FakeConvex([_target(deliveredKeys=[])]), FakeSender()
    _run(convex, send, feeds)

    first = [ref["key"] for ref in convex.mutations[0][1]["posts"]]
    assert first == [f"p{i:02}" for i in range(25)]
    assert "30 new since your last digest, 25 included, 5 waiting" in _front_page(send.calls[0])

    convex.targets, convex.mutations = [_target(deliveredKeys=first)], []
    _run(convex, send, feeds)
    assert [r["key"] for r in convex.mutations[0][1]["posts"]] == [f"p{i}" for i in range(25, 30)]


def test_a_replayed_digest_shows_the_line_it_was_begun_with():
    convex, send = FakeConvex([]), FakeSender()
    note = "7 new since your last digest, 1 included, 6 waiting"
    pending = {"digestKey": "saved", "posts": [convex.stored("kept")], "note": note}
    convex.targets = [_target(pendingDigest=pending)]
    _run(convex, send, NO_FEEDS)

    assert note in _front_page(send.calls[0])


class StatefulConvex(FakeConvex):
    """One user whose state moves between runs the way web/convex/digest.ts moves it."""

    def __init__(self, feed_urls):
        super().__init__([_target(feedUrls=feed_urls, deliveredKeys=[])])
        self.lose_records = 0

    def mutation(self, path, args):
        super().mutation(path, args)
        user = self.targets[0]
        if path == "digest:recordDigest":
            if self.lose_records:
                self.lose_records -= 1
                raise RuntimeError("not committed")
            user["deliveredKeys"] += [p["key"] for p in args["posts"]]
            user["feedResumeAfter"] = user.pop("pendingDigest").get("resumeAfter")
            return
        user["digestCarry"] = args.get("carry")
        if path == "digest:beginDigest":
            names = ("digestKey", "posts", "note", "resumeAfter")
            user["pendingDigest"] = {k: args[k] for k in names if k in args}
        else:
            user["feedResumeAfter"] = args.get("resumeAfter")


def _posts(prefix, count, day=16):
    return [(f"{prefix}{i:02}", f"Mon, {day} Nov 2026 00:{i:02}:00 GMT") for i in range(count)]


def _lines(convex, runs, now=NOW):
    """Run once per feed set and return the first-page line of each run, None if unsent."""
    lines = []
    for feeds in runs:
        send = FakeSender()
        run_digests(
            convex=convex, secret=SECRET, http_get=feeds.__getitem__, send=send, now=now,
            clock=lambda: now,
        )
        page = _front_page(send.calls[0]) if send.calls else None
        lines.append(page and page.split("<h4>")[1].split("</h4>")[0])
    return lines


A, B = "https://a.example.com/feed", "https://b.example.com/feed"
FIRST_OVERFLOW = "30 new since your last digest, 25 included, 5 waiting"


def test_posts_already_reported_as_waiting_are_not_counted_as_new_again():
    old = _posts("p", 30)
    late = ("late", "Tue, 17 Nov 2026 01:00:00 GMT")
    quiet, busy = StatefulConvex([A]), StatefulConvex([A])

    assert _lines(quiet, [{A: _feed(*old)}] * 3) == [
        FIRST_OVERFLOW, "0 new since your last digest, 5 held over, 5 included", None,
    ]
    assert _lines(busy, [{A: _feed(*old)}, {A: _feed(*old, late)}]) == [
        FIRST_OVERFLOW, "1 new since your last digest, 5 held over, 6 included",
    ]


def test_held_over_posts_stay_held_over_through_a_replay_and_a_failing_feed():
    full = {A: _feed(*_posts("p", 30)), B: _feed()}
    a_down = {A: b"<html>", B: _feed(("b-new", "Tue, 17 Nov 2026 01:00:00 GMT"))}
    convex = StatefulConvex([A, B])
    convex.lose_records = 1

    assert _lines(convex, [full, a_down, a_down, full]) == [
        FIRST_OVERFLOW,
        FIRST_OVERFLOW,  # the replay
        "1 new since your last digest, 1 included. Could not read: a.example.com",
        "0 new since your last digest, 5 held over, 5 included",
    ]
    delivered = convex.targets[0]["deliveredKeys"]
    assert len(delivered) == len(set(delivered)) == 31


def test_a_sliced_pass_keeps_counts_right_and_says_what_is_unchecked(monkeypatch):
    monkeypatch.setattr(digest_run, "_USER_FEED_BUDGET", 0)
    feeds = {A: _feed(*_posts("a", 30)), B: _feed(*_posts("b", 3))}

    assert _lines(StatefulConvex([A, B]), [feeds] * 3) == [
        f"{FIRST_OVERFLOW}. Not checked yet: 1 feed",
        "3 new since your last digest, 3 included",
        "0 new since your last digest, 5 held over, 5 included. Not checked yet: 1 feed",
    ]


def test_a_feed_that_failed_in_an_earlier_slice_is_named_once(monkeypatch):
    monkeypatch.setattr(digest_run, "_USER_FEED_BUDGET", 0)
    feeds = {A: b"<html>", B: _feed(*_posts("b", 30))}

    assert _lines(StatefulConvex([A, B]), [feeds, feeds]) == [
        None, f"{FIRST_OVERFLOW}. Could not read: a.example.com",
    ]


def test_a_failure_nobody_was_told_about_is_dropped_once_the_feed_reads_again():
    broken = {A: _feed(), B: b"<html>"}
    fixed = {A: _feed(*_posts("a", 1)), B: _feed()}

    assert _lines(StatefulConvex([A, B]), [broken, fixed]) == [
        None, "1 new since your last digest, 1 included",
    ]


def test_the_carried_state_forgets_posts_that_left_the_window_and_holds_no_ids():
    convex = StatefulConvex([A])
    _lines(convex, [{A: _feed(*_posts("p", 30))}])
    begun = convex.mutations[0][1]
    assert len(json.loads(begun["carry"])["waiting"]) == 5 and "p29" not in begun["carry"]
    issued, digest = int(begun["issuedAt"]), hashlib.sha256(begun["carry"].encode()).hexdigest()
    signed = f"begin-digest:user1:{begun['digestKey']}:{issued}:{digest_run._chunks_hash([begun])}"
    assert begun["signature"] == sign(SECRET, f"{signed}:carry:{digest}")

    _lines(convex, [{A: _feed()}], now=datetime(2026, 11, 25, tzinfo=UTC))
    assert convex.targets[0]["digestCarry"] is None
