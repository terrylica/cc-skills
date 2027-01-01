/**
 * The bot only reads mail. It makes, changes and sends nothing: who sends a mail is decided by a person, in Gmail.
 *
 * READ_COMMANDS are the only commands of the `gmail` program that the bot starts (lib/gmail-client.ts refuses the others),
 * and scripts/read-only.test.ts fails when code that writes mail comes into the bot.
 */
export const READ_ONLY_MESSAGE = "This bot only reads mail. Drafts are made in Gmail.";

export const READ_COMMANDS = ["list", "search", "read", "drafts"] as const;
export type ReadCommand = (typeof READ_COMMANDS)[number];

/** For a caller that got past the type. */
export function assertReadCommand(command: string): void {
  if (!(READ_COMMANDS as readonly string[]).includes(command)) throw new Error(READ_ONLY_MESSAGE);
}
