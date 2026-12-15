import { describe, expect, test } from "bun:test";
import {
  deleteReport,
  forwardReport,
  MessageIdError,
  parseMessageIds,
  parseOptionalId,
  splitForwardArgs,
} from "./message-ids.ts";

describe("parseMessageIds", () => {
  test("takes every id: separate arguments, commas, or both", () => {
    expect(parseMessageIds(["101", "102"])).toEqual([101, 102]);
    expect(parseMessageIds(["101,102,103"])).toEqual([101, 102, 103]);
    expect(parseMessageIds(["101, 102", "103"])).toEqual([101, 102, 103]);
    expect(parseMessageIds(["7"])).toEqual([7]);
  });

  test("refuses a non-numeric id anywhere in the list, naming it", () => {
    for (const args of [["101", "abc"], ["abc", "101"], ["101,x2"], ["1.5"], ["-3"], ["0"], ["1e3"]]) {
      expect(() => parseMessageIds(args)).toThrow(MessageIdError);
    }
    expect(() => parseMessageIds(["101", "abc"])).toThrow(/"abc" is not a message id/);
  });

  test("refuses an empty piece, a repeated id and an empty list", () => {
    expect(() => parseMessageIds(["101,,102"])).toThrow(/empty id/);
    expect(() => parseMessageIds(["101,"])).toThrow(/empty id/);
    expect(() => parseMessageIds(["101", "101"])).toThrow(/given twice/);
    expect(() => parseMessageIds([])).toThrow(/missing required argument: message_ids/);
  });

  test("refuses an id beyond the safe integer range", () => {
    expect(() => parseMessageIds(["99999999999999999999"])).toThrow(MessageIdError);
  });
});

describe("splitForwardArgs", () => {
  test("the ids are everything between the source and the last argument", () => {
    expect(splitForwardArgs(["src", "1", "2", "3", "dst"])).toEqual({ from: "src", ids: [1, 2, 3], to: "dst" });
    expect(splitForwardArgs(["-100123", "1,2", "-100456"])).toEqual({ from: "-100123", ids: [1, 2], to: "-100456" });
  });

  test("names the missing argument", () => {
    expect(() => splitForwardArgs(["src"])).toThrow(/message_ids/);
    expect(() => splitForwardArgs(["src", "1"])).toThrow(/to_chat/);
  });
});

describe("parseOptionalId", () => {
  test("none is 0, one is that id", () => {
    expect(parseOptionalId([], "pin")).toBe(0);
    expect(parseOptionalId(["42"], "pin")).toBe(42);
  });

  test("more than one id is refused rather than ignored", () => {
    expect(() => parseOptionalId(["42", "43"], "pin")).toThrow(/pin takes one message id, got 2/);
    expect(() => parseOptionalId(["42,43"], "pin")).toThrow(MessageIdError);
    expect(() => parseOptionalId(["abc"], "pin")).toThrow(MessageIdError);
  });
});

describe("deleteReport", () => {
  test("all asked ids gone: ok", () => {
    const r = deleteReport([1, 2], new Set([1, 2]), new Set(), "[p] chat");
    expect(r.ok).toBe(true);
    expect(r.text).toBe("[p] chat: deleted 2 of 2 message(s) asked");
  });

  test("the reported case: one of two still there is a failure that names it", () => {
    const r = deleteReport([1, 2], new Set([1, 2]), new Set([2]), "[p] chat");
    expect(r.ok).toBe(false);
    expect(r.text).toContain("deleted 1 of 2 message(s) asked");
    expect(r.text).toContain("still there after the delete: 2");
  });

  test("an id that was never there is not counted as deleted", () => {
    const r = deleteReport([1, 9], new Set([1]), new Set(), "[p] chat");
    expect(r.ok).toBe(false);
    expect(r.text).toContain("deleted 1 of 2");
    expect(r.text).toContain("not found before the delete: 9");
  });
});

describe("forwardReport", () => {
  test("counts forwarded against asked", () => {
    expect(forwardReport([1, 2], 2, "[p] a → b").ok).toBe(true);
    const short = forwardReport([1, 2, 3], 2, "[p] a → b");
    expect(short.ok).toBe(false);
    expect(short.text).toContain("forwarded 2 of 3 message(s) asked");
    expect(short.text).toContain("read the destination before forwarding again");
  });
});

// The CLI itself: a bad id must stop the command before it connects (HOME has no profiles, so a connect would fail
// with exit 1, not 2). Nothing reaches Telegram.
const run = (...args: string[]) =>
  Bun.spawnSync(["bun", `${import.meta.dir}/tg-cli.ts`, ...args], { env: { ...process.env, HOME: "/nonexistent" } });

describe("tg-cli refuses bad ids before connecting", () => {
  for (const args of [
    ["delete", "somechat", "101", "abc"],
    ["delete", "somechat", "101,,102"],
    ["delete", "somechat", "101", "101"],
    ["delete", "somechat"],
    ["forward", "a", "1", "x", "b"],
    ["forward", "a", "1"],
    ["relink", "somechat", "5", "nope"],
    ["pin", "somechat", "5", "6"],
  ]) {
    test(args.join(" "), () => {
      const r = run(...args);
      expect(r.exitCode).toBe(2);
      expect(r.stderr.toString()).toMatch(/message id|missing required argument|given twice|empty id/);
    });
  }
});
