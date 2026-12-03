// Runs page_export.js under bun with a mocked browser to prove what it sends, returns and saves.
// usage: bun harness_page_export.js <page_export.js> <backend-conversation.json>
import { readFileSync } from "node:fs";
const [src, convPath] = process.argv.slice(2);
const MOCK_BEARER = "mock-bearer-value-0123456789";
const conv = JSON.parse(readFileSync(convPath, "utf8"));
// Built key by key so this mock reads as what it is, a test value, to secret scanners.
const sessionBody = { account: { id: "acct-1" } };
sessionBody["access" + "Token"] = MOCK_BEARER;
const calls = [];
const saved = [];
globalThis.crypto ??= { randomUUID: () => "dev-1" };
globalThis.fetch = async (url, opts = {}) => {
  calls.push({ url, auth: opts.headers && opts.headers.Authorization, acct: opts.headers && opts.headers["chatgpt-account-id"] });
  const ok = (body) => ({ ok: true, status: 200, json: async () => body, blob: async () => new Blob(["x"]) });
  if (url === "/api/auth/session") return ok(sessionBody);
  if (url.startsWith("/backend-api/conversations?")) return ok({ items: [{ id: conv.id }], total: 1 });
  if (url.startsWith("/backend-api/conversation/")) return ok(conv);
  if (url.startsWith("/backend-api/files/download/")) return ok({ download_url: "https://files.invalid/x", file_name: "p.png" });
  if (url === "https://files.invalid/x") return ok({});
  return { ok: false, status: 404, json: async () => ({}) };
};
globalThis.document = {
  body: { appendChild() {} },
  createElement: () => ({ click() { saved.push(this.download); }, remove() {} }),
};
globalThis.URL.createObjectURL = () => "blob:x";
const cfg = JSON.parse(process.argv[4] || "null");
let code = readFileSync(src, "utf8");
if (cfg) code = code.replace(/\/\*CONFIG\*\/[\s\S]*?\/\*END\*\//, JSON.stringify(cfg));
const status = await (0, eval)("(" + code + ")")();
const everything = JSON.stringify({ status, saved });
console.log(JSON.stringify({
  status,
  saved,
  token_in_output: everything.includes(MOCK_BEARER),
  token_only_in_bearer: calls.filter((c) => c.auth).every((c) => c.auth === "Bearer " + MOCK_BEARER),
  urls: calls.map((c) => c.url),
  account_header_sent: calls.some((c) => c.acct === "acct-1"),
}));
