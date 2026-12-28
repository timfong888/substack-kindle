"""Keep digest post bodies in Convex so a replay never depends on the feed.

The runner calls ``save_texts`` for every post of a digest before it records the
digest as begun, keeps the returned refs with the pending chunk, and rebuilds a
pending chunk with ``load_posts``. Signing matches
``web/convex/newsletterText.ts``.
"""

from __future__ import annotations

import hashlib
import hmac
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Any, Protocol

from .rss_fetch import FetchedPost

SIGNED_STORE = "newsletterText:signedStore"
SIGNED_REPLAY = "newsletterText:signedReplay"

_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)


class ConvexActionClient(Protocol):
    def action(self, path: str, args: dict[str, Any]) -> Any: ...


def _call(
    convex: ConvexActionClient,
    path: str,
    args: dict[str, Any],
    *,
    message: str,
    secret: str,
    clock: Callable[[], datetime],
) -> Any:
    issued_at = (clock() - _EPOCH) // timedelta(milliseconds=1)
    signature = hmac.new(secret.encode(), f"{message}:{issued_at}".encode(), hashlib.sha256)
    # Convex v.number() is float64; Python ints would encode as int64.
    return convex.action(
        path, {**args, "issuedAt": float(issued_at), "signature": signature.hexdigest()}
    )


def save_texts(
    posts: list[FetchedPost],
    *,
    convex: ConvexActionClient,
    secret: str,
    clock: Callable[[], datetime] = lambda: datetime.now(UTC),
) -> list[dict[str, Any]]:
    """Store every post's Markdown and return one ref per post, in order."""
    refs = []
    for post in posts:
        digest = hashlib.sha256(post.markdown.encode()).hexdigest()
        _call(
            convex,
            SIGNED_STORE,
            {"markdown": post.markdown},
            message=f"store-text:{digest}",
            secret=secret,
            clock=clock,
        )
        refs.append(
            {
                "key": post.guid,
                "hash": digest,
                "title": post.title,
                "publication": post.sender,
                "published": float((post.published - _EPOCH) // timedelta(milliseconds=1)),
            }
        )
    return refs


def load_posts(
    refs: list[dict[str, Any]],
    *,
    convex: ConvexActionClient,
    secret: str,
    clock: Callable[[], datetime] = lambda: datetime.now(UTC),
) -> list[FetchedPost] | None:
    """Rebuild the posts behind ``refs``, or ``None`` if any stored text is gone.

    ``None`` is permanent: the caller retires the chunk instead of retrying it.
    Other failures raise.
    """
    hashes = [ref["hash"] for ref in refs]
    texts = _call(
        convex,
        SIGNED_REPLAY,
        {"hashes": hashes},
        message=f"replay-text:{','.join(hashes)}",
        secret=secret,
        clock=clock,
    )
    if texts is None:
        return None
    return [
        FetchedPost(
            guid=ref["key"],
            title=ref["title"],
            markdown=markdown,
            sender=ref["publication"],
            published=_EPOCH + timedelta(milliseconds=ref["published"]),
        )
        for ref, markdown in zip(refs, texts, strict=True)
    ]
