"""Mode A: fetch a public ChatGPT share page with curl and keep the raw HTML safely."""

from __future__ import annotations

import hashlib
import re
import subprocess
from urllib.parse import urlparse

USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"
SHARE_RE = re.compile(r"/share/(?:e/)?([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})")
ALLOWED_HOSTS = {"chatgpt.com", "www.chatgpt.com", "chat.openai.com"}
BOOTSTRAP_RE = re.compile(r'(<script\b[^>]*\bid="client-bootstrap"[^>]*>)(.*?)(</script>)', re.S)


class FetchError(RuntimeError):
    pass


def share_url(arg: str) -> tuple[str, str]:
    """(canonical URL, share id) from a share URL or a bare id. Refuses other hosts."""
    if re.fullmatch(r"[0-9a-fA-F-]{36}", arg):
        return f"https://chatgpt.com/share/{arg.lower()}", arg.lower()
    u = urlparse(arg)
    m = SHARE_RE.search(u.path)
    if u.scheme != "https" or u.hostname not in ALLOWED_HOSTS or not m:
        raise FetchError(f"not a ChatGPT share URL (https://chatgpt.com/share/<id>): {arg}")
    return f"https://chatgpt.com/share/{m.group(1).lower()}", m.group(1).lower()


def fetch(url: str, timeout: int = 90) -> str:
    """``curl -sL`` with a browser User-Agent; a plain HTTP 200 carries every turn in the page."""
    cmd = ["curl", "-sL", "--fail-with-body", "--max-time", str(timeout), "-A", USER_AGENT, "-w", "\n%{http_code}", url]
    proc = subprocess.run(cmd, capture_output=True, check=False)  # noqa: S603 - fixed argv, validated URL
    if proc.returncode != 0:
        raise FetchError(f"curl exited {proc.returncode} for {url}: {proc.stderr.decode(errors='replace')[:200]}")
    body, _, code = proc.stdout.decode("utf-8").rpartition("\n")
    if code != "200":
        raise FetchError(f"HTTP {code} for {url}")
    return body


def scrub_bootstrap(html: str) -> tuple[str, dict]:
    """Replace the ``client-bootstrap`` JSON with a stub.

    That script describes the *requesting client*, not the conversation: IP address, geolocation,
    anonymous user and session ids, User-Agent. It is not part of the conversation, so the stored raw
    HTML does not keep it; its digest is recorded so the removal is auditable.
    """
    m = BOOTSTRAP_RE.search(html)
    if not m:
        return html, {"client_bootstrap": "absent"}
    body = m.group(2)
    stub = '{"scrubbed":"client-bootstrap removed (requesting client IP, geolocation, anonymous ids)"}'
    info = {
        "client_bootstrap": "scrubbed",
        "client_bootstrap_bytes": len(body.encode("utf-8")),
        "client_bootstrap_sha256": hashlib.sha256(body.encode("utf-8")).hexdigest(),
    }
    return html[: m.start(2)] + stub + html[m.end(2) :], info
