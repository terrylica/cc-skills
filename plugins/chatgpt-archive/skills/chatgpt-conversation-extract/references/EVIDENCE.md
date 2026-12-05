# Evidence for the claims this skill makes about the outside world

Retrieved and checked verbatim on 2026-12-03 with `verify-citations.ts` (8 of 8 verbatim; the two decoder citations were removed with the decoder on 2026-12-05). Scope and direction were read against the surrounding file. The page-format claims are the operator's and the author's own measurements, backed by the saved fixture and the tests, not by a URL: see [FORMAT.md](./FORMAT.md).

## Mode B endpoints

- **Claim.** The signed-in page gets its token from `/api/auth/session`.
- **Source.** ocombe, gist `1d7604bd29a91ceb716304ef8b5aa4b5`, `export-chatgpt-console.js` at revision `b06d63643ed7805f9ea21eb7bea9da5cf1df970b`.
- **Verbatim.** "const session = await fetch("/api/auth/session").then((r) => r.json());"
- **Reproduce.** `curl -sL https://gist.githubusercontent.com/ocombe/1d7604bd29a91ceb716304ef8b5aa4b5/raw/b06d63643ed7805f9ea21eb7bea9da5cf1df970b/export-chatgpt-console.js | grep -n 'api/auth/session'`

- **Claim.** The conversation list is paged with `offset` and `limit`, and files come from `files/download/{id}`.
- **Source.** same file and revision.
- **Verbatim.** "conversations?offset=${offset}&limit=${PAGE_SIZE}" and "const meta = await apiGet(`files/download/${fileId}`);"
- **Reproduce.** `curl -sL <the raw URL above> | grep -n 'offset=\|files/download'`

- **Claim.** Requests also carry a `chatgpt-account-id` header, taken from `session.account.id`.
- **Source.** netr0m/chatgpt-exporter `README.md` at commit `46e7562a0caf416d5f083b1cabcba969efcf5bc7` ("feat: add command for fetching a specific project").
- **Verbatim.** "`chatgpt-account-id`: Store as `OAI_ACC_ID`" and "session.account.id"
- **Reproduce.** `curl -sL https://raw.githubusercontent.com/netr0m/chatgpt-exporter/46e7562a0caf416d5f083b1cabcba969efcf5bc7/README.md | grep -n 'account'`

Scope: the gist does not send `chatgpt-account-id`; netr0m's script does. The page function sends it when the session has an account id, and omits it otherwise. `GET /backend-api/conversation/{id}` is not quoted in either source. Its authority is a live run: on 2026-12-04 at about 08:00 PCT (UTC−7) the page function fetched three real conversations through it and `normalise` gave COMPLETE on all of them (4, 7 and 13 nodes, tool messages present, no forks). The same run probed `files/download/{file_id}`: 200, with `download_url` serving the bytes. The keys it returns are in [FORMAT.md](./FORMAT.md). A dated observation of the owner's own account, not a URL anyone else can open; what it did not cover (forks, `--all` over a large account) is listed in SKILL.md.

## The official export

- **Claim.** The official export holds the conversations as JSON.
- **Source.** OpenAI Help, "Exporting your ChatGPT history and data", https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data. A living page with no stable revision; retrieved 2026-12-03.
- **Verbatim.** "conversations in JSON format, plus other data that may use CSV or other formats"
- **Reproduce.** `curl -sL https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data | grep -o 'conversations in JSON format[^<]*'`

The page gives the path as Settings, Data controls, Export data. It does not name the file; `conversations.json` and sharded `conversations-NNN.json` are the common names, which is why the CLI accepts any JSON file or a ZIP and picks `conversations*.json` from it.

## The share endpoint and the witness

- **Claim.** `GET https://chatgpt.com/backend-api/share/<id>` returns a public share's conversation as JSON with no login, and the share page returns a shell without data to a non-browser client.
- **Source.** No published document; a live run on 2026-12-05 on the owner's Mac (the numbers are in [FORMAT.md](./FORMAT.md)), which anyone can repeat on a public share.
- **Reproduce.** `curl -sS -o share.json -w '%{http_code} %{size_download}\n' https://chatgpt.com/backend-api/share/<id>` (200 and the JSON) and `curl -sS -A 'Mozilla/5.0' -o page.html -w '%{size_download}\n' https://chatgpt.com/share/<id>` (2,938 bytes on 2026-12-05).

The witness engine is the fleet's own choice, not an outside claim: the 2026-11-07 decision "Headless browsers for Claude Code" in the operator's decision log names agent-browser driving chrome-headless-shell as the tier for a page Lightpanda cannot render, measured there at about 600 MB on lighter pages, and the owner chose it for this witness on 2026-12-05 (lowest resources, most native, most robust to reach 100%).

## Evidence against

Searched the three sources and the OpenAI help page for a statement that reading a share's JSON or rendering its page is unsupported, forbidden or stable: none says so either way. ChatGPT's share format is undocumented, so `share` is a dated observation that fails loudly rather than a contract.
