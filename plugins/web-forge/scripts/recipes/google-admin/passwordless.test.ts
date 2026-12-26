import { expect, test } from "bun:test";
import { UsageError } from "../../lib/args.ts";
import { EDIT, LABEL, treeTextNames, unitFromFlags, URL, wantFromFlags } from "./passwordless.ts";

test("--allow-skip maps to the wanted checkbox state", () => {
  expect(wantFromFlags({ "allow-skip": "on" })).toBe(true);
  expect(wantFromFlags({ "allow-skip": "off" })).toBe(false);
});

test("ensure without --allow-skip is a usage error", () => {
  expect(() => wantFromFlags({})).toThrow(UsageError);
});

test("the page constants are the measured ones (2026-11-10)", () => {
  expect(URL).toBe(
    "https://admin.google.com/ac/managedsettings/352555445522/passwordless",
  );
  expect(LABEL).toBe(
    "Allow users to skip their password and authenticate with a passkey",
  );
  expect(EDIT).toBe("Edit Skip passwords");
});

test("--org-unit names one child unit; absent means the top unit", () => {
  expect(unitFromFlags({})).toBeNull();
  expect(unitFromFlags({ "org-unit": "Shared inboxes" })).toBe("Shared inboxes");
  expect(unitFromFlags({ "org-unit": "/Parent/Shared inboxes" })).toBe("Shared inboxes");
  expect(unitFromFlags({ "org-unit": "  Team  " })).toBe("Team");
  expect(() => unitFromFlags({ "org-unit": "/" })).toThrow(UsageError);
  expect(() => unitFromFlags({ "org-unit": "  " })).toThrow(UsageError);
});

test("a unit-tree entry reads 'Name.' and matches only that exact name", () => {
  expect(treeTextNames("Shared inboxes.", "Shared inboxes")).toBe(true);
  expect(treeTextNames("  Shared  inboxes. ", "Shared inboxes")).toBe(true);
  expect(treeTextNames("Team.", "Team")).toBe(true);
  // Each entry starts with icon glyphs from a private-use range (measured 2026-12-10).
  expect(treeTextNames("\ue5c5\ue876Shared inboxes.", "Shared inboxes")).toBe(true);
  // The top unit's entry holds every child's text, so it never matches a child's name.
  expect(treeTextNames("Expanded example.com About Guests Shared inboxes. Team.", "Team")).toBe(false);
  expect(treeTextNames("Team leads.", "Team")).toBe(false);
});
