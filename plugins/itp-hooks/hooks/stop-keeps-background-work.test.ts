/**
 * The end of a turn never ends work the agent left running.
 *
 * Stop fires at the end of every turn. Until 2026-12-26 a Stop subhook killed processes of the session
 * whose command line contained `stdin` or `/dev/tty` (the pueue wrapper's own text does), killed the
 * pueue tasks the session had queued, and cleaned finished tasks of every session.
 *
 * This runs the REAL stop-orchestrator.ts under a stand-in process named `claude` that has no parent
 * named `claude`: the shape on macOS, where the old kill reached the session's background shells.
 *
 * Contained, so that a regressed hook cannot reach anything real: `pueue` on PATH talks to a private
 * daemon, `ps` on PATH shows only the stand-in's own process tree with the stand-in at its top, and
 * HOME is a temporary folder. The test refuses to run the hook unless both are first on PATH.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { shellSingleQuote } from "./lib/pueue-safe-wrap.ts";

const ORCHESTRATOR = join(import.meta.dir, "stop-orchestrator.ts");
const WRAP_GUARD = join(import.meta.dir, "pretooluse-pueue-wrap-guard.ts");
const REAL_PS = Bun.which("ps");
const REAL_PUEUE = Bun.which("pueue");
const REAL_PUEUED = Bun.which("pueued");
const HAS_PUEUE = REAL_PUEUE !== null && REAL_PUEUED !== null;

let root = "";
let bin = "";
let path = "";

function executable(file: string, text: string): void {
  writeFileSync(file, text);
  chmodSync(file, 0o755);
}

/** A process and its descendants as they are now, by the real ps. */
function treeOf(top: number): number[] {
  const children = new Map<number, number[]>();
  for (const line of Bun.spawnSync([REAL_PS!, "-eo", "pid=,ppid="]).stdout.toString().trim().split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    children.set(ppid!, [...(children.get(ppid!) ?? []), pid!]);
  }
  const out = [top];
  for (const pid of out) out.push(...(children.get(pid) ?? []));
  return out;
}

const isAlive = (pid: number): boolean => {
  const stat = Bun.spawnSync([REAL_PS!, "-p", String(pid), "-o", "stat="]).stdout.toString().trim();
  return stat !== "" && !stat.startsWith("Z");
};

function stop(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // it ended between the lookup and the signal
  }
}

async function until(what: string, condition: () => boolean): Promise<void> {
  for (let i = 0; i < 150; i += 1) {
    if (condition()) return;
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for: ${what}`);
}

const env = (sessionId: string | undefined): Record<string, string> => {
  // The dry-run switch of the removed hook: a host that sets it would hide a regression here.
  const { CLAUDE_SESSION_ID: _id, ITP_ORPHAN_CLEANUP_DRY_RUN: _dryRun, ...rest } = process.env;
  return {
    ...(rest as Record<string, string>),
    PATH: path,
    HOME: root,
    SHELL: Bun.which("bash")!,
    ...(sessionId === undefined ? {} : { CLAUDE_SESSION_ID: sessionId }),
  };
};

const pueue = (...args: string[]): string =>
  Bun.spawnSync([join(bin, "pueue"), ...args], { env: env(undefined) }).stdout.toString().trim();

/** `Running`, `Queued`, `Done:Success`, `Done:Killed`, or `gone`. */
function taskStatus(id: string): string {
  const status = JSON.parse(pueue("status", "--json")).tasks[id]?.status;
  if (status === undefined) return "gone";
  const [name, detail] = typeof status === "string" ? [status, undefined] : Object.entries(status)[0]!;
  const result = (detail as { result?: unknown } | undefined)?.result;
  return name === "Done" ? `Done:${typeof result === "string" ? result : JSON.stringify(result)}` : name;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "stop-keeps-work-"));
  bin = join(root, "bin");
  mkdirSync(bin);
  path = `${bin}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`;
  // Only the stand-in's tree, and nothing above it, whatever the real ancestry of this test is.
  executable(
    join(bin, "ps"),
    `#!/bin/sh
"${REAL_PS}" -eo pid=,ppid= > "$STANDIN_DIR/table.$$"
"${REAL_PS}" "$@" | awk -v table="$STANDIN_DIR/table.$$" -v top="$(cat "$STANDIN_DIR/claude.pid")" '
  BEGIN { while ((getline line < table) > 0) { split(line, f, " "); parent[f[1]] = f[2] } }
  function ours(p) { while (p > 1) { if (p == top) return 1; p = parent[p] } return 0 }
  $1 == top { sub(/^ *[0-9]+ +[0-9]+/, top " 1") }
  ours($1)'
`,
  );
  if (!HAS_PUEUE) {
    executable(join(bin, "pueue"), "#!/bin/sh\nexit 1\n");
    return;
  }
  const config = join(root, "config.yml");
  mkdirSync(join(root, "data"));
  mkdirSync(join(root, "run"));
  writeFileSync(
    config,
    `shared:\n  pueue_directory: ${join(root, "data")}\n  runtime_directory: ${join(root, "run")}\n  use_unix_socket: true\n`,
  );
  executable(join(bin, "pueue"), `#!/bin/sh\nHOME="${process.env.HOME}" exec "${REAL_PUEUE}" -c "${config}" "$@"\n`); // a host may wrap pueue in a script that needs HOME
  Bun.spawnSync([REAL_PUEUED!, "-c", config, "-d"], { stdout: "ignore", stderr: "ignore" });
  await until("the private pueue daemon", () => pueue("status", "--json") !== "");
}, 20_000);

afterAll(() => {
  if (HAS_PUEUE) {
    pueue("kill", "--all");
    pueue("shutdown");
  }
  rmSync(root, { recursive: true, force: true });
});

/** Start `commands` in the background under a stand-in claude, end one turn, and say who survived. */
async function endOneTurn(name: string, sessionId: string | undefined, commands: string[], ready: () => boolean) {
  const dir = join(root, name);
  mkdirSync(dir);
  const shells = commands.map((command, i) => `bash -c ${shellSingleQuote(command)} > "$STANDIN_DIR/${i}.out" 2>&1 & echo $! > "$STANDIN_DIR/${i}.pid"`);
  executable(
    join(dir, "claude"),
    `#!/bin/bash
echo $$ > "$STANDIN_DIR/claude.pid"
${shells.join("\n")}
until [ -e "$STANDIN_DIR/end-turn" ]; do sleep 0.1; done
bun ${shellSingleQuote(ORCHESTRATOR)} <<< '{"session_id":"stand-in","cwd":"${dir}"}' > "$STANDIN_DIR/stop.out" 2> "$STANDIN_DIR/stop.err"
echo $? > "$STANDIN_DIR/turn-ended"
sleep 120
`,
  );
  const resolved = Bun.spawnSync(["bash", "-c", "command -v ps pueue"], { env: env(sessionId) }).stdout.toString();
  if (resolved !== `${join(bin, "ps")}\n${join(bin, "pueue")}\n`) throw new Error(`refusing to run: ${resolved}`);

  const claude = Bun.spawn([join(dir, "claude")], {
    cwd: dir,
    env: { ...env(sessionId), STANDIN_DIR: dir },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    return await survivors(dir, commands.length, ready);
  } finally {
    // Looked up now, while the stand-in still holds them: a remembered pid could be someone else's.
    if (claude.exitCode === null) for (const pid of treeOf(claude.pid)) stop(pid);
  }
}

async function survivors(dir: string, count: number, ready: () => boolean): Promise<boolean[]> {
  const shells = Array.from({ length: count }, (_, i) => i);
  const pidFile = (i: number) => join(dir, `${i}.pid`);
  await until("the background shells", () => shells.every((i) => existsSync(pidFile(i)) && readFileSync(pidFile(i), "utf8") !== ""));
  await until("the work to be under way", ready);
  const pids = shells.map((i) => Number(readFileSync(pidFile(i), "utf8")));
  expect(pids.map(isAlive)).toEqual(shells.map(() => true));

  writeFileSync(join(dir, "end-turn"), "");
  await until("the Stop hook to finish", () => existsSync(join(dir, "turn-ended")));
  expect(readFileSync(join(dir, "turn-ended"), "utf8").trim()).toBe("0");
  await Bun.sleep(300); // a killed shell needs a moment to disappear
  return pids.map(isAlive);
}

for (const [label, sessionId] of [
  ["CLAUDE_SESSION_ID set", `stop-keeps-work-${process.pid}`],
  ["CLAUDE_SESSION_ID unset", undefined],
] as const) {
  const slug = sessionId === undefined ? "unset" : "set";

  describe(`the end of a turn, ${label}`, () => {
    test("a background command that mentions stdin and /dev/tty survives", async () => {
      const alive = await endOneTurn(`plain-${slug}`, sessionId, [": stdin /dev/tty; sleep 60; :"], () => true);
      expect(alive).toEqual([true]);
    }, 40_000);

    test.if(HAS_PUEUE)("wrapped background runs, their pueue tasks and finished tasks survive", async () => {
      const finished = pueue("add", "--print-task-id", "--", "true"); // another session's result
      await until("the finished task", () => taskStatus(finished) === "Done:Success");
      // What the agent's Bash tool really runs: pueue-wrap's own rewrite of a long command.
      const wrap = (command: string): string => {
        const r = Bun.spawnSync([process.execPath, WRAP_GUARD], {
          env: env(sessionId),
          stdin: Buffer.from(JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: root })),
        });
        return JSON.parse(r.stdout.toString()).hookSpecificOutput.updatedInput.command;
      };
      const ids = [String(Number(finished) + 1), String(Number(finished) + 2)];
      const alive = await endOneTurn(
        `wrapped-${slug}`,
        sessionId,
        [wrap("sleep 60 # PUEUE-WRAP"), wrap("sleep 61 # PUEUE-WRAP")],
        () => ids.map(taskStatus).sort().join() === "Queued,Running",
      );
      const after = { alive, tasks: ids.map(taskStatus).sort(), finished: taskStatus(finished) };
      // The queued one first: killing the running task would start it.
      for (const id of ids.filter((id) => taskStatus(id) === "Queued")) pueue("remove", id);
      for (const id of ids.filter((id) => taskStatus(id) === "Running")) pueue("kill", id);
      expect(after).toEqual({ alive: [true, true], tasks: ["Queued", "Running"], finished: "Done:Success" });
    }, 60_000);
  });
}
