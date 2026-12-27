/**
 * Quote-aware static shell lexer — pure, dependency-free, never executes or expands anything.
 *
 * Splits a command string into simple commands (arrays of words) and collects heredoc bodies
 * separately. Consumers walk the result with shell-command-invocation-walker.ts; extracted there
 * from pkill-option-after-pattern-detector.ts on 2026-09-27.
 */

export interface Word {
  /** Shell-decoded value (quotes removed; `$…` and `$(…)` NOT expanded). */
  readonly value: string;
  /** Exact source text of the word. */
  readonly raw: string;
}

export interface HeredocBody {
  readonly commandWords: Word[];
  readonly body: string;
}

export interface LexResult {
  readonly commands: Word[][];
  readonly heredocs: HeredocBody[];
  /**
   * True when the input ended inside a construct the lexer had to close by guessing: an unclosed
   * `'…'`, `$'…'` or `"…"`, an unclosed `$(…)` / backtick / process substitution, or a heredoc with
   * no terminator line. The words are still returned (the lexer stays total), but a caller that
   * must fail closed should not trust them to be the whole story.
   */
  readonly incomplete: boolean;
  /**
   * Indexes into `commands` of the simple commands that run in the BACKGROUND: every command of an
   * and-or list or pipeline closed by a single `&` (`a && b | c &` backgrounds all three). Added
   * 2026-12-07 so a consumer can tell `timeout 5 cmd &` from `timeout 5 cmd`.
   */
  readonly backgrounded: ReadonlySet<number>;
  /**
   * How each command in `commands` (same index) is joined to what ran before it, and which
   * subshells enclose it. Added 2026-12-27 for shell-command-directory-tracker.ts, which has to
   * know that the `cd` in `(cd x); y` or `a || cd x` may not apply to what follows.
   */
  readonly placements: readonly CommandPlacement[];
}

/** The operator before a command or group; `;` also stands for a newline and for the very start. */
export type JoinOperator = ";" | "&&" | "||" | "|" | "&";

/** One enclosing `(…)` group or substitution (`$(…)`, backticks, `<(…)`). */
export interface ShellScope {
  readonly id: number;
  readonly kind: "group" | "substitution";
  /** The operator before the group itself. */
  readonly before: JoinOperator;
}

export interface CommandPlacement {
  readonly before: JoinOperator;
  /** Outermost first; empty for a command of the shell itself. */
  readonly scopes: readonly ShellScope[];
}

type FrameKind = "top" | "substitution" | "backtick";

interface Frame {
  readonly kind: FrameKind;
  words: Word[];
  value: string | null;
  start: number;
  inDoubleQuotes: boolean;
  dropNextWord: boolean;
  before: JoinOperator;
  /** True once a command or group stood since `before`, so a newline ends the list. */
  sawUnit: boolean;
  scopes: readonly ShellScope[];
  /** The `(…)` groups open in this frame, with what to restore when each closes. */
  readonly openGroups: { before: JoinOperator; scopes: readonly ShellScope[] }[];
}

interface PendingHeredoc {
  readonly commandWords: Word[];
  readonly delimiter: string;
  readonly stripLeadingTabs: boolean;
}

function newFrame(kind: FrameKind, scopes: readonly ShellScope[] = []): Frame {
  return {
    kind,
    words: [],
    value: null,
    start: 0,
    inDoubleQuotes: false,
    dropNextWord: false,
    before: ";",
    sawUnit: false,
    scopes,
    openGroups: [],
  };
}

/**
 * Split a command string into simple commands (arrays of words). Handles single, double and
 * ANSI-C quotes, backslash escapes, comments, `;` `&` `|` `&&` `||` newlines and parentheses as
 * separators, `$(…)` / backticks / process substitution as nested commands, redirections (dropped,
 * together with their target), and heredocs (bodies collected separately, never lexed here).
 */
export function lexShellCommands(src: string): LexResult {
  const commands: Word[][] = [];
  const placements: CommandPlacement[] = [];
  let nextScopeId = 0;
  const heredocs: HeredocBody[] = [];
  const pending: PendingHeredoc[] = [];
  const stack: Frame[] = [newFrame("top")];
  const n = src.length;
  let i = 0;
  let incomplete = false;
  const backgrounded = new Set<number>();
  /** Index in `commands` where the current `;`/`&`/newline-separated list began. */
  let listStart = 0;

  const top = (): Frame => stack[stack.length - 1];

  function append(text: string): void {
    const f = top();
    if (f.value === null) {
      f.value = "";
      f.start = i;
    }
    f.value += text;
  }

  function endWord(): void {
    const f = top();
    if (f.value === null) return;
    const word: Word = { value: f.value, raw: src.slice(f.start, i) };
    f.value = null;
    if (f.dropNextWord) {
      f.dropNextWord = false;
      return;
    }
    f.words.push(word);
  }

  function endCommand(): void {
    endWord();
    const f = top();
    f.dropNextWord = false;
    if (f.words.length > 0) {
      commands.push(f.words);
      placements.push({ before: f.before, scopes: f.scopes });
      f.sawUnit = true;
    }
    f.words = [];
  }

  /** Record the operator just passed. A newline right after `&&` or `|` does not end the list. */
  function join(operator: JoinOperator, isNewline = false): void {
    const f = top();
    if (isNewline && !f.sawUnit) return;
    f.before = operator;
    f.sawUnit = false;
  }

  function openGroup(): void {
    const f = top();
    f.openGroups.push({ before: f.before, scopes: f.scopes });
    f.scopes = [...f.scopes, { id: nextScopeId++, kind: "group", before: f.before }];
    f.before = ";";
    f.sawUnit = false;
  }

  function closeGroup(): void {
    const f = top();
    const outer = f.openGroups.pop();
    if (outer) {
      f.before = outer.before;
      f.scopes = outer.scopes;
      f.sawUnit = true;
    } else {
      join(";"); // the `)` of a `case` pattern
    }
  }

  function pushSubstitution(kind: "substitution" | "backtick"): void {
    const f = top();
    stack.push(newFrame(kind, [...f.scopes, { id: nextScopeId++, kind: "substitution", before: f.before }]));
  }

  function enterNested(kind: "substitution" | "backtick"): void {
    // The nested command contributes an opaque placeholder to the enclosing word.
    append(kind === "backtick" ? "`…`" : "$(…)");
    pushSubstitution(kind);
  }

  function exitNested(): void {
    endCommand();
    if (stack.length > 1) stack.pop();
  }

  function readHeredocDelimiter(): void {
    // Positioned just after `<<`.
    let stripLeadingTabs = false;
    if (src[i] === "-") {
      stripLeadingTabs = true;
      i++;
    }
    while (i < n && (src[i] === " " || src[i] === "\t")) i++;
    let delimiter = "";
    while (i < n && !/[\s;&|<>()]/.test(src[i])) {
      const c = src[i];
      if (c === "'" || c === '"') {
        const close = src.indexOf(c, i + 1);
        if (close === -1) incomplete = true;
        const end = close === -1 ? n : close;
        delimiter += src.slice(i + 1, end);
        i = end + 1;
      } else if (c === "\\" && i + 1 < n) {
        delimiter += src[i + 1];
        i += 2;
      } else {
        delimiter += c;
        i++;
      }
    }
    if (delimiter) {
      pending.push({ commandWords: top().words, delimiter, stripLeadingTabs });
    }
  }

  function consumeHeredocBodies(): void {
    // Positioned at the start of the line after the one that introduced the heredoc(s).
    while (pending.length > 0) {
      const h = pending.shift() as PendingHeredoc;
      const lines: string[] = [];
      let terminated = false;
      while (i < n) {
        const nl = src.indexOf("\n", i);
        const lineEnd = nl === -1 ? n : nl;
        const line = src.slice(i, lineEnd);
        i = nl === -1 ? n : nl + 1;
        const candidate = h.stripLeadingTabs ? line.replace(/^\t+/, "") : line;
        if (candidate === h.delimiter) {
          terminated = true;
          break;
        }
        lines.push(line);
      }
      heredocs.push({ commandWords: h.commandWords, body: lines.join("\n") });
      if (!terminated) {
        incomplete = true;
        break;
      }
    }
  }

  function handleRedirection(): void {
    // Positioned at `<` or `>`. A pure-digit word just before it is an fd number, not an argument.
    const f = top();
    if (f.value !== null && /^\d+$/.test(f.value)) {
      f.value = null;
    } else {
      endWord();
    }
    const c = src[i];
    i++;
    if (src[i] === c || (c === "<" && src[i] === ">") || src[i] === "|") i++;
    if (src[i] === "&") {
      // `>&2`, `2>&1`, `<&-`: duplicating an fd has no filename word.
      i++;
      while (i < n && /[0-9-]/.test(src[i])) i++;
      return;
    }
    top().dropNextWord = true;
  }

  while (i < n) {
    const f = top();
    const c = src[i];

    if (f.inDoubleQuotes) {
      if (c === "\\") {
        const next = src[i + 1];
        if (next !== undefined && '$`"\\\n'.includes(next)) {
          if (next !== "\n") append(next);
          i += 2;
        } else {
          append("\\");
          i++;
        }
        continue;
      }
      if (c === '"') {
        f.inDoubleQuotes = false;
        i++;
        continue;
      }
      if (c === "$" && src[i + 1] === "(") {
        enterNested("substitution");
        i += 2;
        continue;
      }
      if (c === "`") {
        enterNested("backtick");
        i++;
        continue;
      }
      append(c);
      i++;
      continue;
    }

    if (c === "'") {
      const close = src.indexOf("'", i + 1);
      if (close === -1) incomplete = true;
      const end = close === -1 ? n : close;
      append(src.slice(i + 1, end));
      i = end + 1;
      continue;
    }
    if (c === "$" && src[i + 1] === "'") {
      let j = i + 2;
      let text = "";
      while (j < n && src[j] !== "'") {
        if (src[j] === "\\" && j + 1 < n) {
          text += src[j + 1];
          j += 2;
        } else {
          text += src[j];
          j++;
        }
      }
      if (j >= n) incomplete = true;
      append(text);
      i = j + 1;
      continue;
    }
    if (c === '"') {
      append("");
      f.inDoubleQuotes = true;
      i++;
      continue;
    }
    if (c === "\\") {
      const next = src[i + 1];
      if (next === "\n") {
        i += 2;
        continue;
      }
      if (next !== undefined) append(next);
      i += 2;
      continue;
    }
    if (c === "#" && f.value === null) {
      const nl = src.indexOf("\n", i);
      i = nl === -1 ? n : nl;
      continue;
    }
    if (c === "$" && src[i + 1] === "(") {
      enterNested("substitution");
      i += 2;
      continue;
    }
    if (c === "`") {
      if (f.kind === "backtick") {
        exitNested();
      } else {
        enterNested("backtick");
      }
      i++;
      continue;
    }
    if ((c === "<" || c === ">") && src[i + 1] === "(") {
      // Process substitution <(…) / >(…): a nested command.
      endWord();
      pushSubstitution("substitution");
      i += 2;
      continue;
    }
    if (c === "<" && src[i + 1] === "<" && src[i + 2] !== "<") {
      endWord();
      i += 2;
      readHeredocDelimiter();
      continue;
    }
    if (c === "<" && src[i + 1] === "<" && src[i + 2] === "<") {
      // Here-string: its operand is stdin, not an argument.
      endWord();
      i += 3;
      top().dropNextWord = true;
      continue;
    }
    if (c === "<" || c === ">") {
      handleRedirection();
      continue;
    }
    if (c === "&" && src[i + 1] === ">") {
      endWord();
      i += 2;
      if (src[i] === ">") i++;
      top().dropNextWord = true;
      continue;
    }
    if (c === ")") {
      // A `)` closes the innermost open `(` first, so `$((1 + 2))` and `$( (a) )` stay one word.
      if (f.kind === "substitution" && f.openGroups.length === 0) {
        exitNested();
      } else {
        endCommand();
        closeGroup();
      }
      i++;
      continue;
    }
    if (c === "&" && src[i + 1] === "&") {
      endCommand();
      join("&&");
      i += 2;
      continue;
    }
    if (c === "&" && src[i - 1] !== "|") {
      endCommand();
      if (stack.length === 1) {
        for (let idx = listStart; idx < commands.length; idx++) backgrounded.add(idx);
        listStart = commands.length;
      }
      join("&");
      i++;
      continue;
    }
    if (c === "|" && src[i + 1] === "|") {
      endCommand();
      join("||");
      i += 2;
      continue;
    }
    if (c === "(" || c === ";" || c === "&" || c === "|") {
      endCommand();
      if (c === ";" && stack.length === 1) listStart = commands.length;
      if (c === "(") openGroup();
      else if (c === ";") join(";");
      else if (c === "|") join("|"); // `&` here is the second half of `|&`
      i++;
      continue;
    }
    if (c === "\n") {
      endCommand();
      if (stack.length === 1) listStart = commands.length;
      join(";", true);
      i++;
      if (pending.length > 0) consumeHeredocBodies();
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i++;
      continue;
    }
    append(c);
    i++;
  }

  // Still inside quotes, a substitution, or with a heredoc whose body never started: all guessed.
  if (stack.some((f) => f.inDoubleQuotes) || stack.length > 1 || pending.length > 0) incomplete = true;
  while (stack.length > 1) exitNested();
  endCommand();
  return { commands, heredocs, incomplete, backgrounded, placements };
}
