/**
 * What in a source text writes mail: a command of the `gmail` program that makes, changes, deletes or sends, the library
 * functions behind them, the draft builder, or Gmail's own requests for it. Comments and types do not count. It only looks
 * at text. For the test of this plugin and for that of a deployment that runs the bot.
 */
const WRITES: Array<[string, RegExp]> = [
  ["a draft command of the gmail program", /["'`\s]draft(?:-update|-delete)?(?:["'`]|\s+--)/],
  ["a send command of the gmail program", /(?:\[|\brunGmailCli\()\s*["'`]send["'`]|\bgmail["'`]?\s+send\b/],
  ["a function that writes drafts", /\b(?:create|update|delete|replace|send)Drafts?\b/],
  ["the draft library or the draft builder", /gmail-drafts?(?:\.[tj]s)?["'`]/],
  ["a call of Gmail's client that writes", /\b(?:drafts|messages|threads)\s*\.\s*(?:create|update|delete|send|insert|import|modify|trash)\b/],
  ["Gmail's address for sending or uploading", /\b(?:messages|drafts)\/send\b|upload\/gmail/],
  ["a request to Gmail that is no GET", /(?:gmail\.googleapis\.com|users\/me)[^;]*method\s*:\s*["'`](?!GET)/],
];

export function writesMail(source: string): string[] {
  const code = new Bun.Transpiler({ loader: "ts" }).transformSync(source);
  return WRITES.filter(([, found]) => found.test(code)).map(([what]) => what);
}
