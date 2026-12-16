"""AC-14: digest EPUB structure (docs/specs/substack-kindle-mvp.md).

Black-box: build an EPUB from fixture posts and inspect only the bytes.
Run: uv run pytest tests/acceptance/test_digest_epub.py -v
"""

from __future__ import annotations

import io
import zipfile
from datetime import date

import pytest
from bs4 import BeautifulSoup
from ebooklib import epub

from substack_kindle.digest_title import format_digest_title
from substack_kindle.job_epub import JobSection, build_job_epub

pytestmark = pytest.mark.filterwarnings("ignore::bs4.XMLParsedAsHTMLWarning")

DIGEST_DATE = date(2026, 12, 8)
BOOK_TITLE = format_digest_title(DIGEST_DATE, DIGEST_DATE)

# 3 posts across 2 publications, interleaved so grouping has to reorder.
SECTIONS = [
    JobSection(title="Alpha One", markdown="# Alpha heading\n\nBody one.", sender="Pub A"),
    JobSection(title="Beta One", markdown="Body two.", sender="Pub B"),
    JobSection(title="Alpha Two", markdown="Body three.", sender="Pub A"),
]


def _build() -> zipfile.ZipFile:
    data = build_job_epub(SECTIONS, book_title=BOOK_TITLE, subtitle="Daily digest")
    return zipfile.ZipFile(io.BytesIO(data))


def _soup(zf: zipfile.ZipFile, suffix: str) -> BeautifulSoup:
    name = next(n for n in zf.namelist() if n.endswith(suffix))
    return BeautifulSoup(zf.read(name), "html.parser")


def _toc_tree(zf: zipfile.ZipFile) -> list[tuple[str, list]]:
    """Nested (label, children) pairs from the EPUB3 toc nav."""
    nav = _soup(zf, "nav.xhtml").find("nav", attrs={"epub:type": "toc"})

    def walk(ol) -> list[tuple[str, list]]:
        out = []
        for li in ol.find_all("li", recursive=False):
            label = li.find(["a", "span"], recursive=False)
            sub = li.find("ol", recursive=False)
            out.append((label.get_text(strip=True), walk(sub) if sub else []))
        return out

    return walk(nav.find("ol"))


def _chapter_files(zf: zipfile.ZipFile) -> list[str]:
    return sorted(n for n in zf.namelist() if "section_" in n)


def test_first_page_shows_the_digest_date():
    zf = _build()
    opf = _soup(zf, "content.opf")
    first_idref = opf.find("spine").find("itemref")["idref"]
    href = opf.find("item", id=first_idref)["href"]
    first_page = BeautifulSoup(zf.read(f"EPUB/{href}"), "html.parser").get_text()
    assert "December 8" in first_page and "2026" in first_page


def test_toc_groups_every_post_title_under_its_publication():
    tree = _toc_tree(_build())
    assert [label for label, _ in tree] == ["Pub A", "Pub B"]
    titles = {label: [child for child, _ in kids] for label, kids in tree}
    assert titles["Pub A"] == ["Alpha One", "Alpha Two"]
    assert titles["Pub B"] == ["Beta One"]


def test_each_chapter_has_exactly_one_h1_the_article_title():
    zf = _build()
    chapters = _chapter_files(zf)
    assert len(chapters) == len(SECTIONS)
    for name in chapters:
        h1s = BeautifulSoup(zf.read(name), "html.parser").find_all("h1")
        assert len(h1s) == 1, name
        assert "article-title" in h1s[0].get("class", []), name


def test_newsletters_own_h1_becomes_h2():
    zf = _build()
    chapters = [BeautifulSoup(zf.read(n), "html.parser") for n in _chapter_files(zf)]
    with_heading = [c for c in chapters if "Alpha heading" in c.get_text()]
    assert len(with_heading) == 1
    h2 = with_heading[0].find("h2", string="Alpha heading")
    assert h2 is not None
    assert all("Alpha heading" not in h.get_text() for h in with_heading[0].find_all("h1"))


def test_chapters_keep_the_given_order_only_the_toc_is_grouped():
    zf = _build()
    titles = [
        BeautifulSoup(zf.read(n), "html.parser").find("h1").get_text()
        for n in sorted(_chapter_files(zf), key=lambda n: int(n.split("_")[-1].split(".")[0]))
    ]
    assert titles == ["Alpha One", "Beta One", "Alpha Two"]


def test_ncx_group_entry_points_at_its_first_post():
    """Kindle reads toc.ncx: a group must link to a real chapter, its first post."""
    zf = _build()
    ncx = BeautifulSoup(zf.read("EPUB/toc.ncx"), "html.parser")
    srcs = {
        p.find("navlabel").get_text(strip=True): p.find("content")["src"]
        for p in ncx.find_all("navpoint")
    }
    assert srcs["Pub A"] == srcs["Alpha One"] != ""
    assert srcs["Pub B"] == srcs["Beta One"] != ""


def test_ebooklib_parses_the_toc_grouped_by_publication(tmp_path):
    """AC-14 via the reader-facing parser named in the test plan."""
    path = tmp_path / "digest.epub"
    path.write_bytes(build_job_epub(SECTIONS, book_title=BOOK_TITLE, subtitle="Daily digest"))
    toc = epub.read_epub(str(path)).toc

    def label(node):
        return (node[0] if isinstance(node, tuple) else node).title

    groups = {
        label(node): [label(c) for c in node[1] if label(c) in {s.title for s in SECTIONS}]
        for node in toc
        if isinstance(node, tuple)
    }
    assert groups == {"Pub A": ["Alpha One", "Alpha Two"], "Pub B": ["Beta One"]}
