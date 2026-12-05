"""Mode A: fetch a public ChatGPT share as ChatGPT's own share JSON, with plain curl and no login.

``GET https://chatgpt.com/backend-api/share/<id>`` returns the shared conversation object (``mapping``,
``current_node``, ``title``, ``linear_conversation``, ``safe_urls`` ...). Measured 2026-12-05: the share page
itself now returns a 2,938-byte shell to any non-browser client, while this endpoint returns every node.
"""

from __future__ import annotations

import json
import re
import subprocess
from urllib.parse import urlparse

SHARE_RE = re.compile(r"/share/(?:e/)?([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})")
ALLOWED_HOSTS = {"chatgpt.com", "www.chatgpt.com", "chat.openai.com"}
SHARE_API = "https://chatgpt.com/backend-api/share/{sid}"


class FetchError(RuntimeError):
    pass


def share_url(arg: str) -> tuple[str, str]:
    """(canonical URL, share id) from a share URL or a bare id. Refuses other hosts."""
    if re.fullmatch(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}", arg):
        return f"https://chatgpt.com/share/{arg.lower()}", arg.lower()
    u = urlparse(arg)
    m = SHARE_RE.fullmatch(u.path.rstrip("/")) if u.path else None
    if u.scheme != "https" or u.hostname not in ALLOWED_HOSTS or not m or u.username or u.password or u.port:
        raise FetchError(f"not a ChatGPT share URL (https://chatgpt.com/share/<id>): {arg}")
    return f"https://chatgpt.com/share/{m.group(1).lower()}", m.group(1).lower()


def is_share_url(arg: str) -> bool:
    try:
        share_url(arg)
    except FetchError:
        return False
    return True


def parse_share_json(text: str) -> dict:
    """The conversation object from the share JSON; raises when it is not one."""
    try:
        data = json.loads(text)
    except ValueError as exc:
        raise FetchError(f"the share endpoint did not return JSON: {exc}") from exc
    if not isinstance(data, dict) or not isinstance(data.get("mapping"), dict) or "current_node" not in data:
        keys = sorted(data)[:12] if isinstance(data, dict) else type(data).__name__
        raise FetchError(f"the share JSON holds no conversation (mapping plus current_node); top-level keys: {keys}")
    return data


def fetch_share_json(sid: str, timeout: int = 120) -> str:
    """``curl`` the share JSON. Returns the body exactly as fetched (it is stored and re-read by the check)."""
    url = SHARE_API.format(sid=sid)
    cmd = ["curl", "-sS", "--compressed", "--max-time", str(timeout), "-H", "Accept: application/json", "-w", "\n%{http_code}", url]
    proc = subprocess.run(cmd, capture_output=True, check=False)
    if proc.returncode != 0:
        raise FetchError(f"curl exited {proc.returncode} for {url}: {proc.stderr.decode(errors='replace')[:200]}")
    body, _, code = proc.stdout.decode("utf-8").rpartition("\n")
    if code != "200":
        raise FetchError(f"HTTP {code} for {url}: {body[:200]}")
    parse_share_json(body)
    return body
