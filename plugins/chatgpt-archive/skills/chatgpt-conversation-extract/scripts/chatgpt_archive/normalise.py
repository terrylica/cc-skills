"""Turn a ChatGPT conversation object into the ``chatgpt-archive/1`` schema.

One normaliser serves every source, because they all share ChatGPT's ``mapping`` tree:

* a public share page (``mode: share``): ``serverResponse.data`` of the decoded page;
* ``GET /backend-api/conversation/{id}`` fetched in the owner's own browser (``mode: backend``);
* one entry of the official export's ``conversations.json`` (``mode: export``).

Losslessness: every message keeps its original object verbatim in ``raw`` and every node keeps its
original non-message keys in ``node_raw``; ``reconstruct_raw`` rebuilds the source conversation exactly,
and ``raw_sha256`` is the digest of that original, so a mismatch is detectable.
Everything else (text, widgets, citations, attachments, turns, branches) is a derived view.
"""

from __future__ import annotations

import copy
import hashlib
import json
import re
from datetime import datetime, timezone
from typing import Any, Iterable

from .widgets import find_widgets

SCHEMA = "chatgpt-archive/1"
POINTER_RE = re.compile(r"^(file-service|sediment|sandbox):/{0,2}")
CITE_MARKER_RE = re.compile(r"<Cite\s+refs=\{(\[[^\]]*\])\}\s*/>")
MD_LINK_RE = re.compile(r"\[([^\]\n]*)\]\((https?://[^)\s]+)\)")
BARE_URL_RE = re.compile(r"https?://[^\s)\]>\"'}<]+")
HREF_RE = re.compile(r"<Link\b[^>]*?\bhref=[\"']([^\"']+)[\"']")


class SchemaError(ValueError):
    pass


# ── helpers ───────────────────────────────────────────────────────────────────────────────


def canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def sha256_of(obj: Any) -> str:
    return hashlib.sha256(canonical_json(obj).encode("utf-8")).hexdigest()


def iso_utc(epoch: Any) -> str | None:
    if isinstance(epoch, (int, float)) and not isinstance(epoch, bool):
        return datetime.fromtimestamp(epoch, tz=timezone.utc).isoformat(timespec="milliseconds")
    return None


def _walk(obj: Any, path: str = "") -> Iterable[tuple[str, Any]]:
    yield path, obj
    if isinstance(obj, dict):
        for k, v in obj.items():
            yield from _walk(v, f"{path}.{k}" if path else str(k))
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            yield from _walk(v, f"{path}[{i}]")


# ── content flattening ────────────────────────────────────────────────────────────────────


def _part_text(part: Any) -> str:
    if isinstance(part, str):
        return part
    if isinstance(part, dict):
        ct = part.get("content_type")
        if ct and "asset_pointer" in part:
            dims = f" {part['width']}x{part['height']}" if part.get("width") and part.get("height") else ""
            return f"[{ct}: {part['asset_pointer']}{dims}]"
        if isinstance(part.get("text"), str):
            return part["text"]
    return json.dumps(part, ensure_ascii=False)


def flatten_content(content: Any) -> str:
    """The readable text of a message's ``content`` whatever its ``content_type``."""
    if not isinstance(content, dict):
        return "" if content is None else str(content)
    ct = content.get("content_type")
    if isinstance(content.get("parts"), list):
        return "\n\n".join(_part_text(p) for p in content["parts"])
    if ct == "thoughts" and isinstance(content.get("thoughts"), list):
        out = []
        for t in content["thoughts"]:
            if not isinstance(t, dict):
                out.append(json.dumps(t, ensure_ascii=False))
                continue
            head = t.get("summary") or ""
            body = t.get("content") or ""
            chunks = "\n".join(c if isinstance(c, str) else json.dumps(c, ensure_ascii=False) for c in t.get("chunks") or [])
            out.append("\n".join(x for x in (head, body, chunks) if x))
        return "\n\n".join(out)
    for key in ("text", "result", "model_set_context", "content"):
        if isinstance(content.get(key), str):
            return content[key]
    if ct == "user_editable_context":
        return "\n\n".join(str(content[k]) for k in ("user_profile", "user_instructions") if content.get(k))
    rest = {k: v for k, v in content.items() if k != "content_type"}
    return json.dumps(rest, ensure_ascii=False) if rest else ""


# ── per-message derivations ───────────────────────────────────────────────────────────────


def _urls_in(obj: Any) -> list[dict]:
    """Every URL under ``obj`` with the title found beside it."""
    out: list[dict] = []

    def visit(o: Any) -> None:
        if isinstance(o, dict):
            if isinstance(o.get("url"), str):
                rec = {"url": o["url"]}
                for k in ("title", "snippet", "attribution", "source_name", "source_label", "pub_date", "domain"):
                    if isinstance(o.get(k), (str, int, float)):
                        rec[k] = o[k]
                out.append(rec)
            if isinstance(o.get("safe_urls"), list):
                for u in o["safe_urls"]:
                    if isinstance(u, str):
                        out.append({"url": u})
                    elif isinstance(u, dict):
                        visit(u)
            for k, v in o.items():
                if k in ("url", "safe_urls"):
                    continue
                visit(v)
        elif isinstance(o, list):
            for v in o:
                visit(v)

    visit(obj)
    return out


def _ref_string(ref_id: Any) -> str | None:
    if isinstance(ref_id, dict) and {"turn_index", "ref_type", "ref_index"} <= ref_id.keys():
        return f"turn{ref_id['turn_index']}{ref_id['ref_type']}{ref_id['ref_index']}"
    return None


def _dil_sources(obj: Any) -> list[dict]:
    """The source cards a widget's ``appData`` carries (``componentResults`` state and items, product cards
    included): url, title, the journal or outlet (``source_name``) and the site (``source_label``, skipped when
    it only repeats the title)."""
    out: list[dict] = []

    def visit(o: Any) -> None:
        if isinstance(o, dict):
            if isinstance(o.get("url"), str):
                rec = {"url": o["url"]}
                for k in ("title", "source_name", "source_label", "snippet"):
                    if isinstance(o.get(k), str) and o[k].strip() and not (k == "source_label" and o[k] == o.get("title")):
                        rec[k] = o[k]
                if len(rec) > 1:  # a card that names itself; a bare url is already a citation elsewhere
                    out.append(rec)
            for v in o.values():
                visit(v)
        elif isinstance(o, list):
            for v in o:
                visit(v)

    visit(obj)
    return out


def extract_citations(meta: dict) -> list[dict]:
    """One record per URL, from every place ChatGPT keeps citations, tagged with where it came from."""
    cites: list[dict] = []
    for i, c in enumerate(meta.get("citations") or []):
        for u in _urls_in(c) or []:
            cites.append({**u, "source": "metadata.citations", "index": i})
    for i, c in enumerate(meta.get("content_references") or []):
        if not isinstance(c, dict):
            continue
        span = [c.get("start_idx"), c.get("end_idx")] if "start_idx" in c else None
        for u in _urls_in(c):
            cites.append(
                {**u, "source": "metadata.content_references", "type": c.get("type"), "index": i, "span": span,
                 "matched_text": c.get("matched_text")}
            )
    for i, c in enumerate(meta.get("genui_components") or []):
        if not isinstance(c, dict):
            continue
        refs = [e.get("ref") for e in c.get("entities") or [] if isinstance(e, dict) and e.get("ref")]
        span = [c.get("start_index"), c.get("end_index")] if "start_index" in c else None
        for u in _urls_in(c):
            cites.append({**u, "source": "metadata.genui_components", "type": c.get("type"), "index": i, "span": span, "refs": refs})
    for gi, g in enumerate(meta.get("search_result_groups") or []):
        if not isinstance(g, dict):
            continue
        for ei, e in enumerate(g.get("entries") or []):
            if isinstance(e, dict) and isinstance(e.get("url"), str):
                rec = {k: e[k] for k in ("url", "title", "snippet", "attribution", "source_name", "source_label", "pub_date") if k in e}
                rec.update({"source": "metadata.search_result_groups", "index": [gi, ei], "domain": g.get("domain")})
                ref = _ref_string(e.get("ref_id"))
                if ref:
                    rec["ref"] = ref
                cites.append(rec)
    for i, e in enumerate(_dil_sources(meta.get("model_dil_v2"))):
        cites.append({**e, "source": "metadata.model_dil_v2", "index": i})
    for i, u in enumerate(meta.get("safe_urls") or []):
        if isinstance(u, str):
            cites.append({"url": u, "source": "metadata.safe_urls", "index": i})
    return cites


def extract_assets(raw_msg: dict) -> tuple[list[dict], list[dict]]:
    """(attachments, asset pointers) found anywhere in the message."""
    meta = raw_msg.get("metadata") or {}
    attachments = [a for a in meta.get("attachments") or [] if isinstance(a, dict)]
    pointers: list[dict] = []
    seen: set[tuple[str, str]] = set()
    for path, v in _walk(raw_msg):
        if not isinstance(v, str) or (path, v) in seen:
            continue
        m = POINTER_RE.match(v)
        if not m:
            continue
        seen.add((path, v))
        scheme = m.group(1)
        file_id = v[m.end() :]
        pointers.append({"pointer": v, "scheme": scheme, "file_id": file_id, "path": path})
    for path, v in _walk(raw_msg.get("content")):
        if isinstance(v, dict) and "asset_pointer" in v and isinstance(v["asset_pointer"], str):
            for p in pointers:
                if p["pointer"] == v["asset_pointer"]:
                    p.setdefault("detail", {k: x for k, x in v.items() if k != "asset_pointer"})
    return attachments, pointers


def extract_links(text: str) -> list[dict]:
    links = [{"kind": "markdown", "text": m.group(1), "url": m.group(2), "span": [m.start(), m.end()]} for m in MD_LINK_RE.finditer(text)]
    links += [{"kind": "link-element", "url": m.group(1), "span": [m.start(), m.end()]} for m in HREF_RE.finditer(text)]
    covered = [(m["span"][0], m["span"][1]) for m in links]
    for m in BARE_URL_RE.finditer(text):
        if not any(a <= m.start() < b for a, b in covered):
            links.append({"kind": "bare", "url": m.group(0).rstrip(".,;:"), "span": [m.start(), m.end()]})
    return links


def build_message(node_id: str, raw: dict) -> dict:
    meta = raw.get("metadata") if isinstance(raw.get("metadata"), dict) else {}
    content = raw.get("content") if isinstance(raw.get("content"), dict) else {}
    author = raw.get("author") if isinstance(raw.get("author"), dict) else {}
    text = flatten_content(raw.get("content"))
    widgets: list[dict] = []
    parts = content.get("parts") if isinstance(content.get("parts"), list) else None
    for pi, part in enumerate(parts or []):
        if isinstance(part, str):
            for w in find_widgets(part):
                d = w.as_dict()
                d["part_index"] = pi
                widgets.append(d)
    dil = meta.get("model_dil_v2")
    cites = extract_citations(meta)
    attachments, pointers = extract_assets(raw)
    urls = sorted({c["url"] for c in cites})
    return {
        "node_id": node_id,
        "id": raw.get("id"),
        "role": author.get("role"),
        "name": author.get("name"),
        "recipient": raw.get("recipient"),
        "status": raw.get("status"),
        "end_turn": raw.get("end_turn"),
        "create_time": raw.get("create_time"),
        "create_time_iso_utc": iso_utc(raw.get("create_time")),
        "update_time": raw.get("update_time"),
        "update_time_iso_utc": iso_utc(raw.get("update_time")),
        "model_slug": meta.get("model_slug") or meta.get("resolved_model_slug"),
        "resolved_model_slug": meta.get("resolved_model_slug"),
        "default_model_slug": meta.get("default_model_slug"),
        "thinking_effort": meta.get("thinking_effort"),
        "content_type": content.get("content_type"),
        "parts": copy.deepcopy(parts),
        "text": text,
        "hidden": bool(meta.get("is_visually_hidden_from_conversation")),
        "is_user_system_message": bool(meta.get("is_user_system_message")),
        "merged_from": meta.get("source_message_ids") if meta.get("is_merged_message") else None,
        "widgets": widgets,
        "widget_compiled_code": dil.get("code") if isinstance(dil, dict) and isinstance(dil.get("code"), str) else None,
        "cite_markers": [],  # filled by resolve_cite_markers once the conversation-wide ref index exists
        "citations": cites,
        "urls": urls,
        "links": extract_links(text),
        "attachments": attachments,
        "asset_pointers": pointers,
        "raw": raw,
    }


# ── tree ──────────────────────────────────────────────────────────────────────────────────


def _derive_tree(mapping: dict) -> tuple[dict[str, str | None], dict[str, list[str]], list[str]]:
    warnings: list[str] = []
    parent: dict[str, str | None] = {}
    children: dict[str, list[str]] = {nid: list(n.get("children") or []) for nid, n in mapping.items()}
    for nid, n in mapping.items():
        p = n.get("parent")
        parent.setdefault(nid, p if isinstance(p, str) else None)
    for nid, kids in list(children.items()):
        for k in kids:
            if k not in mapping:
                warnings.append(f"node {nid} lists child {k} that is not in the mapping")
                continue
            if parent.get(k) is None:
                parent[k] = nid
            elif parent[k] != nid:
                warnings.append(f"node {k} has parent {parent[k]} but is listed as a child of {nid}")
    for nid, p in list(parent.items()):
        if p and p in mapping and nid not in children[p]:
            children[p].append(nid)
            warnings.append(f"node {nid} names parent {p} but is missing from its children; added")
        if p and p not in mapping:
            warnings.append(f"node {nid} names parent {p} that is not in the mapping; treated as a root")
            parent[nid] = None
    return parent, children, warnings


def _pick_current(raw: dict, mapping: dict, children: dict, warnings: list[str]) -> str:
    cur = raw.get("current_node")
    if isinstance(cur, str) and cur in mapping:
        return cur
    lin = raw.get("linear_conversation")
    if isinstance(lin, list) and lin and isinstance(lin[-1], dict) and lin[-1].get("id") in mapping:
        warnings.append("current_node missing; used the last linear_conversation entry")
        return lin[-1]["id"]
    leaves = [n for n in mapping if not children[n]]
    if not leaves:
        raise SchemaError("conversation has no nodes")

    def t(n: str) -> float:
        m = mapping[n].get("message") or {}
        return m.get("create_time") or 0.0

    warnings.append("current_node missing; used the newest leaf")
    return max(leaves, key=t)


def normalise(raw: dict, source: dict) -> dict:
    """Build the archive object for one conversation. ``source`` is provenance (mode, url, ...)."""
    if not isinstance(raw.get("mapping"), dict) or not raw["mapping"]:
        raise SchemaError("conversation has no `mapping`")
    raw_sha = sha256_of(raw)
    mapping: dict[str, dict] = raw["mapping"]
    for nid, n in mapping.items():
        if not isinstance(n, dict):
            raise SchemaError(f"mapping[{nid}] is not an object")
    parent, children, warnings = _derive_tree(mapping)
    current = _pick_current(raw, mapping, children, warnings)

    path: list[str] = []
    seen: set[str] = set()
    n: str | None = current
    while n is not None and n not in seen:
        seen.add(n)
        path.append(n)
        n = parent.get(n)
    path.reverse()
    on_path = set(path)

    # classify every node: current path, alternate branch (subtree hanging off a fork), or detached
    kind: dict[str, str] = {n: "current" for n in path}
    branch_of: dict[str, str] = {}
    branches: list[dict] = []

    def claim(root: str, label: str, fork: str | None) -> None:
        ids: list[str] = []
        stack = [root]
        while stack:
            x = stack.pop()
            if x in kind:
                continue
            kind[x] = label
            ids.append(x)
            stack.extend(reversed(children.get(x, [])))
        if ids:
            bid = f"{label}-{len(branches) + 1}"
            for x in ids:
                branch_of[x] = bid
            branches.append({"branch_id": bid, "kind": label, "fork_node_id": fork, "root_node_id": root, "node_ids": ids})

    for fork in path:
        for ch in children.get(fork, []):
            if ch in mapping and ch not in on_path:
                claim(ch, "alternate", fork)
    for nid in mapping:
        if nid not in kind:
            claim(nid, "detached", parent.get(nid))
    depth: dict[str, int] = {}

    def depth_of(x: str) -> int:
        if x in depth:
            return depth[x]
        d, cur, guard = 0, x, set()
        while parent.get(cur) and cur not in guard:
            guard.add(cur)
            cur = parent[cur]
            d += 1
        depth[x] = d
        return d

    nodes: dict[str, dict] = {}
    for nid, nd in mapping.items():
        raw_msg = nd.get("message")
        node_raw = {k: v for k, v in nd.items() if k != "message"}
        rec = {
            "id": nid,
            "parent_id": parent.get(nid),
            "children": children.get(nid, []),
            "depth": depth_of(nid),
            "path_kind": kind[nid],
            "on_current_path": nid in on_path,
            "branch_id": branch_of.get(nid),
            "message_key_present": "message" in nd,
            "node_raw": node_raw,
            "message": build_message(nid, raw_msg) if isinstance(raw_msg, dict) else None,
        }
        nodes[nid] = rec

    resolve_cite_markers(nodes)

    turns = build_turns(path, nodes)
    conversation_raw = {k: v for k, v in raw.items() if k != "mapping"}
    models: dict[str, int] = {}
    for rec in nodes.values():
        m = rec["message"]
        if m and m["role"] == "assistant" and m["model_slug"]:
            models[m["model_slug"]] = models.get(m["model_slug"], 0) + 1

    cid = raw.get("conversation_id") or raw.get("id") or source.get("conversation_id")
    archive = {
        "schema": SCHEMA,
        "source": {**source, "raw_sha256": raw_sha},
        "conversation": {
            "id": cid,
            "title": raw.get("title"),
            "create_time": raw.get("create_time"),
            "create_time_iso_utc": iso_utc(raw.get("create_time")),
            "update_time": raw.get("update_time"),
            "update_time_iso_utc": iso_utc(raw.get("update_time")),
            "default_model_slug": raw.get("default_model_slug"),
            "models_used": models,
            "current_node": current,
            "root_node_ids": [n for n in mapping if not parent.get(n)],
            "node_count": len(mapping),
        },
        "conversation_raw": conversation_raw,
        "current_path": path,
        "turns": turns,
        "branches": branches,
        "sources": build_source_index(nodes),
        "stats": build_stats(nodes, path, turns, branches),
        "warnings": warnings,
        "nodes": nodes,
    }
    return archive


def resolve_cite_markers(nodes: dict[str, dict]) -> None:
    """Resolve ``<Cite refs={["turn1search2"]}/>`` markers against every search result in the conversation."""
    index: dict[str, dict] = {}
    for rec in nodes.values():
        m = rec["message"]
        if not m:
            continue
        for c in m["citations"]:
            if c.get("ref") and c["source"] == "metadata.search_result_groups":
                index.setdefault(c["ref"], c)
    for rec in nodes.values():
        m = rec["message"]
        if not m:
            continue
        own = {c["ref"]: c for c in m["citations"] if c.get("ref")}
        by_span: dict[str, list[str]] = {}
        for c in m["citations"]:
            for r in c.get("refs") or []:
                by_span.setdefault(r, []).append(c["url"])
        for mm in CITE_MARKER_RE.finditer(m["text"]):
            try:
                refs = json.loads(mm.group(1))
            except json.JSONDecodeError:
                refs = []
            resolved, unresolved = [], []
            for r in refs:
                hit = own.get(r) or index.get(r)
                urls = by_span.get(r, [])
                if hit or urls:
                    resolved.append({"ref": r, "url": (hit or {}).get("url") or urls[0], "title": (hit or {}).get("title"), "urls": urls})
                else:
                    unresolved.append(r)
            m["cite_markers"].append({"span": [mm.start(), mm.end()], "marker": mm.group(0), "refs": refs, "resolved": resolved, "unresolved": unresolved})


def build_turns(path: list[str], nodes: dict[str, dict]) -> list[dict]:
    """Group the current path into turns: one per visible user prompt, with the nodes that answered it."""
    turns: list[dict] = []
    cur: dict | None = None
    preamble: list[str] = []
    for nid in path:
        m = nodes[nid]["message"]
        if not m:
            continue
        starts = m["role"] == "user" and not m["hidden"] and not m["is_user_system_message"]
        if starts:
            cur = {"index": len(turns) + 1, "user_node_id": nid, "response_node_ids": [], "final_answer_node_id": None}
            turns.append(cur)
            continue
        if cur is None:
            preamble.append(nid)
            continue
        cur["response_node_ids"].append(nid)
        if m["role"] == "assistant" and m["content_type"] == "text" and not m["hidden"] and m["text"].strip():
            cur["final_answer_node_id"] = nid
    if preamble:
        turns.insert(0, {"index": 0, "user_node_id": None, "response_node_ids": preamble, "final_answer_node_id": None})
    return turns


def build_source_index(nodes: dict[str, dict]) -> list[dict]:
    idx: dict[str, dict] = {}
    for nid, rec in nodes.items():
        m = rec["message"]
        if not m:
            continue
        for c in m["citations"]:
            e = idx.setdefault(c["url"], {"url": c["url"], "titles": [], "publishers": [], "node_ids": []})
            for key, field_name in (("title", "titles"), ("source_name", "publishers"), ("source_label", "publishers")):
                if isinstance(c.get(key), str) and c[key].strip() and c[key] not in e[field_name]:
                    e[field_name].append(c[key])
            if nid not in e["node_ids"]:
                e["node_ids"].append(nid)
    return sorted(idx.values(), key=lambda e: e["url"])


def build_stats(nodes: dict[str, dict], path: list[str], turns: list[dict], branches: list[dict]) -> dict:
    roles: dict[str, int] = {}
    ctypes: dict[str, int] = {}
    for rec in nodes.values():
        m = rec["message"]
        if m:
            roles[m["role"]] = roles.get(m["role"], 0) + 1
            ctypes[m["content_type"]] = ctypes.get(m["content_type"], 0) + 1
    on_path = [nodes[i]["message"] for i in path if nodes[i]["message"]]
    return {
        "nodes": len(nodes),
        "messages": sum(1 for r in nodes.values() if r["message"]),
        "messages_on_current_path": len(on_path),
        "by_role": roles,
        "by_content_type": ctypes,
        "turns": len([t for t in turns if t["user_node_id"]]),
        "visible_user_messages_on_path": sum(1 for m in on_path if m["role"] == "user" and not m["hidden"] and not m["is_user_system_message"]),
        "visible_assistant_messages_on_path": sum(1 for m in on_path if m["role"] == "assistant" and not m["hidden"]),
        "branches": len(branches),
        "widgets": sum(len(r["message"]["widgets"]) for r in nodes.values() if r["message"]),
        "citation_records": sum(len(r["message"]["citations"]) for r in nodes.values() if r["message"]),
        "unique_urls": len({u for r in nodes.values() if r["message"] for u in r["message"]["urls"]}),
        "asset_pointers": sum(len(r["message"]["asset_pointers"]) for r in nodes.values() if r["message"]),
    }


def reconstruct_raw(archive: dict) -> dict:
    """Rebuild the source conversation exactly from an archive (the losslessness proof)."""
    mapping: dict[str, Any] = {}
    for nid, rec in archive["nodes"].items():
        node = dict(rec["node_raw"])
        if rec["message_key_present"]:
            node["message"] = rec["message"]["raw"] if rec["message"] else None
        mapping[nid] = node
    return {**archive["conversation_raw"], "mapping": mapping}


# ── input detection ───────────────────────────────────────────────────────────────────────


def conversations_in(obj: Any) -> list[dict]:
    """Return the conversation objects in a backend response, an export file, or a share payload."""
    if isinstance(obj, dict) and isinstance(obj.get("mapping"), dict):
        return [obj]
    if isinstance(obj, list):
        out: list[dict] = []
        for it in obj:
            out.extend(conversations_in(it))
        return out
    if isinstance(obj, dict):
        for key in ("conversations", "items", "data", "conversation"):
            if key in obj:
                found = conversations_in(obj[key])
                if found:
                    return found
    raise SchemaError("input is not a ChatGPT conversation (no `mapping`), a list of them, or a wrapper holding them")
