/**
 * `bun --preload` file for the tests that start the real programs: every request goes to the fake Gmail in
 * FAKE_GMAIL, any other host is refused, and a made-up sign-in is answered from memory, so no sign-in
 * file is read or written.
 */
const base = process.env.FAKE_GMAIL;
if (!base) throw new Error("FAKE_GMAIL is not set");

const network = globalThis.fetch;
const toFake = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "made-up", expires_in: 3600 });
  if (url.hostname === "gmailmcp.googleapis.com") return network(`${base}/mcp/v1`, init);
  if (url.hostname !== "gmail.googleapis.com") throw new Error("the test tried to reach another host");
  return network(`${base}${url.pathname}${url.search}`, init);
}) as typeof fetch;
globalThis.fetch = toFake;
// The Google client takes `window.fetch` when there is a window, and its own package otherwise.
(globalThis as { window?: unknown }).window = { fetch: toFake };

const file: (path: string | URL, options?: BlobPropertyBag) => unknown = Bun.file.bind(Bun);
const signIn = { client_id: "made-up", client_secret: "made-up", refresh_token: "made-up", access_token: "made-up", expiry_date: Date.now() + 3_600_000 };
Object.assign(Bun, {
  file: (path: string | URL, options?: BlobPropertyBag): unknown =>
    String(path).startsWith(`${process.env.HOME}/.claude/`) && String(path).endsWith(".json")
      ? { exists: () => Promise.resolve(true), json: () => Promise.resolve(signIn) }
      : file(path, options),
});
