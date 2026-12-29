/**
 * What stands around a program of this plugin: the variables that it was started with, and those that it hands on.
 *
 * - `assertNothingPrints` stops a program that would print its requests, and with them the sign-in. Every way to a sign-in
 *   calls it first.
 * - `startProgram` is the only place that starts another program (vault-sign-in.test.ts looks for others). It hands on a
 *   named list of variables, never all of ours: one of them can hold the sign-in, and others change what a program does or
 *   prints, such as SHELLOPTS=xtrace for a shell.
 *
 * Imports no package, like private-addresses.ts, for the scripts that run with bare `bun`.
 */
import { SignInError } from "./sign-in-error.ts";

/** What makes a program show what it holds: Bun's documents name the first, the Google client brings the second. */
const PRINTS: Array<readonly [name: string, does: (value: string) => boolean]> = [
  ["BUN_CONFIG_VERBOSE_FETCH", (v) => v !== ""],
  ["GOOGLE_SDK_NODE_LOGGING", (v) => v !== ""],
  ["BUN_OPTIONS", (v) => /--heap-prof/.test(v)], // writes the memory to a file
];

/** Before a sign-in is read. Bun also takes variables from a `.env` file in the folder; they stand in process.env as well. */
export function assertNothingPrints(): void {
  const name = PRINTS.find(([n, does]) => does(process.env[n] ?? ""))?.[0];
  if (name) throw new SignInError(`Not signed in: the variable ${name} makes this program show the sign-in, in what it prints or in a file. Start it without that variable.`);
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
