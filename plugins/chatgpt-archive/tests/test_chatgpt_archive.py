# /// script
# requires-python = ">=3.12"
# dependencies = ["pytest>=8.0.0"]
# ///
"""Tests for the chatgpt-archive extractor.

Oracles are measured facts about the saved example share (tests/fixtures/share-6b11b757.json.xz, ChatGPT's share
JSON from backend-api/share/<id>, fetched 2026-12-05; the same conversation the 2026-12-03 page held) and the
documented schema, not the extractor's own output. Offline, no network.

Run: uv run tests/test_chatgpt_archive.py   (or: uv run --with pytest pytest tests)
"""

from __future__ import annotations

import copy
import json
import lzma
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
SCRIPTS = HERE.parent / "skills" / "chatgpt-conversation-extract" / "scripts"
sys.path.insert(0, str(SCRIPTS))

from chatgpt_archive.completeness import check_archive  # noqa: E402
from chatgpt_archive.normalise import conversations_in, normalise, reconstruct_raw, sha256_of  # noqa: E402
from chatgpt_archive.render_md import pct, render_markdown  # noqa: E402
from chatgpt_archive.render import RenderError, browser_args, save_assets, turns_against_archive  # noqa: E402
from chatgpt_archive.share import FetchError, is_share_url, parse_share_json, share_url  # noqa: E402
from chatgpt_archive.widgets import code_spans, find_widgets, strip_code  # noqa: E402

SHARE_ID = "6b11b757-232c-83e8-8f03-b18885979ce2"
LAST_NODE = "9d3b0b11-6cda-46f9-90fd-f507b40d17a7"


def _share_json(short: str) -> str:
    return lzma.decompress((HERE / "fixtures" / f"share-{short}.json.xz").read_bytes()).decode("utf-8")


@pytest.fixture(scope="module")
def share_json() -> str:
    """The saved share JSON, exactly as fetched."""
    return _share_json("6b11b757")


@pytest.fixture(scope="module")
def raw(share_json: str) -> dict:
    return parse_share_json(share_json)


@pytest.fixture(scope="module")
def archive(raw: dict) -> dict:
    return normalise(raw, {"mode": "share", "url": f"https://chatgpt.com/share/{SHARE_ID}"})


@pytest.fixture(scope="module")
def backend() -> dict:
    return json.loads((HERE / "fixtures" / "backend-conversation.json").read_text())


# ── the share JSON ────────────────────────────────────────────────────────────────────────


def test_share_json_parser_rejects_what_is_not_a_conversation():
    for bad in ["not json", '{"x":1}', '[1,2]', '{"mapping":{}}']:
        with pytest.raises(FetchError):
            parse_share_json(bad)
    assert parse_share_json('{"mapping":{},"current_node":null}')["mapping"] == {}


def test_example_share_json_is_the_measured_conversation(raw: dict):
    assert raw["title"] == "Progressive Sampling Terms"
    assert raw["conversation_id"] == SHARE_ID
    assert len(raw["mapping"]) == 62
    assert raw["current_node"] == LAST_NODE


# ── widgets ───────────────────────────────────────────────────────────────────────────────


def test_widget_with_state_directives_and_arrow_function_attributes():
    text = (
        "Intro.\n\n"
        '{@body const [t,setT]=DIL.useState(65)}\n'
        '{@body const segs=[{s:0,e:12,v:42}]}\n'
        '<card gap={3}>\n  <title>Slider card</title>\n'
        '  <slider min={30} value={t} onChange={(v)=>setT(v)}/>\n'
        '  {#each segs as s}<rect x={s.s}/>{/each}\n</card>\n\nOutro.'
    )
    (w,) = find_widgets(text)
    assert w.title == "Slider card" and w.title_from == "title"
    assert len(w.state_sources) == 2 and w.state_sources[0].startswith("{@body const [t,setT]")
    assert w.source.endswith("</card>") and text[w.start : w.end] == w.source
    assert "onChange={(v)=>setT(v)}" in w.source and not w.errors


def test_widget_glued_to_a_sentence_is_still_found():
    text = 'between sampling methods. <box gap={2}>\n  <text>Random</text>\n</box>\n'
    (w,) = find_widgets(text)
    assert w.tags == ["box"] and w.source.startswith("<box gap={2}>")


def test_prose_elements_and_fenced_examples_are_not_widgets():
    text = '<text color="secondary">caption</text> and <Cite refs={["t1"]}/>\n\n```\n<card><title>example</title></card>\n```\n\nx < y and a <b c'
    assert find_widgets(text) == []


def test_unclosed_widget_is_reported_not_dropped():
    (w,) = find_widgets("<card gap={2}>\n<title>never closed</title>\n")
    assert w.errors and "never closed" in w.errors[0]
    assert w.source.startswith("<card")


# The shape found 2026-12-05 in the 276-node share of 2026-12-05 (two messages): the model opened a CodeBlock and closed it with a
# Markdown fence. ChatGPT showed it as code to the end of the answer, so it is code, not a widget that never closes.
CODEBLOCK_TEXT = (
    "## Add this clause to the project v3 prompt\n\n"
    '<CodeBlock language="markdown" editable>\n## Cryptography and Open Standards\n\nDo not require hashes.\n```\n\n'
    "One technical clarification: **hashing is not encryption**.\n\n<card>\n<title>shown as code too</title>\n</card>\n"
)


def test_codeblock_closed_by_a_stray_fence_is_code_to_the_end_not_a_widget():
    assert find_widgets(CODEBLOCK_TEXT) == []
    (span,) = code_spans(CODEBLOCK_TEXT)
    assert span == (CODEBLOCK_TEXT.index("<CodeBlock"), len(CODEBLOCK_TEXT))
    assert strip_code(CODEBLOCK_TEXT) == "## Add this clause to the project v3 prompt\n\n"


def test_codeblock_with_its_close_tag_ends_there_and_widgets_after_it_count():
    text = '<CodeBlock language="js">\n<card>example</card>\n</CodeBlock>\n\n<card>\n<title>Real</title>\n</card>'
    (w,) = find_widgets(text)
    assert w.title == "Real" and not w.errors


def test_check_counts_no_widget_markers_inside_a_codeblock(backend: dict):
    b = copy.deepcopy(backend)
    msg = next(n["message"] for n in b["mapping"].values() if n.get("message") and n["message"]["author"]["role"] == "assistant")
    msg["content"] = {"content_type": "text", "parts": [CODEBLOCK_TEXT]}
    a = normalise(b, {"mode": "backend"})
    report = check_archive(a, markdown=render_markdown(a))
    assert report.ok, [c for c in report.checks if not c.ok]


# ── witness-render: the guard, the assets, the turns ─────────────────────────────────────


def test_no_sandbox_is_refused_for_anything_but_a_share_url():
    assert browser_args(f"https://chatgpt.com/share/{SHARE_ID}", True) == ["--no-sandbox"]
    assert browser_args(f"https://chatgpt.com/share/{SHARE_ID}", False) == []
    for url in ["https://example.com/", f"https://chatgpt.com/c/{SHARE_ID}", f"http://chatgpt.com/share/{SHARE_ID}",
                f"https://chatgpt.com.evil.example/share/{SHARE_ID}", "file:///etc/passwd"]:
        with pytest.raises(RenderError, match="no-sandbox"):
            browser_args(url, True)
        assert browser_args(url, False) == []


def test_render_refuses_a_url_that_is_not_a_share(tmp_path: Path):
    from chatgpt_archive.render import render_share

    with pytest.raises(RenderError, match="share"):
        render_share("https://example.com/", tmp_path, no_sandbox=True)


def test_assets_are_saved_once_each_with_sha256_and_failures_listed(tmp_path: Path):
    import base64
    import hashlib

    png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")
    svg_uri = "data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E"
    turns = [
        {"message_id": "m1", "images": [{"tag": "img", "src": svg_uri, "width": 10, "height": 10},
                                        {"tag": "img", "src": "blob:https://chatgpt.com/x", "data": base64.b64encode(png).decode(), "mime": "image/png"},
                                        {"tag": "svg", "src": "inline-svg", "svg": '<svg xmlns="http://www.w3.org/2000/svg"><text>chart</text></svg>'}]},
        {"message_id": "m2", "images": [{"tag": "img", "src": svg_uri},
                                        {"tag": "img", "src": "https://chatgpt.com/backend-api/estuary/content?id=file_1", "error": "HTTP 403"}]},
    ]
    m = save_assets(turns, tmp_path)
    assert m["counts"] == {"image": 1, "inline-svg": 1, "svg-data-uri": 1}
    by_kind = {a["kind"]: a for a in m["assets"]}
    assert by_kind["svg-data-uri"]["message_ids"] == ["m1", "m2"], "one file per distinct source, every turn that shows it named"
    for a in m["assets"]:
        data = (tmp_path / a["file"]).read_bytes()
        assert hashlib.sha256(data).hexdigest() == a["sha256"] and len(data) == a["bytes"]
    assert by_kind["image"]["file"].endswith(".png") and by_kind["inline-svg"]["file"].endswith(".svg")
    assert m["failures"] == [{"src": "https://chatgpt.com/backend-api/estuary/content?id=file_1", "kind": "conversation-file", "message_id": "m2", "reason": "HTTP 403"}]
    assert json.loads((tmp_path / "assets" / "manifest.json").read_text())["failures"], "the manifest lists what could not be saved"
    (tmp_path / "assets" / "kept-by-someone-else.txt").write_text("x")
    save_assets(turns[:1], tmp_path)
    left = sorted(p.name for p in (tmp_path / "assets").iterdir())
    assert len(left) == 5 and "kept-by-someone-else.txt" in left, "a re-render replaces only its own files"


def test_rendered_turns_are_compared_with_the_archive(archive: dict):
    prompts = [archive["nodes"][t["user_node_id"]]["message"]["id"] for t in archive["turns"] if t["user_node_id"]]
    record = {"turns": [{"role": "user", "message_id": m} for m in prompts]}
    assert turns_against_archive(record, archive) == []
    short = {"turns": record["turns"][:-1] + [{"role": "assistant", "message_id": "not-in-archive"}]}
    problems = turns_against_archive(short, archive)
    assert any("was not rendered" in p for p in problems) and any("not a message in the archive" in p for p in problems)


# ── the example share (Mode A)────────────────────────────────────────────────────────────


def test_example_counts_match_the_page(archive: dict):
    s = archive["stats"]
    assert (s["nodes"], s["messages"]) == (62, 61)
    assert s["by_role"] == {"user": 4, "system": 14, "assistant": 30, "tool": 13}
    assert s["turns"] == 3, "one of the four user messages is the hidden 'Original custom instructions' stub"
    assert s["branches"] == 0 and archive["warnings"] == []
    assert archive["conversation"]["current_node"] == LAST_NODE
    assert archive["current_path"][-1] == LAST_NODE and len(archive["current_path"]) == 62


def test_example_is_lossless(archive: dict, raw: dict):
    assert sha256_of(reconstruct_raw(archive)) == sha256_of(raw) == archive["source"]["raw_sha256"]
    json.dumps(archive)  # serialisable


def test_widgets_listed_in_the_brief_survive_with_state_and_values(archive: dict):
    sources = [w["source"] for n in archive["nodes"].values() if n["message"] for w in n["message"]["widgets"]]
    blob = "\n".join(sources)
    for needle in [
        "Adaptive forecasting resolution",
        "{@body const [threshold,setThreshold]=DIL.useState(65)}",
        "{@body const segs=[{s:0,e:12,v:42},",
        "<slider min={30} max={95} step={5} value={threshold}",
        "Forecasting confidence at fine resolution",
        "Island 1",
        "Island 2",
        "Hypothetical predictive event timeline",
        "+14m",
        "+26m",
        "+46m",
        "Intelligent sampling allocation",
        "<segmented-control",
        "Low volatility, low directionality",
        "Physical time segmentation",
        "Level 1 — Volatility forecasting",
    ]:
        assert needle in blob, needle


def test_tables_and_citation_chips_survive(archive: dict):
    texts = "\n".join(n["message"]["text"] for n in archive["nodes"].values() if n["message"])
    assert "What it predicts" in texts and "| Variable |" in texts
    hosts = {re.sub(r"^https?://([^/]+)/.*", r"\1", s["url"]) for s in archive["sources"]}
    assert {"arxiv.org", "ideas.repec.org", "www.nber.org"} <= hosts


def test_every_assistant_message_has_model_and_time_and_cite_markers_resolve(archive: dict):
    for n in archive["nodes"].values():
        m = n["message"]
        if m and m["role"] == "assistant" and m["content_type"] == "text":
            assert m["create_time"] and m["create_time_iso_utc"]
        if m:
            for mk in m["cite_markers"]:
                assert not mk["unresolved"], (n["id"], mk)
    assert {n["message"]["model_slug"] for n in archive["nodes"].values() if n["message"] and n["message"]["model_slug"]} == {"gpt-6-2-thinking"}


def test_hidden_continuation_is_kept_and_marked(archive: dict):
    last = archive["nodes"][LAST_NODE]["message"]
    assert last["hidden"] and last["widgets"], "the last node is hidden but carries widgets: it must not be dropped"
    merged = [n["message"] for n in archive["nodes"].values() if n["message"] and n["message"]["merged_from"]]
    assert merged and all(len(m["merged_from"]) >= 2 for m in merged), "merged answers name the fragments they came from"


def test_completeness_check_passes_on_the_example(archive: dict, share_json: str):
    md = render_markdown(archive)
    report = check_archive(archive, share_json=share_json, markdown=md)
    failed = [c for c in report.checks if not c.ok]
    assert report.ok, failed
    assert len(report.checks) >= 25


def test_markdown_has_roles_times_in_pct_and_fenced_widgets(archive: dict):
    md = render_markdown(archive)
    assert "#### user · " in md and "PCT (UTC−7)" in md
    assert md.count("```dil") == archive["stats"]["widgets"]
    assert "{@body const [threshold,setThreshold]=DIL.useState(65)}" in md
    assert pct(1796321897.300776) == "2026-12-03 11:18:17 PCT (UTC−7)"


# ── the second acceptance share ───────────────────────────────────────────────────────────


def test_second_share_is_complete_with_measured_numbers():
    json2 = _share_json("6b11c074")
    a = normalise(parse_share_json(json2), {"mode": "share"})
    s = a["stats"]
    assert (s["nodes"], s["messages"], s["turns"], s["widgets"], s["unique_urls"]) == (33, 32, 1, 18, 367)
    assert s["by_role"] == {"user": 2, "system": 9, "assistant": 14, "tool": 7}
    assert a["conversation"]["title"] == "Volatility Trading Research Survey"
    report = check_archive(a, share_json=json2, markdown=render_markdown(a))
    assert report.ok, [c for c in report.checks if not c.ok]


# ── the check fails loudly ────────────────────────────────────────────────────────────────


def _failures(report) -> set[str]:
    return {c.name for c in report.checks if not c.ok}


def test_check_fails_when_a_widget_is_dropped(archive: dict, share_json: str):
    bad = copy.deepcopy(archive)
    for n in bad["nodes"].values():
        if n["message"] and n["message"]["widgets"]:
            n["message"]["widgets"].pop()
            break
    assert any("widget markers" in f for f in _failures(check_archive(bad, share_json=share_json)))


def test_check_fails_when_a_citation_url_is_dropped(archive: dict, share_json: str):
    bad = copy.deepcopy(archive)
    for n in bad["nodes"].values():
        if n["message"] and n["message"]["urls"]:
            n["message"]["urls"].pop(0)
            break
    assert any("citation URL" in f for f in _failures(check_archive(bad, share_json=share_json)))


def test_check_fails_when_the_last_message_is_dropped(archive: dict, share_json: str):
    bad = copy.deepcopy(archive)
    del bad["nodes"][LAST_NODE]
    bad["current_path"] = bad["current_path"][:-1]
    failures = _failures(check_archive(bad, share_json=share_json))
    assert any("node count" in f for f in failures) and any("lossless" in f for f in failures)


def test_check_fails_when_a_turn_or_a_message_is_dropped(archive: dict, share_json: str):
    bad = copy.deepcopy(archive)
    bad["turns"].pop()
    assert any("turn" in f for f in _failures(check_archive(bad, share_json=share_json)))
    bad2 = copy.deepcopy(archive)
    nid = next(i for i, n in bad2["nodes"].items() if n["message"] and n["message"]["role"] == "user")
    bad2["nodes"][nid]["message"] = None
    assert any("user message count" in f for f in _failures(check_archive(bad2, share_json=share_json)))


def test_check_fails_when_the_saved_share_json_and_archive_disagree(archive: dict, share_json: str):
    tampered = share_json.replace("Progressive Sampling Terms", "Progressive Sampling Terms!")
    assert tampered != share_json
    assert any("re-reading the saved share JSON" in f for f in _failures(check_archive(archive, share_json=tampered)))
    assert any("still parses" in f for f in _failures(check_archive(archive, share_json="<html>shell</html>")))


# ── Mode B: backend-shaped response, branches, assets ─────────────────────────────────────


def test_backend_response_branches_assets_and_unknown_fields(backend: dict):
    a = normalise(backend, {"mode": "backend"})
    assert a["current_path"] == ["root", "u1", "a1", "c1", "o1", "a2"]
    (br,) = a["branches"]
    assert br["kind"] == "alternate" and br["fork_node_id"] == "u1" and br["node_ids"] == ["a1b"]
    assert a["nodes"]["a1b"]["path_kind"] == "alternate" and a["nodes"]["a1b"]["branch_id"] == br["branch_id"]
    assert a["nodes"]["a2"]["on_current_path"] and not a["nodes"]["a1b"]["on_current_path"]
    last = a["nodes"]["a2"]["message"]
    assert last["content_type"] == "multimodal_text"
    assert [p["pointer"] for p in last["asset_pointers"]] == ["file-service://file-IMG000000001"]
    assert last["asset_pointers"][0]["file_id"] == "file-IMG000000001"
    assert last["attachments"][0]["name"] == "plot.png"
    assert "[image_asset_pointer: file-service://file-IMG000000001 640x480]" in last["text"]
    assert set(last["urls"]) == {"https://docs.python.org/3/library/math.html", "https://example.invalid/a.png"}
    assert a["nodes"]["c1"]["message"]["text"].startswith("import math")
    assert a["nodes"]["o1"]["message"]["role"] == "tool" and a["nodes"]["o1"]["message"]["text"] == "0.8414709848078965"
    assert a["conversation_raw"]["an_unknown_top_level_field"] == [1, 2, 3]
    assert last["raw"]["a_future_message_key"] == "kept" and last["raw"]["metadata"]["some_future_field"] == {"kept": True}
    assert sha256_of(reconstruct_raw(a)) == sha256_of(backend)
    report = check_archive(a, markdown=render_markdown(a))
    assert report.ok, [c for c in report.checks if not c.ok]
    md = render_markdown(a)
    assert "Branch alternate-1" in md and "Alternate regenerated answer" in md


def test_export_shapes_are_accepted(backend: dict):
    assert len(conversations_in(backend)) == 1
    assert len(conversations_in([backend, backend])) == 2
    assert len(conversations_in({"items": [backend]})) == 1
    with pytest.raises(Exception):
        conversations_in({"hello": "world"})


def test_missing_current_node_falls_back_and_says_so(backend: dict):
    b = copy.deepcopy(backend)
    del b["current_node"]
    a = normalise(b, {"mode": "export"})
    assert a["conversation"]["current_node"] in {"a2", "a1b"}
    assert any("current_node missing" in w for w in a["warnings"])


def test_nodes_without_parent_field_get_parents_from_children(backend: dict):
    b = copy.deepcopy(backend)
    for n in b["mapping"].values():
        n.pop("parent")
    a = normalise(b, {"mode": "share"})
    assert a["nodes"]["a2"]["parent_id"] == "o1" and a["current_path"][0] == "root"
    assert sha256_of(reconstruct_raw(a)) == sha256_of(b), "parent must stay absent when the source omitted it"


# ── share URL and privacy of the fixture ─────────────────────────────────────────────────


def test_share_url_validation():
    assert share_url(SHARE_ID)[0] == f"https://chatgpt.com/share/{SHARE_ID}"
    assert share_url(f"https://chatgpt.com/share/e/{SHARE_ID}")[1] == SHARE_ID
    for bad in ["http://chatgpt.com/share/" + SHARE_ID, "https://evil.example/share/" + SHARE_ID, "https://chatgpt.com/c/" + SHARE_ID]:
        with pytest.raises(FetchError):
            share_url(bad)
    for bad in [f"https://chatgpt.com/share/{SHARE_ID}/../../c/x", "https://" + "user" + "@" + f"chatgpt.com/share/{SHARE_ID}", f"https://chatgpt.com:8443/share/{SHARE_ID}"]:
        assert not is_share_url(bad), bad


def test_share_json_holds_nothing_about_the_fetching_client(share_json: str):
    for needle in ["cfConnectingIp", "cfIpLatitude", "cfIpCity", "userRegion", "WebAnonymousCookieID", "userAgent", "client-ip"]:
        assert needle not in share_json, needle
    assert not re.search(r'"ip":"\d', share_json)
    assert not re.search(r"\bua-[0-9a-f]{8}-", share_json)


def test_fixture_emails_are_only_public_paper_authors(raw: dict):
    emails = set(re.findall(r"[\w.+-]+@[\w-]+\.[\w.-]*[a-z]", json.dumps(raw)))
    assert emails and all(re.search(r"\.(edu|ac\.il|fi|it)$", e) for e in emails), emails


# ── Mode B page function (needs bun; skipped without it) ─────────────────────────────────


@pytest.mark.skipif(shutil.which("bun") is None, reason="bun not installed")
@pytest.mark.parametrize("cfg", [{"ids": ["x"], "all": False, "max": 0, "delayMs": 0, "files": False},
                                 {"ids": [], "all": True, "max": 0, "delayMs": 0, "files": True}])
def test_page_function_never_leaks_the_token(cfg: dict):
    proc = subprocess.run(
        ["bun", str(HERE / "harness_page_export.js"), str(SCRIPTS / "page_export.js"), str(HERE / "fixtures" / "backend-conversation.json"), json.dumps(cfg)],
        capture_output=True, text=True, check=True, timeout=60,
    )
    out = json.loads(proc.stdout.strip().splitlines()[-1])
    assert out["token_in_output"] is False and out["token_only_in_bearer"] is True and out["account_header_sent"] is True
    assert out["status"]["ok"] is True and out["status"]["conversations"] == 1
    assert out["saved"][0].startswith("chatgpt-export-") and out["saved"][0].endswith(".json")
    assert all(u.startswith(("/api/auth/session", "/backend-api/", "https://files.invalid")) for u in out["urls"])
    if cfg["files"]:
        assert out["status"]["files"] == 1 and any(s.startswith("file-IMG000000001-") for s in out["saved"])


def test_page_function_source_has_no_logging_or_storage_of_the_token():
    src = (SCRIPTS / "page_export.js").read_text()
    code = re.sub(r"//.*", "", src)
    assert "console." not in code and "localStorage" not in code and "sessionStorage" not in code
    assert not re.search(r"status\.[a-z_]+\s*=\s*[^;]*token", code)
    uses = [ln.strip() for ln in code.splitlines() if re.search(r"\btoken\b", ln)]
    assert all(("let token" in ln) or ("token = " in ln) or ("!token" in ln) or ('"Bearer " + token' in ln) for ln in uses), uses


@pytest.mark.skipif(shutil.which("bun") is None, reason="bun not installed")
@pytest.mark.parametrize("files", [False, True])
def test_capture_delivers_when_the_anchor_click_is_a_noop(tmp_path: Path, files: bool):
    """The owner's Chrome asks where to save: a real click opens a dialog nobody answers. The wrapper keeps the Blobs instead."""
    steps = tmp_path / "steps.json"
    argv = ["page-script", "--id", "cid-1", "--out", str(steps), "--delay-ms", "0"] + (["--files", "--max-bytes", "1000000"] if files else [])
    assert subprocess.run([sys.executable, str(SCRIPTS / "chatgpt_extract.py"), *argv], capture_output=True, text=True).returncode == 0
    proc = subprocess.run(["bun", str(HERE / "harness_capture.js"), str(steps), str(HERE / "fixtures" / "backend-conversation.json")], capture_output=True, text=True, check=True, timeout=60)
    lines = proc.stdout.strip().splitlines()
    info = json.loads(lines[-1].removeprefix("HARNESS "))
    assert info["real_clicks"] == 0, "the real click must never run: it opens the Save dialog"
    assert info["bearer_in_result"] is False  # no token, no "Bearer", no JWT prefix anywhere in what is delivered
    out_file = tmp_path / "run.out"
    out_file.write_text("[1] browser_run_code_unsafe: ok\n### Result\n" + lines[-2] + "\n", encoding="utf-8")  # as mcp-drive prints it
    out = tmp_path / "out"
    r = subprocess.run([sys.executable, str(SCRIPTS / "chatgpt_extract.py"), "collect", str(out_file), "--out", str(out)], capture_output=True, text=True)
    exports = list(out.glob("chatgpt-export-*.json"))
    assert len(exports) == 1 and not list(out.glob("*.jpg")), "only the export's own Blob is written, not the page's JPEG"
    text = exports[0].read_text(encoding="utf-8")
    assert "eyJhbGciOi" not in text and "Bearer" not in text
    assert json.loads(text)[0]["conversation_id"] == "cid-1"
    st = json.loads((out / "status.json").read_text())
    assert st["saved"][0] == exports[0].name and len(st["saved"]) == (2 if files else 1)
    if not files:
        assert r.returncode == 0 and "DELIVERED" in r.stdout, r.stdout + r.stderr
        return
    wav = (out / "files").glob("file_000000AAAA-voice_note.wav")
    (wav_path,) = list(wav)
    assert wav_path.read_bytes() == bytes(i % 256 for i in range(70000)), "binary bytes survive base64 intact"
    (entry,) = json.loads((out / "files" / "index.json").read_text())
    assert entry["pointers"] == ["sediment://file_000000AAAA"] and entry["mime_type"] == "audio/wav" and entry["bytes"] == 70000
    reasons = {sk["pointer"]: sk["reason"] for sk in st["files_skipped"]}
    assert "max-bytes" in reasons["sediment://file_000000BIG0"] and "no download endpoint" in reasons["sandbox:///mnt/data/x.csv"]
    assert st["files"] == 1 and len(st["saved"]) == 2
    assert any("conversation_id=cid-1&inline=false" in u for u in info["urls"])
    # the fixture's own file-service pointer 404s in this mock: that is an error, so the run is not reported as complete
    assert st["errors"] == [{"step": "file", "id": "file-IMG000000001", "error": "HTTP 404"}]
    assert r.returncode == 1 and "NOT DELIVERED IN FULL" in r.stdout and "file-IMG000000001" in r.stdout


def test_collect_does_not_claim_a_file_that_was_not_delivered(tmp_path: Path):
    res = {"status": {"ok": False, "saved": [], "errors": [{"step": "deliver", "error": "not delivered: chatgpt-export-x.json"}]}, "delivered": []}
    f = tmp_path / "run.out"
    f.write_text("[1] browser_run_code_unsafe: ok\n" + json.dumps(json.dumps(res)) + "\n", encoding="utf-8")
    r = subprocess.run([sys.executable, str(SCRIPTS / "chatgpt_extract.py"), "collect", str(f), "--out", str(tmp_path / "o")], capture_output=True, text=True)
    assert r.returncode == 1 and "saved: []" in r.stdout and "NOT DELIVERED" in r.stdout
    assert not list((tmp_path / "o").glob("chatgpt-export-*"))


def test_collect_rejects_truncated_output_and_path_names(tmp_path: Path):
    f = tmp_path / "run.out"
    f.write_text('[1] browser_run_code_unsafe: ok\n"{\\"status\\":{\\"ok\\":tr', encoding="utf-8")
    run = lambda src: subprocess.run([sys.executable, str(SCRIPTS / "chatgpt_extract.py"), "collect", str(src), "--out", str(tmp_path / "o")], capture_output=True, text=True)  # noqa: E731
    assert run(f).returncode == 3
    evil = {"status": {"ok": True, "saved": ["x"], "errors": []}, "delivered": [{"name": "../../escape.json", "mime_type": "application/json", "bytes": 2, "encoding": "utf8", "data": "[]"}]}
    f.write_text(json.dumps(json.dumps(evil)) + "\n", encoding="utf-8")
    assert run(f).returncode == 0
    assert (tmp_path / "o" / "escape.json").exists() and not (tmp_path.parent / "escape.json").exists()


# ── CLI ───────────────────────────────────────────────────────────────────────────────────


def test_cli_share_from_saved_json_and_check(tmp_path: Path, share_json: str):
    page = tmp_path / "share.json"
    page.write_text(share_json, encoding="utf-8")
    out = tmp_path / "out"
    run = lambda *a: subprocess.run([sys.executable, str(SCRIPTS / "chatgpt_extract.py"), *a], capture_output=True, text=True, timeout=120)  # noqa: E731
    r = run("share", SHARE_ID, "--json", str(page), "--out", str(out))
    assert r.returncode == 0, r.stdout + r.stderr
    assert "RESULT: COMPLETE" in r.stdout
    assert {p.name for p in out.iterdir()} == {"conversation.json", "conversation.md", "share.json", "check.json"}
    assert (out / "share.json").read_text(encoding="utf-8") == share_json, "the share JSON is stored exactly as fetched"
    src = json.loads((out / "conversation.json").read_text())["source"]
    assert src["endpoint"] == f"https://chatgpt.com/backend-api/share/{SHARE_ID}" and src["share_id"] == SHARE_ID
    assert run("check", str(out)).returncode == 0
    doc = json.loads((out / "conversation.json").read_text())
    doc["nodes"].pop(LAST_NODE)
    (out / "conversation.json").write_text(json.dumps(doc))
    bad = run("check", str(out))
    assert bad.returncode == 1 and "FAIL" in bad.stdout and "INCOMPLETE" in bad.stdout


def test_cli_normalise_backend_file_and_zip(tmp_path: Path):
    import zipfile

    src = HERE / "fixtures" / "backend-conversation.json"
    run = lambda *a: subprocess.run([sys.executable, str(SCRIPTS / "chatgpt_extract.py"), *a], capture_output=True, text=True, timeout=120)  # noqa: E731
    r = run("normalise", str(src), "--out", str(tmp_path / "a"))
    assert r.returncode == 0 and "COMPLETE" in r.stdout, r.stdout + r.stderr
    z = tmp_path / "export.zip"
    with zipfile.ZipFile(z, "w") as zf:
        zf.writestr("conversations-000.json", "[" + src.read_text() + "]")
        zf.writestr("user.json", '{"email":"nobody@example.invalid"}')
    r = run("normalise", str(z), "--mode", "export", "--out", str(tmp_path / "b"))
    assert r.returncode == 0, r.stdout + r.stderr
    assert (tmp_path / "b" / "11111111-2222-3333-4444-555555555555" / "conversation.json").exists()


def test_cli_normalise_does_not_let_a_conversation_id_choose_the_path(tmp_path: Path, backend: dict):
    evil = copy.deepcopy(backend)
    evil["conversation_id"] = "../../escaped"
    src = tmp_path / "in.json"
    src.write_text(json.dumps(evil))
    out = tmp_path / "a" / "b" / "out"
    r = subprocess.run([sys.executable, str(SCRIPTS / "chatgpt_extract.py"), "normalise", str(src), "--out", str(out)], capture_output=True, text=True)
    assert r.returncode == 0, r.stdout + r.stderr
    assert not (tmp_path / "a" / "escaped").exists() and not (tmp_path / "escaped").exists()
    assert [p.name for p in out.iterdir()] == ["______escaped"]


def test_cli_page_script_writes_mcp_drive_steps(tmp_path: Path):
    out = tmp_path / "steps.json"
    r = subprocess.run([sys.executable, str(SCRIPTS / "chatgpt_extract.py"), "page-script", "--id", "abc-1", "--out", str(out)], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    steps = json.loads(out.read_text())
    assert [s["tool"] for s in steps] == ["browser_navigate", "browser_run_code_unsafe"]
    fn = steps[1]["args"]["code"]
    assert '"ids": ["abc-1"]' in fn and fn.lstrip().startswith("async (page) =>") and "/*CONFIG*/" not in fn and "/*PAGEFN*/" not in fn
    assert "HTMLAnchorElement.prototype.click" in fn and not steps[1].get("quiet")


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-q", *sys.argv[1:]]))
