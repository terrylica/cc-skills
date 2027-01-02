/**
 * What a sign-in may do, by the permission names that Google gives with each token (`scope`).
 *
 * Only names that are known to give nothing but reading count as reading: a name that is not listed here is never taken
 * for harmless. Imports no package, like private-addresses.ts, for the scripts that run with bare `bun`.
 */
import { SignInError } from "./sign-in-error.ts";

export const READ_ONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
/** They name the address of the account and open no mail. Google writes `email` as the last one. */
const ADDRESS_ONLY = ["openid", "email", "https://www.googleapis.com/auth/userinfo.email"];

export const permissionNames = (scope: unknown): string[] => (typeof scope === "string" ? scope.split(/\s+/).filter(Boolean) : []);

/** Names beyond reading mail. */
const beyondReading = (names: string[]) => names.filter((n) => n !== READ_ONLY_SCOPE && !ADDRESS_ONLY.includes(n));
/** Whether it reads mail and does nothing else. Names that are missing prove nothing, so then it does not. */
export const readsOnly = (names: string[]): boolean => names.includes(READ_ONLY_SCOPE) && beyondReading(names).length === 0;

/** For `gmail auth --read-only`: stops unless Google says that this sign-in only reads mail. `then` says what became of it. */
export function assertReadsOnly(scope: unknown, then: string): void {
  const names = permissionNames(scope);
  if (readsOnly(names)) return;
  const more = beyondReading(names);
  throw new SignInError(`${more.length > 0 ? `This sign-in may do more than read mail: Google names ${more.join(", ")}.` : `Google does not say that this sign-in may read mail (${READ_ONLY_SCOPE}).`} ${then}`);
}

/** Before a draft is made, changed or deleted. Without names nothing is known, and Google decides as before. */
export function assertMayWrite(scope: unknown): void {
  if (readsOnly(permissionNames(scope))) throw new SignInError("This sign-in only reads mail, so it cannot make, change or delete a draft.");
}
