import { RunStoppedError } from "./private-addresses.ts";

/** The sign-in of the account cannot be used, so nothing is asked. One sentence, without any value. */
export class SignInError extends RunStoppedError {
  constructor(
    message: string,
    readonly exitCode = 1,
    /** Google refused it, or it is of another address: only a new consent helps. */
    readonly needsConsent = false,
  ) {
    super(message);
    this.name = "SignInError";
  }
}
