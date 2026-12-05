import { describe, expect, test } from "bun:test";
import {
  assertConsentableClient,
  browserConsentAllowed,
  browserOpenCommand,
  clientFromOpItem,
  nonInteractiveConsentMessage,
  validClientPair,
  clientFromEnv,
  clientFromJsonText,
  noOnePasswordHint,
  remoteConsentHint,
} from "./credential-source.ts";

describe("clientFromEnv", () => {
  test("both variables give a client; neither gives none; one alone is an error", () => {
    expect(clientFromEnv({ GMAIL_OAUTH_CLIENT_ID: "id", GMAIL_OAUTH_CLIENT_SECRET: "s" })).toEqual({
      kind: "client",
      client: { client_id: "id", client_secret: "s" },
      source: "env",
    });
    expect(clientFromEnv({})).toEqual({ kind: "none" });
    expect(clientFromEnv({ GMAIL_OAUTH_CLIENT_ID: "id" }).kind).toBe("error");
    expect(clientFromEnv({ GMAIL_OAUTH_CLIENT_SECRET: "s" }).kind).toBe("error");
  });
});

describe("clientFromJsonText", () => {
  test("reads Google's installed and web downloads and a bare pair", () => {
    for (const text of [
      JSON.stringify({ installed: { client_id: "a", client_secret: "b" } }),
      JSON.stringify({ web: { client_id: "a", client_secret: "b" } }),
      JSON.stringify({ client_id: "a", client_secret: "b" }),
    ]) {
      expect(clientFromJsonText(text, "f.json")).toMatchObject({ kind: "client", client: { client_id: "a", client_secret: "b" } });
    }
  });
  test("names the file when it is not JSON or lacks the pair", () => {
    expect(clientFromJsonText("{", "f.json")).toMatchObject({ kind: "error" });
    expect(clientFromJsonText(JSON.stringify({ installed: { client_id: "a" } }), "f.json")).toMatchObject({ kind: "error" });
  });
});

describe("browserOpenCommand", () => {
  const which = (c: string) => (c === "xdg-open" ? "/usr/bin/xdg-open" : null);
  test("macOS keeps open", () => {
    expect(browserOpenCommand("u", "darwin", {}, which)).toEqual(["open", "u"]);
  });
  test("Linux uses xdg-open only inside a graphical session", () => {
    expect(browserOpenCommand("u", "linux", { DISPLAY: ":0" }, which)).toEqual(["/usr/bin/xdg-open", "u"]);
    expect(browserOpenCommand("u", "linux", { WAYLAND_DISPLAY: "wayland-0" }, which)).toEqual(["/usr/bin/xdg-open", "u"]);
    expect(browserOpenCommand("u", "linux", {}, which)).toBeUndefined();
    expect(browserOpenCommand("u", "linux", { DISPLAY: ":0" }, () => null)).toBeUndefined();
  });
  test("Windows gets no opener, so the URL is printed whole", () => {
    expect(browserOpenCommand("u", "win32", {}, which)).toBeUndefined();
  });
});

describe("hints", () => {
  test("the no-1Password hint names every source, and the macOS one names Homebrew", () => {
    const linux = noOnePasswordHint("linux");
    for (const v of ["GMAIL_OAUTH_CLIENT_ID", "GMAIL_OAUTH_CLIENT_SECRET", "GMAIL_OAUTH_CLIENT_FILE", "OP_SERVICE_ACCOUNT_TOKEN"]) {
      expect(linux).toContain(v);
    }
    expect(linux).not.toContain("brew");
    expect(noOnePasswordHint("darwin")).toContain("brew install 1password-cli");
  });
  test("the remote consent hint forwards the callback port", () => {
    expect(remoteConsentHint(50123)).toContain("ssh -L 50123:localhost:50123");
  });
});

describe("validClientPair (a cached client)", () => {
  test("only non-empty string client_id and client_secret make a client", () => {
    expect(validClientPair({ client_id: " a ", client_secret: "b" })).toEqual({ client_id: "a", client_secret: "b" });
    for (const bad of [{}, null, "x", { client_id: "a" }, { client_id: "a", client_secret: "" }, { client_id: "  ", client_secret: "b" }, { client_id: 1, client_secret: "b" }]) {
      expect(validClientPair(bad)).toBeNull();
    }
  });
});

describe("clientFromOpItem", () => {
  test("a complete item gives the client and every field", () => {
    const r = clientFromOpItem({ fields: [{ label: "client_id", value: "a" }, { label: "client_secret", value: "b" }, { id: "token_uri", value: "t" }] }, "U1");
    expect(r).toEqual({ kind: "client", client: { client_id: "a", client_secret: "b" }, fields: { client_id: "a", client_secret: "b", token_uri: "t" } });
  });
  test("missing or empty fields are an error naming the item and the labels, never a value", () => {
    const none = clientFromOpItem({ fields: [] }, "U1");
    expect(none.kind).toBe("error");
    if (none.kind === "error") {
      expect(none.reason).toContain("1Password item U1");
      expect(none.reason).toContain("missing or empty fields: client_id, client_secret");
    }
    const half = clientFromOpItem({ fields: [{ label: "client_id", value: "VISIBLE-ID" }, { label: "client_secret", value: "" }] }, "U1");
    expect(half.kind).toBe("error");
    if (half.kind === "error") {
      expect(half.reason).toContain("missing or empty field: client_secret");
      expect(half.reason).not.toContain("VISIBLE-ID");
    }
    expect(clientFromOpItem(null, "U1").kind).toBe("error");
  });
});

describe("browser consent gate", () => {
  test("a terminal, or GMAIL_ALLOW_BROWSER_CONSENT=1, allows consent; nothing else does", () => {
    expect(browserConsentAllowed(true, {})).toBe(true);
    expect(browserConsentAllowed(false, {})).toBe(false);
    expect(browserConsentAllowed(undefined, {})).toBe(false);
    expect(browserConsentAllowed(false, { GMAIL_ALLOW_BROWSER_CONSENT: "1" })).toBe(true);
    expect(browserConsentAllowed(false, { GMAIL_ALLOW_BROWSER_CONSENT: "true" })).toBe(false);
  });
  test("the refusal names the account and the floating-terminal auth command", () => {
    const m = nonInteractiveConsentMessage("base1");
    expect(m).toContain("Gmail account base1");
    expect(m).toContain("floating-terminal/scripts/orca-float\" run");
    expect(m).toContain("GMAIL_OP_UUID=base1");
    expect(m).toContain("cli.ts\" auth");
  });
  test("a client with an empty client_id or client_secret never reaches a consent URL", () => {
    expect(() => assertConsentableClient({ client_id: "a", client_secret: "b" }, "base1")).not.toThrow();
    expect(() => assertConsentableClient({ client_id: undefined, client_secret: "b" } as never, "base1")).toThrow(/empty client_id/);
    expect(() => assertConsentableClient({ client_id: "a", client_secret: " " }, "base1")).toThrow(/empty client_secret/);
  });
});
