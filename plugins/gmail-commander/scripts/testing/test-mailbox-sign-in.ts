#!/usr/bin/env bun
/**
 * For the live check on a test mailbox: one browser sign-in, then one command, then the access is given back.
 * Not the plugin's sign-in: the check stores and trashes made-up mail, which the plugin may not do.
 *
 *   bun test-mailbox-sign-in.ts --client <downloaded client .json> --mailbox <address> -- bun google-mcp-live-check.ts --mailbox <address>
 *
 * The access token lives in this process and in the environment of the command it starts. Nothing is
 * written to disk or printed, no refresh token is kept, and the grant is revoked when the command ends.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { TOKEN_ENV } from "./google-mcp-live-check.ts";

/** One scope covers it: read, store the made-up mail, make a draft. It cannot delete for good. */
export const SCOPE = "https://www.googleapis.com/auth/gmail.modify";
export const GOOGLE = { auth: "https://accounts.google.com/o/oauth2/v2/auth", token: "https://oauth2.googleapis.com/token", revoke: "https://oauth2.googleapis.com/revoke" };

export async function withToken(
  client: { client_id: string; client_secret: string },
  mailbox: string,
  showUrl: (url: string) => void,
  use: (token: string) => Promise<number>,
  google = GOOGLE,
  waitMs = 300_000,
): Promise<number> {
  const verifier = randomBytes(48).toString("base64url");
  const state = randomBytes(24).toString("base64url");
  const answer = Promise.withResolvers<string>();
  answer.promise.catch(() => {}); // a refusal is also awaited below
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const q = new URL(req.url).searchParams;
      if (q.get("state") !== state) return new Response("Not this sign-in.", { status: 400 });
      const code = q.get("code");
      if (code) answer.resolve(code);
      else answer.reject(new Error("the sign-in was not approved"));
      return new Response(code ? "Signed in. You can close this tab." : "Not approved. You can close this tab.");
    },
  });
  const timer = setTimeout(() => answer.reject(new Error("no sign-in within the time limit")), waitMs);
  try {
    const redirect_uri = `http://127.0.0.1:${server.port}`;
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    showUrl(`${google.auth}?${new URLSearchParams({ client_id: client.client_id, redirect_uri, response_type: "code", scope: SCOPE, state, code_challenge: challenge, code_challenge_method: "S256", login_hint: mailbox })}`);
    const code = await answer.promise;
    const post = (url: string, form: Record<string, string>) => fetch(url, { method: "POST", redirect: "error", body: new URLSearchParams(form), signal: AbortSignal.timeout(30_000) });
    const res = await post(google.token, { code, ...client, code_verifier: verifier, grant_type: "authorization_code", redirect_uri });
    const got = (await res.json().catch(() => ({}))) as { access_token?: string; scope?: string };
    if (!res.ok || !got.access_token) throw new Error(`Google gave no token (HTTP ${res.status})`);
    try {
      if (!got.scope?.split(" ").includes(SCOPE)) throw new Error("the Gmail permission was not ticked on the consent page");
      return await use(got.access_token);
    } finally {
      const revoked = await post(google.revoke, { token: got.access_token }).then((r) => r.ok, () => false);
      console.error(revoked ? "The sign-in was given back (revoked)." : "Could not revoke the sign-in: remove it at https://myaccount.google.com/connections");
    }
  } finally {
    clearTimeout(timer);
    void server.stop(); // not forced: the browser is still reading the last page
  }
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({ options: { client: { type: "string" }, mailbox: { type: "string" } }, allowPositionals: true });
    if (!values.client || !values.mailbox || positionals.length === 0) throw new Error("usage: bun test-mailbox-sign-in.ts --client <file.json> --mailbox <address> -- <command>");
    const file = JSON.parse(readFileSync(values.client, "utf-8")) as { installed?: { client_id: string; client_secret: string } };
    if (!file.installed?.client_id) throw new Error("that file is not a Desktop app client");
    const { client_id, client_secret } = file.installed; // the file holds more, and all of this is sent to Google
    process.exit(await withToken(
      { client_id, client_secret },
      values.mailbox,
      (url) => console.error(`Open this in the browser window where ${values.mailbox} is signed in:\n\n${url}\n`),
      (token) => {
        const command = Bun.spawn(positionals, { env: { ...process.env, [TOKEN_ENV]: token }, stdio: ["inherit", "inherit", "inherit"] });
        // A stop reaches the command too; wait for its clean-up before the access is given back.
        process.on("SIGINT", () => {}); // Ctrl-C already goes to the whole terminal group
        for (const s of ["SIGTERM", "SIGHUP"] as const) process.on(s, () => command.kill(s));
        return command.exited;
      },
    ));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
}
