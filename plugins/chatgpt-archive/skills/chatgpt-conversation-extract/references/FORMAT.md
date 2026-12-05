# ChatGPT share format, the rendered page, and the archive schema

ChatGPT is closed and changes without notice: everything below is a dated observation, asserted by `tests/` where a fixture can hold it, not a contract.

## The share JSON (Mode A, measured 2026-12-05)

- `GET https://chatgpt.com/backend-api/share/<id>` with plain `curl` and no cookie returns HTTP 200 and the shared conversation as JSON (`backend-anon/share/<id>` answers the same). For the 276-node share measured that day: 11,050,965 bytes, top-level keys `backing_conversation_id`, `blocked_urls`, `context_scopes`, `continue_conversation_url`, `conversation_id`, `create_time`, `current_node`, `default_model_slug`, `disabled_tool_ids`, `has_user_editable_context`, `highlighted_message_id`, `is_archived`, `is_better_metatags_enabled`, `is_do_not_remember`, `is_indexable`, `is_potion_share`, `is_public`, `is_study_mode`, `is_temporary_chat`, `linear_conversation`, `mapping`, `memory_scope`, `moderation_results`, `moderation_state`, `og_description`, `og_image_variant`, `og_title`, `safe_urls`, `sugar_item_visible`, `title`, `update_time`, `x_metadata_policy`. Nothing in it describes the client that fetched it (a test asserts this of the saved fixture).
- The same share's page, `chatgpt.com/share/<id>`, returns a 2,938-byte shell (title "Check out this chat", no data) to any non-browser client, which is why the page-stream decoder of 2026-12-03 (turbo-stream chunks in `streamController.enqueue("...")`) was removed that day.
- For the two 2026-12-03 shares the JSON holds the same messages the page stream held: same node ids and the same message objects, except that the stream wrote the integer `weight` as a float. The page's `og_image_backend` and `og_image_renderer` keys are not in the JSON. The fixtures `tests/fixtures/share-6b11b757.json.xz` and `share-6b11c074.json.xz` are those JSONs, fetched 2026-12-05.
- Share nodes carry `id` and `children` only, no `parent`; the normaliser derives parents. The synthetic root node's id differs between fetches of the same share (measured 2026-12-03); compare messages by their own ids.

## What the 2026-12-05 share holds

276 nodes, 275 messages: 14 user, 150 assistant, 62 tool, 49 system. 13 visible user prompts (the other user message is the hidden stub "Original custom instructions no longer available"). 222 `text`, 32 `thoughts`, 12 `reasoning_recap`, 5 `model_editable_context`, 4 `code` messages. 104 widgets, 1,826 unique URLs in 5,004 citation records, 16 asset pointers. `share` gives COMPLETE (28 of 28 checks) and the headless-shell witness AGREES with 0 unexplained: 3,987 substantive lines, 3,943 found, 44 by rule (`widget_option_label` 17, `katex_rendered` 9, `word_joiner` 8, `widget_computed_value` 2, `dil_link_title` 2, `widget_table_row` 2, `widget_count_caption` 2, `widget_text_value` 2).

## The rendered page (the witness, measured 2026-12-05)

- Rendered by chrome-headless-shell 157.0.8103.38 under agent-browser 0.41.2 on macOS, the logged-out share is ChatGPT's `unauth-mweb` page whatever the User-Agent. `<html data-conversation-state-settled="complete">` marks a settled page; `ol[data-conversation-transcript] > li[data-message-role]` holds one `<li>` per visible turn, whose `id` is the message id.
- The transcript is virtualised. A user turn far from the viewport is `<li data-message-role="user"><div aria-hidden="true" data-transcript-spacer></div></li>`: on the 276-node share only the last two of 13 prompts were filled after load, so `document.body.innerText` lacked 11 prompts. A turn fills when scrolled into view and empties again once it is far away; assistant turns were filled throughout.
- The page pins its scroll to the bottom until the first real input: `window.scrollTo` is undone until one mouse-wheel event has arrived, after which programmatic scrolling fills turns. agent-browser restarts the browser when launch settings differ between two calls of one session, so every call must carry the same environment.
- What the text shows that the archive holds differently is the 2026-12-05 witness rules in SKILL.md: KaTeX's visible glyphs alone (no MathML copy in `innerText`), `<Link title>` as its title padded with U+00A0, U+2060 after a file link, widget table rows joined by tabs, the question widget's ` (recommended)` suffix and its `6 of 6 questions answered` caption, and values in bare widget text lines.
- `<CodeBlock language="markdown" editable>` closed by a stray Markdown fence (two messages of the 276-node share) is shown as code to the end of the message, fence and all. The widget scanner had reported it as two never-closed widgets; it now treats a CodeBlock as code to `</CodeBlock>` or the end of the text.
- Images: the share showed only citation favicons (Google's favicon service, which answers an unknown domain with HTTP 404 and its default globe icon, saved as shown) and five `data:image/svg+xml` file-type icons; its 16 asset pointers are files the page does not display.
- Cost on the owner's Mac (macOS footprint, sampled each second over the browser's processes): 1.16 GB peak for the 276-node share (six processes, 42.5 s, a 14.6 MB DOM). Chrome flags (`--disable-gpu`, one renderer process, no site isolation) cut it only to 1.11 GB, and capping V8's heap at 256 MB broke the render, so none is set. The CLI's own Python peaked at about 490 MB while checking the 11 MB conversation.

## The backend response (Mode B, measured live)

Measured on 2026-12-04 at about 08:00 PCT (UTC−7), on the owner's Mac, in the Chrome profile signed in to ChatGPT, through `GET /backend-api/conversation/{id}` with the session's bearer token. Three conversations, sampled by the owner:

- `normalise` gave COMPLETE on all three: 4, 7 and 13 nodes. Tool messages were present in the real response. There were no forks in the sample, so the alternate-branch handling is covered only by the synthetic fixture.
- `GET /backend-api/files/download/{file_id}?conversation_id={cid}&inline=false` (the query is optional) returns 200 with the keys `status`, `download_url`, `metadata`, `file_name`, `creation_time`, `no_auth_user_upload`, `mime_type`, `file_size_bytes`. `download_url` serves the bytes (one probe: audio/wav, 555,418 bytes).
- All three asset pointers in the sample were `sediment://file_…` (an underscore after `file`); older uploads are `file-service://file-…` (a hyphen). Both resolve through the same `files/download/{file_id}` call, so the page function treats them alike. `sandbox://` pointers have no download endpoint and are reported as skipped.
- Chrome's "Ask where to save each file" (`download.prompt_for_download`) loses a Blob download, and Playwright's `page.on("download")` never fires in Playwright Extension mode, so the page function's results come back as the step's return value instead (`capture_wrapper.js`; see SKILL.md).

## What the 2026-12-03 example share holds

62 nodes, 61 messages: 4 user, 30 assistant, 14 system, 13 tool. Three visible user prompts (the fourth user message is the hidden stub "Original custom instructions no longer available"). 52 `text`, 4 `thoughts`, 3 `reasoning_recap`, 2 `model_editable_context` messages. 26 widgets, 661 unique URLs in 1,312 citation records, 6 messages with compiled widget code (`metadata.model_dil_v2.code`).

## Widgets

A widget is not metadata: its DSL source sits inline in an assistant message's text part. State is `{@body ...}` directive lines, UI is an element block starting `<card>`, `<box>` or `<grid>`, with JSX-style attributes (`value={threshold}`, `onChange={setThreshold}`) and Svelte-style blocks (`{#each segs as s}...{/each}`) inside. The model sometimes glues a block onto the end of a sentence, so blocks are not always at a line start (found in the example, and the reason the completeness check counts markers independently). The compiled JavaScript of the same widgets is in `metadata.model_dil_v2.code`. Prose elements (`<text>`, `<Cite refs={[...]}/>`, `<MemoryCite/>`, `<Link>`) are not widgets.

Titles found in the example's widgets (the brief's names, where they differ from the page's literal text, are in brackets): "Adaptive forecasting resolution" (two `{@body}` directives, slider, bars), "Hypothetical predictive event timeline" (+14m, +26m, +46m), "Forecasting confidence at fine resolution" (Island 1, Island 2), "Intelligent sampling allocation" (two directives, segmented control), "Physical time segmentation" and "Intrinsic time segmentation" [brief: "Physical vs intrinsic time segmentation"], the 2x2 grid of "Low volatility, low directionality" style sparklines, "Level 1 — Volatility forecasting" and the layers around it [brief: "three-level forecast structure"], and the sampling-controller card ("The controller learns from completed experiments and determines the next experiment.").

## Citations

`<Cite refs={["turn755164search2"]}/>` in the text resolves through `ref_id` `{turn_index, ref_type, ref_index}` of a `search_result_groups` entry (`turn755164search2`), and through `genui_components` entries of type `cite` that carry `safe_urls` and `entities[].ref`. `content_references` holds `hidden` (a list of `safe_urls`), `sources_footnote` and `followup_a` records. Archived URLs keep ChatGPT's `?utm_source=chatgpt.com` suffix as found.

Titles and publishers sit in two places. A `search_result_groups` entry has `title`, `source_name` (the journal or outlet, e.g. "Proceedings of Machine Learning Research") and `attribution` (the domain). A widget's source card, under `metadata.model_dil_v2.appData.opGenui.componentResults.<id>.state` (and its `items`), has `title`, `source_name` and `source_label` (the site, e.g. "Wiley Online Library"; it repeats the title when the card is a bare domain). The archive reads both as citations (`metadata.search_result_groups`, `metadata.model_dil_v2`), and `conversation.md` shows every title and publisher the archive holds for a URL beside it, so a footnote that carries only a URL is not shown bare.

## Output schema `chatgpt-archive/1`

```
schema, source{mode, url, endpoint, share_id, input_file, fetched_at, json_sha256_as_fetched, json_bytes_as_fetched, raw_sha256},
conversation{id, title, create_time(+_iso_utc), update_time, default_model_slug, models_used, current_node, root_node_ids, node_count},
conversation_raw   every top-level key except mapping, verbatim
current_path       node ids, root to current_node
turns[]            {index, user_node_id, response_node_ids, final_answer_node_id}
branches[]         {branch_id, kind: alternate|detached, fork_node_id, root_node_id, node_ids}
sources[]          {url, titles, publishers, node_ids}, every URL cited anywhere
stats, warnings
nodes{id: {id, parent_id, children, depth, path_kind, on_current_path, branch_id,
           message_key_present, node_raw, message|null}}
message{node_id, id, role, name, recipient, status, end_turn, create_time(+_iso_utc), update_time,
        model_slug, resolved_model_slug, default_model_slug, thinking_effort,
        content_type, parts, text, hidden, is_user_system_message, merged_from,
        widgets[{index, title, title_from, span, part_index, source, state_sources, element_sources, root_tags, parse_errors}],
        widget_compiled_code, cite_markers[{span, marker, refs, resolved, unresolved}],
        citations[{url, title, snippet, source_name, source_label, source, type, index, span, refs, ref, domain}], urls,
        links, attachments, asset_pointers[{pointer, scheme, file_id, path, detail}], raw}
```

`raw` is the message exactly as the source gave it, so unknown fields survive. `raw_sha256` is the SHA-256 of the canonical JSON of the source conversation; `reconstruct_raw(archive)` must hash to it.
