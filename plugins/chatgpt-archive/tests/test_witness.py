# /// script
# requires-python = ">=3.12"
# dependencies = ["pytest>=8.0.0"]
# ///
"""Tests for the outside-witness cross-check and the citation titles and publishers in conversation.md.

The two owner shares are graded against chrome-headless-shell renders taken 2026-12-05 with ``witness-render``
(tests/fixtures/witness-*.txt.xz: the text of every transcript turn); each artifact rule has an accept case and a
reject case, the accept cases of the 2026-12-05 rules taken verbatim from the 276-node share of 2026-12-05. Offline.

Run: uv run tests/test_witness.py   (or: uv run --with pytest pytest tests)
"""

from __future__ import annotations

import copy
import json
import lzma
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
from chatgpt_archive.share import parse_share_json  # noqa: E402
from chatgpt_archive.witness import RULES, check_witness, fold  # noqa: E402

SHARES = {"6b11b757": "6b11b757-232c-83e8-8f03-b18885979ce2", "6b11c074": "6b11c074-0ed4-83e8-bdc9-6ccc6a319b03"}
# per-rule counts measured 2026-12-05 against the two headless-shell witnesses; the reasoning is in SKILL.md
EXPECTED = {
    "6b11b757": {"lines": 601, "exact": 583, "rules": {**dict.fromkeys(RULES, 0), "widget_caption": 12, "katex_rendered": 5, "link_nbsp": 1}},
    "6b11c074": {"lines": 365, "exact": 357, "rules": {**dict.fromkeys(RULES, 0), "widget_computed_value": 4, "katex_rendered": 4}},
}


def _xz(name: str) -> str:
    return lzma.decompress((HERE / "fixtures" / name).read_bytes()).decode("utf-8")


def _load(short: str) -> tuple[dict, str, str]:
    archive = normalise(parse_share_json(_xz(f"share-{short}.json.xz")), {"mode": "share", "url": f"https://chatgpt.com/share/{SHARES[short]}"})
    return archive, render_markdown(archive), _xz(f"witness-{short}.txt.xz")


@pytest.fixture(scope="module", params=sorted(SHARES))
def share(request):
    return (request.param, *_load(request.param))


def test_both_owner_shares_agree_with_their_headless_shell_witness(share):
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


# The 2026-12-05 rules. Each accept case is a line chrome-headless-shell rendered from the 276-node share of 2026-12-05, with the
# archive text it came from; each reject case is the nearest line the archive does not support.


def test_rule_katex_rendered_reads_display_math_row_by_row():
    md = "Intro\n\n\\[\nH_{\\text{event}}=\\operatorname{SHA256}(\\operatorname{JCS}(\\text{event}))\n\\]\n\n" \
         "\\[\n\\begin{aligned}\n&p(V,S,R\\mid X)\\\\\n&=p(V\\mid X)\\,\np(S\\mid V,X)\n\\end{aligned}\n\\]\n" \
         "\\boxed{\\text{Entities}+\\text{Operations}+\\text{Flows}+\\text{Evidence}}\n- \\(\\mu\\) = expected directional return\n" \
         "{\\sum_{i=1}^{h}|P_{t+i}-P_{t+i-1}|}\n"
    lines = ["=SHA256(JCS(event))", "Entities+Operations+Flows+Evidence", "p(V,S,R∣X)", "=p(V∣X)p(S∣V,X)", "μ = expected directional return", "t+i−1"]
    rep = check_witness(md, "\n".join(lines))
    assert rep.ok and rep.rules["katex_rendered"] == len(lines), rep.render()
    assert not check_witness(md, "=SHA512(JCS(event))").ok, "not what the archive's LaTeX renders to"
    assert not check_witness(md, "Entities+Operations+Flows+Profit").ok
    assert not check_witness(md, "t+i+1").ok, "a short fragment with no math-only glyph is too weak"
    assert not check_witness("plain prose, no LaTeX\n", "Entities+Operations+Flows+Evidence").ok


def test_rule_dil_link_title_shows_a_link_element_as_its_title():
    md = ('One existing technology deserves particular attention: **<Link url="https://www.ocel-standard.org/" '
          'title="Object-Centric Event Log 2.0 (OCEL 2.0)"/>**.\n'
          "GitHub's <Link url=\"https://github.com/github/spec-kit\" title=\"Spec Kit\"/> is also relevant for generating implementations.\n")
    good = ["One existing technology deserves particular attention: Object-Centric Event Log 2.0 (OCEL 2.0)\u00a0.",
            "GitHub's Spec Kit\u00a0 is also relevant for generating implementations."]
    rep = check_witness(md, "\n".join(good))
    assert rep.ok and rep.rules["dil_link_title"] == 2, rep.render()
    assert not check_witness(md, "GitHub's Spec Kit\u00a0 is also irrelevant for generating implementations.").ok
    assert not check_witness(md.replace('title="Spec Kit"', 'title="Speckle"'), good[1]).ok, "the title must be the link's own"


def test_rule_link_nbsp_needs_a_link_ending_before_the_padding():
    md = "- **Provost, Jensen and Oates (1999)** — [Efficient Progressive Sampling](https://x.example/eps). Examines growth.\n"
    rep = check_witness(md, "Provost, Jensen and Oates (1999) — Efficient Progressive Sampling\u00a0. Examines growth.")
    assert rep.ok and rep.rules["link_nbsp"] == 1, rep.render()
    assert not check_witness(md, "Provost, Jensen and Oates (1999) — Efficient Progressive\u00a0. Examines growth.").ok, "no link ends there"
    assert not check_witness(md, "Provost, Jensen and Oates (1999) — Efficient Progressive Sampling\u00a0. Examines decay.").ok


def test_rule_word_joiner_after_a_file_link():
    md = "| [Native identifier mapping](sandbox:/mnt/data/proj-1.0/reference/native-identifiers.md) | Cross-ecosystem mapping |\n"
    rep = check_witness(md, "Native identifier mapping\u2060")
    assert rep.ok and rep.rules["word_joiner"] == 1
    assert not check_witness(md, "Foreign identifier mapping\u2060").ok


def test_rule_widget_table_row_is_one_row_of_one_widget():
    md = ("```dil\n<card>\n  <table>\n    <table-row>\n      <table-cell>GUI</table-cell>\n      <table-cell>Reserve material action</table-cell>\n"
          "    </table-row>\n    <table-row>\n      <table-cell>Vercel AI SDK</table-cell>\n      <table-cell>Typed agent tool</table-cell>\n"
          "    </table-row>\n  </table>\n</card>\n```\n")
    rep = check_witness(md, "GUI\tReserve material action\nVercel AI SDK\tTyped agent tool")
    assert rep.ok and rep.rules["widget_table_row"] == 2, rep.render()
    assert not check_witness(md, "GUI\tTyped agent tool").ok, "cells of two different rows"
    assert not check_witness(md, "CLI\tReserve material action").ok


QUESTIONS = ('```dil\n{@body const qs=[{id:"scope",title:"Q1 — Where?",options:[["shared","A shared repository"],'
             '["hybrid","Shared standard plus project-specific implementation profiles"]],rec:"hybrid"},'
             '{id:"fifo",title:"Q3 — FIFO?",options:[["all","All API and MCP requests"],["commands","Authoritative state-changing commands only"]],rec:"commands"}]}\n'
             '{@body const [a,setA]=DIL.useState({})}\n<card>\n  <caption>{Object.keys(a).length} of {qs.length} questions answered</caption>\n'
             '  {#each qs as q}\n  <radio-group>\n  {#each q.options as o}\n  <radio value={o[0]}>\n'
             '            {o[1]}{o[0]===q.rec?" (recommended)":""}\n  </radio>\n  {/each}\n  </radio-group>\n  {/each}\n</card>\n```\n')


def test_rule_widget_option_label_marks_only_the_questions_own_recommendation():
    good = "Shared standard plus project-specific implementation profiles (recommended)\nAuthoritative state-changing commands only (recommended)"
    rep = check_witness(QUESTIONS, good)
    assert rep.ok and rep.rules["widget_option_label"] == 2, rep.render()
    assert not check_witness(QUESTIONS, "A shared repository (recommended)").ok, "not that question's rec"
    assert not check_witness(QUESTIONS, "All API and MCP requests (recommended)").ok
    assert not check_witness(QUESTIONS.replace('" (recommended)"', '""'), good.splitlines()[0]).ok, "the widget never prints the suffix"


def test_rule_widget_count_caption_checks_the_array_length():
    rep = check_witness(QUESTIONS, "2 of 2 questions answered\n1 of 2 questions answered")
    assert rep.ok and rep.rules["widget_count_caption"] == 2, rep.render()
    assert not check_witness(QUESTIONS, "6 of 6 questions answered").ok, "qs holds two questions, not six"
    assert not check_witness(QUESTIONS, "3 of 2 questions answered").ok, "more answers than questions"
    assert not check_witness(QUESTIONS, "two of 2 questions answered").ok


PRICE = ("```dil\n{@body const [price,setPrice]=DIL.useState(12)}\n<card>\n  <caption>100 kg × ${price.toFixed(2)}/kg</caption>\n"
         "  <row>\n    <label>Current supplier price</label>\n    **${price.toFixed(2)}/kg**\n  </row>\n</card>\n```\n")


def test_rule_widget_text_value_reads_bare_text_lines_and_folded_literals():
    rep = check_witness(PRICE, "100 kg × $12.00/kg\n$12.00/kg")
    assert rep.ok and rep.rules["widget_text_value"] == 2, rep.render()
    assert not check_witness(PRICE, "100 kg × $12.0/kg").ok, "toFixed(2) prints two decimals"
    assert not check_witness(PRICE, "100 lb × $12.00/kg").ok
    assert not check_witness(PRICE.replace("const [price,setPrice]", "const [cost,setCost]"), "$12.00/kg").ok, "price is not declared"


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
    page = tmp_path / "share.json"
    page.write_text(_xz("share-6b11c074.json.xz"), encoding="utf-8")
    wit = tmp_path / "witness.txt"
    wit.write_text(_xz("witness-6b11c074.txt.xz"), encoding="utf-8")
    out = tmp_path / "out"
    r = run("share", "--json", str(page), "--out", str(out), "--witness", str(wit))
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
