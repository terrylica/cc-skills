"""Find interactive-widget source (ChatGPT's "DIL" DSL) inside an assistant message's text.

A widget is, in the text of a message part, either

* a state directive: a line starting ``{@body ...}`` (any ``{@name ...}``), JS that declares state, or
* a UI element block: a line-start element such as ``<card ...>...</card>``, ``<box>``, ``<grid>`` or
  a lone ``<svg>``, with attribute expressions in JSX style (``value={threshold}``, ``onChange={(v)=>f(v)}``)
  so a naive ``>`` search ends tags too early. Inline prose elements (``<text>``, ``<Cite/>``,
  ``<MemoryCite/>``, ``<Link/>``) are not widgets.

Directives that directly precede an element (only blank lines between) are grouped with it, because
they are that widget's state. Every span is verbatim: ``text[start:end] == source``.
Code is skipped: DSL shown as an example is not a rendered widget. Code is a fenced block (``` or ~~~) or a
``<CodeBlock ...>`` element, which ChatGPT renders as a code block up to ``</CodeBlock>``, or to the end of the
message when the model never closes it (measured 2026-12-05: a ``<CodeBlock language="markdown" editable>`` closed
by a stray Markdown fence showed as code, fence and all, to the end of the answer).
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

PROSE_TAGS = {"text", "Cite", "MemoryCite", "Link"}
OPEN_RE = re.compile(r"<([A-Za-z][\w:.-]*)(?=[\s/>])")
ROOT_TAGS = {"card", "box", "grid", "row"}
DIRECTIVE_RE = re.compile(r"^\{@(\w+)", re.M)
FENCE_RE = re.compile(r"^(?P<f>`{3,}|~{3,})[^\n]*\n.*?^(?P=f)[ \t]*$", re.M | re.S)
CODEBLOCK_RE = re.compile(r"""<CodeBlock\b(?:[^>"']|"[^"]*"|'[^']*')*>""")
CODEBLOCK_CLOSE = "</CodeBlock>"
TITLE_RE = re.compile(r"<title\b[^>]*>(.*?)</title>", re.S)
LABEL_RES = (
    ("caption", re.compile(r"<caption\b[^>]*>(.*?)</caption>", re.S)),
    ("text", re.compile(r"<text\b[^>]*>([^<{]+)</text>", re.S)),
)


class WidgetParseError(ValueError):
    pass


@dataclass
class Piece:
    kind: str  # "directive" | "element"
    name: str  # directive name or element tag
    start: int
    end: int
    source: str
    error: str | None = None


@dataclass
class Widget:
    index: int
    title: str | None
    title_from: str | None
    start: int
    end: int
    source: str
    state_sources: list[str] = field(default_factory=list)
    element_sources: list[str] = field(default_factory=list)
    tags: list[str] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)

    def as_dict(self) -> dict:
        return {
            "index": self.index,
            "title": self.title,
            "title_from": self.title_from,
            "span": [self.start, self.end],
            "source": self.source,
            "state_sources": self.state_sources,
            "element_sources": self.element_sources,
            "root_tags": self.tags,
            "parse_errors": self.errors,
        }


def _skip_string(s: str, i: int) -> int:
    """``s[i]`` is a quote; return the index just past the closing quote."""
    q = s[i]
    i += 1
    n = len(s)
    while i < n:
        c = s[i]
        if c == "\\":
            i += 2
            continue
        if c == q:
            return i + 1
        if q == "`" and c == "$" and i + 1 < n and s[i + 1] == "{":
            i = _skip_braces(s, i + 1)
            continue
        i += 1
    raise WidgetParseError("unterminated string")


def _skip_braces(s: str, i: int) -> int:
    """``s[i] == '{'``; return the index just past the matching ``}``, honouring strings."""
    depth = 0
    n = len(s)
    while i < n:
        c = s[i]
        if c in "\"'`":
            i = _skip_string(s, i)
            continue
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    raise WidgetParseError("unbalanced braces")


def _open_tag_end(s: str, i: int) -> tuple[int, bool]:
    """``s[i] == '<'`` starting an open tag; return (index past ``>``, self_closing)."""
    n = len(s)
    j = i + 1
    while j < n:
        c = s[j]
        if c in "\"'":
            j = _skip_string(s, j)
            continue
        if c == "{":
            j = _skip_braces(s, j)
            continue
        if c == ">":
            return j + 1, s[j - 1] == "/"
        j += 1
    raise WidgetParseError("unterminated tag")


def element_end(s: str, start: int) -> int:
    """Index just past the element that opens at ``start`` (stack-based, JSX-aware)."""
    stack: list[str] = []
    i = start
    n = len(s)
    while i < n:
        if s[i] == "{":
            i = _skip_braces(s, i)
            continue
        if s[i] != "<":
            i += 1
            continue
        if s.startswith("</", i):
            close = s.find(">", i)
            if close < 0:
                raise WidgetParseError("unterminated close tag")
            name = s[i + 2 : close].strip()
            if not stack or stack[-1] != name:
                raise WidgetParseError(f"close tag </{name}> does not match open {stack[-1:]!r}")
            stack.pop()
            i = close + 1
            if not stack:
                return i
            continue
        m = re.match(r"<([A-Za-z][\w:.-]*)", s[i : i + 80])
        if not m:
            i += 1  # a literal "<" in text, e.g. "a < b"
            continue
        end, selfclosing = _open_tag_end(s, i)
        if not selfclosing:
            stack.append(m.group(1))
        elif not stack:
            return end
        i = end
    raise WidgetParseError(f"element at {start} is never closed (open: {stack})")


def code_spans(text: str) -> list[tuple[int, int]]:
    """Spans of code: fenced blocks, and ``<CodeBlock>`` elements up to their close tag or the end of the text."""
    spans = [(m.start(), m.end()) for m in FENCE_RE.finditer(text)]
    pos = 0
    while (m := CODEBLOCK_RE.search(text, pos)) is not None:
        if any(a <= m.start() < b for a, b in spans):
            pos = m.end()
            continue
        close = text.find(CODEBLOCK_CLOSE, m.end())
        end = len(text) if close < 0 else close + len(CODEBLOCK_CLOSE)
        spans.append((m.start(), end))
        pos = end
    return sorted(spans)


def strip_code(text: str) -> str:
    """The text without its code spans (see ``code_spans``)."""
    out, pos = [], 0
    for a, b in code_spans(text):
        if a >= pos:
            out.append(text[pos:a])
            pos = b
    out.append(text[pos:])
    return "".join(out)


def _in(spans: list[tuple[int, int]], pos: int) -> bool:
    return any(a <= pos < b for a, b in spans)


def find_pieces(text: str) -> list[Piece]:
    """Top-level widget pieces in text order (anything nested inside one belongs to it)."""
    fences = code_spans(text)
    cands: list[tuple[int, str, str]] = []  # (start, kind, name)
    for m in DIRECTIVE_RE.finditer(text):
        cands.append((m.start(), "directive", m.group(1)))
    for m in OPEN_RE.finditer(text):
        name = m.group(1)
        at_line_start = m.start() == 0 or text[m.start() - 1] == "\n"
        # Mid-line (the model glued a widget onto a sentence): accept only the DSL's own root tags,
        # so "a <b and c" in prose is never taken for markup.
        if name in PROSE_TAGS or (not at_line_start and name not in ROOT_TAGS):
            continue
        cands.append((m.start(), "element", name))
    cands.sort()
    out: list[Piece] = []
    cursor = 0
    for start, kind, name in cands:
        if start < cursor or _in(fences, start):
            continue
        err = None
        try:
            end = _skip_braces(text, start) if kind == "directive" else element_end(text, start)
        except WidgetParseError as exc:
            err = str(exc)
            end = text.find("\n" if kind == "directive" else "\n\n", start)
            end = len(text) if end < 0 else end
        out.append(Piece(kind, name, start, end, text[start:end], err))
        cursor = end
    return out


def find_widgets(text: str) -> list[Widget]:
    """Group directives with the element that follows them; return widgets in text order."""
    widgets: list[Widget] = []
    pending: list[Piece] = []
    for p in find_pieces(text):
        if p.kind == "directive":
            if pending and text[pending[-1].end : p.start].strip():
                widgets.append(_build(text, len(widgets), pending))
                pending = []
            pending.append(p)
            continue
        if pending and text[pending[-1].end : p.start].strip():
            widgets.append(_build(text, len(widgets), pending))
            pending = []
        widgets.append(_build(text, len(widgets), [*pending, p]))
        pending = []
    if pending:
        widgets.append(_build(text, len(widgets), pending))
    return widgets


def _build(text: str, index: int, pieces: list[Piece]) -> Widget:
    start, end = pieces[0].start, pieces[-1].end
    src = text[start:end]
    elems = [p for p in pieces if p.kind == "element"]
    title, title_from = None, None
    for tag, rx in (("title", TITLE_RE), *LABEL_RES):
        for e in elems:
            for m in rx.finditer(e.source):
                label = " ".join(m.group(1).split())
                if label and "{" not in label:  # a templated label such as {v.label} names nothing
                    title, title_from = label, tag
                    break
            if title:
                break
        if title:
            break
    return Widget(
        index=index,
        title=title,
        title_from=title_from,
        start=start,
        end=end,
        source=src,
        state_sources=[p.source for p in pieces if p.kind == "directive"],
        element_sources=[p.source for p in elems],
        tags=[p.name for p in elems] or [f"@{p.name}" for p in pieces],
        errors=[p.error for p in pieces if p.error],
    )
