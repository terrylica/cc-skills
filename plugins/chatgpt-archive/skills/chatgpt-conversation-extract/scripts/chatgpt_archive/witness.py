"""Outside-witness cross-check: grade conversation.md against a copy of the share rendered by someone else.

The completeness check proves the archive against its own source. A witness is an independent render of the
same share: the text of the page as chrome-headless-shell rendered it (``witness-render``), or any other render. Every substantive line of it must appear in
conversation.md after normalisation. A line that does not is a residual; it is accepted only by one of the
explicit rules below, each with its own count, and every other residual is listed verbatim and fails the check.
There is no blanket ignore: a rule names an artifact class and verifies against the archive what it can.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field
from urllib.parse import unquote

MIN_ALNUM = 3  # a "substantive" line has at least this many letters or digits
KATEX_GLYPHS = ("​", "⁡", "∣", "∗")  # zero-width space, function application, ∣, ∗: MathML's visible-glyph copy
RULES = ("svg_data_uri", "katex_triple", "katex_inline_triple", "list_number", "widget_caption", "widget_computed_value", "widget_control_labels",
         "katex_rendered", "dil_link_title", "link_nbsp", "word_joiner", "widget_table_row", "widget_option_label", "widget_count_caption", "widget_text_value",
         "ui_chrome")
WORD_JOINER = "\u2060"
LINK_RE = re.compile(r'<Link\b[^>]*?\btitle="([^"]*)"[^>]*/>')
LATEX_WRAPPERS = re.compile(r"\\(?:text|textbf|textit|textrm|mathrm|mathbf|mathit|mathsf|mathtt|mathbb|mathcal|operatorname|boxed)\s*\{([^{}]*)\}")
LATEX_LETTER_FONT = re.compile(r"\\(?:mathbb|mathcal|mathbf|mathrm)\s+([A-Za-z])")  # \mathbb E, without braces
LATEX_SYMBOLS = {"rightarrow": "→", "to": "→", "leftarrow": "←", "Rightarrow": "⇒", "Leftarrow": "⇐", "leftrightarrow": "↔",
                 "times": "×", "cdot": "⋅", "le": "≤", "leq": "≤", "ge": "≥", "geq": "≥", "neq": "≠", "approx": "≈", "in": "∈",
                 "mid": "∣", "sum": "∑", "prod": "∏", "infty": "∞", "pm": "±", "partial": "∂", "nabla": "∇",
                 "alpha": "α", "beta": "β", "gamma": "γ", "delta": "δ", "epsilon": "ϵ", "varepsilon": "ε", "theta": "θ", "lambda": "λ",
                 "mu": "μ", "pi": "π", "rho": "ρ", "sigma": "σ", "tau": "τ", "phi": "ϕ", "varphi": "φ", "omega": "ω",
                 "Gamma": "Γ", "Delta": "Δ", "Theta": "Θ", "Lambda": "Λ", "Sigma": "Σ", "Phi": "Φ", "Omega": "Ω"}
KATEX_ONLY = set("−∣") | set(LATEX_SYMBOLS.values())  # glyphs prose does not type: a line holding one came from math
NBSP = "\u00a0"

# ChatGPT's own interface text, as rendered into a logged-out share page (measured 2026-12-03). Matched on the
# folded line, anchored, one named pattern each.
AXIS_LABEL = re.compile(r"[-+−]?\d[\d.,]*\s?(?:%|[hmsx×])?")  # a tick a widget computes: "-1.8%", "+2h", "0.9%"

UI_CHROME = (
    r"view sources",
    r"(\d+\. )?worked for( \d+h)?( \d+m)?( \d+s)?",
    r"(no internet.)?this may take a while\.\.\.",
    r"no internet.reconnecting\.\.\.",
    r"unable to connect",
    r"retry(ing\.\.\.)?",
    r"chatgpt is temporarily experiencing issues\. we'll? ?(are )?working to restore service\.",
    r"chatgpt is temporarily experiencing issues\. we're working to restore service\.",
    r"check service status retry",
    r"couldn't continue this shared conversationstart new chat",
    r"chatgpt is ai and can make mistakes\.",
    r"to start a new chat, your current conversation will be discarded\. sign up or log in to save chats\.",
    r"clear chat log in",
    r"turn questions into research",
    r"log in to run multi-step research, compare sources, and save cited reports to revisit later\.",
    r"log insign up for free",
    r"log in or sign up",
    r"you'll get smarter responses and can upload files, images, and more\.",
    r"continue with (google|apple|microsoft)( continue with (google|apple|microsoft))*.*",
    r"email address",
    r"email is not valid\.",
    r"continuephone number",
    r"united states \(\+1\)",
    r"continue with phone",
    r"welcome back",
    r"choose an account to continue\.",
    r"log in to another accountcreate account",
    r"log in or create account.*",
)
_CHROME_RES = tuple(re.compile(p) for p in UI_CHROME)


def fold(s: str) -> str:
    """The normal form both sides are compared in: markdown syntax, link targets, images, citation markers,
    escapes, list markers, zero-width characters, case and whitespace all removed."""
    s = unicodedata.normalize("NFKC", s)
    s = re.sub(r"!\[[^\]]*\]\(data:\S*", "", s)  # a data URI has no spaces, and its SVG may hold ")"
    s = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", s)
    s = re.sub(r"\s*\[cite: [^\]]*\]", "", s)
    s = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", s)
    s = re.sub(r"<br\s*/?>", " ", s)
    s = re.sub(r"<escape>(.*?)</escape>", r"\1", s)  # the widget markup's escape for a literal "<"
    s = s.replace("’", "'").replace("‘", "'").replace("“", '"').replace("”", '"')
    s = re.sub(r"\\[()\[\]]", "", s)  # \( \) \[ \] math delimiters, in the archive or escaped by the renderer
    s = re.sub(r"[\\*_`~$​⁡⁦⁩]", "", s)
    s = re.sub(r"[|#>]", " ", s)
    s = re.sub(r"^\s*[-+]\s+", "", s)
    return re.sub(r"\s+", " ", s).strip().lower()


def squash(s: str) -> str:
    """Whitespace, backslashes, dollars and zero-width characters removed, for comparing LaTeX copies."""
    return re.sub(r"[\s\\$​⁡⁦⁩ ]", "", unicodedata.normalize("NFKC", s))


def _fragments(md_lines: list[str]) -> list[str]:
    """Squashed archive lines that look like LaTeX source (min 4 characters)."""
    out = {squash(line) for line in md_lines if re.search(r"[_^{}=\\]", line)}
    return sorted((f for f in out if len(f) >= 4), key=len, reverse=True)


def _split_chips(line: str) -> list[str]:
    """A source chip is a favicon image between ``<br>``s; the text before and after it are separate fragments."""
    return [p for p in re.split(r"(?:<br\s*/?>)?!\[\]\(https://www\.google\.com/s2/favicons[^)]*\)(?:<br\s*/?>)?", line) if p.strip()]


def _substantive(line: str) -> bool:
    return len(re.findall(r"[^\W_]", line)) >= MIN_ALNUM


JS_NAMES = {"toFixed", "toLocaleString", "toString", "Math", "round", "floor", "ceil", "abs", "min", "max", "Number"}


def _caption_templates(md: str) -> list[tuple[re.Pattern[str], str, list[str], int]]:
    """``<caption>{s.n.toLocaleString()} candidate strategies</caption>`` in a widget source becomes a pattern
    (literal parts escaped, each ``{...}`` a capture) with the widget block it came from and the expressions."""
    out: list[tuple[re.Pattern[str], str, list[str], int]] = []
    for block in re.findall(r"^(`{3,})dil\n(.*?)\n\1$", md, re.S | re.M):
        src = block[1]
        for text in re.findall(r">([^<>\n]*\{[^<>\n]*\}[^<>\n]*)<", src):
            parts = re.split(r"\{[^{}]*\}", text)
            exprs = re.findall(r"\{([^{}]*)\}", text)
            pat = r"\s*(.+?)\s*".join(re.escape(" ".join(p.split()).lower()) for p in parts)
            out.append((re.compile(rf"^{pat}$"), src, exprs, len(re.findall(r"[^\W_]", "".join(parts)))))
    return out


def _declared(src: str) -> set[str]:
    """Names a widget source declares: state (``const [mu,setMu]=DIL.useState``) and ``{#each xs as s}`` bindings."""
    names = set(re.findall(r"[A-Za-z_]\w*", " ".join(re.findall(r"const\s*\[([^\]]*)\]", src))))
    names |= set(re.findall(r"const\s+([A-Za-z_]\w*)\s*=", src))
    names |= set(re.findall(r"\bas\s+([A-Za-z_]\w*)", src))
    return names


def _dil_blocks(md: str) -> list[str]:
    """The widget sources the Markdown shows, one per fenced ``dil`` block."""
    return [b[1] for b in re.findall(r"^(`{3,})dil\n(.*?)\n\1$", md, re.S | re.M)]


def latex_rendered(line: str) -> str:
    """What KaTeX shows for a line of LaTeX: text wrappers unwrapped, named symbols as glyphs, spacing as spaces."""
    s = re.sub(r"(?<!\\)\\[()\[\]]", "", line)  # \( \) \[ \] delimiters, not the row break \\ before a bracket
    s = LATEX_LETTER_FONT.sub(r"\1", s)
    while (t := LATEX_WRAPPERS.sub(r"\1", s)) != s:
        s = t
    s = re.sub(r"\\([A-Za-z]+)", lambda m: LATEX_SYMBOLS.get(m.group(1), m.group(0)), s)
    s = re.sub(r"\\(?:q?quad\b|[,;:! ])", " ", s).replace("\\\\", "\n")
    return re.sub(r"[{}&]", "", s)


def _top_level_count(src: str, start: int) -> int | None:
    """Elements of the array literal whose ``[`` is at ``src[start]``; None when it does not close."""
    depth, count, seen, i = 0, 0, False, start
    while i < len(src):
        c = src[i]
        if c in "\"'`":
            j = i + 1
            while j < len(src) and src[j] != c:
                j += 2 if src[j] == "\\" else 1
            i, seen = j + 1, True
            continue
        if c in "[{(":
            depth += 1
            if depth > 1:
                seen = True
        elif c in "]})":
            depth -= 1
            if depth == 0:
                return count + (1 if seen else 0)
        elif c == "," and depth == 1:
            count, seen = count + 1, False
        elif not c.isspace() and depth >= 1:
            seen = True
        i += 1
    return None


def _label_runs(md: str) -> list[list[str]]:
    """The ``"label":"..."`` options of each widget control, in order: a renderer shows them as one run of text."""
    out = []
    for block in re.findall(r"^(`{3,})dil\n(.*?)\n\1$", md, re.S | re.M):
        for opts in re.findall(r"options=\{(\[.*?\])\}", block[1]):
            labels = [fold(x).replace(" ", "") for x in re.findall(r'"label":"([^"]*)"', opts)]
            out.append(labels)
    return out


@dataclass
class WitnessReport:
    lines: int = 0
    exact: int = 0
    rules: dict[str, int] = field(default_factory=lambda: {r: 0 for r in RULES})
    residuals: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.residuals

    def as_dict(self) -> dict:
        return {"ok": self.ok, "substantive_lines": self.lines, "found_after_normalisation": self.exact,
                "explained_by_rule": dict(self.rules), "unexplained": list(self.residuals)}

    def render(self) -> str:
        out = [f"witness: {self.lines} substantive lines, {self.exact} found after normalisation, "
               f"{sum(self.rules.values())} explained by rule ({', '.join(f'{k} {v}' for k, v in self.rules.items())}), "
               f"{len(self.residuals)} unexplained"]
        out += [f"UNEXPLAINED  {r!r}" for r in self.residuals]
        out.append("WITNESS: " + ("AGREES" if self.ok else "DISAGREES: the lines above are in the witness and not in conversation.md"))
        return "\n".join(out)


def check_witness(markdown: str, witness: str) -> WitnessReport:
    rep = WitnessReport()
    corpus = fold(markdown)
    md_lines = markdown.splitlines()
    squashed_corpus = squash(markdown).lower()
    fragments = _fragments(md_lines)
    templates = _caption_templates(markdown)
    corpus_words = set(re.findall(r"[a-z]+", markdown.lower()))
    label_runs = _label_runs(markdown)

    def in_md(line: str) -> bool:
        f = fold(line)
        return bool(f) and f in corpus

    def svg(line: str) -> bool:
        """An SVG a widget drew from source the archive holds (the markdown has an ``<svg``). Each text node in it is in
        the archive or is a computed axis label (a number, sign, unit); so is any text the line carries beside it."""
        m = re.search(r"!\[[^\]]*\]\(data:image/svg\+xml[;,]\S*", line)
        if not m or "<svg" not in markdown:
            return False
        body = unquote(m.group(0).split(",", 1)[1]).replace("&quot;", '"').replace("&amp;", "&")
        texts = [" ".join(t.split()) for t in re.findall(r">([^<>]+)<", body)]
        sides = (line[: m.start()], line[m.end() :])
        return all(fold(t) in corpus or AXIS_LABEL.fullmatch(t) for t in texts if t) and all(not fold(x) or in_md(x) for x in sides)

    def known_word(w: str) -> bool:
        """A run of letters the renderer joined (``argamax``) is accepted when it splits into words the archive has."""
        w = w.lower()
        ok = [True] + [False] * len(w)
        for i in range(1, len(w) + 1):
            ok[i] = any(ok[j] and (w[j:i] in corpus_words and (i - j >= 3 or i - j == 1)) for j in range(i))
        return ok[len(w)]

    def katex(line: str) -> bool:
        """KaTeX prints a formula as MathML, the LaTeX annotation and the glyphs run together. Accepted when the line
        is one of the archive's own LaTeX fragments, or contains one and every word it adds is the archive's."""
        has_glyph = any(g in line for g in KATEX_GLYPHS)
        has_cmd = re.search(r"\\{1,4}[A-Za-z]{2,}", line) is not None
        if not (has_glyph or has_cmd):
            return False
        sq = squash(line)
        if has_cmd and len(sq) >= 6 and sq.lower() in squashed_corpus:
            return True
        if not has_glyph or not any(f in sq for f in fragments):
            return False
        spaced = re.sub(r"[​⁡⁦⁩]", " ", unicodedata.normalize("NFKC", line))
        return all(known_word(w) for w in re.findall(r"[A-Za-z]{4,}", spaced))

    def katex_inline(line: str) -> bool:
        # the renderer prints a variable as glyph, LaTeX source, glyph: "aaa", "XXX", or "μ\\muμ" for a non-ASCII glyph
        collapsed = re.sub(r"(?<![\w\\])(?:([A-Za-z])\1\1|([^\x00-\x7f])\\*([A-Za-z]{2,12})\2)(?!\w)",
                           lambda m: m.group(1) or m.group(3), line)
        return collapsed != line and in_md(collapsed)

    def list_number(line: str) -> bool:
        stripped = re.sub(r"^\s*\d+\.\s+", "", line)
        return stripped != line and in_md(stripped)

    def widget_caption(line: str) -> bool:
        """A caption's literal parts and the data it shows must both be in the widget source."""
        text = " ".join(fold(line).split())
        for pat, src, _, literal in templates:
            m = pat.match(text)
            if not m or literal < MIN_ALNUM:
                continue
            values = [v.replace(",", "") for v in m.groups()]
            if all(re.search(rf"(?<![\w.]){re.escape(v)}(?![\w.])", src) for v in values):
                return True
        return False

    def computed_value(line: str) -> bool:
        """A number a widget computes at render time (``{mu.toFixed(2)}%``): the template's literal part is in the
        source, every name in the expression is declared by the widget, and the number has the formatted shape.
        The value itself is not recomputed: that would need the widget's runtime."""
        text = " ".join(fold(line).split())
        for pat, src, exprs, _ in templates:
            m = pat.match(text)
            if not m or len(exprs) != 1:
                continue
            value = m.group(1)
            names = {n for n in re.findall(r"[A-Za-z_]\w*", exprs[0]) if n not in JS_NAMES}
            digits = re.search(r"toFixed\((\d)\)", exprs[0])
            shape = rf"-?\d[\d,]*\.\d{{{digits.group(1)}}}" if digits else r"-?\d[\d,]*(\.\d+)?"
            if re.fullmatch(shape, value) and names and names <= _declared(src):
                return True
        return False

    def control_labels(line: str) -> bool:
        flat = fold(line).replace(" ", "")
        return any(len(labels) > 1 and flat in "".join(labels) and "" != flat for labels in label_runs)

    latex_renders: list[str] | None = None
    linked: tuple[str, set[str]] | None = None
    dil = _dil_blocks(markdown)

    def katex_rendered(line: str) -> bool:
        """KaTeX's visible glyphs alone (a rendered DOM's text carries no MathML or annotation copy): accepted when the
        line, without spaces, is part of what one of the archive's LaTeX lines renders to, and is at least 6 characters,
        or 4 when it holds a glyph only math produces (KaTeX prints a minus as U+2212, ``\\mid`` as U+2223)."""
        nonlocal latex_renders
        if "\\" in line:
            return False
        if latex_renders is None:
            # a display block renders row by row (rows break at \\, not at source lines), a line of inline math as itself
            blocks = [b for b in re.findall(r"^\\\[\s*$(.*?)^\\\]\s*$", markdown, re.S | re.M)]
            sources = [x for x in md_lines if re.search(r"\\[A-Za-z]{2,}", x)] + [" ".join(b.split("\n")) for b in blocks]
            latex_renders = [squash(row).lower().replace("−", "-") for x in sources for row in latex_rendered(x).split("\n")]
        sq = squash(line).lower().replace("−", "-")
        least = 4 if any(c in KATEX_ONLY for c in line) else 6
        return len(sq) >= least and any(sq in r for r in latex_renders)

    def dil_link_title(line: str) -> bool:
        """``<Link url="..." title="T"/>`` in the text is shown as T (the renderer pads it with a no-break space): the line
        must hold one such title, and, spaces aside, be in the Markdown with each Link replaced by its title."""
        nonlocal linked
        if "<Link" not in markdown:
            return False
        if linked is None:
            linked = (fold(LINK_RE.sub(lambda m: m.group(1), markdown)).replace(" ", ""), {fold(t) for t in LINK_RE.findall(markdown) if fold(t)})
        f = fold(line)
        return any(t in f for t in linked[1]) and f.replace(" ", "") in linked[0]

    def link_nbsp(line: str) -> bool:
        """A Markdown link the renderer ends with a no-break space before punctuation (``Sampling\u00a0.``): the text before
        each such space ends the text of a link in the Markdown, and without those spaces the line is in the Markdown."""
        if NBSP not in line:
            return False
        ends = [m.start() for m in re.finditer(NBSP + r"(?=[.,;:!?)\]]|\s*$)", line)]
        if not ends:
            return False
        link_texts = {fold(t) for t in re.findall(r"(?<!!)\[([^\]]+)\]\([^)]*\)", markdown)} | (linked[1] if linked else set())
        if not all(any(fold(line[:i]).endswith(t) for t in link_texts if t) for i in ends):
            return False
        return in_md(re.sub(NBSP + r"(?=[.,;:!?)\]]|\s*$)", "", line))

    def word_joiner(line: str) -> bool:
        """A link the renderer ends with U+2060 WORD JOINER (before its icon): without it the line is in the Markdown."""
        return WORD_JOINER in line and in_md(line.replace(WORD_JOINER, ""))

    def widget_table_row(line: str) -> bool:
        """A widget's ``<table-row>`` shown as its cells joined by tabs: the cells equal one row of one widget source."""
        if "\t" not in line:
            return False
        cells = [fold(c) for c in line.split("\t")]
        for src in dil:
            for row in re.findall(r"<table-row\b[^>]*>(.*?)</table-row>", src, re.S):
                if [fold(c) for c in re.findall(r"<table-cell\b[^>]*>(.*?)</table-cell>", row, re.S)] == cells:
                    return True
        return False

    def widget_option_label(line: str) -> bool:
        """An option shown as ``label (recommended)``: the widget appends that literal to the option whose key is its
        question's ``rec``. The label must be one ``["key","label"]`` pair of a widget, and ``key`` that question's rec."""
        m = re.fullmatch(r"(.+?)\s*\(recommended\)", " ".join(line.split()))
        if not m:
            return False
        label = fold(m.group(1))
        for src in dil:
            if '" (recommended)"' not in src or ".rec" not in src:
                continue
            for pm in re.finditer(r'\[\s*"(\w+)"\s*,\s*"((?:[^"\\]|\\.)*)"\s*\]', src):
                if fold(pm.group(2)) != label:
                    continue
                rest = src[pm.end():]
                nxt = re.search(r'\{\s*id\s*:', rest)
                rec = re.search(r'\brec\s*:\s*"(\w+)"', rest[: nxt.start()] if nxt else rest)
                if rec and rec.group(1) == pm.group(1):
                    return True
        return False

    def widget_count_caption(line: str) -> bool:
        """A count a widget computes (``{Object.keys(a).length} of {qs.length} questions answered``): every expression is
        a ``.length``, every name is declared by the widget, the literal parts are at least three letters, each value
        is a whole number; an array declared as a literal must hold exactly that many elements, and a count of keys may
        not exceed it."""
        text = " ".join(fold(line).split())
        for pat, src, exprs, literal in templates:
            m = pat.match(text)
            if not m or literal < MIN_ALNUM or not exprs:
                continue
            forms = [re.fullmatch(r"\s*(?:Object\.keys\((\w+)\)|(\w+))\.length\s*", e) for e in exprs]
            if not all(forms) or not all(v.isdigit() for v in m.groups()):
                continue
            declared, exact, keys = _declared(src), [], []
            for f, v in zip(forms, m.groups()):
                name = f.group(1) or f.group(2)
                if name not in declared:
                    break
                if f.group(2):
                    lit = re.search(rf"\bconst\s+{name}\s*=\s*\[", src)
                    n = _top_level_count(src, lit.end() - 1) if lit else None
                    if lit and n != int(v):
                        break
                    exact.append(int(v))
                else:
                    keys.append(int(v))
            else:
                if not exact or all(k <= max(exact) for k in keys):
                    return True
        return False

    def widget_text_value(line: str) -> bool:
        """A value a widget formats inside text, including a bare text line (``**${price.toFixed(2)}/kg**``) and a
        literal part the normal form changes (``$``): the literal parts, in the normal form, frame the value; the one
        expression's names are declared by the widget; the value has the formatted shape. Not recomputed."""
        text = " ".join(fold(line).split())
        for src in dil:
            texts = re.findall(r">([^<>\n]*\{[^<>\n]*\}[^<>\n]*)<", src)
            texts += [x.strip() for x in src.splitlines() if "{" in x and not x.strip().startswith(("<", "{@", "{#", "{/", "{:"))]
            for t in texts:
                exprs = re.findall(r"\{([^{}]*)\}", t)
                parts = [" ".join(fold(p).split()) for p in re.split(r"\{[^{}]*\}", t)]
                if len(exprs) != 1 or not any(parts):
                    continue
                m = re.fullmatch(r"\s*(.+?)\s*".join(re.escape(p) for p in parts), text)
                if not m:
                    continue
                names = {n for n in re.findall(r"[A-Za-z_]\w*", exprs[0]) if n not in JS_NAMES}
                digits = re.search(r"toFixed\((\d)\)", exprs[0])
                shape = rf"-?\d[\d,]*\.\d{{{digits.group(1)}}}" if digits else r"-?\d[\d,]*(\.\d+)?"
                if re.fullmatch(shape, m.group(1)) and names and names <= _declared(src):
                    return True
        return False

    def chrome(line: str) -> bool:
        f = fold(line)
        return any(p.fullmatch(f) for p in _CHROME_RES)

    ordered = (("svg_data_uri", svg), ("katex_triple", katex), ("katex_inline_triple", katex_inline),
               ("list_number", list_number), ("widget_caption", widget_caption),
               ("widget_computed_value", computed_value), ("widget_control_labels", control_labels),
               ("katex_rendered", katex_rendered), ("dil_link_title", dil_link_title), ("link_nbsp", link_nbsp), ("word_joiner", word_joiner),
               ("widget_table_row", widget_table_row), ("widget_option_label", widget_option_label),
               ("widget_count_caption", widget_count_caption), ("widget_text_value", widget_text_value), ("ui_chrome", chrome))
    for raw_line in witness.splitlines():
        for line in _split_chips(raw_line):
            if not _substantive(line):
                continue
            rep.lines += 1
            if in_md(line):
                rep.exact += 1
                continue
            for name, rule in ordered:
                if rule(line):
                    rep.rules[name] += 1
                    break
            else:
                rep.residuals.append(line.strip())
    return rep
