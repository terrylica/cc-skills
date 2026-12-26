"""witness-render: the outside witness, rendered by Google's chrome-headless-shell driven by Vercel's agent-browser.

The share page virtualises its transcript (measured 2026-12-05): every turn is an ``<li data-message-role>`` in
``ol[data-conversation-transcript]``, but a user turn far from the viewport is an empty ``data-transcript-spacer``
placeholder that fills only when scrolled into view, and empties again once it is far away. A single
``document.body.innerText`` therefore misses most user prompts. This module visits every turn in order, waits
until it is filled, walks it through the viewport (parts hydrate when visible), and takes its text and its
images while it is filled. A turn that stays a placeholder is an error, never a silent gap.

The browser is started for one share and closed in a ``finally``. ``--no-sandbox`` (needed where AppArmor stops
Chrome's sandbox, Ubuntu 24.04 and later) is refused for any URL that is not a chatgpt.com share.
"""

from __future__ import annotations

import base64
import hashlib
import json
import mimetypes
import os
import platform
import secrets
import shutil
import subprocess
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import unquote_to_bytes, urlparse

from .share import is_share_url

APPARMOR_USERNS = Path("/proc/sys/kernel/apparmor_restrict_unprivileged_userns")
SHELL_CANDIDATES = (Path.home() / ".local/share/browser-stack/chrome-headless-shell/chrome-headless-shell",)
MAX_ASSET_BYTES = 50_000_000
TRANSCRIPT = "ol[data-conversation-transcript] > li[data-message-role]"


class RenderError(RuntimeError):
    pass


def apparmor_blocks_sandbox() -> bool:
    """True on a Linux host whose AppArmor stops unprivileged user namespaces, which Chrome's sandbox needs."""
    if platform.system() != "Linux":
        return False
    try:
        return APPARMOR_USERNS.read_text().strip() == "1"
    except OSError:
        return False


def browser_args(url: str, no_sandbox: bool) -> list[str]:
    """Chrome launch arguments. ``--no-sandbox`` only ever for a chatgpt.com share URL: enforced here, not by convention."""
    if no_sandbox and not is_share_url(url):
        raise RenderError(f"--no-sandbox is allowed only for https://chatgpt.com/share/<id> URLs, refused for {url!r}")
    return ["--no-sandbox"] if no_sandbox else []


def find_headless_shell(explicit: str | None = None) -> str:
    for cand in (explicit, os.environ.get("CHATGPT_ARCHIVE_HEADLESS_SHELL"), *map(str, SHELL_CANDIDATES), shutil.which("chrome-headless-shell")):
        if cand and Path(cand).is_file() and os.access(cand, os.X_OK):
            return cand
    raise RenderError("chrome-headless-shell not found: pass --headless-shell PATH or set CHATGPT_ARCHIVE_HEADLESS_SHELL "
                      "(the fleet installs it at ~/.local/share/browser-stack/chrome-headless-shell/)")


def find_agent_browser(explicit: str | None = None) -> str:
    for cand in (explicit, os.environ.get("CHATGPT_ARCHIVE_AGENT_BROWSER"), shutil.which("agent-browser")):
        if cand and Path(cand).is_file() and os.access(cand, os.X_OK):
            return cand
    raise RenderError("agent-browser not found on PATH: pass --agent-browser PATH")


SETTLE_JS = """JSON.stringify({settled: document.documentElement.dataset.conversationStateSettled || null,
  turns: document.querySelectorAll(%s).length, title: document.title, url: location.href})""" % json.dumps(TRANSCRIPT)

# One turn: bring it into view, wait until its placeholder is filled, walk it through the viewport, then take its
# text, images, inline SVG charts and canvases. Same-origin and blob: images are read here (the page holds the
# cookies and the blob); others are listed for the caller to download.
STEP_JS = r"""(async (i, maxBytes) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const lis = [...document.querySelectorAll(%s)];
  const li = lis[i];
  if (!li) return JSON.stringify({ error: "turn " + i + " is not in the transcript", turns: lis.length });
  li.scrollIntoView({ block: "start" });
  for (let k = 0; k < 80 && li.querySelector("[data-transcript-spacer]"); k++) await sleep(100);
  const box = li.getBoundingClientRect(), top = box.top + scrollY, step = Math.max(200, innerHeight * 0.8);
  for (let y = top; y < top + box.height; y += step) { scrollTo(0, y); await sleep(60); }
  await sleep(200);
  const b64 = async (url) => {
    try {
      const r = await fetch(url, { credentials: "include" });
      if (!r.ok) return { error: "HTTP " + r.status };
      const buf = new Uint8Array(await r.arrayBuffer());
      if (buf.length > maxBytes) return { error: "larger than " + maxBytes + " bytes" };
      let s = ""; for (let j = 0; j < buf.length; j += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(j, j + 0x8000));
      return { data: btoa(s), mime: r.headers.get("content-type") || "" };
    } catch (e) { return { error: String(e) }; }
  };
  const images = [];
  for (const m of li.querySelectorAll("img")) {
    const src = m.currentSrc || m.src;
    if (!src) continue;
    const rec = { tag: "img", src, alt: m.alt || "", width: m.naturalWidth, height: m.naturalHeight };
    const same = src.startsWith("blob:") || (src.startsWith("http") && new URL(src).origin === location.origin);
    if (same) Object.assign(rec, await b64(src));
    images.push(rec);
  }
  for (const s of li.querySelectorAll("svg")) {
    if (s.parentElement.closest("svg")) continue;
    const r = s.getBoundingClientRect();
    if (r.width <= 32 || r.height <= 32) continue;  // an icon, not content
    const c = s.cloneNode(true);
    if (!c.getAttribute("xmlns")) c.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    images.push({ tag: "svg", src: "inline-svg", width: Math.round(r.width), height: Math.round(r.height), svg: c.outerHTML });
  }
  for (const c of li.querySelectorAll("canvas")) {
    try { images.push({ tag: "canvas", src: "canvas", width: c.width, height: c.height, data: c.toDataURL("image/png").split(",")[1], mime: "image/png" }); }
    catch (e) { images.push({ tag: "canvas", src: "canvas", error: String(e) }); }
  }
  const frames = [...li.querySelectorAll("iframe")].map((f) => f.src);
  return JSON.stringify({ i, turns: lis.length, role: li.dataset.messageRole, id: li.id,
    parked: !!li.querySelector("[data-transcript-spacer]"), text: li.innerText, images, frames });
})""" % json.dumps(TRANSCRIPT)

CHROME_JS = """(() => { const ol = document.querySelector("ol[data-conversation-transcript]"); const d = ol.style.display;
  ol.style.display = "none"; const t = document.body.innerText; ol.style.display = d; return JSON.stringify(t); })()"""


@dataclass
class Session:
    """One agent-browser session on one chrome-headless-shell. Every call carries the same environment: agent-browser
    restarts the browser when launch settings differ between calls (measured)."""

    agent_browser: str
    shell: str
    args: list[str]
    name: str = field(default_factory=lambda: f"cgpt-witness-{os.getpid()}-{secrets.token_hex(3)}")

    @property
    def env(self) -> dict[str, str]:
        # inherited agent-browser settings (a profile, a saved login, auto-connect to desktop Chrome, a cloud provider)
        # must not reach this browser
        env = {k: v for k, v in os.environ.items() if not k.startswith("AGENT_BROWSER_")}
        env["AGENT_BROWSER_EXECUTABLE_PATH"] = self.shell
        if self.args:
            env["AGENT_BROWSER_ARGS"] = ",".join(self.args)
        return env

    def run(self, *argv: str, timeout: int = 120) -> str:
        cmd = [self.agent_browser, "--session", self.name, *argv]
        try:
            proc = subprocess.run(cmd, env=self.env, capture_output=True, text=True, timeout=timeout, check=False)
        except subprocess.TimeoutExpired as exc:
            raise RenderError(f"agent-browser {argv[0]} did not answer within {timeout}s") from exc
        if proc.returncode != 0:
            raise RenderError(f"agent-browser {argv[0]} exited {proc.returncode}: {(proc.stderr or proc.stdout).strip()[:300]}")
        return proc.stdout

    def eval(self, js: str, timeout: int = 120) -> Any:
        """Every script this module evaluates only reads the page or scrolls it, so a lost reply is asked for again."""
        for attempt in range(3):
            try:
                printed = self.run("eval", js, timeout=timeout)
                break
            except RenderError as exc:
                # agent-browser's own read timeout on a busy renderer (measured: "os error 35")
                if "no response came back" not in str(exc) or attempt == 2:
                    raise
                time.sleep(2)
        out = [line for line in printed.splitlines() if line.strip()]
        if not out:
            raise RenderError("agent-browser eval printed nothing")
        val = json.loads(out[-1])
        return json.loads(val) if isinstance(val, str) else val

    def close(self) -> None:
        subprocess.run([self.agent_browser, "--session", self.name, "close"], env=self.env, capture_output=True, timeout=60, check=False)


def _ext(mime: str, src: str) -> str:
    mime = (mime or "").split(";")[0].strip()
    if mime == "image/svg+xml":
        return ".svg"
    guess = mimetypes.guess_extension(mime) if mime else None
    if guess:
        return ".jpg" if guess == ".jpe" else guess
    suffix = Path(urlparse(src).path).suffix
    return suffix if 1 < len(suffix) <= 5 else ".bin"


def _kind(rec: dict) -> str:
    src = rec.get("src", "")
    if rec["tag"] in ("svg", "canvas"):
        return {"svg": "inline-svg", "canvas": "canvas"}[rec["tag"]]
    if src.startswith("data:image/svg+xml"):
        return "svg-data-uri"
    if "google.com/s2/favicons" in src:
        return "favicon"
    if "/backend-api/estuary/" in src or "files.oaiusercontent.com" in src or "/backend-api/files/" in src:
        return "conversation-file"
    return "image"


def _bytes_of(rec: dict) -> tuple[bytes, str]:
    """The asset's bytes and mime type, or raises RenderError naming why it could not be had."""
    if rec.get("error"):
        raise RenderError(rec["error"])
    if rec["tag"] == "svg":
        return rec["svg"].encode("utf-8"), "image/svg+xml"
    if rec.get("data") is not None:
        return base64.b64decode(rec["data"]), rec.get("mime") or ""
    src = rec["src"]
    if src.startswith("data:"):
        head, _, body = src.partition(",")
        mime = head[5:].split(";")[0]
        if ";base64" in head:
            return base64.b64decode(body), mime
        return unquote_to_bytes(body), mime
    if src.startswith(("http://", "https://")):
        proc = subprocess.run(["curl", "-sSL", "--max-time", "60", "--max-filesize", str(MAX_ASSET_BYTES), "-w", "\n%{http_code} %{content_type}", src],
                              capture_output=True, check=False)
        if proc.returncode != 0:
            raise RenderError(f"curl exited {proc.returncode}")
        body, _, tail = proc.stdout.rpartition(b"\n")
        code, _, mime = tail.decode().partition(" ")
        # an image body is what the page shows whatever the status: Google's favicon service answers an unknown
        # domain with HTTP 404 and its default globe icon (measured 2026-12-05)
        if code != "200" and not (mime.startswith("image/") and body):
            raise RenderError(f"HTTP {code}")
        return body, mime
    raise RenderError(f"no way to read {src[:40]!r}")


def save_assets(turns: list[dict], outdir: Path) -> dict:
    """Write every image, inline SVG and canvas the turns rendered to ``outdir/assets/``, one file per distinct source,
    with a manifest of SHA-256, bytes, mime type, kind and the turns that show it. Failures are listed, never dropped."""
    adir = outdir / "assets"
    adir.mkdir(parents=True, exist_ok=True)
    old = adir / "manifest.json"
    if old.exists():  # a re-render replaces the files an earlier render wrote, and only those
        for rec in json.loads(old.read_text(encoding="utf-8")).get("assets", []):
            target = outdir / str(rec.get("file", ""))
            if target.parent == adir and target.is_file():
                target.unlink()
    by_key: dict[str, dict] = {}
    failures: list[dict] = []
    for t in turns:
        for rec in t["images"]:
            key = rec["src"] if rec["tag"] == "img" else hashlib.sha256((rec.get("svg") or rec.get("data") or "").encode()).hexdigest()
            if key in by_key:
                if t["message_id"] not in by_key[key]["message_ids"]:
                    by_key[key]["message_ids"].append(t["message_id"])
                continue
            try:
                data, mime = _bytes_of(rec)
            except RenderError as exc:
                failures.append({"src": rec["src"][:300], "kind": _kind(rec), "message_id": t["message_id"], "reason": str(exc)})
                by_key[key] = {"message_ids": [t["message_id"]], "failed": True}
                continue
            digest = hashlib.sha256(data).hexdigest()
            name = f"{len([v for v in by_key.values() if not v.get('failed')]):03d}-{_kind(rec)}-{digest[:12]}{_ext(mime, rec['src'])}"
            (adir / name).write_bytes(data)
            by_key[key] = {"file": f"assets/{name}", "sha256": digest, "bytes": len(data), "mime": mime.split(";")[0], "kind": _kind(rec),
                           "source": rec["src"] if not rec["src"].startswith("data:") else f"data URI ({len(rec['src'])} chars)",
                           "width": rec.get("width"), "height": rec.get("height"), "alt": rec.get("alt", ""), "message_ids": [t["message_id"]]}
    files = [v for v in by_key.values() if not v.get("failed")]
    manifest = {"assets": files, "failures": failures,
                "counts": {k: sum(1 for f in files if f["kind"] == k) for k in sorted({f["kind"] for f in files})}}
    (adir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    return manifest


def render_share(url: str, outdir: Path, *, no_sandbox: bool | None = None, headless_shell: str | None = None,
                 agent_browser: str | None = None, settle_timeout: int = 90) -> dict:
    """Render the share, write ``outdir/witness.txt``, ``outdir/render.json`` and ``outdir/assets/``; return the record."""
    if not is_share_url(url):
        raise RenderError(f"witness-render takes a https://chatgpt.com/share/<id> URL, got {url!r}")
    sandbox_off = apparmor_blocks_sandbox() if no_sandbox is None else no_sandbox
    session = Session(find_agent_browser(agent_browser), find_headless_shell(headless_shell), browser_args(url, sandbox_off))
    outdir.mkdir(parents=True, exist_ok=True)
    started = time.time()
    try:
        session.run("open", url, timeout=settle_timeout + 30)
        state: dict = {}
        deadline = time.time() + settle_timeout
        while time.time() < deadline:
            state = session.eval(SETTLE_JS)
            if state.get("settled") == "complete" and state.get("turns"):
                break
            time.sleep(1)
        else:
            raise RenderError(f"the share never settled with a transcript in {settle_timeout}s (last state: {state}); "
                              "a login wall or a changed page shows here")
        # the page pins the scroll to the bottom until the first real input; one wheel event releases it
        session.run("mouse", "move", "400", "300")
        session.run("mouse", "wheel", "-400")
        time.sleep(0.5)
        turns, parked = [], []
        for i in range(state["turns"]):
            rec: dict = {}
            for _ in range(3):
                rec = session.eval(f"({STEP_JS})({i}, {MAX_ASSET_BYTES})", timeout=180)
                if rec.get("error"):
                    raise RenderError(rec["error"])
                if not rec["parked"]:
                    break
            if rec["parked"]:
                parked.append(rec["id"])
            turns.append({"index": i, "role": rec["role"], "message_id": rec["id"], "parked": rec["parked"], "text": rec["text"],
                          "images": rec["images"], "frames": rec["frames"]})
        chrome = session.eval(CHROME_JS)
        version = session.run("--version", timeout=30).strip()
    finally:
        session.close()
    if parked:
        raise RenderError(f"{len(parked)} turn(s) never filled in (still a transcript placeholder): {parked}")
    # the witness is the transcript; the page around it (log-in prompts, sidebar, the share's date) is kept apart
    witness = "\n\n".join(t["text"] for t in turns) + "\n"
    (outdir / "witness.txt").write_text(witness, encoding="utf-8")
    (outdir / "page_chrome.txt").write_text(str(chrome) + "\n", encoding="utf-8")
    manifest = save_assets(turns, outdir)
    record = {
        "url": url, "rendered_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(started)), "seconds": round(time.time() - started, 1),
        "engine": {"driver": version, "browser": session.shell, "no_sandbox": sandbox_off},
        "title": state.get("title"), "turns": [{k: v for k, v in t.items() if k not in ("text", "images")} | {"chars": len(t["text"]), "images": len(t["images"])} for t in turns],
        "turn_counts": {r: sum(1 for t in turns if t["role"] == r) for r in sorted({t["role"] for t in turns})},
        "witness_sha256": hashlib.sha256(witness.encode("utf-8")).hexdigest(), "assets": manifest["counts"], "asset_failures": len(manifest["failures"]),
    }
    (outdir / "render.json").write_text(json.dumps(record, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    return record


def turns_against_archive(record: dict, archive: dict) -> list[str]:
    """Problems between the rendered turns and the archive: every visible prompt on the current path must have been
    rendered, and every rendered turn must be a message the archive holds."""
    problems = []
    msg_ids = {n["message"]["id"]: nid for nid, n in archive["nodes"].items() if n["message"]}
    rendered = {t["message_id"] for t in record["turns"]}
    for t in record["turns"]:
        if t["message_id"] not in msg_ids:
            problems.append(f"rendered {t['role']} turn {t['message_id']} is not a message in the archive")
    for turn in archive["turns"]:
        uid = turn["user_node_id"]
        if not uid:
            continue
        mid = archive["nodes"][uid]["message"]["id"]
        if mid not in rendered:
            problems.append(f"prompt {mid} (turn {turn['index']}) was not rendered")
    return problems
