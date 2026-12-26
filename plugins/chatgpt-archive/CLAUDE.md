# chatgpt-archive Plugin

> Lossless, machine-readable extraction of a ChatGPT conversation (JSON plus Markdown) for postmortem analysis by AI coding agents.

**Hub**: [Root CLAUDE.md](../../CLAUDE.md) | **Sibling**: [gh-tools CLAUDE.md](../gh-tools/CLAUDE.md)

## Skill

| Skill | Purpose |
| --- | --- |
| [chatgpt-conversation-extract](./skills/chatgpt-conversation-extract/SKILL.md) | Mode A (public share: ChatGPT's share JSON, no login), Mode B (owner's signed-in tab) and the official export, one normaliser, one schema, one completeness check, and a chrome-headless-shell witness (`witness-render`) |

Facts live in one place each: the page format and schema in [FORMAT.md](./skills/chatgpt-conversation-extract/references/FORMAT.md), what the claims rest on in [EVIDENCE.md](./skills/chatgpt-conversation-extract/references/EVIDENCE.md), why this plugin is Python in [python-allowlist.toml](./python-allowlist.toml).

## Invariants

- **Lossless first.** Every message keeps its source object in `raw`; `reconstruct_raw(archive)` must hash to `source.raw_sha256`. A derived field may be wrong; the raw may not be missing.
- **Fail loudly.** `share` raises on JSON that holds no conversation, `witness-render` on a page that never settles or a turn that never fills, and the completeness check recomputes its expectations from the source. A check that cannot run is a FAIL, never a pass. Do not add a fallback that guesses.
- **The token never leaves the page** (Mode B). `scripts/page_export.js` uses it only as the Authorization header; `tests/` run it under bun with a mocked browser and assert the token is in no output. No password handling. Mode B runs on the owner's Mac through chrome-profiles, never on a shared host. Delivery is by the step's return value (`capture_wrapper.js`), never a download, and `saved` names only what arrived. What has been run live and what has not: the Status paragraph in [SKILL.md](./skills/chatgpt-conversation-extract/SKILL.md).
- **Mode A reads ChatGPT's own share JSON** (`backend-api/share/<id>`, plain curl, no login), not the page: the page is a shell to non-browser clients (2026-12-05). The page-stream decoder is gone and must not come back; `share --json FILE` reads a saved JSON. A test asserts the saved JSON carries nothing about the fetching client.
- **The witness is chrome-headless-shell driven by agent-browser** (`render.py`), never Firecrawl, Jina, Crawl4AI or a container. It starts its own browser for one share and closes it in a `finally`; it drops inherited `AGENT_BROWSER_*` settings so no profile, login or desktop Chrome is reached. `--no-sandbox` (AppArmor hosts) is refused in code for anything but a `https://chatgpt.com/share/<id>` URL, and `tests/` assert it. Subagents on the Mac must not run it (it executes a browser binary).
- **Widgets are found by markup, counted independently.** `widgets.py` finds blocks; `completeness.py` counts markers separately, which caught a block glued mid-sentence on the first run.
- **A witness is a second opinion, never an ignore list.** Every artifact class the witness check accepts is a named rule in `witness.py` with its own test and its own count in `check.json`; the rules and what each verifies are in [SKILL.md](./skills/chatgpt-conversation-extract/SKILL.md). Never widen a rule to pass a share: add a named one, or fix the archive. The saved headless-shell witnesses in `tests/fixtures/` (`witness-*.txt.xz`, beside the share JSONs `share-*.json.xz`) pin the per-rule counts of both owner shares.
- Python stdlib only, run with `uv run --script`; the repository's pin wins. Tests: `uv run plugins/chatgpt-archive/tests/test_chatgpt_archive.py` and `.../test_witness.py`.

## Routing

Every `chatgpt.com/share/*` link goes here, never Firecrawl, Jina or agent-reach's web channel. [research-archival](../gh-tools/skills/research-archival/SKILL.md) and [firecrawl-research-patterns](../devops-tools/skills/firecrawl-research-patterns/SKILL.md) point here.
