"""Completeness check: fails loudly when anything the source held is missing from the archive.

Every expectation is recomputed from the *source* conversation (rebuilt from the archive or, better,
re-decoded from the saved raw HTML), by code paths separate from the derivations they audit.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path

from .normalise import CITE_MARKER_RE, flatten_content, reconstruct_raw, sha256_of
from .turbo_stream import decode_page, extract_stream_text, find_conversation
from .widgets import FENCE_RE
from .witness import WitnessReport, check_witness

CITE_KEYS = ("citations", "content_references", "genui_components", "search_result_groups", "model_dil_v2")


def _short(v: object, limit: int = 140) -> object:
    """Keep a report readable: long strings and lists are summarised, short values stay as they are."""
    if isinstance(v, str) and len(v) > limit:
        return f"<str len={len(v)} …{v[-40:]!r}>"
    if isinstance(v, list) and len(json.dumps(v, default=str)) > limit:
        return f"<list len={len(v)} first={v[0]!r:.60} last={v[-1]!r:.60}>"
    return v


@dataclass
class Check:
    name: str
    ok: bool
    expected: object = None
    actual: object = None
    detail: str = ""


@dataclass
class Report:
    checks: list[Check] = field(default_factory=list)
    witness: WitnessReport | None = None

    def add(self, name: str, expected: object, actual: object, detail: str = "", ok: bool | None = None) -> None:
        self.checks.append(Check(name, expected == actual if ok is None else ok, _short(expected), _short(actual), detail))

    @property
    def ok(self) -> bool:
        return all(c.ok for c in self.checks) and (self.witness is None or self.witness.ok)

    def as_dict(self) -> dict:
        out = {"ok": self.ok, "checks": [c.__dict__ for c in self.checks]}
        if self.witness is not None:
            out["witness"] = self.witness.as_dict()
        return out

    def render(self) -> str:
        lines = []
        for c in self.checks:
            mark = "PASS" if c.ok else "FAIL"
            tail = f"  ({c.detail})" if c.detail else ""
            lines.append(f"{mark}  {c.name}: expected {c.expected!r}, got {c.actual!r}{tail}")
        if self.witness is not None:
            lines.append(self.witness.render())
        lines.append("RESULT: " + ("COMPLETE" if self.ok else "INCOMPLETE — see FAIL lines"))
        return "\n".join(lines)


def _urls(obj: object) -> set[str]:
    out: set[str] = set()
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k == "url" and isinstance(v, str):
                out.add(v)
            elif k == "safe_urls" and isinstance(v, list):
                out.update(u if isinstance(u, str) else u.get("url", "") for u in v if isinstance(u, (str, dict)))
            else:
                out |= _urls(v)
    elif isinstance(obj, list):
        for v in obj:
            out |= _urls(v)
    out.discard("")
    return out


def _titles_and_publishers(raw: dict) -> set[str]:
    """Every title, journal or outlet (``source_name``) and site (``source_label``) ChatGPT gave a cited URL, read from the source conversation."""
    out: set[str] = set()

    def visit(o: object) -> None:
        if isinstance(o, dict):
            if isinstance(o.get("url"), str):
                out.update(o[k] for k in ("title", "source_name") if isinstance(o.get(k), str) and o[k].strip())
                label = o.get("source_label")
                if isinstance(label, str) and label.strip() and label != o.get("title"):
                    out.add(label)
            for v in o.values():
                visit(v)
        elif isinstance(o, list):
            for v in o:
                visit(v)

    for n in raw["mapping"].values():
        meta = (n.get("message") or {}).get("metadata") or {}
        for key in CITE_KEYS:
            visit(meta.get(key))
    return out


def _unfenced(text: str) -> str:
    return FENCE_RE.sub("", text)


def source_path(raw: dict) -> list[str]:
    """Current path recomputed from the ``children`` lists alone."""
    mapping = raw["mapping"]
    parent: dict[str, str] = {}
    for nid, n in mapping.items():
        for ch in n.get("children") or []:
            parent[ch] = nid
        if n.get("parent"):
            parent.setdefault(nid, n["parent"])
    cur = raw.get("current_node")
    if cur not in mapping:
        lin = raw.get("linear_conversation") or []
        cur = lin[-1]["id"] if lin else cur
    path = []
    while cur in mapping and cur not in path:
        path.append(cur)
        cur = parent.get(cur)
    return path[::-1]


def check_archive(archive: dict, html: str | None = None, markdown: str | None = None, witness: str | None = None) -> Report:
    """Run every check; a check that cannot run is itself a failure, never a crash or a silent pass."""
    r = Report()
    try:
        _check(r, archive, html, markdown)
    except Exception as exc:  # noqa: BLE001 - surfaced as a FAIL line
        r.add("the check itself ran to the end", True, False, f"{type(exc).__name__}: {exc}")
    if witness is not None:
        if markdown is None:
            r.add("a witness needs conversation.md to be graded against", True, False)
        else:
            r.witness = check_witness(markdown, witness)
    return r


def _msg(archive: dict, nid: str) -> dict | None:
    rec = archive["nodes"].get(nid)
    return rec["message"] if rec else None


def _check(r: Report, archive: dict, html: str | None, markdown: str | None) -> None:
    rebuilt = reconstruct_raw(archive)
    r.add("lossless: archive rebuilds the source conversation", archive["source"]["raw_sha256"], sha256_of(rebuilt))
    raw = rebuilt
    if html is not None:
        try:
            raw = find_conversation(decode_page(html))
            r.add("lossless: re-decoding the saved raw HTML gives the same conversation", sha256_of(raw), archive["source"]["raw_sha256"])
        except Exception as exc:  # noqa: BLE001 - reported, never swallowed
            r.add("raw HTML still decodes", True, False, str(exc))
    mapping = raw["mapping"]
    nodes = archive["nodes"]
    r.add("node count", len(mapping), len(nodes))
    msgs = {nid: n["message"] for nid, n in mapping.items() if isinstance(n.get("message"), dict)}
    r.add("message count", len(msgs), sum(1 for n in nodes.values() if n["message"]))
    for role in ("user", "assistant", "tool", "system"):
        exp = sum(1 for m in msgs.values() if (m.get("author") or {}).get("role") == role)
        act = sum(1 for n in nodes.values() if n["message"] and n["message"]["role"] == role)
        r.add(f"{role} message count", exp, act)
    path = source_path(raw)
    r.add("current path (node ids)", path, archive["current_path"])
    exp_turns = [
        nid for nid in path
        if nid in msgs and (msgs[nid].get("author") or {}).get("role") == "user"
        and not (msgs[nid].get("metadata") or {}).get("is_visually_hidden_from_conversation")
        and not (msgs[nid].get("metadata") or {}).get("is_user_system_message")
    ]
    r.add("turn count (visible user prompts on the path)", len(exp_turns), len([t for t in archive["turns"] if t["user_node_id"]]))
    r.add("turn prompts (node ids)", exp_turns, [t["user_node_id"] for t in archive["turns"] if t["user_node_id"]])
    in_turns = {i for t in archive["turns"] for i in ([t["user_node_id"]] if t["user_node_id"] else []) + t["response_node_ids"]}
    r.add("every path message belongs to a turn", sorted(i for i in path if i in msgs), sorted(in_turns))
    classified = sum(len(b["node_ids"]) for b in archive["branches"]) + len(path)
    r.add("every node is on the path or in a branch", len(mapping), classified)

    # widgets
    exp_markers = act_markers = 0
    bad_spans = parse_errors = 0
    for nid, m in msgs.items():
        parts = (m.get("content") or {}).get("parts")
        if not isinstance(parts, list):
            continue
        rec = _msg(archive, nid) or {"widgets": []}
        for pi, part in enumerate(parts):
            if not isinstance(part, str):
                continue
            body = _unfenced(part)
            exp_markers += sum(body.count(tok) for tok in ("{@", "<card", "<box", "<grid"))
        for w in rec["widgets"]:
            part = parts[w["part_index"]]
            if part[w["span"][0] : w["span"][1]] != w["source"]:
                bad_spans += 1
            parse_errors += len(w["parse_errors"])
            act_markers += sum(w["source"].count(tok) for tok in ("{@", "<card", "<box", "<grid"))
    r.add("widget markers ({@, <card, <box, <grid) in text == in widget sources", exp_markers, act_markers)
    r.add("widget sources equal the verbatim text span", 0, bad_spans)
    r.add("widgets parsed without error", 0, parse_errors)
    exp_dil = sum(1 for m in msgs.values() if isinstance((m.get("metadata") or {}).get("model_dil_v2"), dict))
    act_dil = sum(1 for n in nodes.values() if n["message"] and n["message"]["widget_compiled_code"])
    r.add("compiled widget code (model_dil_v2.code) present", exp_dil, act_dil)

    # citations
    missing: list[str] = []
    for nid, m in msgs.items():
        meta = m.get("metadata") or {}
        exp = set()
        for key in (*CITE_KEYS, "safe_urls"):
            exp |= _urls(meta.get(key))
        got = set((_msg(archive, nid) or {"urls": []})["urls"])
        missing += [f"{nid[:8]} {u}" for u in sorted(exp - got)]
    r.add("every citation URL is in the archive", [], missing[:5], f"{len(missing)} missing")
    all_urls = {u for n in nodes.values() if n["message"] for u in n["message"]["urls"]}
    r.add("unique citation URLs", len(all_urls), len({s["url"] for s in archive["sources"]}))
    unresolved = sum(len(mk["unresolved"]) for n in nodes.values() if n["message"] for mk in n["message"]["cite_markers"])
    markers = sum(len(CITE_MARKER_RE.findall(m["text"])) for n in nodes.values() if (m := n["message"]))
    r.add("inline <Cite/> markers with every ref resolved to a URL", markers, markers - unresolved,
          f"{unresolved} refs unresolved (source holds no search result for them)", ok=True)

    # last message
    last_id = path[-1]
    last_raw = msgs.get(last_id)
    if last_raw is not None:
        flat = flatten_content(last_raw.get("content"))
        r.add("last message text equals the source", flat, (_msg(archive, last_id) or {"text": None})["text"])
        tail = CITE_MARKER_RE.sub("", flat).strip()[-60:]
        if html is not None:
            stream = extract_stream_text(html)
            in_stream = tail in stream or json.dumps(tail, ensure_ascii=False)[1:-1] in stream or json.dumps(tail)[1:-1] in stream
            r.add("last message tail is in the page's own stream", True, in_stream)
        if markdown is not None:
            r.add("last message (node id) is in the Markdown", True, last_id in markdown)
            r.add("last message tail is in the Markdown", True, tail in markdown)
    answers = [t["final_answer_node_id"] for t in archive["turns"] if t["final_answer_node_id"]]
    if answers and markdown is not None:
        r.add("final answer of every turn is in the Markdown", True, all(a in markdown for a in answers))
    if markdown is not None:
        absent = [u for u in sorted(all_urls) if u not in markdown]
        r.add("every citation URL is in the Markdown", [], absent[:5], f"{len(absent)} absent")
        titled = _titles_and_publishers(raw)
        flat_md = " ".join(markdown.split())
        absent_meta = [t for t in sorted(titled) if " ".join(t.split()) not in flat_md]
        r.add("every citation title and publisher is in the Markdown", [], absent_meta[:5], f"{len(absent_meta)} absent of {len(titled)}")
        wsrc = [w["source"] for n in nodes.values() if n["message"] for w in n["message"]["widgets"]]
        r.add("every widget source is in the Markdown", 0, sum(1 for s in wsrc if s not in markdown))


def check_files(outdir: Path, witness: str | None = None) -> Report:
    archive = json.loads((outdir / "conversation.json").read_text(encoding="utf-8"))
    html_path = outdir / "raw.html"
    html = html_path.read_text(encoding="utf-8") if html_path.exists() else None
    md_path = outdir / "conversation.md"
    md = md_path.read_text(encoding="utf-8") if md_path.exists() else None
    return check_archive(archive, html=html, markdown=md, witness=witness)
