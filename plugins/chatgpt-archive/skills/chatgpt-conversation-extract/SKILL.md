---
name: chatgpt-conversation-extract
description: Turn a ChatGPT conversation into lossless, machine-readable JSON plus Markdown for postmortem analysis - every turn, widget source and state, citation URL, asset pointer, model slug, timestamp and branch - from a public share link with no login (decoded from the page's own React Router stream, not scraped) or from the owner's own account in their signed-in browser, and fail loudly if anything is missing. Use instead of Firecrawl for chatgpt.com/share links when widgets, state or exact turns matter. TRIGGERS - chatgpt share, chatgpt.com/share, extract chatgpt conversation, chatgpt postmortem, chatgpt widgets, conversations.json, chatgpt export, lossless chatgpt archive.
---

# ChatGPT conversation extract

> **Self-Evolving skill** — ChatGPT's page and backend formats are undocumented and change without notice. If a decode, a widget count or the completeness check starts failing, fix `scripts/chatgpt_archive/` and `references/FORMAT.md` together; see the Post-Execution Reflection at the bottom.

One normaliser, three sources, one output schema (`chatgpt-archive/1`).

| Source | When | Needs |
| --- | --- | --- |
| Mode A: public share | A `https://chatgpt.com/share/<id>` link | curl; no login |
| Mode B: owner's account | The owner's own chats, hidden branches and tool messages included | The owner's signed-in Chrome, on the owner's Mac |
| Official export | Bulk, sanctioned | Settings, Data controls, Export data |

Run the CLI as `uv run --script "$(cc-plugin-root chatgpt-archive)/skills/chatgpt-conversation-extract/scripts/chatgpt_extract.py" <command>`. It uses only the standard library.

## Mode A: a public share link

```bash
chatgpt_extract.py share https://chatgpt.com/share/<id> --out ./cgpt-<id8>
```

It fetches with `curl -sL` and a browser User-Agent, decodes the turbo-stream payload (`window.__reactRouterContext` plus the `streamController.enqueue("...")` chunks) with a real decoder, finds the conversation object, walks the `mapping` tree, and writes:

- `conversation.json`: lossless. Every message keeps its original object verbatim in `raw`; the derived fields are views. `reconstruct_raw` rebuilds the source exactly and the file records its digest.
- `conversation.md`: readable, with widget source in fenced `dil` blocks, citations as URL lists, times in Pacific time.
- `raw.html`: the page as fetched, except the `client-bootstrap` script, which describes the requesting client (IP address, geolocation, anonymous ids) and is replaced by a stub whose original digest is recorded in `source`. `--keep-bootstrap` keeps it.
- `check.json`: the completeness report.

Decode a page you already saved with `share --html FILE`. The command exits 1 when the check fails, after writing the files.

## Mode B: the owner's own conversations

Runs only on the owner's Mac, through the chrome-profiles plugin's browser-automation (the owner's signed-in Chrome via the Playwright Extension), never on a shared host. Hard rules: the access token never leaves the page and is never written to disk, a log or a transcript; no password is read or typed.

```bash
chatgpt_extract.py page-script --id <conversation-id> --out steps.json     # or --all [--max N] [--files]
bun "$(cc-plugin-root chrome-profiles)/scripts/mcp-drive.ts" ext <account-email> steps.json
chatgpt_extract.py normalise ~/Downloads/chatgpt-export-*.json --out ./cgpt
```

`scripts/page_export.js` is the in-page function. It reads `accessToken` and `account.id` from `/api/auth/session` into its own closure, calls `GET /backend-api/conversation/{id}` (and `conversations?offset=&limit=100` for `--all`, `files/download/{id}` for `--files`), and hands the owner a downloaded JSON file of raw conversation responses. Its status result carries counts and ids only. The normaliser then produces the same output as Mode A, including hidden branches and tool messages, which the share page does not show.

Status: built and unit-tested against a fixture shaped like the backend response, and the page function is tested under bun with a mocked browser. It has not been run against live chatgpt.com. See [references/EVIDENCE.md](./references/EVIDENCE.md) for what the endpoints rest on.

## The official export

Settings, Data controls, Export data. OpenAI emails a ZIP that holds the conversations in JSON format. Feed the file, or the ZIP itself, to `normalise --mode export`. This is the sanctioned bulk path.

## The completeness check

`chatgpt_extract.py check DIR` (also run after every extraction). It recomputes the expectations from the source (re-decoding `raw.html` when present) and fails loudly, one `FAIL` line per gap: the archive rebuilds the source exactly, node, message, user, assistant, tool and system counts, the current path, turn count and prompts, every node on the path or in a branch, widget markers (`{@`, `<card`, `<box`, `<grid`) in the text equal those in the extracted widget sources, widget spans verbatim and parse-error free, compiled widget code present, every citation URL present, the last message's text and its tail in the page stream and the Markdown, the final answer of every turn in the Markdown. Unresolved inline `<Cite/>` references are reported but do not fail, because the source holds no URL for them.

## Reading the output

- `current_path` lists node ids from the root to `current_node`. Alternate branches are in `branches` with `kind: alternate`; each node says `path_kind`, `on_current_path` and `branch_id`.
- `turns` groups the path by visible user prompt. The last node on a share can be a hidden continuation fragment of a merged answer (`merged_from` names the pieces); it is kept, not dropped.
- A message carries `role`, `create_time`, `model_slug`, `content_type`, `parts`, `text`, `widgets`, `widget_compiled_code`, `citations`, `urls`, `cite_markers`, `links`, `attachments`, `asset_pointers`, `hidden`, and `raw`.
- A widget is its state directives (`{@body const [t,setT]=DIL.useState(65)}`) plus its element block (`<card>...</card>`), verbatim, with the span in the part text.
- Format facts and the schema: [references/FORMAT.md](./references/FORMAT.md).

## Limits, stated

- A share page does not carry the owner's hidden branches or real tool outputs (tool messages read "The output of this plugin was redacted."). Use Mode B or the export for those.
- Asset pointers (`sediment://`, `file-service://`) are recorded, not downloaded: a share page offers no public file download.
- ChatGPT can change the page format at any time. The decoder fails loudly on a payload it does not understand rather than guessing.

## Post-Execution Reflection

After an extraction, before closing:

1. **Did `check` print COMPLETE?** If not, the FAIL line names the gap: a new content type, a widget shape the scanner missed, or a changed page payload. Fix the code, add the case to `tests/test_chatgpt_archive.py`, and record the date and the change in `references/FORMAT.md`.
2. **Was a Mode B run done live?** If so, record what the real `/backend-api/conversation/{id}` returned (fields, branches, tool messages) in `references/FORMAT.md` and drop the "not run live" notes here and in the plugin `CLAUDE.md`.
3. **Did the token or any signed URL end up in a file, log or transcript?** If so, treat it as a leak: it must not.

Only update if the issue is real and reproducible, not speculative.
