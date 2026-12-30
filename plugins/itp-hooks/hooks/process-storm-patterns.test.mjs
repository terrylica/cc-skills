#!/usr/bin/env bun
/**
 * Unit tests for process storm pattern detection.
 * Run with: bun test process-storm-patterns.test.mjs
 *
 * GitHub Issue: https://github.com/anthropics/claude-code/issues/13439
 *
 * PROCESS-STORM-OK: this test file necessarily contains the very fixture
 * strings the guard matches (token captures, credential.helper recursion), so
 * it self-exempts from the process-storm PreToolUse guard.
 */

import { describe, test, expect } from "bun:test";
// Iter-111: dropped unused `ESCAPE_HATCH` import — the @deprecated raw-regex
// export was preserved across iter-109 / iter-110 for backward compatibility
// but had no actual test consumer (the suite exercises the helper indirectly
// through `detectPatterns`, which delegates to the iter-107 canonical helper).
import { detectPatterns, PATTERNS, DEFAULT_CONFIG } from "./process-storm-patterns.mjs";

const LOOP = "while :; do danger --now & done";

/**
 * Samples for the test of the shared reader (lib/what-really-runs.test.ts), kept here so that only one file holds text
 * the installed guard refuses. `danger` is a made-up program; the samples are only read.
 */
export const READER_SAMPLES = {
  /** From the review of 2026-12-30, with gh as it was given there. */
  reviewed: [`echo 'import os; os.system("gh release create v1.2.3")' >ship; python3 ship`],
  /** Code in another language that runs `danger --now`. */
  runs: {
    "python -c": `python3 -c 'import subprocess; subprocess.run(["danger", "--now"])'`,
    "python heredoc, a shell string": "python3 - <<'E'\nimport os\nos.system('cd /x && danger --now')\nE",
    "python file written, then run": "cat > /tmp/a.py <<'E'\nimport subprocess\nsubprocess.check_output('danger --now', shell=True)\nE\npython3 /tmp/a.py",
    "python, the module under another name": "python3 - <<'E'\nimport subprocess as sp\nsp.run(['danger', '--now'])\nE",
    "python, the function imported": "python3 - <<'E'\nfrom subprocess import run as go, PIPE\ngo(['danger', '--now'])\nE",
    "test file written, then run by a test runner": "cat > tests/a.test.ts <<'E'\nBun.spawnSync(['danger', '--now'])\nE\nbun test",
    "bun -e": `bun -e 'Bun.spawnSync(["danger", "--now"])'`,
    "node heredoc": "node - <<'E'\nrequire('child_process').execSync('danger --now')\nE",
    "javascript, the function imported under another name": "node - <<'E'\nimport { spawn as go } from 'node:child_process';\ngo('danger', ['--now']);\nE",
    "javascript, the function taken out under another name": "node - <<'E'\nconst { exec: go } = require('child_process');\ngo('danger --now');\nE",
    "javascript, the function wrapped": "node - <<'E'\nconst { exec } = require('child_process');\nconst go = promisify(exec);\nawait go('danger --now');\nE",
  },
  /** Code that may run it, but the program is not written out. */
  unreadable: {
    "a python call built from parts": `python3 -c 'import os; c = "danger --now"; os.system(c)'`,
    "code that runs code": `python3 -c 'exec(open("danger").read())'`,
    "a shell call in perl": `perl -e 'system("danger --now")'`,
  },
  endlessLoop: LOOP,
  /** The loop runs, or may run: it must stand in the shell text or in an unread text. */
  loops: {
    "behind a harmless echo": `echo hi; ${LOOP}`,
    "behind a search": `grep x f; ${LOOP}`,
    "behind a remote call": `ssh host ls; ${LOOP}`,
    "with a harmless echo as its first command": "while :; do echo x; danger --now & done",
    "in a variable given to eval": `C='${LOOP}'; eval "$C"`,
    "in a heredoc piped into a shell": `cat <<'E' | bash\n${LOOP}\nE`,
    "in a script made executable and started by its path": `cat > /tmp/a.sh <<'E'\n#!/bin/bash\n${LOOP}\nE\nchmod +x /tmp/a.sh && /tmp/a.sh`,
    "in a script written in two parts": "echo 'while :; do' > /tmp/a.sh; echo 'danger --now & done' >> /tmp/a.sh; sh /tmp/a.sh",
    "in a script written with printf": `printf '%s\\n' '${LOOP}' > /tmp/a.sh; bash /tmp/a.sh`,
    "piped into a shell": `echo '${LOOP}' | sh`,
  },
  /** The loop is only named. */
  loopsNamed: {
    "in quotes behind echo": `echo '${LOOP}'`,
    "in quotes and in a comment of a script that runs": `cat > /tmp/a.sh <<'E'\n# ${LOOP}\necho '${LOOP}'\nE\nbash /tmp/a.sh`,
    "in a README, then an unrelated script": `cat > README.md <<'E'\n${LOOP}\nE\nbash ./other.sh`,
    "in a commit message": `git commit -m '${LOOP}'`,
  },
};

describe("Fork Bomb Patterns", () => {
  test("detects classic fork bomb :(){ :|:& };:", () => {
    const content = ':(){ :|:& };:';
    const findings = detectPatterns(content, DEFAULT_CONFIG.categories);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings[0].category).toBe("fork_bomb");
    expect(findings[0].severity).toBe("critical");
  });

  test("detects while true with background spawn", () => {
    const content = 'while true; do ./script.sh & done';
    const findings = detectPatterns(content, DEFAULT_CONFIG.categories);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings[0].category).toBe("fork_bomb");
  });
});

// PROCESS-STORM-OK: the fixtures in this block intentionally contain the
// token-capture / credential-helper strings the guard matches.
describe("gh token capture is NOT a storm (issue #91)", () => {
  // Capturing a token into a variable is a one-shot read, not recursion. The
  // former gh_recursion capture patterns only produced false positives; the
  // real recursion vector is covered by credential_storm (asserted below).
  test("does NOT flag TOKEN=$(gh auth token) capture", () => {
    const findings = detectPatterns("TOKEN=$(gh auth token)", DEFAULT_CONFIG.categories);
    expect(findings.length).toBe(0);
  });

  test("does NOT flag the canonical multi-identity push", () => {
    const content = 'export GH_TOKEN="$(gh auth token)" && git push origin main';
    const findings = detectPatterns(content, DEFAULT_CONFIG.categories);
    expect(findings.length).toBe(0);
  });

  test("does NOT flag GITHUB_TOKEN=$(gh auth ...) capture", () => {
    const findings = detectPatterns("GITHUB_TOKEN=$(gh auth token 2>/dev/null)", DEFAULT_CONFIG.categories);
    expect(findings.length).toBe(0);
  });

  test("does NOT flag a heredoc/doc that merely mentions $(gh auth token)", () => {
    const content = "cat <<EOF\nRun: export GH_TOKEN=$(gh auth token)\nEOF";
    const findings = detectPatterns(content, DEFAULT_CONFIG.categories);
    expect(findings.length).toBe(0);
  });

  test("does NOT flag direct gh api (safe from Bash tool)", () => {
    const findings = detectPatterns("gh api user --jq .login", DEFAULT_CONFIG.categories);
    expect(findings.length).toBe(0);
  });

  test("STILL flags real credential-helper recursion (credential_storm)", () => {
    const content = "git config credential.helper '!gh auth token'";
    const findings = detectPatterns(content, DEFAULT_CONFIG.categories);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings[0].category).toBe("credential_storm");
    expect(findings[0].severity).toBe("critical");
  });
});

describe("mise Fork Patterns", () => {
  test("detects eval mise activate", () => {
    const content = 'eval "$(mise activate zsh)"';
    const findings = detectPatterns(content, DEFAULT_CONFIG.categories);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings[0].category).toBe("mise_fork");
    expect(findings[0].severity).toBe("high");
  });
});

describe("Python Storm Patterns", () => {
  test("detects subprocess with shell=True", () => {
    const content = 'subprocess.run(cmd, shell=True)';
    const findings = detectPatterns(content, DEFAULT_CONFIG.categories);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings[0].category).toBe("python_storm");
  });

  test("detects os.system()", () => {
    const content = 'os.system("ls -la")';
    const findings = detectPatterns(content, DEFAULT_CONFIG.categories);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings[0].category).toBe("python_storm");
  });
});

describe("Escape Hatch", () => {
  test("allows content with PROCESS-STORM-OK comment", () => {
    const content = 'gh auth token  # PROCESS-STORM-OK';
    const findings = detectPatterns(content, DEFAULT_CONFIG.categories);
    expect(findings.length).toBe(0);
  });

  test("allows content with escape hatch on separate line", () => {
    const content = `# PROCESS-STORM-OK - intentional use
gh auth token`;
    const findings = detectPatterns(content, DEFAULT_CONFIG.categories);
    expect(findings.length).toBe(0);
  });
});

describe("Safe Patterns (No False Positives)", () => {
  test("allows regular gh commands", () => {
    const content = 'gh pr list';
    const findings = detectPatterns(content, DEFAULT_CONFIG.categories);
    expect(findings.length).toBe(0);
  });

  test("allows subprocess without shell=True", () => {
    const content = 'subprocess.run(["ls", "-la"])';
    const findings = detectPatterns(content, DEFAULT_CONFIG.categories);
    expect(findings.length).toBe(0);
  });

  test("allows normal for loops", () => {
    const content = 'for i in range(10): print(i)';
    const findings = detectPatterns(content, DEFAULT_CONFIG.categories);
    expect(findings.length).toBe(0);
  });
});
