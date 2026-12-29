/**
 * The version of the rules that decide what may be shown on Google's MCP route: a hash over the files below. A stored
 * verdict (verdict-store.ts) counts only for exactly this version. google-mcp-saving.test.ts fails when one of
 * the files changed and this line did not, and prints the new value.
 */
export const RULES_VERSION = "63c586b9a2a0b5a3";
export const RULE_FILES = ["private-addresses.ts", "addresses.ts", "closed-labels.ts", "html-entities.ts", "google-mcp.ts", "mime.ts", "verdict-store.ts"];
