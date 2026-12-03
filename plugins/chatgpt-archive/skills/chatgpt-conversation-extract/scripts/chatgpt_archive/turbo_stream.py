"""A real decoder for the turbo-stream encoding that React Router embeds in a ChatGPT share page.

The page carries ``window.__reactRouterContext.streamController.enqueue("<chunk>")`` calls. Joined,
the chunks are newline-separated lines:

* line 1 is a JSON array, the *value table*. Entry 0 is the root. A JSON object in the table maps
  ``"_<i>"`` (key = ``table[i]`` which is a string) to a value index; a JSON array of ints is a list
  of value indices; an array whose first element is a one-letter string is a tagged value
  (``D`` date, ``U`` URL, ``Y`` symbol, ``R`` regexp, ``B`` bigint, ``S`` set, ``M`` map, ``E`` error,
  ``N`` null-prototype object, ``P`` promise, ``Z`` previously resolved value); any other entry is a literal (str, number, bool).
  Negative indices are the specials HOLE=-1, NaN=-2, -Infinity=-3, -0=-4, null=-5, +Infinity=-6,
  undefined=-7.
* later lines are ``P<id>:<json array>`` (a resolved promise) or ``E<id>:<json array>`` (a rejected
  one); their array is *appended* to the same value table and its first entry is the value.

Reference: react-router ``packages/react-router/vendor/turbo-stream-v2/unflatten.ts`` and ``utils.ts``.
"""

from __future__ import annotations

import json
import math
import re
from typing import Any

HOLE, NAN, NEG_INF, NEG_ZERO, NULL, POS_INF, UNDEFINED = -1, -2, -3, -4, -5, -6, -7

ENQUEUE_RE = re.compile(r'streamController\.enqueue\(("(?:[^"\\]|\\.)*")\)')


class TurboStreamError(ValueError):
    """The page did not contain a decodable turbo-stream payload."""


class Undefined:
    """JS ``undefined`` (distinct from ``null``)."""

    def __repr__(self) -> str:
        return "undefined"


JS_UNDEFINED = Undefined()


def extract_stream_text(html: str) -> str:
    """Join every ``streamController.enqueue("...")`` literal in the page into one stream string."""
    literals = ENQUEUE_RE.findall(html)
    if not literals:
        raise TurboStreamError("no streamController.enqueue(...) call found in the page")
    try:
        return "".join(json.loads(lit) for lit in literals)
    except json.JSONDecodeError as exc:  # a JS string literal that is not JSON-compatible
        raise TurboStreamError(f"an enqueue literal is not a JSON string: {exc}") from exc


class _Decoder:
    def __init__(self) -> None:
        self.table: list[Any] = []
        self.memo: dict[int, Any] = {}
        self.promises: dict[int, Any] = {}

    def _special(self, idx: int) -> Any:
        if idx == HOLE:
            return None
        if idx == NAN:
            return math.nan
        if idx == NEG_INF:
            return -math.inf
        if idx == NEG_ZERO:
            return -0.0
        if idx == NULL:
            return None
        if idx == POS_INF:
            return math.inf
        if idx == UNDEFINED:
            return JS_UNDEFINED
        raise TurboStreamError(f"unknown special index {idx}")

    def value(self, idx: int) -> Any:
        if idx < 0:
            return self._special(idx)
        if idx in self.memo:
            return self.memo[idx]
        if idx >= len(self.table):
            raise TurboStreamError(f"value index {idx} is outside the table ({len(self.table)})")
        raw = self.table[idx]
        if isinstance(raw, list):
            out = self._list(idx, raw)
        elif isinstance(raw, dict):
            out = {}
            self.memo[idx] = out
            for key, ref in raw.items():
                if not key.startswith("_"):
                    raise TurboStreamError(f"object key {key!r} is not of the form _<index>")
                name = self.table[int(key[1:])]
                out[name if isinstance(name, str) else str(name)] = self.value(ref)
        else:
            out = raw
        self.memo[idx] = out
        return out

    def _list(self, idx: int, raw: list) -> Any:
        if raw and isinstance(raw[0], str):
            tag, rest = raw[0], raw[1:]
            if tag == "P":
                return {"$turbo_promise": rest[0]}
            if tag == "D":
                return {"$turbo_date_ms": rest[0]}
            if tag == "U":
                return {"$turbo_url": rest[0]}
            if tag == "Y":
                return {"$turbo_symbol": rest[0]}
            if tag == "R":
                return {"$turbo_regexp": rest}
            if tag == "B":
                return {"$turbo_bigint": rest[0]}
            if tag == "E":
                return {"$turbo_error": rest}
            if tag == "S":
                out: list = []
                self.memo[idx] = out
                out.extend(self.value(r) for r in rest)
                return {"$turbo_set": out}
            if tag == "N":  # null-prototype object: ["N", {"_<key index>": <value index>}]
                obj: dict = {}
                self.memo[idx] = obj
                for key, ref in rest[0].items():
                    obj[str(self.table[int(key[1:])])] = self.value(ref)
                return obj
            if tag == "Z":  # previously resolved value: ["Z", index]
                return self.value(rest[0])
            if tag == "M":
                pairs: list = []
                self.memo[idx] = pairs
                pairs.extend(self.value(r) for r in rest)
                return {"$turbo_map": [[k, v] for k, v in zip(pairs[::2], pairs[1::2])]}
            return {"$turbo_unknown_tag": tag, "values": [self.value(r) if isinstance(r, int) else r for r in rest]}
        out2: list = []
        self.memo[idx] = out2
        out2.extend(self.value(r) for r in raw)
        return out2

    def append(self, values: list) -> int:
        start = len(self.table)
        self.table.extend(values)
        return start

    def resolve_promises(self, node: Any) -> Any:
        """Replace ``{"$turbo_promise": id}`` placeholders by their resolved values, in place."""
        seen: set[int] = set()

        def walk(obj: Any) -> Any:
            if isinstance(obj, dict):
                if len(obj) == 1 and "$turbo_promise" in obj:
                    pid = obj["$turbo_promise"]
                    return self.promises.get(pid, obj)
                if id(obj) in seen:
                    return obj
                seen.add(id(obj))
                for k in list(obj):
                    obj[k] = walk(obj[k])
            elif isinstance(obj, list):
                if id(obj) in seen:
                    return obj
                seen.add(id(obj))
                for i, v in enumerate(obj):
                    obj[i] = walk(v)
            return obj

        return walk(node)


def decode_stream(stream: str) -> Any:
    """Decode a full turbo-stream string into plain Python values (dict/list/str/number/None)."""
    lines = [ln for ln in stream.split("\n") if ln.strip()]
    if not lines:
        raise TurboStreamError("empty stream")
    dec = _Decoder()
    try:
        first = json.loads(lines[0])
    except json.JSONDecodeError as exc:
        raise TurboStreamError(f"first stream line is not JSON: {exc}") from exc
    if not isinstance(first, list):
        raise TurboStreamError("first stream line is not a value table (JSON array)")
    dec.append(first)
    root = dec.value(0)
    for ln in lines[1:]:
        m = re.match(r"^([PE])(\d+):(.*)$", ln, re.S)
        if not m:
            raise TurboStreamError(f"unrecognised stream line {ln[:40]!r}")
        kind, pid, body = m.group(1), int(m.group(2)), m.group(3)
        table = json.loads(body)
        start = dec.append(table)
        value = dec.value(start)
        dec.promises[pid] = value if kind == "P" else {"$turbo_rejected": value}
    return dec.resolve_promises(root)


def decode_page(html: str) -> Any:
    """Decode the React Router stream embedded in a ChatGPT share page."""
    return decode_stream(extract_stream_text(html))


def find_conversation(tree: Any) -> dict:
    """Locate the shared conversation object (has ``mapping``) anywhere in the decoded tree.

    The usual place is ``loaderData["routes/share.$shareId.($action)"].serverResponse.data``, but the
    route key has been renamed before, so search for the object shape instead of the key.
    """
    best: dict | None = None
    stack = [tree]
    while stack:
        node = stack.pop()
        if isinstance(node, dict):
            if isinstance(node.get("mapping"), dict) and "current_node" in node:
                if best is None or len(node["mapping"]) > len(best["mapping"]):
                    best = node
            stack.extend(node.values())
        elif isinstance(node, list):
            stack.extend(node)
    if best is None:
        raise TurboStreamError("the decoded payload holds no object with a `mapping` and `current_node`")
    return best
