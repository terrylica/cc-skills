// passwordless — Admin console › Security › Authentication › Passwordless.
//
// "Allow users to skip passwords at sign-in by using passkeys" is off as Google ships it and is console-only: the
// Cloud Identity Policy API exposes only its sibling settings/security.passkeys_restriction (measured 2026-11-10 on
// a tenant's full policies.list), and Google's supported-settings page lists no passwordless setting type. Users
// then see "Skip password when possible isn't allowed for this account".
//
//   • inspect: read-only; report the page's checkboxes, buttons and text, so a recipe step can be written from what
//     is really on screen (Lessons: never trust the accessibility tree alone, take screenshots).
//   • ensure --allow-skip on|off: set the checkbox for the top organizational unit, Save, reload, read back.
//   • --org-unit <name>: act on (or inspect) one child unit instead, picked by its name in the page's unit tree
//     (e.g. "Shared mailboxes"; a path such as "/Parent/Child" uses its last part). The page must then say
//     "Showing settings for users in <name>", or the run stops before touching anything. A child unit's change is
//     saved with the panel's Save or Override control, and read back on a fresh load of the same unit.
import type { FlagSpec, Flags } from "../../lib/args.ts";
import { UsageError } from "../../lib/args.ts";
import type { Driver } from "../../lib/page.ts";

// The numeric path segment is Google's id for the Passwordless settings page, not a tenant: it is printed in the public
// help article "Allow users to skip passwords at sign-in" and is the same for every Workspace tenant (a tenant's own
// customer id has the form C0…). ac/security/passwordless is a 404.
export const URL =
  "https://admin.google.com/ac/managedsettings/352555445522/passwordless";
/** The checkbox's aria-label on the live page (Google's help page words it differently; measured 2026-11-10). */
export const LABEL =
  "Allow users to skip their password and authenticate with a passkey";
/** The setting row's edit button, which turns the read-only summary (ON/OFF) into the form. */
export const EDIT = "Edit Skip passwords";

export const FLAGS: FlagSpec[] = [
  {
    name: "allow-skip",
    type: "string",
    choices: ["on", "off"],
    help: `ensure: the wanted state of "${LABEL}"`,
  },
  {
    name: "dry-run",
    type: "bool",
    help: "ensure: tick or clear the box and read it back, then leave without saving",
  },
  {
    name: "org-unit",
    type: "string",
    help: "inspect, ensure: a child organizational unit by its name in the unit tree (default: the top unit)",
  },
  {
    name: "verify",
    type: "bool",
    help: "ensure: read back only: exit 0 when the box is already in the wanted state",
  },
];

/** Pure: flags → wanted state for ensure. */
export function wantFromFlags(f: Flags): boolean {
  const v = f["allow-skip"];
  if (v !== "on" && v !== "off")
    throw new UsageError("--allow-skip on|off is required for ensure");
  return v === "on";
}

/** Pure: flags → the child unit's name to select, or null for the top unit. "/A/B" and "B" both name B. */
export function unitFromFlags(f: Flags): string | null {
  const v = f["org-unit"];
  if (v === undefined || v === null || v === false) return null;
  if (typeof v !== "string") throw new UsageError("--org-unit takes a unit name");
  const name = v.split("/").filter((p) => p.trim()).pop()?.trim() ?? "";
  if (!name) throw new UsageError("--org-unit needs a unit name, e.g. \"Shared mailboxes\"");
  return name;
}

/** Pure: does a unit-tree entry's text name this unit? The tree shows "Name." for a child unit (measured 2026-12-10); leading
 *  icon glyphs (private-use characters such as U+E5C5) and trailing punctuation are dropped. Mirrors SELECT_UNIT's page code. */
export function treeTextNames(text: string, name: string): boolean {
  return text.replace(/[\uE000-\uF8FF]/g, "").replace(/\s+/g, " ").replace(/[^\p{L}\p{N})]+$/u, "").trim() === name;
}

/** Click the unit's entry in the unit tree, then require the page to show that unit's settings. */
const SELECT_UNIT = `async (page, args, H) => {
  // The unit tree is drawn after the settings (measured 2026-12-10): wait up to 15 s for the entry.
  const items = page.getByRole('treeitem');
  let hits = [];
  let texts = [];
  for (let tries = 0; tries < 15 && hits.length === 0; tries++) {
    if (tries) await H.sleep(1000);
    // No regex escapes here: this code reaches the page as a string, and its backslashes did not survive (measured).
    texts = await items.evaluateAll((els) => els.map((e) => {
      // Icon glyphs (private-use characters, e.g. U+E5C5) lead each entry's text (measured 2026-12-10): drop them.
      let t = Array.from(e.textContent || '').filter((c) => c.charCodeAt(0) < 0xe000 || c.charCodeAt(0) > 0xf8ff).join('');
      t = t.split(String.fromCharCode(160)).join(' ').trim().split(' ').filter(Boolean).join(' ');
      while (t && '.,;: '.includes(t[t.length - 1])) t = t.slice(0, -1);
      return t;
    }));
    hits = texts.map((t, i) => (t === args.name ? i : -1)).filter((i) => i >= 0);
  }
  if (hits.length !== 1) {
    const seen = texts.filter((t) => t.length < 60);
    throw new Error('found ' + hits.length + ' unit-tree entries named "' + args.name + '" among ' + JSON.stringify(seen.slice(0, 40)));
  }
  await H.click(items.nth(hits[0]));
  await H.sleep(3000);
  const text = ((await page.getByRole('main').textContent()) || '').replace(/\\s+/g, ' ');
  const unit = (text.match(/Showing settings for users in (.+?)(?:Passwordless|$)/) || [])[1]?.trim() || null;
  if (unit !== args.name) throw new Error('the page shows unit "' + unit + '", not "' + args.name + '"');
  return { unit };
}`;

/** Read-only page survey: every checkbox (with its nearby text), button and the main text. */
const INSPECT = `async (page, args, H) => {
  const main = page.getByRole('main');
  const form = await H.readForm(main);
  const buttons = await main.getByRole('button').evaluateAll((els) => els.map((e) => (e.getAttribute('aria-label') || e.textContent || '').trim()).filter(Boolean).slice(0, 60));
  const text = ((await main.textContent()) || '').replace(/\\s+/g, ' ').slice(0, 3000);
  return { url: page.url(), form, buttons, text };
}`;

/** Summary view (no edit open): the label is followed by ON or OFF; the page shows the top unit by default. */
const READ_SUMMARY = `async (page, args, H) => {
  const text = ((await page.getByRole('main').textContent()) || '').replace(/\\s+/g, ' ');
  const at = text.indexOf(args.label);
  if (at < 0) throw new Error('the label "' + args.label + '" is not on the page');
  const m = text.slice(at + args.label.length, at + args.label.length + 12).match(/^\\s*(ON|OFF)/);
  if (!m) throw new Error('no ON/OFF after the label: ' + JSON.stringify(text.slice(at, at + 120)));
  const unit = (text.match(/Showing settings for users in (.+?)(?:Passwordless|$)/) || [])[1]?.trim() || null;
  return { checked: m[1] === 'ON', unit };
}`;

// The edit panel's SAVE and CANCEL sit outside role=main (measured 2026-11-10), so they are found page-wide.
/** Open the edit form and set the native checkbox (role checkbox, named by aria-label) to args.want. */
const SET_BOX = `async (page, args, H) => {
  const main = page.getByRole('main');
  await H.click(main.getByRole('button', { name: args.edit, exact: true }).first());
  await H.sleep(1500);
  const cb = main.getByRole('checkbox', { name: args.label, exact: true });
  if ((await cb.count()) !== 1) throw new Error('found ' + (await cb.count()) + ' checkboxes named "' + args.label + '"');
  if ((await cb.isChecked()) !== args.want) { await H.click(cb); await H.sleep(800); }
  return { checked: await cb.isChecked() };
}`;

const SAVE = `async (page, args, H) => {
  // The SAVE control in the edit panel's footer is not exposed as role=button (measured 2026-11-10): fall back to its
  // visible text, last match (the footer is drawn after the form).
  // A child unit's panel says Override instead of Save (Google's wording for a unit that stops inheriting).
  let save = page.getByRole('button', { name: /^(save|override)$/i });
  if (!(await save.count())) save = page.getByText(/^\\s*(save|override)\\s*$/i);
  let target = null;
  for (let i = (await save.count()) - 1; i >= 0; i--) if (await save.nth(i).isVisible()) { target = save.nth(i); break; }
  if (!target) throw new Error('no visible Save or Override control after editing');
  await H.click(target); await H.sleep(3500);
  return { saved: true };
}`;

const LEAVE = `async (page, args, H) => {
  let b = page.getByRole('button', { name: /^cancel$/i });
  if (!(await b.count())) b = page.getByText(/^\\s*cancel\\s*$/i);
  for (let i = (await b.count()) - 1; i >= 0; i--) if (await b.nth(i).isVisible()) { await H.click(b.nth(i)); await H.sleep(1000); break; }
  return 'left';
}`;

export async function run(
  verb: string,
  f: Flags,
  d: Driver,
  gate: () => Promise<void>,
): Promise<{ code: number; result: Record<string, unknown> }> {
  const unit = unitFromFlags(f);
  const base = { recipe: "passwordless", account: f.account, orgUnit: unit ?? "(top unit)" };
  const open = async () => {
    await d.navigate(URL);
    await gate();
    await Bun.sleep(2500);
    if (unit) await d.step("select org unit", SELECT_UNIT, { name: unit });
  };
  if (verb === "inspect") {
    await open();
    return {
      code: 0,
      result: {
        ...base,
        ok: true,
        action: "inspected",
        page: await d.step("inspect page", INSPECT),
      },
    };
  }
  if (verb !== "ensure")
    throw new UsageError(`passwordless verbs: inspect, ensure (got "${verb}")`);
  const want = wantFromFlags(f);
  await open();
  const before = await d.step<{ checked: boolean; unit: string | null }>(
    "read summary",
    READ_SUMMARY,
    { label: LABEL },
  );
  const at = { unit: before.unit };
  if (before.checked === want)
    return {
      code: 0,
      result: {
        ...base,
        ...at,
        ok: true,
        action: f.verify ? "verified" : "unchanged",
        want,
        observed: before.checked,
      },
    };
  if (f.verify)
    return {
      code: 1,
      result: {
        ...base,
        ...at,
        ok: false,
        action: "differs",
        want,
        observed: before.checked,
      },
    };
  const filled = await d.step<{ checked: boolean }>(
    "edit and set checkbox",
    SET_BOX,
    { label: LABEL, edit: EDIT, want },
  );
  if (filled.checked !== want)
    throw new Error(`the checkbox did not change (still ${filled.checked})`);
  if (f["dry-run"]) {
    await d.step("leave without saving", LEAVE, {});
    return {
      code: 0,
      result: {
        ...base,
        ...at,
        ok: true,
        action: "would-change",
        want,
        observed: before.checked,
      },
    };
  }
  await d.step("save", SAVE);
  // Read back from a fresh page load, never from the view that just saved.
  await Bun.sleep(3000);
  await open();
  const after = await d.step<{ checked: boolean; unit: string | null }>(
    "read summary after reload",
    READ_SUMMARY,
    { label: LABEL },
  );
  const ok = after.checked === want;
  return {
    code: ok ? 0 : 1,
    result: {
      ...base,
      ...at,
      ok,
      action: "changed",
      verified: ok,
      want,
      before: before.checked,
      after: after.checked,
    },
  };
}
