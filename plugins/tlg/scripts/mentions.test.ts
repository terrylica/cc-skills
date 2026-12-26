import { describe, expect, test } from "bun:test";
import {
  attnRefusal,
  bareNameAddresses,
  describeBareNames,
  isMentioned,
  type Member,
  markdownIdLink,
  MentionError,
  mentionMarkup,
  mentionUserIds,
  parseAttn,
  parseAttnList,
  storedMentionIds,
  withAttn,
} from "./mentions.ts";
import { Api } from "./vendor/telegram.js";

// Made-up people: no real names, usernames or ids.
const alex: Member = { id: "1000001", firstName: "Alex" };
const sam: Member = { id: "1000002", firstName: "Sam Rivera", username: "sam_example" };
const members = [alex, sam];

describe("parseAttn", () => {
  test("@username, id and id=Name", () => {
    expect(parseAttn("@sam_example")).toEqual({ username: "sam_example" });
    expect(parseAttn("1000001")).toEqual({ id: "1000001" });
    expect(parseAttn(" 1000001=Alex ")).toEqual({ id: "1000001", name: "Alex" });
  });
  test("a bare name or a short handle is refused", () => {
    expect(() => parseAttn("Alex")).toThrow(MentionError);
    expect(() => parseAttn("@ab")).toThrow(MentionError);
    expect(() => parseAttn("")).toThrow(MentionError);
  });
  test("a comma-separated list", () => {
    expect(parseAttnList("@sam_example, 1000001=Alex")).toEqual([{ username: "sam_example" }, { id: "1000001", name: "Alex" }]);
  });
});

describe("mentionMarkup and withAttn", () => {
  test("a username is @username in either mode", () => {
    expect(mentionMarkup({ username: "sam_example", id: "1" }, "html")).toBe("@sam_example");
    expect(mentionMarkup({ username: "sam_example" }, "markdown")).toBe("@sam_example");
  });
  test("an id is a tg://user link around the name, in HTML", () => {
    expect(mentionMarkup({ id: "1000001", name: "Alex <A&B>" }, "html")).toBe('<a href="tg://user?id=1000001">Alex &lt;A&amp;B&gt;</a>');
  });
  test("an id mention outside HTML, or without a name, is refused", () => {
    expect(() => mentionMarkup({ id: "1000001", name: "Alex" }, "markdown")).toThrow("needs --html");
    expect(() => mentionMarkup({ id: "1000001" }, "html")).toThrow(MentionError);
  });
  test("a markdown id link is found (the default mode would send it as literal text)", () => {
    expect(markdownIdLink("hi [Alex](tg://user?id=1000001), see this")).toBe("[Alex](tg://user?id=1000001)");
    expect(markdownIdLink('<a href="tg://user?id=1000001">Alex</a>')).toBeUndefined();
  });
  test("mentions go in front of the text", () => {
    expect(withAttn("  can you check the roster?", ["@sam_example", '<a href="tg://user?id=1000001">Alex</a>'])).toBe(
      '@sam_example <a href="tg://user?id=1000001">Alex</a> can you check the roster?',
    );
    expect(withAttn("unchanged", [])).toBe("unchanged");
  });
});

describe("isMentioned and mentionUserIds", () => {
  test("username, case-insensitive, whole handle only", () => {
    expect(isMentioned("hi @SAM_example", sam)).toBe(true);
    expect(isMentioned("hi @sam_example2", sam)).toBe(false);
  });
  test("tg://user links in either mode", () => {
    expect(isMentioned('<a href="tg://user?id=1000001">Alex</a>, hi', alex)).toBe(true);
    expect(isMentioned("[Alex](tg://user?id=1000001), hi", alex)).toBe(true);
    expect(mentionUserIds("[A](tg://user?id=5) [B](tg://user?id=6) [A](tg://user?id=5)")).toEqual(["5", "6"]);
  });
});

describe("bareNameAddresses", () => {
  test("a message that starts with a member's first name and a comma is caught", () => {
    const found = bareNameAddresses("Alex, can you check the roster today?", members, "markdown");
    expect(found.map((f) => f.name)).toEqual(["Alex"]);
    expect(found[0]?.why).toContain("notifies nobody");
  });
  test("after a greeting, on a later line, after a sentence, and with a colon or !", () => {
    for (const t of ["Hi Alex, quick one", "Done.\nThanks Alex!", "All set. Alex: please confirm", "attn: alex, see above", "Good morning Sam, ready?"]) {
      expect(bareNameAddresses(t, members, "markdown").length).toBe(1);
    }
  });
  test("a native mention anywhere clears the member", () => {
    expect(bareNameAddresses("[Alex](tg://user?id=1000001), can you check?", members, "markdown")).toEqual([]);
    expect(bareNameAddresses('<a href="tg://user?id=1000001">Alex</a>, can you check?', members, "html")).toEqual([]);
    expect(bareNameAddresses("Sam, ready? cc @sam_example", members, "markdown")).toEqual([]);
  });
  test("@FirstName that is not the username is caught", () => {
    const found = bareNameAddresses("@Sam please look", members, "markdown");
    expect(found[0]?.why).toContain("not their username");
  });
  test("a name inside a sentence, or a non-member, is not an address", () => {
    expect(bareNameAddresses("I asked Alex about it yesterday.", members, "markdown")).toEqual([]);
    expect(bareNameAddresses("Jordan, can you check?", members, "markdown")).toEqual([]);
    expect(bareNameAddresses("Alexander, hello", members, "markdown")).toEqual([]);
  });
  test("HTML tags around a bare name do not hide it", () => {
    expect(bareNameAddresses("<b>Alex</b>, can you check?", members, "html").length).toBe(1);
  });
  test("the refusal names the fix", () => {
    const text = describeBareNames(bareNameAddresses("Alex, hi\nSam: hi", members, "markdown"), members);
    expect(text).toContain("--attn 1000001=Alex");
    expect(text).toContain("@sam_example");
  });
});

describe("storedMentionIds", () => {
  test("read-back ids", () => {
    const e = new Api.MessageEntityMentionName({ offset: 0, length: 4, userId: 1000001 as any });
    expect(storedMentionIds({ entities: [e, new Api.MessageEntityBold({ offset: 0, length: 1 })] })).toEqual(["1000001"]);
    expect(storedMentionIds({ entities: null })).toEqual([]);
  });
});

describe("attnRefusal", () => {
  test("send and draft take --attn", () => {
    expect(attnRefusal("send")).toBeUndefined();
    expect(attnRefusal("draft")).toBeUndefined();
  });
  test("edit and send-file refuse it and name the inline anchor", () => {
    expect(attnRefusal("edit")).toContain("an edit keeps its wording");
    expect(attnRefusal("edit")).toContain('<a href="tg://user?id=ID">Name</a>');
    expect(attnRefusal("send-file")).toContain("send-file takes no --attn");
  });
  test("why: --attn puts the mention in front, an inline anchor keeps the wording", () => {
    const wording = "Welcome Alex and Sam";
    const prefixed = withAttn(wording, ['<a href="tg://user?id=1000001">Alex</a>']);
    expect(prefixed.replace(/<[^>]*>/g, "")).toBe("Alex Welcome Alex and Sam");
    const inline = 'Welcome <a href="tg://user?id=1000001">Alex</a> and Sam';
    expect(inline.replace(/<[^>]*>/g, "")).toBe(wording);
  });
});
