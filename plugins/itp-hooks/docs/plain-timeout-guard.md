# plain-timeout-guard

**Hook:** `hooks/pretooluse-plain-timeout-guard.ts` · **Detector:** `hooks/lib/plain-timeout-detector.ts` · **Event:** PreToolUse on `Bash` (runs inside the Bash orchestrator) · **Escape:** `PLAIN-TIMEOUT-OK: <reason of 10+ characters>` · **Fails:** open

Denies a Bash command that runs `timeout` or `gtimeout` without `--foreground`.

## Why

A plain `timeout` puts its child in a new process group. An interrupt (Ctrl-C, or the harness cancelling the command) reaches `timeout` but no longer the child, which keeps running. `timeout --foreground` leaves the child in the caller's group. GNU coreutils spells it only `--foreground`; the uutils rewrite also accepts `-f`. The guard accepts both, and any unambiguous long-option prefix (`--fore`).

## Fix

```bash
timeout --foreground 30 <command>
# or background the command and kill it by PID
<command> & pid=$!; …; kill "$pid"
```

## What it allows

- `--foreground` / `-f`, in any position before the duration (`timeout -k 2 --foreground 5 cmd`).
- A command whose list or pipeline ends in a single `&` (`timeout 5 cmd &`, `a && timeout 5 cmd | tee l &`). `&&` is not backgrounding.
- `timeout` inside `pueue add …` (pueue owns the process group) or `ssh host '…'`.
- Mere mentions: quoted arguments (`echo`, `printf`, `grep`, `git commit -m`, `gh … --body/--notes`), comments, heredoc bodies written to a file (`cat > f <<'EOF'`, `tee`) or fed to `python3 -`.

Parsing uses the shared quote-aware lexer and invocation walker (`lib/shell-command-quote-aware-static-lexer.ts`, `lib/shell-command-invocation-walker.ts`), never a substring match. The lexer reports which commands are backgrounded (`LexResult.backgrounded`).

## Escape

Add `# PLAIN-TIMEOUT-OK: <reason of 10+ characters>` anywhere in the command. A bare marker does not count. Each use is written to the hook log (`plain-timeout-guard`).

## Known gaps

- `find … -exec timeout 5 cmd {} \;` and other programs that exec `timeout` internally are not inspected.
- A script file run later is not read.

## Tests

`hooks/pretooluse-plain-timeout-guard.test.ts` spawns the real hook: deny cases, `--foreground` forms, backgrounded forms, and the mention list (strings, comments, `gh` bodies, `echo`/`printf`/`grep`, heredocs and `cat >`/`tee` file writes), the escape and the tool gate.
