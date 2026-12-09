---
name: send-media
description: "Use when user wants to send or upload a file, photo, video, voice note, or document on Telegram via their personal account."
allowed-tools: Bash, Read, Grep, Glob
---

# Send Media on Telegram

Send files, photos, videos, voice notes, and documents from your personal Telegram account.

> **Caption carries a session footer (project policy).** A file send gets the same provenance footer as a text send appended to its caption (or used as the caption if none is given), for all recipients. The footer is one italic line (`--context` is accepted and no longer shown); suppress it with `--no-footer` (refused for an Orca bot, whose name and id are in that line: `--bot-name` / `--bot-id` or `ORCA_BOT_NAME` / `ORCA_BOT_ID`). The caption's footer ends with the file message's own ID (` · #<id>`), added by one edit after the upload, so the post shows Telegram's "edited" mark; `--no-msg-id` leaves it out. See [send-message](../send-message/SKILL.md#session-reference-footer-automatic--project-policy); logic in `scripts/session-footer.ts`.

> **Caption links are made exact (automatic).** Each bare link in a caption gets an explicit link that ends where its URL ends, so it never swallows the Chinese text after it, and the command exits 1 if Telegram stored one that does. See [send-message](../send-message/SKILL.md#exact-links-automatic--no-link-may-swallow-chinese-text).

> **Self-Evolving Skill**: This skill improves through use. If instructions are wrong, parameters drifted, or a workaround was needed — fix this file immediately, don't defer. Only update for real, reproducible issues.

> **Linked text, not bare links (enforced).** A caption whose visible text shows a `github.com` URL or a bare `#N`/`repo#N` is refused unless `--show-url` is given; with `--html`, write `<a href="https://github.com/example/repo/issues/36">Title (#36)</a>`. See [send-message](../send-message/SKILL.md#linked-text-not-bare-links--tlg-refuses-bare-github-links).

## Preflight

Check session is **authorized** (not just that the file exists):

```bash
bun "$SCRIPT" check-auth
```

If `EXPIRED`, run `/tlg:setup` first (uses 3-step non-interactive auth pattern).

## Usage: tg-cli.ts (simple cases)

```bash
/usr/bin/env bash << 'EOF'
ROOT="$(cc-plugin-root tlg)"
SCRIPT="$ROOT/scripts/tg-cli.ts"

# Send a photo/image (auto-detected)
bun "$SCRIPT" send-file @username /path/to/photo.jpg

# Send with caption (plain text)
bun "$SCRIPT" send-file -1003958083153 /path/to/image.png -c "Check this out"

# HTML caption with linked text
bun "$SCRIPT" send-file @username /path/to/chart.png --html -c '<b>Chart</b> for <a href="https://github.com/example/repo/issues/36">报表口径 (#36)</a>'

# Force send as document (no preview)
bun "$SCRIPT" send-file @username /path/to/image.png --document

# Send voice note
bun "$SCRIPT" send-file -1003958083153 /path/to/audio.ogg --voice

# Send round video
bun "$SCRIPT" send-file @username /path/to/video.mp4 --video-note
EOF
```

**Mentions in captions**: a caption that addresses a group member by bare first name is refused; write `@username`, or `<a href="tg://user?id=ID">Name</a>` with `--html` (send-file takes no `--attn`). See `send-message` SKILL.md "Native mentions".

**Formatted captions**: pass `--html` (bold, code, links). The caption limit (1024, or 4096 with Premium) counts the visible text, not the tags.

## Parameters (tg-cli.ts)

| Parameter           | Type       | Description                                       |
| ------------------- | ---------- | ------------------------------------------------- |
| recipient           | string/int | Username, phone, or chat ID                       |
| file                | path       | Local file path                                   |
| `-c/--caption`      | string     | Caption text (HTML with `--html`)                 |
| `--html`            | flag       | Parse the caption as Telegram HTML                |
| `--show-url`        | flag       | Allow a bare GitHub URL or `#N`                   |
| `--allow-bare-name` | flag       | Allow a bare first name addressing a group member |
| `--voice`           | flag       | Send as voice note                                |
| `--video-note`      | flag       | Send as round video                               |
| `--document`        | flag       | Force document (no media preview)                 |

## Supported Formats

GramJS auto-detects media type by extension. Override with flags.

| Type     | Extensions        | Notes                                |
| -------- | ----------------- | ------------------------------------ |
| Photo    | jpg, png, webp    | Compressed by Telegram               |
| Video    | mp4, mov, avi     | Use `--document` to skip compression |
| Audio    | mp3, m4a, flac    | Sent as audio player                 |
| Voice    | ogg (opus)        | Requires `--voice` flag              |
| Document | pdf, zip, md, any | Sent as file attachment              |

## Anti-Patterns (NEVER DO)

| Anti-Pattern                                        | Why It Fails                                                         |
| --------------------------------------------------- | -------------------------------------------------------------------- |
| Running `bun "$SCRIPT"` without checking auth first | If session expired, auth will fail                                   |
| Using HTML in `-c` caption without `--html`         | The tags show literally — pass `--html`                              |
| Checking only session file existence in preflight   | Session file can exist but be expired — must check with `check-auth` |

## Post-Execution Reflection

After this skill completes, check before closing:

1. **Did the command succeed?** — If not, fix the instruction or error table that caused the failure.
2. **Did parameters or output change?** — If tg-cli.ts's interface drifted, update Usage examples and Parameters table to match.
3. **Was a workaround needed?** — If you had to improvise (different flags, extra steps), update this SKILL.md so the next invocation doesn't need the same workaround.

Only update if the issue is real and reproducible — not speculative.
