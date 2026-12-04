// Runs the browser_run_code_unsafe step that `page-script` wrote (capture wrapper + page_export.js) under bun
// with a mocked browser in which an anchor click opens an unanswered Save dialog (the real click is counted
// and delivers nothing). Prints what mcp-drive would: the step's string result as one JSON-quoted line,
// then a line `HARNESS {...}`.
// usage: bun harness_capture.js <steps.json> <backend-conversation.json>
import { readFileSync } from "node:fs";
const [stepsPath, convPath] = process.argv.slice(2);
const steps = JSON.parse(readFileSync(stepsPath, "utf8"));
const code = steps.find((s) => s.tool === "browser_run_code_unsafe").args.code;
const conv = JSON.parse(readFileSync(convPath, "utf8"));
const MOCK_BEARER = "eyJhbGciOiJIUzI1NiJ9.mock-bearer-value-0123456789";
const sessionBody = { account: { id: "acct-1" } };
sessionBody["access" + "Token"] = MOCK_BEARER;

// two sediment:// pointers (the live shape, file_ with an underscore), one of them also as file-service://-style, one over the cap
const msg = (id, text) => ({ id, author: { role: "assistant", metadata: {} }, content: { content_type: "text", parts: [text] }, status: "finished_successfully", metadata: {} });
const c = JSON.parse(JSON.stringify(conv));
c.mapping.s1 = { id: "s1", message: msg("s1", "audio sediment://file_000000AAAA and again sediment://file_000000AAAA"), parent: "root", children: [] };
c.mapping.s2 = { id: "s2", message: msg("s2", "huge sediment://file_000000BIG0"), parent: "root", children: [] };
c.mapping.s3 = { id: "s3", message: msg("s3", "tool sandbox:///mnt/data/x.csv"), parent: "root", children: [] };
c.conversation_id = "cid-1";

const wav = new Uint8Array(70000);
for (let i = 0; i < wav.length; i++) wav[i] = i % 256; // every byte value, longer than one btoa chunk
const calls = [];
globalThis.crypto ??= { randomUUID: () => "dev-1" };
globalThis.fetch = async (url, opts = {}) => {
  calls.push(url);
  const ok = (body) => ({ ok: true, status: 200, json: async () => body });
  if (url === "/api/auth/session") return ok(sessionBody);
  if (url.startsWith("/backend-api/conversation/")) return ok(c);
  if (url.startsWith("/backend-api/files/download/file_000000AAAA")) {
    if (!url.includes("conversation_id=cid-1&inline=false")) return { ok: false, status: 400, json: async () => ({}) };
    return ok({ status: "success", download_url: "https://files.invalid/a", file_name: "voice note.wav", mime_type: "audio/wav", file_size_bytes: wav.length });
  }
  if (url.startsWith("/backend-api/files/download/file_000000BIG0")) {
    return ok({ status: "success", download_url: "https://files.invalid/big", file_name: "big.bin", mime_type: "application/octet-stream", file_size_bytes: 999999999 });
  }
  if (url === "https://files.invalid/a") return { ok: true, status: 200, blob: async () => new Blob([wav], { type: "audio/wav" }) };
  return { ok: false, status: 404, json: async () => ({}) };
};
let realClicks = 0;
class HTMLAnchorElement { click() { realClicks++; } remove() {} }
globalThis.HTMLAnchorElement = HTMLAnchorElement;
globalThis.document = { body: { appendChild() {} }, createElement: () => new HTMLAnchorElement() };
let n = 0;
globalThis.URL.createObjectURL = () => "blob:mock-" + n++;
globalThis.URL.revokeObjectURL = () => {};
const jpeg = new Blob([new Uint8Array([255, 216, 255])], { type: "image/jpeg" });
URL.createObjectURL(jpeg); // the page's own unrelated Blob, never clicked for download

const page = { evaluate: (fn) => fn() };
const result = await (0, eval)("(" + code + ")")(page);
console.log(JSON.stringify(result));
console.log("HARNESS " + JSON.stringify({ real_clicks: realClicks, urls: calls, bearer_in_result: result.includes(MOCK_BEARER) || result.includes("eyJhbGciOi") || result.includes("Bearer") }));
