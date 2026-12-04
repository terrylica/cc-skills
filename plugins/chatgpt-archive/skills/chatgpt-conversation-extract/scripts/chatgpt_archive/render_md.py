"""Render an archive as readable Markdown: widget source in fenced blocks, citations as URL lists."""

from __future__ import annotations

import json
import re
from datetime import datetime
from zoneinfo import ZoneInfo

from .normalise import CITE_MARKER_RE, _part_text

VANCOUVER = ZoneInfo("America/Vancouver")


def pct(epoch: float | None) -> str | None:
    """A time as Pacific time, e.g. ``2026-12-03 13:12:05 PCT (UTC−7)``; None when the source has no time."""
    if not isinstance(epoch, (int, float)) or isinstance(epoch, bool):
        return None
    dt = datetime.fromtimestamp(epoch, tz=VANCOUVER)
    off = dt.utcoffset().total_seconds() / 3600
    sign = "+" if off >= 0 else "−"
    return f"{dt:%Y-%m-%d %H:%M:%S} PCT (UTC{sign}{abs(off):g})"


def fence(src: str, lang: str = "") -> str:
    ticks = "`" * max(3, max((len(m) for m in re.findall(r"`+", src)), default=0) + 1)
    return f"{ticks}{lang}\n{src}\n{ticks}"


def _render_part(msg: dict, pi: int, part: object, cite_urls: dict[str, list[str]], notes: list[str]) -> str:
    if not isinstance(part, str):
        return _part_text(part)
    text = part
    out: list[str] = []
    pos = 0
    for w in sorted((w for w in msg["widgets"] if w["part_index"] == pi), key=lambda w: w["span"][0]):
        a, b = w["span"]
        out.append(_cites(text[pos:a], cite_urls, notes))
        label = f"widget {w['index'] + 1}" + (f": {w['title']}" if w.get("title") else "")
        out.append(f"\n**[{label}]**\n\n{fence(w['source'], 'dil')}\n")
        pos = b
    out.append(_cites(text[pos:], cite_urls, notes))
    return "".join(out)


def _cites(text: str, cite_urls: dict[str, list[str]], notes: list[str]) -> str:
    """Take each inline ``<Cite refs=…/>`` marker out of the prose, so the Markdown carries the answer's text
    verbatim and unbroken, and record where it stood (the words just before it) and what it pointed to in ``notes``."""
    out: list[str] = []
    pos = 0
    for m in CITE_MARKER_RE.finditer(text):
        out.append(text[pos : m.start()])
        pos = m.end()
        try:
            refs = json.loads(m.group(1))
        except json.JSONDecodeError:
            refs = []
        urls = list(dict.fromkeys(u for r in refs for u in cite_urls.get(r, [])))
        anchor = _one_line("".join(out))[-30:]
        notes.append(f"- after `{anchor.replace('`', chr(39))}`: " + ("; ".join(f"<{u}>" for u in urls) if urls else f"unresolved {', '.join(map(str, refs))}"))
    out.append(text[pos:])
    return "".join(out)


def render_message(rec: dict, sources: dict[str, dict] | None = None) -> str:
    m = rec["message"]
    bits = [m["role"] + (f" ({m['name']})" if m["name"] else "")]
    if pct(m["create_time"]):
        bits.append(pct(m["create_time"]))
    if m["model_slug"]:
        bits.append(m["model_slug"])
    if m["content_type"]:
        bits.append(m["content_type"])
    if m["hidden"]:
        bits.append("hidden")
    if rec["path_kind"] != "current":
        bits.append(f"{rec['path_kind']} branch {rec['branch_id']}")
    head = f"#### {' · '.join(bits)}\n\n`node {rec['id']}`" + (f" · merged from {', '.join(m['merged_from'])}" if m["merged_from"] else "")
    cite_urls: dict[str, list[str]] = {}
    for mk in m["cite_markers"]:
        for r in mk["resolved"]:
            cite_urls[r["ref"]] = list(dict.fromkeys([r["url"], *r.get("urls", [])]))
    notes: list[str] = []
    if isinstance(m["parts"], list) and m["parts"]:
        body = "\n\n".join(_render_part(m, i, p, cite_urls, notes) for i, p in enumerate(m["parts"]))
    else:
        body = _cites(m["text"], cite_urls, notes)
    sections = [head, body.strip("\n")]
    if m["widgets"]:
        # A fenced widget closes its fence between the widget's last character and the text after it, so the prose
        # above cannot also be contiguous across that seam. This copy is: the message text exactly as the source
        # has it, apart from the citation markers listed below.
        plain = CITE_MARKER_RE.sub("", m["text"]).strip("\n")
        sections.append(f"<details><summary>Message text without the fences</summary>\n\n{fence(plain, 'text')}\n\n</details>")
    if notes:
        sections.append("**Inline citations** (each marker is out of the text above, so the text stays verbatim)\n\n" + "\n".join(notes))
    cited = [c for c in m["citations"] if c["source"] != "metadata.search_result_groups"]
    found = [c for c in m["citations"] if c["source"] == "metadata.search_result_groups"]
    if cited:
        sections.append("**Citations**\n\n" + "\n".join(_cite_line(c, sources) for c in _uniq(cited)))
    if found:
        sections.append(
            f"<details><summary>Search results consulted ({len(found)})</summary>\n\n"
            + "\n".join(_cite_line(c, sources) for c in _uniq(found))
            + "\n\n</details>"
        )
    if m["attachments"] or m["asset_pointers"]:
        lines = [f"- attachment `{a.get('id')}` {a.get('name', '')} {a.get('mime_type', '')}".rstrip() for a in m["attachments"]]
        lines += [f"- asset `{p['pointer']}` at `{p['path']}`" for p in m["asset_pointers"]]
        sections.append("**Files and assets**\n\n" + "\n".join(lines))
    body_md = "\n\n".join(sections)
    if m["hidden"]:
        return f"<details><summary>hidden: {bits[0]}, {m['content_type']}, node {rec['id'][:8]}</summary>\n\n{body_md}\n\n</details>"
    return body_md


def _uniq(cites: list[dict]) -> list[dict]:
    seen: dict[str, dict] = {}
    for c in cites:
        seen.setdefault(c["url"], c)
    return list(seen.values())


def _one_line(text: object) -> str:
    return " ".join(str(text or "").split())


def _cite_line(c: dict, sources: dict[str, dict] | None = None) -> str:
    """``- Title (Publisher): <url>``. The URL's own title and publisher come first, then every other title and
    publisher the archive holds for the same URL, so a citation is never shown bare when any record names it."""
    src = (sources or {}).get(c["url"], {})
    titles = dict.fromkeys(_one_line(t) for t in [c.get("title"), *src.get("titles", [])] if t)
    pubs = dict.fromkeys(_one_line(p) for p in [c.get("source_name"), c.get("source_label"), *src.get("publishers", [])] if p)
    title, pub = " / ".join(t for t in titles if t), " / ".join(p for p in pubs if p)
    label = title + (f" ({pub})" if pub and title else pub)
    return f"- {label + ': ' if label else ''}<{c['url']}>"


def render_markdown(archive: dict) -> str:
    conv = archive["conversation"]
    src = archive["source"]
    heading = conv.get("title") or conv.get("id")
    out = [f"# {heading}", ""] if heading else []
    meta = [f"- conversation: `{conv['id']}`"] if conv.get("id") else []
    meta.append(f"- source: {src.get('mode')}" + (f" · {src['url']}" if src.get("url") else ""))
    times = [f"{label}: {t}" for label, t in (("created", pct(conv["create_time"])), ("updated", pct(conv["update_time"]))) if t]
    if times:
        meta.append("- " + " · ".join(times))
    if conv["models_used"]:
        meta.append(f"- models: {', '.join(f'{k} ×{v}' for k, v in conv['models_used'].items())}")
    meta += [
        f"- nodes: {conv['node_count']} · turns: {archive['stats']['turns']} · branches: {len(archive['branches'])} · widgets: {archive['stats']['widgets']}",
        f"- current node: `{conv['current_node']}`",
        "",
    ]
    out += meta
    nodes = archive["nodes"]
    sources = {e["url"]: e for e in archive["sources"]}
    for t in archive["turns"]:
        out.append(f"## Turn {t['index']}" if t["user_node_id"] else "## Before the first prompt")
        out.append("")
        ids = ([t["user_node_id"]] if t["user_node_id"] else []) + t["response_node_ids"]
        for nid in ids:
            if nodes[nid]["message"]:
                out += [render_message(nodes[nid], sources), ""]
    for b in archive["branches"]:
        out.append(f"## Branch {b['branch_id']} ({b['kind']}, forks at `{b['fork_node_id']}`)")
        out.append("")
        for nid in b["node_ids"]:
            if nodes[nid]["message"]:
                out += [render_message(nodes[nid], sources), ""]
    return "\n".join(out).rstrip() + "\n"
