# chatgpt-archive

Turn a ChatGPT conversation into lossless JSON and readable Markdown that an AI coding agent can use for postmortem analysis: user prompts, assistant answers, widget source and state, citations with URLs, images and files, model and timestamps, and branches.

- **Mode A**: a public `chatgpt.com/share/<id>` link, fetched with curl and decoded from the page's own React Router stream. No login.
- **Mode B**: your own conversations, from your signed-in browser tab on your Mac. The token never leaves the page.
- **Official export**: the same normaliser reads the JSON from Settings, Data controls, Export data.
- **Completeness check**: counts turns, messages, widgets, citation URLs, titles and publishers and the last message, and fails loudly. An optional outside witness (a Firecrawl render of the share) cross-checks `conversation.md` line by line.

See [the skill](./skills/chatgpt-conversation-extract/SKILL.md).
