# chatgpt-archive

Turn a ChatGPT conversation into lossless JSON and readable Markdown that an AI coding agent can use for postmortem analysis: user prompts, assistant answers, widget source and state, citations with URLs, images and files, model and timestamps, and branches.

- **Mode A**: a public `chatgpt.com/share/<id>` link, fetched with curl as ChatGPT's own share JSON (`backend-api/share/<id>`). No login.
- **Mode B**: your own conversations, from your signed-in browser tab on your Mac. The token never leaves the page.
- **Official export**: the same normaliser reads the JSON from Settings, Data controls, Export data.
- **Completeness check**: counts turns, messages, widgets, citation URLs, titles and publishers and the last message, and fails loudly. An outside witness, the share as Google's chrome-headless-shell renders it (`witness-render`, driven by agent-browser), cross-checks `conversation.md` line by line and saves every image and widget SVG the page shows, each with its SHA-256.

See [the skill](./skills/chatgpt-conversation-extract/SKILL.md).
