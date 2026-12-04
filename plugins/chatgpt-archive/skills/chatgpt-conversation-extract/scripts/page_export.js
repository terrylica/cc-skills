async () => {
  // Mode B page function. It runs INSIDE the owner's own signed-in chatgpt.com tab (Playwright's
  // browser_run_code_unsafe on the owner's Mac). The session token is read from /api/auth/session into this
  // closure, used only as the Authorization header of same-origin requests, and never returned,
  // logged, stored or put into a downloaded file. No password is read or typed.
  // It hands each result to save(), an anchor click on a Blob URL; capture_wrapper.js, which `page-script`
  // wraps around this function, keeps those Blobs and stops the click, so Chrome's "ask where to save"
  // dialog never opens. Run bare, it would download, and a Save dialog nobody answers loses the file.
  // CONFIG is replaced by `chatgpt_extract.py page-script`; edit nothing else.
  const CONFIG = /*CONFIG*/ { ids: [], all: false, max: 0, delayMs: 600, files: false, maxBytes: 200000000 } /*END*/;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // saved = names handed to save(); the wrapper replaces it by what was really delivered.
  const status = { ok: false, conversations: 0, saved: [], files: 0, file_map: [], files_skipped: [], errors: [] };

  let token;
  let accountId;
  try {
    const r = await fetch("/api/auth/session", { credentials: "include" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const s = await r.json();
    token = s.accessToken;
    accountId = s.account && s.account.id;
  } catch (e) {
    status.errors.push({ step: "session", error: String(e && e.message) });
    return status;
  }
  if (!token) {
    status.errors.push({ step: "session", error: "no accessToken: this tab is not signed in to chatgpt.com" });
    return status;
  }

  const headers = {
    Accept: "application/json",
    Authorization: "Bearer " + token,
    "Oai-Device-Id": crypto.randomUUID(),
    "Oai-Language": "en-US",
  };
  if (accountId) headers["chatgpt-account-id"] = accountId;

  async function api(path) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const r = await fetch("/backend-api/" + path, { headers, credentials: "include" });
      if (r.status === 429) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }
    throw new Error("HTTP 429 after retries");
  }

  function save(name, blob) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    status.saved.push(name);
  }

  let ids = CONFIG.ids.slice();
  if (CONFIG.all) {
    const limit = 100;
    for (let offset = 0; ; offset += limit) {
      try {
        const page = await api("conversations?offset=" + offset + "&limit=" + limit);
        const items = page.items || [];
        ids.push(...items.map((i) => i.id));
        if (!items.length || offset + limit >= (page.total || 0)) break;
        if (CONFIG.max && ids.length >= CONFIG.max) break;
        await sleep(CONFIG.delayMs);
      } catch (e) {
        status.errors.push({ step: "list", offset, error: String(e && e.message) });
        break;
      }
    }
    if (CONFIG.max) ids = ids.slice(0, CONFIG.max);
  }

  const conversations = [];
  for (const id of ids) {
    try {
      conversations.push(await api("conversation/" + encodeURIComponent(id)));
    } catch (e) {
      status.errors.push({ step: "conversation", id, error: String(e && e.message) });
    }
    await sleep(CONFIG.delayMs);
  }
  status.conversations = conversations.length;

  if (conversations.length) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    save("chatgpt-export-" + stamp + ".json", new Blob([JSON.stringify(conversations)], { type: "application/json" }));
  }

  if (CONFIG.files) {
    // file_id -> {pointers, cid}. Both schemes resolve through files/download/{file_id}: file-service://file-…
    // and sediment://file_… (live 2026-12-04: 200, download_url serves the bytes).
    const wanted = new Map();
    for (const c of conversations) {
      const cid = c.conversation_id || c.id;
      for (const n of Object.values(c.mapping || {})) {
        const text = JSON.stringify(n.message || {});
        for (const m of text.matchAll(/(?:file-service|sediment):\/\/(file[-_][A-Za-z0-9]+)/g)) {
          const w = wanted.get(m[1]) || { pointers: new Set(), cid };
          w.pointers.add(m[0]);
          wanted.set(m[1], w);
        }
        for (const m of text.matchAll(/sandbox:\/\/[^"\\\s)]+/g)) {
          status.files_skipped.push({ pointer: m[0], reason: "sandbox:// has no download endpoint" });
        }
      }
    }
    let total = 0;
    for (const [fid, w] of wanted) {
      const pointers = [...w.pointers];
      try {
        const q = w.cid ? "?conversation_id=" + encodeURIComponent(w.cid) + "&inline=false" : "";
        const meta = await api("files/download/" + encodeURIComponent(fid) + q);
        const declared = Number(meta.file_size_bytes) || 0;
        if (total + declared > CONFIG.maxBytes) {
          status.files_skipped.push({ pointer: pointers[0], file_id: fid, reason: "over --max-bytes (" + CONFIG.maxBytes + "): " + declared + " bytes would take the total past it" });
          continue;
        }
        const r = await fetch(meta.download_url);
        if (!r.ok) throw new Error("download HTTP " + r.status);
        const raw = await r.blob();
        if (total + raw.size > CONFIG.maxBytes) {
          status.files_skipped.push({ pointer: pointers[0], file_id: fid, reason: "over --max-bytes (" + CONFIG.maxBytes + "): " + raw.size + " bytes would take the total past it" });
          continue;
        }
        const mime = meta.mime_type || raw.type || "application/octet-stream";
        const name = fid + "-" + String(meta.file_name || "file").replace(/[^\w.-]+/g, "_");
        save(name, new Blob([raw], { type: mime }));
        total += raw.size;
        status.files += 1;
        status.file_map.push({ name, file_id: fid, pointers, mime_type: mime, bytes: raw.size });
      } catch (e) {
        status.errors.push({ step: "file", id: fid, error: String(e && e.message) });
      }
      await sleep(CONFIG.delayMs);
    }
  }

  status.ok = status.errors.length === 0 && conversations.length > 0;
  return status;
}
