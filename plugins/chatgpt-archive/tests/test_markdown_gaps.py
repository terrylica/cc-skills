# /// script
# requires-python = ">=3.12"
# dependencies = ["pytest>=8.0.0"]
# ///
"""The Markdown carries every citation title verbatim and the verbatim tail of the last message.

Every conversation here is invented (fruit stalls and a made-up essay); none of it is a real owner's text.
Run: uv run tests/test_markdown_gaps.py
"""

from __future__ import annotations

import copy
import sys
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parent.parent / "skills" / "chatgpt-conversation-extract" / "scripts"
sys.path.insert(0, str(SCRIPTS))

from chatgpt_archive.completeness import check_archive  # noqa: E402
from chatgpt_archive.normalise import normalise  # noqa: E402
from chatgpt_archive.render_md import render_markdown  # noqa: E402

DOUBLE_SPACE_TITLE = "Dried Mangoes (Bulk)  – Le Marché Fictif"
PRODUCT_TITLE = "7 Best Mangoes For 2031"
CAROUSEL_TITLE = "Mango Carousel Pick Alpha"
GROUP_TITLE = "Grouped Mango Result Beta"
NOURL_TITLE = "Title Beside No Url Gamma"
TAIL = "。所以我们应当同时尊重果农的劳动与消费者的选择，并限制中间商的垄断。**"


def _msg(mid: str, role: str, parts: list, meta: dict | None = None, **kw) -> dict:
    return {
        "id": mid, "author": {"role": role, "metadata": {}}, "create_time": 1796300001.0, "update_time": 1796300001.0,
        "content": {"content_type": "text", "parts": parts}, "status": "finished_successfully", "end_turn": True,
        "weight": 1.0, "metadata": {"model_slug": "gpt-5", **(meta or {})}, "recipient": "all", **kw,
    }


def conversation(answer: str, meta: dict) -> dict:
    return {
        "title": "Invented mango conversation", "create_time": 1796300000.0, "update_time": 1796300005.0,
        "conversation_id": "00000000-0000-4000-8000-000000000001", "current_node": "a1",
        "mapping": {
            "root": {"id": "root", "message": None, "parent": None, "children": ["u1"]},
            "u1": {"id": "u1", "message": _msg("u1", "user", ["Which mangoes?"]), "parent": "root", "children": ["a1"]},
            "a1": {"id": "a1", "message": _msg("a1", "assistant", [answer], meta), "parent": "u1", "children": []},
        },
    }


def shapes_meta() -> dict:
    return {
        "content_references": [
            {"type": "grouped_webpages", "start_idx": 0, "end_idx": 1, "items": [
                {"url": "https://mango.example/a", "title": DOUBLE_SPACE_TITLE, "attribution": "Le Marché Fictif"},
            ]},
        ],
        "model_dil_v2": {"code": "x", "appData": {"componentResults": [
            {"url": "https://mango.example/p", "title": PRODUCT_TITLE, "price": "9.99"},  # product card: no source_* keys
            {"url": "https://mango.example/s", "title": "Shop Card Delta", "source_label": "Fictif Shop"},
        ]}},
        "genui_components": [
            {"type": "carousel", "entities": [{"ref": "r1"}], "items": [
                {"url": "https://mango.example/c", "title": CAROUSEL_TITLE, "source_name": "Carousel Press"},
            ]},
        ],
        "search_result_groups": [
            {"domain": "mango.example", "entries": [
                {"url": "https://mango.example/g", "title": GROUP_TITLE, "source_name": "Group Weekly", "source_label": "Group Label Epsilon"},
            ]},
        ],
    }


def _check(raw: dict):
    a = normalise(raw, {"mode": "backend"})
    md = render_markdown(a)
    return a, md, check_archive(a, markdown=md)


def _failed(report) -> set[str]:
    return {c.name for c in report.checks if not c.ok}


def test_every_citation_title_and_publisher_shape_reaches_the_markdown():
    a, md, report = _check(conversation("Plain answer.", shapes_meta()))
    for title in (DOUBLE_SPACE_TITLE, PRODUCT_TITLE, CAROUSEL_TITLE, GROUP_TITLE, "Shop Card Delta"):
        assert " ".join(title.split()) in " ".join(md.split()), title
    assert report.ok, [c for c in report.checks if not c.ok]


def test_one_url_named_by_two_records_shows_both_titles():
    meta = shapes_meta()
    meta["model_dil_v2"]["appData"]["componentResults"].append(
        {"url": "https://mango.example/a", "title": "Dried Mangoes (Bulk)", "source_name": "Le Marché Fictif"}
    )
    a, md, report = _check(conversation("Plain answer.", meta))
    line = next(x for x in md.splitlines() if "<https://mango.example/a>" in x and x.startswith("- Dried"))
    assert "Dried Mangoes (Bulk) – Le Marché Fictif" in line and line.count("Dried Mangoes (Bulk)") == 2
    assert report.ok, [c for c in report.checks if not c.ok]


def test_inline_cite_markers_leave_the_text_verbatim_and_are_listed_after_it():
    ans = "前文，同时<Cite refs={[\"turn0search0\"]} />限制。"
    meta = {"search_result_groups": [{"domain": "mango.example", "entries": [
        {"url": "https://mango.example/g", "title": GROUP_TITLE, "ref_id": {"turn_index": 0, "ref_type": "search", "ref_index": 0}}]}]}
    _, md, _ = _check(conversation(ans, meta))
    assert "前文，同时限制。" in md and "<Cite" not in md
    assert "after `前文，同时`: <https://mango.example/g>" in md


def test_title_is_rendered_whole_not_split_from_its_publisher():
    _, md, _ = _check(conversation("Plain answer.", shapes_meta()))
    assert "Dried Mangoes (Bulk) – Le Marché Fictif" in md


@pytest.mark.parametrize(
    "answer",
    [
        "前文。" + TAIL,
        "前文，<Cite refs={[\"turn0search0\"]} />同时" + TAIL,
        "前文。" + TAIL.replace("。", "。<Cite refs={[\"turn0search0\"]} />", 1),
        "前文。" + TAIL + "<Cite refs={[\"turn0search0\"]} />",
        "前文。\n\n" + TAIL[:20] + "<Cite refs={[\"turn0search0\"]} />" + TAIL[20:] + "\n",
    ],
)
def test_tail_of_a_cjk_answer_ending_in_bold_is_verbatim_in_the_markdown(answer: str):
    meta = {"search_result_groups": [{"domain": "mango.example", "entries": [
        {"url": "https://mango.example/g", "title": GROUP_TITLE, "ref_id": {"turn_index": 0, "ref_type": "search", "ref_index": 0}}]}]}
    a, md, report = _check(conversation(answer, meta))
    assert report.ok, [c for c in report.checks if not c.ok]
    assert TAIL in md or TAIL[:20] in md


WIDGET_TAIL = (
    "<WritingBlock><card><caption>小标题</caption><divider /><text>一些发明的文字</text></card>"
    "果农与买家。</WritingBlock>\n\n**结论：先看产地，再看价格，最后看口碑。**"
)


@pytest.mark.parametrize("cite", ["", "<Cite refs={[\"turn0search0\"]} />"])
def test_tail_spanning_a_fenced_widget_and_a_bold_paragraph_is_in_the_markdown(cite: str):
    answer = "前文介绍了很多发明的内容，" + cite + "接着是下面这个块。\n\n" + WIDGET_TAIL
    a, md, report = _check(conversation(answer, {}))
    assert a["nodes"]["a1"]["message"]["widgets"], "fixture must hold a widget"
    assert report.ok, [c for c in report.checks if not c.ok]
    assert "果农与买家。</WritingBlock>\n\n**结论：先看产地，再看价格，最后看口碑。**" in md


def test_check_fails_when_the_tail_after_a_widget_is_missing():
    a, md, _ = _check(conversation("前文。\n\n" + WIDGET_TAIL, {}))
    bad = md.replace("**结论：先看产地，再看价格，最后看口碑。**", "")
    assert "last message tail is in the Markdown" in _failed(check_archive(a, markdown=bad))


def test_check_fails_when_a_title_is_missing_from_the_markdown():
    a, md, _ = _check(conversation("Plain answer.", shapes_meta()))
    for title in (DOUBLE_SPACE_TITLE, PRODUCT_TITLE):
        bad = md.replace(" ".join(title.split()), "REDACTED")
        assert "every citation title and publisher is in the Markdown" in _failed(check_archive(a, markdown=bad)), title


def test_check_fails_when_the_tail_is_missing_from_the_markdown():
    a, md, _ = _check(conversation("前文。" + TAIL, {}))
    bad = md.replace(TAIL, TAIL[:-8])
    assert "last message tail is in the Markdown" in _failed(check_archive(a, markdown=bad))


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-q"]))
