import { afterEach, describe, expect, test } from "bun:test";
import { apiFetchMessages, apiUpdateHighest, highestId, newMessages, parseExactIds } from "./pushover_inbox.ts";

// Realistic Open Client ids: above 2^53 (9007199254740992), the size Pushover
// returned on 2026-12-06. A JS number rounds both to 1210485779482763520-ish
// values, which is how v35.7.0 ended up acking ids that do not exist.
const LOW = "1210485779482763517";
const HIGH = "1210485779482763529";
const BODY =
  `{"messages":[` +
  `{"id":${LOW},"umid":${LOW},"title":"a","message":"first","app":"noip","aid":123,"date":1765056540,"priority":0,"acked":0},` +
  `{"id":${HIGH},"umid":${HIGH},"title":"b","message":"second","app":"noip","aid":123,"date":1765056600,"priority":0,"acked":0}` +
  `],"user":{"quiet_hours":false},"status":1,"request":"6c2e1b8a-0000-4000-8000-000000000000"}`;

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

describe("Open Client message ids above 2^53 stay exact", () => {
  test("the fixture really is beyond a double's precision", () => {
    expect(BigInt(LOW) > 2n ** 53n).toBe(true);
    expect(String(Number(LOW))).not.toBe(LOW);
    expect(String(JSON.parse(BODY).messages[0].id)).not.toBe(LOW);
  });

  test("parseExactIds keeps id and umid as their source digits", () => {
    const j = parseExactIds(BODY);
    expect(j.messages.map((m: any) => m.id)).toEqual([LOW, HIGH]);
    expect(j.messages[0].umid).toBe(LOW);
    expect(j.messages[0].aid).toBe(123); // other numbers stay numbers
    expect(j.messages[0].date).toBe(1765056540);
  });

  test("highestId compares as BigInt", () => {
    expect(highestId([HIGH, LOW])).toBe(HIGH);
    expect(highestId(["999", "1000"])).toBe("1000");
  });

  test("a pull acks the exact highest id it fetched", async () => {
    const posted: { url: string; message: string }[] = [];
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes("/messages.json")) return new Response(BODY);
      posted.push({ url: String(url), message: String((init?.body as FormData).get("message")) });
      // Pushover answers an unknown route with this, as v35.7.0 saw live.
      if (!String(url).endsWith("/update_highest_message.json")) {
        return new Response(`{"errors":["resource not found"],"status":0}`, { status: 404 });
      }
      return new Response(`{"status":1,"request":"x"}`);
    }) as typeof fetch;
    const msgs = await apiFetchMessages("secret", "device");
    await apiUpdateHighest("secret", "device", highestId(msgs.map((m) => m.id)));
    // Documented endpoint: https://pushover.net/api/client (update_highest_message.json).
    expect(posted).toEqual([{ url: "https://api.pushover.net/1/devices/device/update_highest_message.json", message: HIGH }]);
  });
});

describe("repeated pulls do not append duplicates", () => {
  const msgs = parseExactIds(BODY).messages;

  test("rows written with exact string ids are skipped", () => {
    expect(newMessages(msgs, [{ id: LOW, date: 1765056540, message: "first" }]).map((m: any) => m.id)).toEqual([HIGH]);
  });

  test("legacy rows holding the rounded number match on rounded id + date + text", () => {
    const legacy = JSON.parse(`{"id":${LOW},"date":1765056540,"message":"first"}`);
    expect(typeof legacy.id).toBe("number");
    expect(newMessages(msgs, [legacy]).map((m: any) => m.id)).toEqual([HIGH]);
  });

  test("a legacy row with the same rounded id but a different message is not a match", () => {
    const legacy = JSON.parse(`{"id":${LOW},"date":1765056540,"message":"something else"}`);
    expect(newMessages(msgs, [legacy]).map((m: any) => m.id)).toEqual([LOW, HIGH]);
  });

  test("duplicates inside one batch are appended once", () => {
    expect(newMessages([...msgs, msgs[0]], []).length).toBe(2);
  });
});
