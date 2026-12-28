"""Runner side of the stored newsletter text (web/convex/newsletterText.ts)."""

from __future__ import annotations

import hashlib
from datetime import UTC, datetime

from substack_kindle.rss_fetch import FetchedPost
from substack_kindle.stored_text import load_posts, save_texts

SECRET = "pipeline-test-secret-not-real"
NOW = datetime(2026, 12, 28, tzinfo=UTC)
MARKDOWN = "# Héllo\n\nStored body."
HASH = "0a62adf1cbdb5ce361ce718583f87748285f99b87005d67da993d6e49b070b97"
# Cross-language vectors: the same values are asserted in newsletterText.test.ts.
STORE_SIG = "4544855fe4b03de48dfedef395f7bf276d8865278d1357dcb2e69ea99216ee29"
REPLAY_SIG = "87336c8de3c04caf8a308cabe45ab8169d6a2797b7ee871b3f748b6e2471eb5b"


def _post(guid: str, markdown: str) -> FetchedPost:
    return FetchedPost(
        guid=guid,
        title=f"Title {guid}",
        markdown=markdown,
        sender="Pub",
        published=datetime(2026, 12, 27, 12, 30, 0, 123000, tzinfo=UTC),
    )


class FakeConvex:
    def __init__(self) -> None:
        self.texts: dict[str, str] = {}
        self.calls: list[tuple[str, dict]] = []

    def action(self, path: str, args: dict):
        self.calls.append((path, args))
        if path == "newsletterText:signedStore":
            digest = hashlib.sha256(args["markdown"].encode()).hexdigest()
            self.texts[digest] = args["markdown"]
            return digest
        assert path == "newsletterText:signedReplay"
        if any(h not in self.texts for h in args["hashes"]):
            return None
        return [self.texts[h] for h in args["hashes"]]


def _kwargs(convex: FakeConvex) -> dict:
    return {"convex": convex, "secret": SECRET, "clock": lambda: NOW}


def test_w4_save_stores_every_post_and_returns_refs_in_order() -> None:
    convex = FakeConvex()
    refs = save_texts([_post("a", MARKDOWN), _post("b", "second")], **_kwargs(convex))

    assert refs == [
        {
            "key": guid,
            "hash": digest,
            "title": f"Title {guid}",
            "publication": "Pub",
            "published": 1798374600123.0,
        }
        for guid, digest in (("a", HASH), ("b", hashlib.sha256(b"second").hexdigest()))
    ]
    assert sorted(convex.texts.values()) == sorted([MARKDOWN, "second"])
    assert convex.calls[0][1]["signature"] == STORE_SIG


def test_w5_load_rebuilds_the_same_posts_through_convex_only() -> None:
    convex = FakeConvex()
    posts = [_post("a", MARKDOWN), _post("b", "second")]
    refs = save_texts(posts, **_kwargs(convex))

    assert load_posts(refs, **_kwargs(convex)) == posts
    assert load_posts(refs[:1], **_kwargs(convex)) == posts[:1]
    assert convex.calls[-1][1]["signature"] == REPLAY_SIG


def test_w6_load_returns_none_when_a_text_is_missing() -> None:
    convex = FakeConvex()
    refs = save_texts([_post("a", MARKDOWN), _post("b", "second")], **_kwargs(convex))
    del convex.texts[HASH]

    assert load_posts(refs, **_kwargs(convex)) is None
