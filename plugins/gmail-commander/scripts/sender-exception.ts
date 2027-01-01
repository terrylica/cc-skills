#!/usr/bin/env bun
/**
 * sender-exception — the owner allows ONE mail from a sender outside a sender rule (gmail-cli/lib/sender-exception.ts).
 *
 *   1. agent:  gmail-draft.ts ... --dry-run --request-exception /path/request.json      (makes no draft)
 *   2. owner:  sender-exception.ts approve /path/request.json --out /path/signed.json   (shows the mail, asks for the touch)
 *   3. agent:  gmail-draft.ts ... --sender-exception /path/signed.json                  (the same command, within 15 minutes)
 *
 * Step 2 needs a terminal and the owner's key, which lies in an SSH agent that asks for a touch. An agent can start it, for
 * example in a floating terminal, but cannot finish it. SENDER_EXCEPTION_AGENT names the agent's socket; without it the
 * usual SSH_AUTH_SOCK is used.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArgumentError, atMost, readArguments } from "./gmail-cli/lib/arguments.ts";
import { MAX_MINUTES, NAMESPACE, payloadFor, verified, type Request } from "./gmail-cli/lib/sender-exception.ts";
import { SenderError, loadSenderRules } from "./gmail-cli/lib/sender-rules.ts";
import { startProgram } from "./gmail-cli/lib/start-program.ts";

const USAGE = "usage: sender-exception.ts approve <request.json> --out <signed.json>";
/** Control characters could hide a part of the mail on the screen. */
const plain = (s: string) => s.replace(/[^\P{C}\n\t]/gu, "\uFFFD");

async function approve(path: string, out: string): Promise<void> {
  const rules = loadSenderRules();
  const key = rules?.exceptionKeys[0];
  if (!key) throw new SenderError("Exceptions are switched off on this computer: the rules file has no exception-key line.");
  const r = (await Bun.file(path).json()) as Request;
  const rule = rules.rules.find((x) => x.name === r.rule);
  if (!rule?.exceptionSenders.includes(r.from)) throw new SenderError("REFUSED: the rules file does not list this sender as exception-sender.");
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new SenderError("This step is the owner's, in a terminal. Nothing was signed.");
  console.log(plain(["ONE MAIL FROM ANOTHER SENDER", `From:     ${r.from}`, `To:       ${r.recipients.join(", ")}`, `Subject:  ${r.subject}`, ...r.files.map((f) => `File:     ${f.filename}`), "", r.texts.find((t) => t.type === "text/plain")?.text ?? "(no plain text)", "", `The touch allows exactly this mail, once, within ${MAX_MINUTES} minutes. Ctrl-C stops it.`].join("\n")));
  const payload = payloadFor(r);
  const dir = mkdtempSync(join(tmpdir(), "sender-exception-"));
  try {
    writeFileSync(join(dir, "key.pub"), `${key}\n`);
    writeFileSync(join(dir, "payload"), payload);
    const agent = process.env.SENDER_EXCEPTION_AGENT;
    const p = startProgram(["/usr/bin/ssh-keygen", "-Y", "sign", "-U", "-f", join(dir, "key.pub"), "-n", NAMESPACE, join(dir, "payload")], { needs: ["SSH_AUTH_SOCK"], ...(agent ? { set: { SSH_AUTH_SOCK: agent } } : {}), stdin: "ignore", stdout: "ignore", stderr: "inherit" });
    if ((await p.exited) !== 0) throw new SenderError("Nothing was signed.");
    const signed = { payload, signature: await Bun.file(join(dir, "payload.sig")).text() };
    await verified(signed, rules.exceptionKeys);
    writeFileSync(out, JSON.stringify(signed), { mode: 0o600 });
    console.log(`Allowed once. The agent can go on with ${out}.`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const given = readArguments(process.argv.slice(2), { out: { value: "a file path" } });
    atMost(2, given.words);
    const [command, path] = given.words;
    const out = given.one("out");
    if (command !== "approve" || !path || !out) throw new ArgumentError(USAGE);
    await approve(path, out);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(e instanceof SenderError ? e.exitCode : 1);
  }
}
