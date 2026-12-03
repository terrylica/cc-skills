async () => {
  // Mode B page function. It runs INSIDE the owner's own signed-in chatgpt.com tab (Playwright's
  // browser_evaluate on the owner's Mac). The session token is read from /api/auth/session into this
  // closure, used only as the Authorization header of same-origin requests, and never returned,
  // logged, stored or put into a downloaded file. No password is read or typed.
  // CONFIG is replaced by `chatgpt_extract.py page-script`; edit nothing else.
  const CONFIG = /*CONFIG*/ { ids: [], all: false, max: 0, delayMs: 600, files: false } /*END*/;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const status = { ok: false, conversations: 0, saved: [], files: 0, files_skipped: 0, errors: [] };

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
    const wanted = new Set();
    for (const c of conversations) {
      for (const n of Object.values(c.mapping || {})) {
        const text = JSON.stringify(n.message || {});
        for (const m of text.matchAll(/file-service:\/\/(file-[A-Za-z0-9]+)/g)) wanted.add(m[1]);
        status.files_skipped += (text.match(/sediment:\/\//g) || []).length;
      }
    }
    for (const fid of wanted) {
      try {
        const meta = await api("files/download/" + encodeURIComponent(fid));
        const blob = await (await fetch(meta.download_url)).blob();
        save(fid + "-" + String(meta.file_name || "file").replace(/[^\w.-]+/g, "_"), blob);
        status.files += 1;
      } catch (e) {
        status.errors.push({ step: "file", id: fid, error: String(e && e.message) });
      }
      await sleep(CONFIG.delayMs);
    }
  }

  status.ok = status.errors.length === 0 && conversations.length > 0;
  return status;
}
