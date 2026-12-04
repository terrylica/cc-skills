# ChatGPT share page format and the archive schema

Everything about ChatGPT's page below was measured on 2026-12-03 on one public share (`6b11b757-232c-83e8-8f03-b18885979ce2`), saved as `tests/fixtures/share-6b11b757.html.gz`, and is asserted by `tests/test_chatgpt_archive.py`. ChatGPT is closed and changes without notice: treat these as dated observations, not a contract.

## The page

- `curl -sL` with a browser User-Agent returns HTTP 200 and about 1.99 MB of HTML (1,986,171 bytes on the live re-fetch at 11:59 PCT (UTC−7)). No login, no JavaScript.
- Two `streamController.enqueue("...")` calls hold the conversation: a 1.4 MB chunk (the value table) and a 15-character chunk (`P15054:[{}]`, a resolved promise). Each argument is a JSON string literal, so `json.loads` of it gives the chunk.
- The joined stream is turbo-stream v2 as vendored in React Router. Line 1 is a JSON array, the value table (15,059 entries here). Objects are `{"_<i>": <j>}` (key is `table[i]`, value is `table[j]`); lists are arrays of indices; a one-letter first element tags a value (`D` date, `U` URL, `B` bigint, `S` set, `M` map, `N` null-prototype object, `P` promise, `Z` previously resolved); negative numbers are the specials (`-5` is null, `-7` is undefined). Later lines are `P<id>:[...]`, appended to the same table with absolute indices.
- `loaderData["routes/share.$shareId.($action)"].serverResponse.data` holds `title`, `create_time`, `update_time`, `conversation_id`, `default_model_slug`, `safe_urls`, `mapping`, `current_node`, `linear_conversation` and more. The decoder finds the object by shape (`mapping` plus `current_node`), not by that route key.
- Share nodes carry `id` and `children` only, no `parent`; the normaliser derives parents. The synthetic root node's id differs between fetches of the same share (measured: `94fc3816-…` in the saved page, `42d24289-…` live); compare messages by their own ids.
- The `client-bootstrap` script (about 530 KB) describes the requesting client: IP address, city and coordinates, an anonymous user id, session id, User-Agent. It is not part of the conversation and is stripped from stored HTML.

## The backend response (Mode B, measured live)

Measured on 2026-12-04 at about 08:00 PCT (UTC−7), on the owner's Mac, in the Chrome profile signed in to ChatGPT, through `GET /backend-api/conversation/{id}` with the session's bearer token. Three conversations, sampled by the owner:

- `normalise` gave COMPLETE on all three: 4, 7 and 13 nodes. Tool messages were present in the real response. There were no forks in the sample, so the alternate-branch handling is covered only by the synthetic fixture.
- `GET /backend-api/files/download/{file_id}?conversation_id={cid}&inline=false` (the query is optional) returns 200 with the keys `status`, `download_url`, `metadata`, `file_name`, `creation_time`, `no_auth_user_upload`, `mime_type`, `file_size_bytes`. `download_url` serves the bytes (one probe: audio/wav, 555,418 bytes).
- All three asset pointers in the sample were `sediment://file_…` (an underscore after `file`); older uploads are `file-service://file-…` (a hyphen). Both resolve through the same `files/download/{file_id}` call, so the page function treats them alike. `sandbox://` pointers have no download endpoint and are reported as skipped.
- Chrome's "Ask where to save each file" (`download.prompt_for_download`) loses a Blob download, and Playwright's `page.on("download")` never fires in Playwright Extension mode, so the page function's results come back as the step's return value instead (`capture_wrapper.js`; see SKILL.md).

## What the example share holds

62 nodes, 61 messages: 4 user, 30 assistant, 14 system, 13 tool. Three visible user prompts (the fourth user message is the hidden stub "Original custom instructions no longer available"). 52 `text`, 4 `thoughts`, 3 `reasoning_recap`, 2 `model_editable_context` messages. 26 widgets, 661 unique URLs in 1,312 citation records, 6 messages with compiled widget code (`metadata.model_dil_v2.code`).

## Widgets

A widget is not metadata: its DSL source sits inline in an assistant message's text part. State is `{@body ...}` directive lines, UI is an element block starting `<card>`, `<box>` or `<grid>`, with JSX-style attributes (`value={threshold}`, `onChange={setThreshold}`) and Svelte-style blocks (`{#each segs as s}...{/each}`) inside. The model sometimes glues a block onto the end of a sentence, so blocks are not always at a line start (found in the example, and the reason the completeness check counts markers independently). The compiled JavaScript of the same widgets is in `metadata.model_dil_v2.code`. Prose elements (`<text>`, `<Cite refs={[...]}/>`, `<MemoryCite/>`, `<Link>`) are not widgets.

Titles found in the example's widgets (the brief's names, where they differ from the page's literal text, are in brackets): "Adaptive forecasting resolution" (two `{@body}` directives, slider, bars), "Hypothetical predictive event timeline" (+14m, +26m, +46m), "Forecasting confidence at fine resolution" (Island 1, Island 2), "Intelligent sampling allocation" (two directives, segmented control), "Physical time segmentation" and "Intrinsic time segmentation" [brief: "Physical vs intrinsic time segmentation"], the 2x2 grid of "Low volatility, low directionality" style sparklines, "Level 1 — Volatility forecasting" and the layers around it [brief: "three-level forecast structure"], and the sampling-controller card ("The controller learns from completed experiments and determines the next experiment.").

## Citations

`<Cite refs={["turn755164search2"]}/>` in the text resolves through `ref_id` `{turn_index, ref_type, ref_index}` of a `search_result_groups` entry (`turn755164search2`), and through `genui_components` entries of type `cite` that carry `safe_urls` and `entities[].ref`. `content_references` holds `hidden` (a list of `safe_urls`), `sources_footnote` and `followup_a` records. Archived URLs keep ChatGPT's `?utm_source=chatgpt.com` suffix as found.

Titles and publishers sit in two places. A `search_result_groups` entry has `title`, `source_name` (the journal or outlet, e.g. "Proceedings of Machine Learning Research") and `attribution` (the domain). A widget's source card, under `metadata.model_dil_v2.appData.opGenui.componentResults.<id>.state` (and its `items`), has `title`, `source_name` and `source_label` (the site, e.g. "Wiley Online Library"; it repeats the title when the card is a bare domain). The archive reads both as citations (`metadata.search_result_groups`, `metadata.model_dil_v2`), and `conversation.md` shows every title and publisher the archive holds for a URL beside it, so a footnote that carries only a URL is not shown bare.

## Output schema `chatgpt-archive/1`

```
schema, source{mode, url, fetched_at, html_sha256_as_fetched, client_bootstrap, raw_sha256},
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
