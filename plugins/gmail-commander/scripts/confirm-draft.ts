#!/usr/bin/env bun
/**
 * confirm-draft.ts sign <card.json> — the owner confirms one draft with a touch, where the rules file has a `confirm-key`.
 *
 * <card.json> is what a refused draft command prints. This shows sender, recipients and subject and asks the SSH agent for a
 * signature. The key has to ask for a touch each time, such as a Secure Enclave key in Secretive with that setting; an agent
 * can start this, and then cannot finish it. DRAFT_CONFIRMATION_AGENT names the socket when it is not SSH_AUTH_SOCK.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NAMESPACE, VALID_MINUTES, cardText, payloadFor, readCard, signedBy, writeRecord } from "./gmail-cli/lib/draft-confirmation.ts";
import { SenderError, loadSenderRules } from "./gmail-cli/lib/sender-rules.ts";
import { startProgram } from "./gmail-cli/lib/start-program.ts";

async function sign(path: string): Promise<void> {
  const keys = loadSenderRules()?.confirmKeys ?? [];
  if (keys.length === 0) throw new SenderError("The rules file has no confirm-key line, so a signature is not used here. Put the card to the owner.");
  const card = (await Bun.file(path).json()) as { questions?: Array<{ question?: string }> };
  const fields = readCard(card.questions?.[0]?.question ?? "");
  if (!fields) throw new SenderError("REFUSED: this is not the card of a draft.");
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new SenderError("This step is the owner's, in a terminal. Nothing was signed.");
  console.log(`${cardText(fields).replace(/[^\P{C}\n]/gu, "\uFFFD")}\n\nThe touch confirms exactly this draft, once, for ${VALID_MINUTES} minutes. Ctrl-C stops it.`);
  // A touch can be a habit, like a yes. For a sender against a rule the owner writes the address as well.
  if (fields.outside.length > 0 && prompt(`\nTHE SENDER IS NOT ALLOWED FOR THIS MAIL. To make an exception, type its address:`)?.trim().toLowerCase() !== fields.from.address) throw new SenderError("Nothing was signed.");
  const dir = mkdtempSync(join(tmpdir(), "confirm-draft-"));
  try {
    const payload = payloadFor(fields);
    writeFileSync(join(dir, "key.pub"), `${keys[0]}\n`);
    writeFileSync(join(dir, "payload"), payload);
    const agent = process.env.DRAFT_CONFIRMATION_AGENT;
    const p = startProgram(["/usr/bin/ssh-keygen", "-Y", "sign", "-U", "-f", join(dir, "key.pub"), "-n", NAMESPACE, join(dir, "payload")], { needs: ["SSH_AUTH_SOCK"], ...(agent ? { set: { SSH_AUTH_SOCK: agent } } : {}), stdin: "ignore", stdout: "ignore", stderr: "inherit" });
    if ((await p.exited) !== 0) throw new SenderError("Nothing was signed.");
    const record = { payload, signature: await Bun.file(join(dir, "payload.sig")).text() };
    if (!(await signedBy(record, keys))) throw new SenderError("The signature is not by a key of the rules file.");
    writeRecord(record);
    console.log("Confirmed. The agent can run the draft command again.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [command, path, ...more] = process.argv.slice(2);
  try {
    if (command !== "sign" || !path || more.length > 0) throw new Error("usage: confirm-draft.ts sign <card.json>");
    await sign(path);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(e instanceof SenderError ? e.exitCode : 1);
  }
}
