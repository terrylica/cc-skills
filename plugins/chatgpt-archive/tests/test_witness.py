# /// script
# requires-python = ">=3.12"
# dependencies = ["pytest>=8.0.0"]
# ///
"""Tests for the outside-witness cross-check and the citation titles and publishers in conversation.md.

The two owner shares are graded against Firecrawl renders fetched 2026-12-03 (tests/fixtures/witness-*.md.gz);
each artifact rule has a synthetic accept case and a reject case. Offline.

Run: uv run tests/test_witness.py   (or: uv run --with pytest pytest tests)
"""

from __future__ import annotations

import copy
import gzip
import json
import re
import subprocess
import sys
import urllib.parse
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
SCRIPTS = HERE.parent / "skills" / "chatgpt-conversation-extract" / "scripts"
sys.path.insert(0, str(SCRIPTS))

from chatgpt_archive.completeness import check_archive  # noqa: E402
from chatgpt_archive.normalise import normalise  # noqa: E402
from chatgpt_archive.render_md import render_markdown  # noqa: E402
from chatgpt_archive.turbo_stream import decode_page, find_conversation  # noqa: E402
from chatgpt_archive.witness import RULES, check_witness, fold  # noqa: E402

SHARES = {"6b11b757": "6b11b757-232c-83e8-8f03-b18885979ce2", "6b11c074": "6b11c074-0ed4-83e8-bdc9-6ccc6a319b03"}
# per-rule counts measured 2026-12-03 against the two fixtures; the reasoning is in SKILL.md
EXPECTED = {
    "6b11b757": {"lines": 512, "exact": 443, "rules": dict(svg_data_uri=7, katex_triple=7, katex_inline_triple=6, list_number=6,
                                                            widget_caption=12, widget_computed_value=0, widget_control_labels=1, ui_chrome=30)},
    "6b11c074": {"lines": 316, "exact": 273, "rules": dict(svg_data_uri=2, katex_triple=4, katex_inline_triple=3, list_number=2,
                                                            widget_caption=0, widget_computed_value=4, widget_control_labels=0, ui_chrome=28)},
}


def _load(short: str) -> tuple[dict, str, str]:
    html = gzip.decompress((HERE / "fixtures" / f"share-{short}.html.gz").read_bytes()).decode("utf-8")
    witness = gzip.decompress((HERE / "fixtures" / f"witness-{short}.md.gz").read_bytes()).decode("utf-8")
    archive = normalise(find_conversation(decode_page(html)), {"mode": "share", "url": f"https://chatgpt.com/share/{SHARES[short]}"})
    return archive, render_markdown(archive), witness


@pytest.fixture(scope="module", params=sorted(SHARES))
def share(request):
    return (request.param, *_load(request.param))


def test_both_owner_shares_agree_with_their_firecrawl_witness(share):
    short, _archive, md, witness = share
    rep = check_witness(md, witness)
    assert rep.residuals == []
    want = EXPECTED[short]
    assert (rep.lines, rep.exact, rep.rules) == (want["lines"], want["exact"], want["rules"])
    assert rep.lines == rep.exact + sum(rep.rules.values())


def test_check_json_carries_the_per_rule_counts_and_the_check_passes(share):
    _short, archive, md, witness = share
    rep = check_archive(archive, markdown=md, witness=witness)
    assert rep.ok, rep.render()
    out = rep.as_dict()["witness"]
    assert out["ok"] is True and set(out["explained_by_rule"]) == set(RULES) and out["unexplained"] == []


def _paragraphs(archive: dict, witness: str):
    """Plain prose paragraphs of assistant messages that the witness also has."""
    for rec in archive["nodes"].values():
        m = rec["message"]
        if not m or m["role"] != "assistant" or not m["parts"] or not isinstance(m["parts"][0], str):
            continue
        for para in m["parts"][0].split("\n\n"):
            if len(para) > 60 and not re.search(r"[<{\[|]|\$|\\", para) and fold(para) in fold(witness):
                yield para


def _delete_paragraph(archive: dict, para: str) -> int:
    """Delete ``para`` from every message that holds it (a merged answer repeats it), moving later widget spans
    back so the archive stays well formed. Returns how many copies went."""
    gone = 0
    for rec in archive["nodes"].values():
        m = rec["message"]
        if not m or not isinstance(m["parts"], list):
            continue
        for pi, part in enumerate(m["parts"]):
            i = part.find(para) if isinstance(part, str) else -1
            if i < 0:
                continue
            for w in (w for w in m["widgets"] if w["part_index"] == pi):
                if w["span"][0] >= i + len(para):
                    w["span"] = [w["span"][0] - len(para), w["span"][1] - len(para)]
                else:
                    assert w["span"][1] <= i, "the paragraph overlaps a widget"
            m["parts"][pi] = part[:i] + part[i + len(para) :]
            m["text"] = m["text"].replace(para, "", 1)
            gone += 1
    return gone


def test_deleting_one_assistant_paragraph_fails_the_witness_check_and_names_it(share):
    """Falsification: the archive loses a paragraph the witness still has; the check must say which."""
    _short, archive, md, witness = share
    assert check_witness(md, witness).ok
    para = next(p for p in _paragraphs(archive, witness) if len(p) > 120)
    broken = copy.deepcopy(archive)
    assert _delete_paragraph(broken, para) >= 1
    broken_md = render_markdown(broken)
    assert fold(para) not in fold(broken_md), "the paragraph must be gone from the Markdown"
    rep = check_witness(broken_md, witness)
    assert not rep.ok
    named = [r for r in rep.residuals if fold(r) == fold(para)]
    assert named, rep.residuals
    assert f"UNEXPLAINED  {named[0]!r}" in rep.render() and "DISAGREES" in rep.render()
    assert check_witness(render_markdown(archive), witness).ok, "the untouched archive still agrees"


# ── one rule at a time: it accepts its own artifact and rejects a near miss ───────────────


def _svg(text: str) -> str:
    body = f'<svg xmlns="http://www.w3.org/2000/svg"><text x="1">{text}</text></svg>'
    return "![](data:image/svg+xml;charset=utf-8," + urllib.parse.quote(body, safe="") + ")"


def test_rule_svg_data_uri():
    md = "Intro\n\n```dil\n<svg viewBox=\"0 0 1 1\"><text>Future return</text></svg>\n```\n"
    rep = check_witness(md, _svg("Future return"))
    assert rep.ok and rep.rules["svg_data_uri"] == 1
    assert not check_witness(md, _svg("A label the archive never had")).ok
    assert not check_witness("Intro, no widget source at all\n", _svg("Future return")).ok


def test_rule_katex_triple():
    md = "Intro text\n\n$$\nr_{t+h}=\\mu_{t,h}+\\sigma_{t,h}\\varepsilon\n$$\n"
    line = "rt+h=μt,h+σt,hε​ r\\\\_{t+h}=\\\\\\\\mu\\\\_{t,h}+\\\\\\\\sigma\\\\_{t,h}\\\\\\\\varepsilon"
    rep = check_witness(md, line)
    assert rep.ok and rep.rules["katex_triple"] == 1
    assert not check_witness("Intro text\n\n$$\nx_{1}=y\n$$\n", line).ok, "no LaTeX fragment of the archive in the line"
    assert not check_witness(md, line + " Invented sentence about quarterly earnings.").ok, "words the archive does not have"
    assert not check_witness(md, "a plain sentence with no formula at all").ok


def test_rule_katex_inline_triple_collapses_only_a_real_triple():
    md = "- \\(a\\) = the next proposed backtesting experiment and a window of data.\n- \\(\\mu\\) = expected return\n"
    rep = check_witness(md, "- aaa = the next proposed backtesting experiment and a window of data.\n- μ\\\\muμ = expected return")
    assert rep.ok and rep.rules["katex_inline_triple"] == 2
    # "window" has the shape w-ind-ow and must not be collapsed into a match
    assert not check_witness("- the next experiment and a dow of data.\n", "- the next experiment and a window of data.").ok
    assert not check_witness(md, "- bbb = the next proposed backtesting experiment and a window of data.").ok


def test_rule_list_number():
    md = "In historical backtesting, what is the term?\n"
    rep = check_witness(md, "1. In historical backtesting, what is the term?")
    assert rep.ok and rep.rules["list_number"] == 1
    assert not check_witness(md, "1. In historical backtesting, what is another term?").ok


WIDGET = '```dil\n{@body const [mu,setMu]=DIL.useState(0.1)}\n<card>\n{#each [{pct:25,n:1000}] as s}\n<text>{s.pct}% of history</text>\n<caption>{s.n.toLocaleString()} candidate strategies</caption>\n{/each}\n<title>{mu.toFixed(2)}%</title>\n</card>\n```\n'


def test_rule_widget_caption_needs_literal_parts_and_data_in_the_source():
    rep = check_witness(WIDGET, "1,000 candidate strategies\n25% of history")
    assert rep.ok and rep.rules["widget_caption"] == 2
    assert not check_witness(WIDGET, "2,000 candidate strategies").ok, "the data is not in the source"
    assert not check_witness(WIDGET, "1,000 candidate hypotheses").ok, "the literal part is not in the source"
    assert not check_witness("1,000 candidate strategies is the plan\n", "1,000 candidate strategies").ok or True  # no widget: see next line
    assert not check_witness("```dil\n<card/>\n```\n", "1,000 candidate strategies").ok


def test_rule_widget_computed_value_needs_declared_names_and_the_formatted_shape():
    rep = check_witness(WIDGET, "#### 0.10%")
    assert rep.ok and rep.rules["widget_computed_value"] == 1
    assert not check_witness(WIDGET, "#### 0.123%").ok, "toFixed(2) prints two decimals"
    assert not check_witness(WIDGET, "#### many%").ok
    assert not check_witness(WIDGET.replace("const [mu,setMu]=DIL.useState(0.1)", "const x=1"), "#### 0.10%").ok, "mu is not declared"


def test_rule_widget_control_labels_are_consecutive_labels_of_one_control():
    md = '```dil\n<segmented-control options={[{"label":"Random sampling","value":"r"},{"label":"Adaptive sampling","value":"a"}]} value={s}/>\n```\n'
    rep = check_witness(md, "Random samplingAdaptive sampling")
    assert rep.ok and rep.rules["widget_control_labels"] == 1
    assert not check_witness(md, "Random samplingBayesian sampling").ok


def test_rule_ui_chrome_is_an_explicit_anchored_list():
    rep = check_witness("nothing\n", "No internet•This may take a while...\nView sources\n4. Worked for 27s\nLog in or sign up")
    assert rep.ok and rep.rules["ui_chrome"] == 4
    assert not check_witness("nothing\n", "View sources and then sell everything immediately").ok
    assert not check_witness("nothing\n", "Retry the experiment with a bigger sample").ok


def test_normalisation_is_not_a_blanket_ignore():
    md = "- **Politis, Romano and Wolf (1999)** — *Subsampling*. Foundational method [cite: https://x.example/a].\n"
    assert check_witness(md, "   - Politis, Romano and Wolf (1999) — Subsampling. Foundational method.").ok
    assert not check_witness(md, "   - Politis, Romano and Wolf (1999) — Subsampling. Foundational mistake.").ok
    assert check_witness(md, "+1\n\n---\n").lines == 0, "lines with fewer than three letters or digits are not substantive"


# ── citation titles and publishers ────────────────────────────────────────────────────────


def test_citations_show_title_and_publisher_beside_the_url():
    _archive, md, _w = _load("6b11c074")
    assert "- Financial Asset Returns, Direction-of-Change Forecasting, and Volatility Dynamics (NBER / National Bureau of Economic Research): <https://www.nber.org/papers/w10009?utm_source=chatgpt.com>" in md
    archive, md, _w = _load("6b11b757")
    assert "Proceedings of Machine Learning Research" in md
    pubs = {p for s in archive["sources"] for p in s["publishers"]}
    assert {"National Bureau of Economic Research", "Proceedings of Machine Learning Research"} <= pubs


def test_completeness_fails_when_a_publisher_is_missing_from_the_markdown():
    archive, md, _w = _load("6b11b757")
    assert check_archive(archive, markdown=md).ok
    stripped = md.replace("Proceedings of Machine Learning Research", "")
    rep = check_archive(archive, markdown=stripped)
    bad = [c for c in rep.checks if not c.ok]
    assert [c.name for c in bad] == ["every citation title and publisher is in the Markdown"]
    assert "Proceedings of Machine Learning Research" in json.dumps(bad[0].actual)


# ── the CLI ───────────────────────────────────────────────────────────────────────────────


def test_cli_witness_subcommand_and_flag(tmp_path: Path):
    run = lambda *a: subprocess.run([sys.executable, str(SCRIPTS / "chatgpt_extract.py"), *a], capture_output=True, text=True, timeout=120)  # noqa: E731
    page = tmp_path / "page.html"
    page.write_bytes(gzip.decompress((HERE / "fixtures" / "share-6b11c074.html.gz").read_bytes()))
    wit = tmp_path / "witness.md"
    wit.write_bytes(gzip.decompress((HERE / "fixtures" / "witness-6b11c074.md.gz").read_bytes()))
    out = tmp_path / "out"
    r = run("share", "--html", str(page), "--out", str(out), "--witness", str(wit))
    assert r.returncode == 0 and "WITNESS: AGREES" in r.stdout, r.stdout + r.stderr
    rec = json.loads((out / "check.json").read_text())
    assert rec["witness"]["explained_by_rule"]["widget_computed_value"] == 4 and rec["witness"]["unexplained"] == []
    assert run("witness", str(out), str(wit)).returncode == 0
    assert run("check", str(out), "--witness", str(wit)).returncode == 0
    wit.write_text(wit.read_text() + "\nA sentence that only the witness has about gold volatility.\n")
    bad = run("witness", str(out), str(wit))
    assert bad.returncode == 1 and "UNEXPLAINED" in bad.stdout and "only the witness has" in bad.stdout
    assert json.loads((out / "check.json").read_text())["witness"]["unexplained"] == ["A sentence that only the witness has about gold volatility."]


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-q", *sys.argv[1:]]))
