/** What the bot offers and which commands of the `gmail` program it can start. */
import { expect, test } from "bun:test";
import { BOT_COMMANDS } from "./lib/commands.ts";
import { READ_COMMANDS, READ_ONLY_MESSAGE, assertReadCommand } from "./lib/read-only.ts";

test("the menu only reads", () => {
  expect(BOT_COMMANDS.map((c) => String(c.command))).toEqual(["inbox", "search", "read", "drafts", "digest", "status", "help"]);
});
test("any other command of the gmail program is refused before it starts", () => {
  expect([...READ_COMMANDS]).toEqual(["list", "search", "read", "drafts"]);
  for (const command of READ_COMMANDS) assertReadCommand(command);
  for (const command of ["draft", "draft-update", "draft-delete", "export", "auth", "approve"]) expect(() => assertReadCommand(command)).toThrow(READ_ONLY_MESSAGE);
});
