/**
 * The one raw draft call that gmail-draft-guard.sh lets through: a single curl to a local helper whose socket an
 * administrator put on a list. Format, rights and the exact form: docs/draft-integrity-guards.md § "Approved sockets".
 *
 * The whole command is compared with one fixed form. Nothing here works out what a command does: a guard that follows a
 * command always misses something. What does not match is decided by the guard as if this file did not exist.
 *
 * The path and the owner are fixed on purpose. An agent can set a variable or an option, so neither may move them.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, type Stats } from "node:fs";
import { dirname } from "node:path";

const LIST = "/etc/gmail-commander/draft-sockets.txt";
const OWNER = 0; // root
const MOST_BYTES = 64 * 1024;

const onlyOwnerWrites = (s: Stats, owner: number) => s.uid === owner && (s.mode & 0o022) === 0;

/** The sockets on the list; none when the file, its folder or one of its lines is not as it has to be. */
export function approvedSockets(list: string, owner: number): string[] {
  let fd: number | undefined;
  try {
    const folder = lstatSync(dirname(list));
    if (!folder.isDirectory() || !onlyOwnerWrites(folder, owner)) return [];
    fd = openSync(list, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = fstatSync(fd);
    if (!file.isFile() || !onlyOwnerWrites(file, owner) || file.size > MOST_BYTES) return [];
    const lines = readFileSync(fd, "utf8").split("\n").filter((l) => !/^(?:\s*$|#)/.test(l));
    return lines.every((l) => /^\/[\w./:@%+,=-]+$/.test(l)) ? lines : [];
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// A word is plain, or quoted as a whole. Neither kind can hold a character that a shell or curl expands.
const WORD = String.raw`(?:'[\w./:@%+,= -]+'|"[\w./:@%+,= -]+"|[\w./:@%+,=-]+)`;
const COMMAND = new RegExp(`^ *${WORD}(?: +${WORD})* *$`);
const WITH_VALUE: Record<string, string> = { "--unix-socket": "socket", "-X": "method", "-H": "header", "--json": "json", "-d": "data", "--data-binary": "data" };
const ADDRESS = "http://localhost/gmail/v1/users/me/drafts";

/** Whether the whole command is one draft call, in the fixed form, to a socket on the list. */
export function isApprovedDraftCall(command: string, sockets: readonly string[]): boolean {
  if (!COMMAND.test(command)) return false;
  const [program, ...words] = (command.match(new RegExp(WORD, "g")) ?? []).map((w) => w.replace(/^(['"])(.*)\1$/, "$2"));
  if (program !== "curl") return false;

  const given = new Map<string, string>();
  while (words.length > 0) {
    const word = words.shift()!;
    const option = Object.hasOwn(WITH_VALUE, word) ? WITH_VALUE[word]! : undefined;
    const name = option ?? (word === "-s" || word === "-sS" ? "silent" : "address");
    if (given.has(name)) return false;
    given.set(name, option ? (words.shift() ?? "") : word);
  }
  given.delete("silent");

  const parts = [...given.keys()].toSorted().join(" ");
  const asJson = parts === "address json method socket" || (parts === "address data header method socket" && given.get("header") === "Content-Type: application/json");
  const body = given.get("json") ?? given.get("data") ?? "";
  const address = given.get("address") ?? "";
  const draft = address.startsWith(`${ADDRESS}/`) ? address.slice(ADDRESS.length + 1) : "";
  const goesTo = given.get("method") === "POST" ? address === ADDRESS : given.get("method") === "PUT" && /^[A-Za-z0-9_-]+$/.test(draft) && draft !== "send";
  // `@-` is standard input, and so is a file below /dev or /proc.
  return asJson && goesTo && /^@(?!-|\/dev\/|\/proc\/)./.test(body) && sockets.includes(given.get("socket") ?? "");
}

if (import.meta.main) {
  // For gmail-draft-guard.sh: the tool call on stdin, exit 0 when it may run. A failure is exit 1, which opens nothing.
  const command: unknown = JSON.parse(await Bun.stdin.text())?.tool_input?.command;
  process.exit(typeof command === "string" && isApprovedDraftCall(command, approvedSockets(LIST, OWNER)) ? 0 : 1);
}
