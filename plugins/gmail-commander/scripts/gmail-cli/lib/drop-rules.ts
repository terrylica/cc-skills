/**
 * Drop rules: single messages from or to an address that the owner named in gmail-routes.json (`drop`, route.ts) are not
 * shown. The rest of their conversation is, so this is no privacy rule: what another message quotes stays readable. A
 * list always says how many messages were left out, so that it never looks like an empty mailbox.
 *
 * Judged in the answer that would be shown (`notShown` in private-addresses.ts), by From for `from`, and by To, Cc and
 * Bcc for `to`: Google's MCP server names those of every message, also where it hides all other headers. So mail that
 * reached the mailbox only through a delivery header, such as Delivered-To, is not recognised, on either route.
 */
import { mailboxes, withoutComments } from "./addresses.ts";
import { isListed, listOf, textIsPrivate, type Header, type PrivateAddresses } from "./private-addresses.ts";

export interface DropSetting {
  from: readonly string[];
  to: readonly string[];
}
const RECIPIENTS = ["To", "Cc", "Bcc"];
/** The headers a request asks for: with drop rules also those that they need to judge its answer, without any no other. */
export const withDropHeaders = (headers: string[], drops: DropRules | undefined): string[] => (drops ? [...new Set([...headers, "From", ...RECIPIENTS])] : headers);

export interface LeftOut {
  dropped: number;
  unchecked: number;
  why: string;
}

export class DropRules {
  readonly #from: PrivateAddresses;
  readonly #to: PrivateAddresses;
  /** What the lists of this run left out. */
  dropped = 0;
  unchecked = 0;
  constructor(rules: DropSetting) {
    this.#from = listOf(rules.from);
    this.#to = listOf(rules.to);
  }

  judge(message: { payload?: { headers?: unknown } | null | undefined } | null | undefined): "shown" | "dropped" | "unchecked" {
    const headers = message?.payload?.headers as Header[] | undefined;
    if (!Array.isArray(headers) || headers.length === 0) return "unchecked";
    const judged = [["From", this.#from] as const, ...RECIPIENTS.map((name) => [name, this.#to] as const)].flatMap(([name, list]) =>
      headers.filter((h) => h.name?.toLowerCase() === name.toLowerCase()).map((h) => ({ list, ...mailboxes(h.value ?? "") })),
    );
    if (judged.some(({ addresses, list }) => addresses.some((a) => isListed(a, list)))) return "dropped";
    // An entry that is not clearly one address, and names one of the list: nobody knows whether it is meant.
    return judged.some(({ unread, list }) => unread.some((entry) => textIsPrivate(entry, list) || textIsPrivate(withoutComments(entry), list))) ? "unchecked" : "shown";
  }

  /** What was left out so far, with the line that says so; undefined when nothing was. */
  leftOut(noun = "message"): LeftOut | undefined {
    const { dropped, unchecked } = this;
    if (dropped + unchecked === 0) return undefined;
    const count = (n: number) => `${n} ${noun}${n === 1 ? "" : "s"} left out`;
    const why = [
      ...(dropped > 0 ? [`${count(dropped)}: from or to an address on this account's drop list.`] : []),
      ...(unchecked > 0 ? [`${count(unchecked)}: could not be checked for this account's drop list, because its headers are missing or cannot be read.`] : []),
    ].join(" ");
    return { dropped, unchecked, why };
  }
}
