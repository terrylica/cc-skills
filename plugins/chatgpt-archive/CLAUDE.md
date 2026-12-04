# chatgpt-archive Plugin

> Lossless, machine-readable extraction of a ChatGPT conversation (JSON plus Markdown) for postmortem analysis by AI coding agents.

**Hub**: [Root CLAUDE.md](../../CLAUDE.md) | **Sibling**: [gh-tools CLAUDE.md](../gh-tools/CLAUDE.md)

## Skill

| Skill | Purpose |
| --- | --- |
| [chatgpt-conversation-extract](./skills/chatgpt-conversation-extract/SKILL.md) | Mode A (public share, no login), Mode B (owner's signed-in tab) and the official export, one normaliser, one schema, one completeness check |

Facts live in one place each: the page format and schema in [FORMAT.md](./skills/chatgpt-conversation-extract/references/FORMAT.md), what the claims rest on in [EVIDENCE.md](./skills/chatgpt-conversation-extract/references/EVIDENCE.md), why this plugin is Python in [python-allowlist.toml](./python-allowlist.toml).

## Invariants

- **Lossless first.** Every message keeps its source object in `raw`; `reconstruct_raw(archive)` must hash to `source.raw_sha256`. A derived field may be wrong; the raw may not be missing.
- **Fail loudly.** The decoder raises on a payload it does not understand and the completeness check recomputes its expectations from the source. A check that cannot run is a FAIL, never a pass. Do not add a fallback that guesses.
- **The token never leaves the page** (Mode B). `scripts/page_export.js` uses it only as the Authorization header; `tests/` run it under bun with a mocked browser and assert the token is in no output. No password handling. Mode B runs on the owner's Mac through chrome-profiles, never on a shared host. Delivery is by the step's return value (`capture_wrapper.js`), never a download, and `saved` names only what arrived. What has been run live and what has not: the Status paragraph in [SKILL.md](./skills/chatgpt-conversation-extract/SKILL.md).
- **Stored HTML drops `client-bootstrap`**, which holds the requesting client's IP, geolocation and anonymous ids. The saved fixture is scrubbed the same way and a test asserts it.
- **Widgets are found by markup, counted independently.** `widgets.py` finds blocks; `completeness.py` counts markers separately, which caught a block glued mid-sentence on the first run.
- **A witness is a second opinion, never an ignore list.** Every artifact class the witness check accepts is a named rule in `witness.py` with its own test and its own count in `check.json`; the rules and what each verifies are in [SKILL.md](./skills/chatgpt-conversation-extract/SKILL.md). The saved Firecrawl witnesses in `tests/fixtures/` pin the per-rule counts of both owner shares.
- Python stdlib only, run with `uv run --script`; the repository's pin wins. Tests: `uv run plugins/chatgpt-archive/tests/test_chatgpt_archive.py` and `.../test_witness.py`.

## Routing

`chatgpt.com/share/*` links go here, not Firecrawl, whenever widgets, their state, exact turns or citations matter. [research-archival](../gh-tools/skills/research-archival/SKILL.md) and [firecrawl-research-patterns](../devops-tools/skills/firecrawl-research-patterns/SKILL.md) point here.
