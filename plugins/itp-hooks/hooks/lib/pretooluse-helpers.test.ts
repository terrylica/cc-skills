#!/usr/bin/env bun
/**
 * Unit tests for allowWithInput() in pretooluse-helpers.
 *
 * Run with: bun test plugins/itp-hooks/hooks/lib/pretooluse-helpers.test.ts
 *
 * Tests the Zod schema validation layer that prevents updatedInput
 * from corrupting tool schemas (e.g., injecting `env` into AskUserQuestion).
 *
 * GitHub Issue: https://github.com/anthropics/claude-code/issues/13439
 */

import { describe, it, expect, spyOn } from "bun:test";
import { allowWithInput, hasToolSchema } from "../pretooluse-helpers.ts";

/**
 * Capture stdout output from allowWithInput() calls.
 * The hook protocol writes JSON to stdout via console.log().
 */
function captureOutput(fn: () => void): string[] {
  const lines: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(String(args[0]));
  });
  // Also suppress stderr from trackHookError
  const errSpy = spyOn(console, "error").mockImplementation(() => {});
  try {
    fn();
  } finally {
    spy.mockRestore();
    errSpy.mockRestore();
  }
  return lines;
}

function parseHookOutput(line: string): Record<string, unknown> {
  return JSON.parse(line) as Record<string, unknown>;
}

const bash = (tool_input: Record<string, unknown>) => ({ tool_name: "Bash", tool_input });

describe("allowWithInput", () => {
  it("emits updatedInput for valid Bash command", () => {
    const lines = captureOutput(() => {
      allowWithInput("test-hook", bash({ command: "ls" }), { command: "ls -la" });
    });

    expect(lines).toHaveLength(1);
    const output = parseHookOutput(lines[0]);
    const hook = output.hookSpecificOutput as Record<string, unknown>;
    expect(hook.permissionDecision).toBe("allow");
    expect(hook.updatedInput).toEqual({ command: "ls -la" });
  });

  // REGRESSION GUARD. For AskUserQuestion, `updatedInput` is where the dialog's answers travel, so a
  // hook that sends it is taken as having answered: the dialog never renders and the tool returns
  // "The user did not answer the questions." (86 of 86 such calls, 2026-09-12 to 2026-09-24). A
  // VALID schema must not be enough to mutate it.
  it("refuses to mutate AskUserQuestion even when the input is schema-valid", () => {
    const lines = captureOutput(() => {
      allowWithInput("test-hook", { tool_name: "AskUserQuestion", tool_input: {} }, { questions: [] });
    });

    expect(lines).toHaveLength(1);
    const output = parseHookOutput(lines[0]);
    const hook = output.hookSpecificOutput as Record<string, unknown>;
    expect(hook.permissionDecision).toBe("allow");
    expect(hook.updatedInput).toBeUndefined();
  });

  it("falls back to plain allow for Bash with extra fields (.strict rejects env)", () => {
    const lines = captureOutput(() => {
      allowWithInput("test-hook", bash({ command: "ls" }), { command: "ls", env: {} });
    });

    expect(lines).toHaveLength(1);
    const output = parseHookOutput(lines[0]);
    const hook = output.hookSpecificOutput as Record<string, unknown>;
    expect(hook.permissionDecision).toBe("allow");
    // No updatedInput — Zod .strict() rejected the `env` field
    expect(hook.updatedInput).toBeUndefined();
  });

  it("falls back to plain allow for unknown tools", () => {
    const lines = captureOutput(() => {
      allowWithInput("test-hook", { tool_name: "FutureTool", tool_input: {} }, { data: "test" });
    });

    expect(lines).toHaveLength(1);
    const output = parseHookOutput(lines[0]);
    const hook = output.hookSpecificOutput as Record<string, unknown>;
    expect(hook.permissionDecision).toBe("allow");
    expect(hook.updatedInput).toBeUndefined();
  });

  // Claude Code replaces the whole tool input with updatedInput, so a field missing here is a field
  // the user asked for and did not get (background runs never started, 2026-12-26).
  it("keeps every other field of the call, known to the schema or not", () => {
    const original = {
      command: "echo hello",
      description: "Print greeting",
      timeout: 5000,
      run_in_background: true,
      dangerouslyDisableSandbox: true, // a real Bash field this schema does not list
      some_future_field: { nested: [1] },
    };
    const lines = captureOutput(() => {
      allowWithInput("test-hook", bash(original), { command: "echo bye" });
    });

    expect(lines).toHaveLength(1);
    const hook = parseHookOutput(lines[0]).hookSpecificOutput as Record<string, unknown>;
    expect(hook.updatedInput).toEqual({ ...original, command: "echo bye" });
  });

  it("refuses a change of the wrong type or undefined, which would silently remove a field", () => {
    for (const change of [{ command: 42 }, { command: undefined }, { command: "ls", timeout: undefined }]) {
      const lines = captureOutput(() => allowWithInput("test-hook", bash({ command: "ls", timeout: 1 }), change));
      expect(lines).toHaveLength(1);
      const hook = parseHookOutput(lines[0]).hookSpecificOutput as Record<string, unknown>;
      expect(hook.permissionDecision).toBe("allow");
      expect(hook.updatedInput).toBeUndefined();
    }
  });
});

describe("hasToolSchema", () => {
  it("returns true for Bash", () => {
    expect(hasToolSchema("Bash")).toBe(true);
  });

  it("returns true for all 8 registered tools", () => {
    for (const name of ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "NotebookEdit", "LSP"]) {
      expect(hasToolSchema(name)).toBe(true);
    }
  });

  it("returns false for AskUserQuestion, whose input must never be rewritten by a hook", () => {
    expect(hasToolSchema("AskUserQuestion")).toBe(false);
  });

  it("returns false for unknown tools", () => {
    expect(hasToolSchema("FutureTool")).toBe(false);
  });
});
