/**
 * What stands around a program of this plugin: the variables that it was started with, and those that it hands on.
 *
 * - `assertSafeStart` stops a program that would print its requests, and with them the sign-in, or that would hand the
 *   sign-in to anybody who poses as Google. Every way to a sign-in calls it first.
 * - `startProgram` is the only place that starts another program (vault-sign-in.test.ts looks for others). It hands on a
 *   named list of variables, never all of ours: one of them can hold the sign-in, and others change what a program does or
 *   prints, such as SHELLOPTS=xtrace for a shell.
 *
 * Imports no package, like private-addresses.ts, for the scripts that run with bare `bun`.
 */
import { SignInError } from "./sign-in-error.ts";

const SHOWS = "makes this program show the sign-in, in what it prints or in a file";
/** Bun's documents name all but the second, which the Google client brings. */
const UNSAFE: Array<readonly [name: string, is: (value: string) => boolean, why: string]> = [
  ["BUN_CONFIG_VERBOSE_FETCH", (v) => v !== "", SHOWS],
  ["GOOGLE_SDK_NODE_LOGGING", (v) => v !== "", SHOWS],
  ["BUN_OPTIONS", (v) => /--heap-prof/.test(v), SHOWS], // writes the memory to a file
  // Only "0" does it (measured with Bun 1.5.0). The ID token's signature is not checked, because TLS proves that it is Google's.
  ["NODE_TLS_REJECT_UNAUTHORIZED", (v) => v === "0", "switches off the check that it is really Google that gets the sign-in"],
];

/** Before a sign-in is read. Bun also takes variables from a `.env` file in the folder; they stand in process.env as well. */
export function assertSafeStart(): void {
  const found = UNSAFE.find(([name, is]) => is(process.env[name] ?? ""));
  if (found) throw new SignInError(`Not signed in: the variable ${found[0]} ${found[2]}. Start it without that variable.`);
}

/** Variables that every program may have. A name that ends with * stands for all that begin so. */
const COMMON = ["HOME", "PATH", "USER", "LOGNAME", "LANG", "LC_*", "TMPDIR"];
/** For programs that ask the network, behind a proxy too. */
export const NETWORK = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR", "XDG_*"];
/** For a command of the person's own, or one that this plugin knows too little about. */
export const ALL_BUT_THE_SIGN_IN = "all but the sign-in";

function environment(needs: readonly string[] | typeof ALL_BUT_THE_SIGN_IN, set: Record<string, string>): Record<string, string | undefined> {
  const fits = (name: string) => (needs === ALL_BUT_THE_SIGN_IN ? !name.startsWith("GMAIL_OAUTH_") : [...COMMON, ...needs].some((n) => (n.endsWith("*") ? name.startsWith(n.slice(0, -1)) : name === n)));
  return { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => fits(name))), ...set };
}

type In = Bun.SpawnOptions.Writable;
type Out = Bun.SpawnOptions.Readable;
interface Start<I extends In, O extends Out, E extends Out> {
  /** The variables of ours that it needs beside the common ones. */
  needs: readonly string[] | typeof ALL_BUT_THE_SIGN_IN;
  /** Variables made for it. Never a value of a sign-in. */
  set?: Record<string, string>;
  /** Another folder than ours: a program that runs on Bun takes variables from a `.env` file in it. */
  cwd?: string;
  stdin: I;
  stdout: O;
  stderr: E;
}
export function startProgram<const I extends In, const O extends Out, const E extends Out>(command: string[], { needs, set = {}, ...how }: Start<I, O, E>): Bun.Subprocess<I, O, E> {
  return Bun.spawn(command, { ...how, env: environment(needs, set) });
}
