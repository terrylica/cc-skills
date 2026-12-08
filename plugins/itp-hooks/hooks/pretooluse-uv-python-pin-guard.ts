#!/usr/bin/env bun
/**
 * PreToolUse:Bash guard: uv owns the interpreter (UV_PYTHON, and --python in a pinned repository).
 *
 * Denies (1) `UV_PYTHON` set for a command (`export UV_PYTHON=…`, a `UV_PYTHON=… cmd` prefix, `env
 * UV_PYTHON=…`), and (2) `uv run|sync --python X` / `-p X` where the working directory (or a `cd` target
 * in the command, or `--directory`/`--project`) is inside a repository that pins its own Python:
 * `.python-version`, `uv.lock`, a `.venv`, or `requires-python` in pyproject.toml. Greenfield directories
 * may use `--python`; `unset UV_PYTHON` is fine. Detection: lib/uv-python-pin-detector.ts.
 *
 * A sibling of pretooluse-uv-enforcement-guard.ts, not an extension of it: that guard is a stateless regex
 * over the command that blocks non-uv package managers (pip, conda, pipx); this one reads the filesystem
 * for the repository's pin and parses `cd`/`--directory`. Different question, different failure mode.
 *
 * Escape: `# UV-PYTHON-OK: <reason of 10+ characters>` anywhere in the command; its use is logged.
 * Skill: python-toolchain. Spoke: docs/uv-python-pin-guard.md. Fails open on its own errors.
 */

import {
  type EscapeHatchMarkerDetectionConfiguration,
  hasFileWideEscapeHatchMarkerInContent,
} from "./lib/escape-hatch-marker-detection-iter107.ts";
import { findUvPythonViolations, type UvPythonFinding } from "./lib/uv-python-pin-detector.ts";
import { allow, createHookLogger, deny, parseStdinOrAllow, trackHookError } from "./pretooluse-helpers.ts";

const UV_PYTHON_ESCAPE_HATCH: Pick<
  EscapeHatchMarkerDetectionConfiguration,
  "markerNameTokenIncludingSuffix" | "requireMinimumReasonCharacterCountAfterColonOrZeroForOptional"
> = {
  markerNameTokenIncludingSuffix: "UV-PYTHON-OK",
  requireMinimumReasonCharacterCountAfterColonOrZeroForOptional: 10,
};

const logger = createHookLogger("uv-python-pin-guard");

export function explainUvPython(findings: readonly UvPythonFinding[]): string {
  const lines = ["[UV PYTHON GUARD] Blocked a command that fights uv's interpreter management."];
  for (const f of findings) {
    lines.push(
      f.kind === "uv-python-env"
        ? `  ${f.asWritten}\n  Why: UV_PYTHON is never exported; it overrides every repository's own pin (.python-version, requires-python) and rebuilds pinned venvs.`
        : `  ${f.asWritten}\n  Why: this repository pins its own Python (${f.pin}); the pin wins, so use plain \`uv run\` / \`uv sync\`.`,
    );
  }
  lines.push(
    "Fix: drop UV_PYTHON and --python. Machine default: `uv python pin --global <version>`. Per repository: edit " +
      "`.python-version` or `requires-python`. Greenfield directories (no pin) may still use `--python`.",
    "Skill: python-toolchain (uv owns the interpreter; a repository's own pin wins).\n" +
      "Spoke: plugins/itp-hooks/docs/uv-python-pin-guard.md\n" +
      "Override with `# UV-PYTHON-OK: <>=10-character reason>` in the command.",
  );
  return lines.join("\n\n");
}

export async function main(): Promise<void> {
  const input = await parseStdinOrAllow("UV-PYTHON-PIN-GUARD");
  if (!input) return;
  const { tool_name, tool_input = {} } = input;
  if (tool_name !== "Bash") return allow();
  const command = tool_input.command || "";
  if (!command.includes("UV_PYTHON") && !/\buv\b/.test(command)) return allow();
  const findings = findUvPythonViolations(command, typeof input.cwd === "string" ? input.cwd : undefined);
  if (findings.length === 0) return allow();
  if (hasFileWideEscapeHatchMarkerInContent(command, UV_PYTHON_ESCAPE_HATCH)) {
    logger.info("UV-PYTHON-OK escape used", { findings: findings.map((f) => f.asWritten) });
    return allow();
  }
  return deny(explainUvPython(findings));
}

if (import.meta.main) {
  main().catch((err) => {
    // Fail OPEN: a guard that blocks work when its own logic throws is worse than the bug it prevents.
    trackHookError("pretooluse-uv-python-pin-guard", err instanceof Error ? err.message : String(err));
    allow();
  });
}
