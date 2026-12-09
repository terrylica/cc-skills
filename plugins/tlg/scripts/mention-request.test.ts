/**
 * What GramJS really puts on the wire for an HTML `tg://user` link: a recorded request, no network.
 *
 * A real TelegramClient is built but never connected; `invoke` records the request and stops, and `getInputEntity` is
 * the only resolver. Left to itself (`parseMode: "html"`), GramJS:
 *   1. turns `<a href="tg://user?id=ID">Name</a>` into an InputMessageEntityMentionName over exactly the name, but with
 *      an InputPeerUser in its userId, where Telegram's schema has InputUser;
 *   2. drops the mention silently when the user does not resolve, so the name arrives as plain text.
 * tg-cli's `outgoing` therefore parses the HTML itself and sends entities whose userId is a real InputUser, and refuses
 * (nothing sent) a mention it cannot resolve. Made-up ids only.
 */
import { describe, expect, test } from "bun:test";
import { exactLinks } from "./safe-links.ts";
import { outgoing } from "./tg-cli.ts";
import { Api, LogLevel, StringSession, TelegramClient } from "./vendor/telegram.js";

const USER = 1000001;
const CHAT = 2000002;

class Recorded extends Error {}

function fakeClient(resolves: boolean): any {
  const client: any = new TelegramClient(new StringSession(""), 1, "0", { connectionRetries: 0 });
  client.setLogLevel(LogLevel.NONE);
  client.getInputEntity = async (peer: unknown) => {
    if (peer === CHAT) {
      return new Api.InputPeerChannel({ channelId: CHAT as any, accessHash: 1 as any });
    }
    if (peer === USER && resolves) {
      return new Api.InputPeerUser({ userId: USER as any, accessHash: 2 as any });
    }
    throw new Error(`Could not find the input entity for ${String(peer)}`);
  };
  return client;
}

/** The messages.SendMessage GramJS builds for these sendMessage options, recorded instead of sent. */
async function recordSend(client: any, options: Record<string, unknown>): Promise<Api.messages.SendMessage> {
  let sent: Api.messages.SendMessage | undefined;
  client.invoke = async (request: unknown) => {
    if (request instanceof Api.messages.SendMessage) {
      sent = request;
    }
    throw new Recorded();
  };
  await expect(client.sendMessage(CHAT, options)).rejects.toThrow(Recorded);
  if (!sent) {
    throw new Error("no messages.SendMessage was recorded");
  }
  return sent;
}

async function record(html: string, resolves: boolean): Promise<Api.messages.SendMessage> {
  return recordSend(fakeClient(resolves), { message: exactLinks(html, { html: true }), parseMode: "html" });
}

function mentionOf(req: Api.messages.SendMessage): Api.InputMessageEntityMentionName | undefined {
  return (req.entities ?? []).find((e) => e instanceof Api.InputMessageEntityMentionName) as
    | Api.InputMessageEntityMentionName
    | undefined;
}

describe("an HTML tg://user link on the wire, left to GramJS (recorded request)", () => {
  test("a resolvable user becomes a mention over the name, with an InputPeerUser where InputUser belongs", async () => {
    const req = await record('<a href="tg://user?id=1000001">Alex</a> can you check https://example.com/x?', true);
    expect(req.message).toBe("Alex can you check https://example.com/x?");
    const mention = mentionOf(req);
    expect([mention?.offset, mention?.length]).toEqual([0, 4]);
    expect(mention?.userId).toBeInstanceOf(Api.InputPeerUser);
    expect(Number((mention?.userId as any)?.userId)).toBe(USER);
  });
  test("an unresolvable user is dropped silently: the name arrives as plain text", async () => {
    const req = await record('<a href="tg://user?id=1000001">Alex</a> can you check?', false);
    expect(req.message).toBe("Alex can you check?");
    expect((req.entities ?? []).some((e) => e instanceof Api.InputMessageEntityMentionName)).toBe(false);
    expect((req.entities ?? []).some((e) => e instanceof Api.MessageEntityTextUrl)).toBe(false);
  });
});

describe("the same link through tg-cli's outgoing (recorded request)", () => {
  const html = '<a href="tg://user?id=1000001">Alex</a> can you check https://example.com/x? <i>via Example · cc:00000000</i>';
  test("the mention goes out with a real InputUser, over exactly the name; other entities are kept", async () => {
    const client = fakeClient(true);
    const out = await outgoing(client, html, "html");
    expect(out.parseMode).toBeUndefined();
    const req = await recordSend(client, { ...out });
    expect(req.message).toBe("Alex can you check https://example.com/x? via Example · cc:00000000");
    const mention = mentionOf(req);
    expect([mention?.offset, mention?.length]).toEqual([0, 4]);
    expect(mention?.userId).toBeInstanceOf(Api.InputUser);
    expect(Number((mention?.userId as any)?.userId)).toBe(USER);
    expect((req.entities ?? []).some((e) => e instanceof Api.MessageEntityTextUrl && e.url === "https://example.com/x")).toBe(true);
    expect((req.entities ?? []).some((e) => e instanceof Api.MessageEntityItalic)).toBe(true);
  });
  test("an unresolvable user is refused before anything is sent", async () => {
    await expect(outgoing(fakeClient(false), html, "html")).rejects.toThrow("cannot mention user 1000001");
  });
  test("a text with no id mention, or not HTML, is left to GramJS as before", async () => {
    const client = fakeClient(true);
    expect(await outgoing(client, "<b>hi</b>", "html")).toEqual({ message: "<b>hi</b>", parseMode: "html" });
    await outgoing(client, html, "html");
    expect((await outgoing(client, "hi @someone", undefined)).message).toBe("hi @someone");
    expect(client.parseMode.name).toBe("MarkdownParser"); // the client's own mode is unchanged after an HTML parse
  });
});
