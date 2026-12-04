async (page) => {
  // Mode B delivery. `chatgpt_extract.py page-script` puts page_export.js where the marker below stands. Chrome's
  // "ask where to save each file" setting (download.prompt_for_download) opens a Save dialog nobody answers,
  // and Playwright Extension mode never fires page.on("download"), so a Blob download is lost. Instead this
  // keeps the Blob behind every anchor the page function clicks, turns that click into a no-op, and returns
  // the bytes in the step result. Nothing is downloaded and no Chrome setting is touched. The token is not
  // in the result: the page function never returns it.
  return await page.evaluate(async () => {
    const blobs = new Map();
    const clicks = [];
    const realCreate = URL.createObjectURL;
    const realClick = HTMLAnchorElement.prototype.click;
    URL.createObjectURL = function (obj) {
      const url = realCreate.call(URL, obj);
      blobs.set(url, obj);
      return url;
    };
    HTMLAnchorElement.prototype.click = function () {
      clicks.push({ name: this.download, href: this.href });
    };
    let status;
    try {
      status = await (/*PAGEFN*/)();
    } catch (e) {
      status = { ok: false, saved: [], errors: [{ step: "page", error: String(e && e.message) }] };
    } finally {
      URL.createObjectURL = realCreate;
      HTMLAnchorElement.prototype.click = realClick;
    }
    // Only a Blob the page function itself clicked for download counts; any other Blob the page made
    // (an image, a worker script) is not the export's.
    const delivered = [];
    for (const c of clicks) {
      const blob = c.name && blobs.get(c.href);
      if (!blob) continue;
      const mime = blob.type || "application/octet-stream";
      let data;
      let encoding;
      if (/^(text\/|application\/json)/.test(mime)) {
        data = await blob.text();
        encoding = "utf8";
      } else {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let bin = "";
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        data = btoa(bin);
        encoding = "base64";
      }
      delivered.push({ name: c.name, mime_type: mime, bytes: blob.size, encoding, data });
    }
    // `saved` must name only what was delivered: a name the page function asked for but no Blob carried is not saved.
    const got = new Set(delivered.map((d) => d.name));
    const missing = (status.saved || []).filter((n) => !got.has(n));
    status.saved = delivered.map((d) => d.name);
    if (missing.length) {
      status.ok = false;
      status.errors = (status.errors || []).concat([{ step: "deliver", error: "not delivered: " + missing.join(", ") }]);
    }
    return JSON.stringify({ status, delivered });
  });
}
