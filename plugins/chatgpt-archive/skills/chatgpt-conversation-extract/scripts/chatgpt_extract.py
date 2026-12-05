#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""chatgpt_extract.py — lossless, machine-readable extraction of a ChatGPT conversation.

  share   <url|id> [--out DIR]       Mode A: a public share, fetched with curl as ChatGPT's own share JSON
                                     (GET chatgpt.com/backend-api/share/<id>, no login).
  share   --json FILE [--out DIR]    the same from a share JSON you already saved.
  normalise <file>... --out DIR      Mode B / export: a backend `conversation/{id}` response saved from
                                     the owner's own browser, or the official export's conversations.json.
  check   DIR [--witness FILE]      completeness check over DIR/conversation.json (+ share.json, .md); exits 1 if incomplete.
  witness DIR FILE                   the same check, plus: every substantive line of an independently rendered copy of the
                                     share (the text of the rendered page) must be in conversation.md.
  witness-render <url> --out DIR     render the share in chrome-headless-shell (driven by agent-browser), save the text of
                                     every turn as DIR/witness.txt and every image it shows under DIR/assets/ with SHA-256;
                                     when DIR holds an archive, check it against the witness.
  page-script (--id ID... | --all)   write the mcp-drive steps.json that runs Mode B inside the owner's own signed-in tab.
  collect <mcp-drive output> --out DIR   write the export file(s), and with --files the downloaded files under DIR/files/,
                                     from the saved output of that run; exits 1 unless everything asked for was delivered.
Writes DIR/conversation.json (lossless), DIR/conversation.md (readable) and, for a share, DIR/share.json.
Standard library only.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import re
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from chatgpt_archive.completeness import Report, check_archive, check_files  # noqa: E402
from chatgpt_archive.normalise import SchemaError, conversations_in, normalise, sha256_of  # noqa: E402
from chatgpt_archive.render_md import render_markdown  # noqa: E402
from chatgpt_archive.render import RenderError, render_share, turns_against_archive  # noqa: E402
from chatgpt_archive.share import FetchError, fetch_share_json, parse_share_json, share_url  # noqa: E402


MAX_MEMBER_BYTES = 1_000_000_000


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _read_witness(path: str | None) -> str | None:
    return Path(path).read_text(encoding="utf-8") if path else None


def _write(outdir: Path, archive: dict, share_json: str | None, witness: str | None = None) -> Report:
    outdir.mkdir(parents=True, exist_ok=True)
    (outdir / "conversation.json").write_text(json.dumps(archive, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    md = render_markdown(archive)
    (outdir / "conversation.md").write_text(md, encoding="utf-8")
    if share_json is not None:
        (outdir / "share.json").write_text(share_json, encoding="utf-8")
    report = check_archive(archive, share_json=share_json, markdown=md, witness=witness)
    (outdir / "check.json").write_text(json.dumps(report.as_dict(), ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    return report


def cmd_share(args: argparse.Namespace) -> int:
    if args.json:
        body = Path(args.json).read_text(encoding="utf-8")
        url, sid = (share_url(args.target) if args.target else (None, None))
    else:
        if not args.target:
            print("share: give a URL/id or --json FILE", file=sys.stderr)
            return 2
        url, sid = share_url(args.target)
        body = fetch_share_json(sid)
    raw = parse_share_json(body)
    source = {"mode": "share", "url": url, "endpoint": f"https://chatgpt.com/backend-api/share/{sid}" if sid else None,
              "input_file": Path(args.json).name if args.json else None, "fetched_at": _now(),
              "json_sha256_as_fetched": hashlib.sha256(body.encode()).hexdigest(), "json_bytes_as_fetched": len(body.encode())}
    if sid:
        source["share_id"] = sid
    archive = normalise(raw, source)
    outdir = Path(args.out or f"chatgpt-{(sid or archive['conversation']['id'] or 'share')[:8]}")
    report = _write(outdir, archive, body, _read_witness(args.witness))
    print(f"wrote {outdir}/conversation.json, conversation.md, share.json, check.json")
    print(report.render())
    return 0 if report.ok else 1


def _load_json_inputs(path: Path) -> list:
    """JSON from a file, or from every conversations*.json member of an export ZIP."""
    if path.suffix.lower() != ".zip":
        return [json.loads(path.read_text(encoding="utf-8"))]
    out = []
    with zipfile.ZipFile(path) as zf:
        for info in sorted(zf.infolist(), key=lambda i: i.filename):
            name = Path(info.filename).name
            if name.startswith("conversations") and name.endswith(".json"):
                with zf.open(info) as fh:
                    data = fh.read(MAX_MEMBER_BYTES + 1)  # bounded by what is really inflated, not by the header
                if len(data) > MAX_MEMBER_BYTES:
                    raise SchemaError(f"{info.filename} inflates to more than {MAX_MEMBER_BYTES // 10**6} MB")
                out.append(json.loads(data.decode("utf-8")))
    if not out:
        raise SchemaError(f"no conversations*.json inside {path}")
    return out


def cmd_normalise(args: argparse.Namespace) -> int:
    rc = 0
    out = Path(args.out)
    for f in args.files:
        for raw in (c for data in _load_json_inputs(Path(f)) for c in conversations_in(data)):
            cid = raw.get("conversation_id") or raw.get("id")
            # an id from a file is untrusted: keep no path parts; with no id, name the folder by the content digest
            dirname = re.sub(r"[^A-Za-z0-9_-]", "_", str(cid))[:80] if cid else sha256_of(raw)[:16]
            source = {"mode": args.mode, "input_file": Path(f).name, "converted_at": _now(), "conversation_id": cid}
            archive = normalise(raw, source)
            target = out / dirname
            report = _write(target, archive, None)
            print(f"{cid}: {'COMPLETE' if report.ok else 'INCOMPLETE'} -> {target}")
            if not report.ok:
                print(report.render())
                rc = 1
    return rc


def cmd_check(args: argparse.Namespace) -> int:
    outdir = Path(args.dir)
    report = check_files(outdir, _read_witness(args.witness))
    if args.witness:  # the per-rule counts are part of the record
        (outdir / "check.json").write_text(json.dumps(report.as_dict(), ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(json.dumps(report.as_dict(), ensure_ascii=False, indent=1) if args.json else report.render())
    return 0 if report.ok else 1


def cmd_page_script(args: argparse.Namespace) -> int:
    if not args.id and not args.all:
        print("page-script: give --id ID (repeatable) or --all", file=sys.stderr)
        return 2
    here = Path(__file__).resolve().parent
    js = (here / "page_export.js").read_text(encoding="utf-8")
    cfg = {"ids": args.id or [], "all": bool(args.all), "max": args.max, "delayMs": args.delay_ms, "files": bool(args.files), "maxBytes": args.max_bytes}
    start, end = js.index("/*CONFIG*/"), js.index("/*END*/")
    js = js[:start] + json.dumps(cfg) + js[end + len("/*END*/") :]
    code = (here / "capture_wrapper.js").read_text(encoding="utf-8").replace("/*PAGEFN*/", js.strip())
    steps = [
        {"tool": "browser_navigate", "args": {"url": "https://chatgpt.com/"}, "quiet": True},
        # not quiet: the result is the delivery. It holds conversation text and files, never the token. "max" is
        # only a ceiling on the printed characters; it must not truncate the result, which collect cannot parse then.
        {"tool": "browser_run_code_unsafe", "args": {"code": code}, "max": 10**10},
    ]
    Path(args.out).write_text(json.dumps(steps, indent=1) + "\n", encoding="utf-8")
    print(f"wrote {args.out}: run it on the Mac with `bun \"$(cc-plugin-root chrome-profiles)/scripts/mcp-drive.ts\" ext <account-email> {args.out} > run.out`, then `chatgpt_extract.py collect run.out --out DIR`")
    return 0


def _result_in(text: str) -> dict:
    """The capture wrapper's result in mcp-drive output: a line that is a JSON string (`"{...`) holding {status, delivered}."""
    for line in text.splitlines():
        line = line.strip()
        if not line.startswith(('"{', "{")):
            continue
        try:
            val = json.loads(line)
            if isinstance(val, str):
                val = json.loads(val)
        except ValueError:
            continue
        if isinstance(val, dict) and isinstance(val.get("status"), dict) and isinstance(val.get("delivered"), list):
            return val
    raise SchemaError("no Mode B result in the mcp-drive output: the step failed, or its text was cut short (page-script sets max high enough; was the output piped through head?)")


def _safe_name(name: object) -> str:
    base = re.sub(r"[^\w.-]+", "_", Path(str(name)).name).lstrip(".")
    if not base:
        raise SchemaError(f"delivered file has no usable name: {name!r}")
    return base[:150]


def cmd_collect(args: argparse.Namespace) -> int:
    result = _result_in(Path(args.output).read_text(encoding="utf-8"))
    status, delivered = result["status"], result["delivered"]
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    file_map = {m.get("name"): m for m in status.get("file_map") or []}
    index, written, rc = [], [], 0
    for item in delivered:
        name = _safe_name(item.get("name"))
        enc = item.get("encoding")
        if enc == "utf8":
            data = str(item.get("data", "")).encode("utf-8")
        elif enc == "base64":
            data = base64.b64decode(item.get("data", ""), validate=True)
        else:
            raise SchemaError(f"{name}: unknown encoding {enc!r}")
        if len(data) != item.get("bytes"):
            print(f"FAIL {name}: {len(data)} bytes arrived, the page counted {item.get('bytes')}", file=sys.stderr)
            rc = 1
            continue
        meta = file_map.get(item.get("name"))
        target = out / "files" / name if meta else out / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        written.append(str(target.relative_to(out)))
        if meta:
            index.append({"file": f"files/{name}", "file_id": meta.get("file_id"), "pointers": meta.get("pointers"), "mime_type": item.get("mime_type"),
                          "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()})
    if index:
        (out / "files" / "index.json").write_text(json.dumps(index, indent=1) + "\n", encoding="utf-8")
    (out / "status.json").write_text(json.dumps(status, indent=1) + "\n", encoding="utf-8")
    skipped = status.get("files_skipped") or []
    print(f"saved: {written}")
    for sk in skipped:
        print(f"skipped {sk.get('pointer')}: {sk.get('reason')}")
    for er in status.get("errors") or []:
        print(f"error {er}")
    # honest: ok only when the page said so AND every file written is one the page named (written is what is on disk)
    ok = bool(status.get("ok")) and rc == 0 and bool(written)
    if not written:
        print("nothing was delivered", file=sys.stderr)
    print(f"RESULT: {'DELIVERED' if ok else 'NOT DELIVERED IN FULL'}; next: chatgpt_extract.py normalise {out}/chatgpt-export-*.json --out DIR")
    return 0 if ok else 1


def cmd_witness_render(args: argparse.Namespace) -> int:
    url, _ = share_url(args.url)
    outdir = Path(args.out)
    no_sandbox = True if args.no_sandbox else (False if args.sandbox else None)
    record = render_share(url, outdir, no_sandbox=no_sandbox, headless_shell=args.headless_shell, agent_browser=args.agent_browser)
    counts = ", ".join(f"{v} {k}" for k, v in record["turn_counts"].items())
    print(f"wrote {outdir}/witness.txt ({counts} turns), render.json, assets/ ({record['assets']}, {record['asset_failures']} failed) in {record['seconds']}s")
    rc = 1 if record["asset_failures"] else 0
    if not (outdir / "conversation.json").exists():
        print(f"no archive in {outdir}: grade one with `chatgpt_extract.py check DIR --witness {outdir}/witness.txt`")
        return rc
    archive = json.loads((outdir / "conversation.json").read_text(encoding="utf-8"))
    problems = turns_against_archive(record, archive)
    for p in problems:
        print(f"FAIL  {p}")
    report = check_files(outdir, (outdir / "witness.txt").read_text(encoding="utf-8"))
    (outdir / "check.json").write_text(json.dumps(report.as_dict() | {"render_turn_problems": problems}, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(report.render())
    return 1 if problems or not report.ok or rc else 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Lossless extraction of a ChatGPT conversation (JSON + Markdown).")
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("share", help="Mode A: public share page")
    s.add_argument("target", nargs="?", help="https://chatgpt.com/share/<id> or the bare id")
    s.add_argument("--json", help="read a saved share JSON (backend-api/share/<id>) instead of fetching")
    s.add_argument("--out", help="output directory (default ./chatgpt-<id8>)")
    s.add_argument("--witness", help="an independently rendered copy of the share to cross-check conversation.md against")
    s.set_defaults(func=cmd_share)
    n = sub.add_parser("normalise", help="a backend conversation response or an export's conversations.json")
    n.add_argument("files", nargs="+")
    n.add_argument("--out", required=True)
    n.add_argument("--mode", choices=["backend", "export"], default="backend")
    n.set_defaults(func=cmd_normalise)
    c = sub.add_parser("check", help="completeness check of an output directory")
    c.add_argument("dir")
    c.add_argument("--json", action="store_true")
    c.add_argument("--witness", help="also cross-check conversation.md against this independently rendered copy (rewrites check.json)")
    c.set_defaults(func=cmd_check)
    w = sub.add_parser("witness", help="completeness check plus the outside-witness cross-check")
    w.add_argument("dir")
    w.add_argument("witness", help="the rendered page's text of the same share (witness-render writes it)")
    w.add_argument("--json", action="store_true")
    w.set_defaults(func=cmd_check)
    g = sub.add_parser("page-script", help="Mode B: write the mcp-drive steps.json for the owner's signed-in tab")
    g.add_argument("--id", action="append", help="conversation id (repeatable)")
    g.add_argument("--all", action="store_true", help="every conversation in the account")
    g.add_argument("--max", type=int, default=0, help="stop listing after this many (0 = no limit)")
    g.add_argument("--delay-ms", type=int, default=600)
    g.add_argument("--files", action="store_true", help="also download file-service:// and sediment:// files (base64 through the same capture)")
    g.add_argument("--max-bytes", type=int, default=200_000_000, help="stop downloading files once their total would pass this (default 200 MB); the rest are reported as skipped")
    g.add_argument("--out", default="steps.json")
    g.set_defaults(func=cmd_page_script)
    k = sub.add_parser("collect", help="Mode B: write the delivered files from the saved mcp-drive output")
    k.add_argument("output", help="the saved stdout of the mcp-drive run")
    k.add_argument("--out", required=True)
    k.set_defaults(func=cmd_collect)
    r = sub.add_parser("witness-render", help="render the share in chrome-headless-shell and save its text and images as the witness")
    r.add_argument("url", help="https://chatgpt.com/share/<id> or the bare id")
    r.add_argument("--out", required=True, help="directory for witness.txt, render.json and assets/ (an archive directory: it is then checked)")
    sb = r.add_mutually_exclusive_group()
    sb.add_argument("--no-sandbox", action="store_true", help="run Chrome without its sandbox (chatgpt.com/share URLs only; default on where AppArmor blocks it)")
    sb.add_argument("--sandbox", action="store_true", help="keep Chrome's sandbox even where AppArmor is detected")
    r.add_argument("--headless-shell", help="chrome-headless-shell binary (default: $CHATGPT_ARCHIVE_HEADLESS_SHELL, the fleet path, then PATH)")
    r.add_argument("--agent-browser", help="agent-browser binary (default: $CHATGPT_ARCHIVE_AGENT_BROWSER, then PATH)")
    r.set_defaults(func=cmd_witness_render)
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except (FetchError, RenderError, SchemaError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 3


if __name__ == "__main__":
    sys.exit(main())
