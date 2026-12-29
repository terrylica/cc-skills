/**
 * The one reader of the command line, for the CLI and the scripts. Every word is known, or it throws and names the word:
 * an ignored one can be a recipient, a label or a draft id, and the program would do something else than it was asked.
 *
 * Imports nothing, for the scripts that run with bare `bun`.
 */

/** Words that the program does not understand. Nothing was done. */
export class ArgumentError extends Error {}

export interface Flag {
  /** What the value is, for the sentence when it is missing. A flag without this is a switch and takes no value. */
  value?: string;
  /** May be given more than once. */
  many?: boolean;
  /** One letter. */
  short?: string;
}

export interface Arguments {
  /** What is no flag and no value of one, in order. */
  words: string[];
  /** The names of the flags that were given, each once. */
  given: string[];
  has(name: string): boolean;
  one(name: string): string | undefined;
  all(name: string): string[];
}

/** `--flag value` and `--flag=value` mean the same, `-n 5` and `-n5` too. After `--` everything is a word. */
export function readArguments(argv: readonly string[], flags: Readonly<Record<string, Flag>>): Arguments {
  const known = new Map(Object.entries(flags));
  const shorts = new Map([...known].flatMap(([name, { short }]) => (short ? [[short, name] as const] : [])));
  const words: string[] = [];
  const values = new Map<string, string[]>();
  const quoted = (word: string) => JSON.stringify(word);
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    if (word === "--") {
      words.push(...argv.slice(i + 1));
      break;
    }
    if (word === "-" || !word.startsWith("-")) {
      words.push(word);
      continue;
    }
    const long = word.startsWith("--");
    const equals = word.indexOf("=");
    const name = long ? word.slice(2, equals < 0 ? undefined : equals) : shorts.get(word[1]!);
    const flag = name === undefined ? undefined : known.get(name);
    if (name === undefined || !flag) throw new ArgumentError(`unknown flag ${quoted(word)}`);
    const attached = long ? (equals < 0 ? undefined : word.slice(equals + 1)) : word.slice(2) || undefined;
    if (!flag.value) {
      if (attached !== undefined) throw new ArgumentError(`--${name} takes no value, but ${quoted(word)} was given`);
      values.set(name, []);
      continue;
    }
    const value = attached ?? argv[++i];
    if (!value) throw new ArgumentError(`--${name} needs ${flag.value}`);
    // Another flag in the place of the value: the value was forgotten.
    if (attached === undefined && (value.startsWith("--") || (value[0] === "-" && shorts.has(value[1] ?? "")))) {
      throw new ArgumentError(`--${name} needs ${flag.value}, and ${quoted(value)} looks like a flag (write --${name}=... for a value that begins with a dash)`);
    }
    const before = values.get(name) ?? [];
    if (before.length > 0 && !flag.many) throw new ArgumentError(`--${name} was given twice, but it takes one value: ${flag.value}`);
    values.set(name, [...before, value]);
  }
  return { words, given: [...values.keys()], has: (name) => values.has(name), one: (name) => values.get(name)?.[0], all: (name) => values.get(name) ?? [] };
}

/** Throws when there are more words than the program has a use for. */
export function atMost(count: number, words: readonly string[]): void {
  if (words.length > count) throw new ArgumentError(`${JSON.stringify(words[count])} belongs to nothing here; a value with a space in it needs quotes around it`);
}
