import { describe, expect, test } from "bun:test";
import {
  badLinks,
  bareGithubLinks,
  bareLinks,
  bareLinksInMessage,
  emailSpan,
  exactLinks,
  hostOf,
  isGithubHost,
  linkedTextVerdict,
  linkSpans,
} from "./safe-links.ts";

const plain = (text: string): string => exactLinks(text, { html: false });
const html = (text: string): string => exactLinks(text, { html: true });

describe("exactLinks — the measured cases (2026-11-22)", () => {
  test("bare host/path followed by a full-width comma and Chinese ends at the comma", () => {
    expect(plain("打开 github.com/login/device，用你自己的账号")).toBe(
      '打开 <a href="https://github.com/login/device">github.com/login/device</a>，用你自己的账号',
    );
  });

  test("https:// form ends at the comma too and keeps its scheme", () => {
    expect(plain("打开 https://github.com/login/device，用你自己的账号")).toBe(
      '打开 <a href="https://github.com/login/device">https://github.com/login/device</a>，用你自己的账号',
    );
  });

  test("a space before the comma gives the same exact link", () => {
    expect(plain("打开 github.com/login/device ，用你自己的账号")).toBe(
      '打开 <a href="https://github.com/login/device">github.com/login/device</a> ，用你自己的账号',
    );
  });

  test("an explicit <a> is left exactly as written", () => {
    const text = '打开 <a href="https://github.com/login/device">github.com/login/device</a>，用你自己的账号';
    expect(html(text)).toBe(text);
  });

  test("text inside <code> and <pre> is never linked", () => {
    const text = "<code>github.com/login/device，用</code> <pre>https://example.com/x，好</pre>";
    expect(html(text)).toBe(text);
  });
});

describe("exactLinks — Chinese and English", () => {
  test("link at the end of a line and of the text", () => {
    expect(plain("登录：t.me/example_bot\n下一行 docs.example.org/a/b")).toBe(
      '登录：<a href="https://t.me/example_bot">t.me/example_bot</a>\n下一行 <a href="https://docs.example.org/a/b">docs.example.org/a/b</a>',
    );
  });

  test("ideograph glued on both sides", () => {
    expect(plain("进入github.com/x了")).toBe('进入<a href="https://github.com/x">github.com/x</a>了');
  });

  test("ASCII sentence punctuation after a link is not part of it", () => {
    expect(plain("See github.com/a/b. Then t.me/x, and example.com!")).toBe(
      'See <a href="https://github.com/a/b">github.com/a/b</a>. Then <a href="https://t.me/x">t.me/x</a>, and <a href="https://example.com">example.com</a>!',
    );
  });

  test("inside ASCII parentheses; balanced parentheses in a URL stay", () => {
    expect(plain("(see https://en.wikipedia.org/wiki/Foo_(bar)) and (github.com/x)")).toBe(
      '(see <a href="https://en.wikipedia.org/wiki/Foo_(bar)">https://en.wikipedia.org/wiki/Foo_(bar)</a>) and (<a href="https://github.com/x">github.com/x</a>)',
    );
  });

  test("inside full-width parentheses and corner brackets", () => {
    expect(plain("（github.com/x）「t.me/y」【example.com/z】")).toBe(
      '（<a href="https://github.com/x">github.com/x</a>）「<a href="https://t.me/y">t.me/y</a>」【<a href="https://example.com/z">example.com/z</a>】',
    );
  });

  test("full-width punctuation of every kind ends a link", () => {
    for (const p of ["。", "，", "、", "：", "；", "！", "？", "“", "”", "‘", "’", "《", "》", "　", "～"]) {
      expect(linkSpans(`github.com/x${p}后`)[0]?.visible).toBe("github.com/x");
    }
  });

  test("query strings and fragments are kept; plain-text & is escaped once", () => {
    expect(plain("填 https://example.com/a?b=1&c=2#d，然后")).toBe(
      '填 <a href="https://example.com/a?b=1&amp;c=2#d">https://example.com/a?b=1&amp;c=2#d</a>，然后',
    );
  });

  test("HTML input: &amp; stays inside the URL, &gt; ends it", () => {
    expect(html("看 docs.example.org/a?b=1&amp;c=2，好 &lt;https://x.com/y&gt;")).toBe(
      '看 <a href="https://docs.example.org/a?b=1&amp;c=2">docs.example.org/a?b=1&amp;c=2</a>，好 &lt;<a href="https://x.com/y">https://x.com/y</a>&gt;',
    );
  });

  test("several links in one message, mixed with formatting", () => {
    expect(html("<b>步骤</b>：github.com/login/device，然后 t.me/x。<i>example.com/y</i>")).toBe(
      '<b>步骤</b>：<a href="https://github.com/login/device">github.com/login/device</a>，然后 <a href="https://t.me/x">t.me/x</a>。<i><a href="https://example.com/y">example.com/y</a></i>',
    );
  });

  test("emoji right after a link ends it", () => {
    expect(plain("github.com/x🎉 好")).toBe('<a href="https://github.com/x">github.com/x</a>🎉 好');
  });

  test("http scheme and a single-label host with a port", () => {
    expect(plain("健康检查 http://localhost:8787/health。")).toBe(
      '健康检查 <a href="http://localhost:8787/health">http://localhost:8787/health</a>。',
    );
  });

  test("plain text with no link is only escaped", () => {
    expect(plain("a < b & c > d，好")).toBe("a &lt; b &amp; c &gt; d，好");
  });
});

describe("exactLinks — an opening bracket right after a URL (2026-12-04)", () => {
  const url = "https://tailscale.com/download/windows";
  const link = `<a href="${url}">${url}</a>`;

  test("full-width （ after the URL stays outside the link", () => {
    const text = `在 ${url}（不用登入）。開始時，我們會把一行指令傳到你的私人聊天，請轉給 IT`;
    expect(plain(text)).toBe(`在 ${link}（不用登入）。開始時，我們會把一行指令傳到你的私人聊天，請轉給 IT`);
  });

  test("ASCII ( after a space stays outside the link", () => {
    const text = `Tailscale：${url} (不用登入)。`;
    expect(plain(text)).toBe(`Tailscale：${link} (不用登入)。`);
  });

  test("ASCII ( glued to the URL is cut off the link, in plain text and HTML", () => {
    const text = `Tailscale：${url}(不用登入)。`;
    expect(plain(text)).toBe(`Tailscale：${link}(不用登入)。`);
    expect(html(text)).toBe(`Tailscale：${link}(不用登入)。`);
    expect(plain(`see ${url}(`)).toBe(`see ${link}(`);
  });

  test("an unclosed bracket inside the path ends the link there too", () => {
    expect(linkSpans("https://a.com/x(bc，好")[0]?.visible).toBe("https://a.com/x");
    expect(linkSpans("github.com/a[b 后")[0]?.visible).toBe("github.com/a");
  });

  test("balanced brackets in a URL are kept", () => {
    for (const u of ["https://en.wikipedia.org/wiki/Foo_(bar)", "https://en.wikipedia.org/wiki/A_(b)_(c)", "https://x.com/a?b[]=1&c=(2)"]) {
      expect(linkSpans(`看 ${u}，好`)[0]?.visible).toBe(u);
    }
    expect(linkSpans("https://en.wikipedia.org/wiki/Foo_(bar)(不")[0]?.visible).toBe("https://en.wikipedia.org/wiki/Foo_(bar)");
  });
});

describe("exactLinks — what is not a link", () => {
  test("file names, paths, versions and abbreviations", () => {
    const text = "tg-cli.ts README.md src/commands/cli.ts v1.2.3 e.g. i.e. Node.js 3.14";
    expect(linkSpans(text)).toEqual([]);
  });

  test("e-mail addresses", () => {
    expect(linkSpans("first.last@example.com 或 user@github.com")).toEqual([]);
  });

  test("a host glued to a preceding word or path", () => {
    expect(linkSpans("foo/github.com/x a_github.com/y x@t.me/z")).toEqual([]);
  });
});

describe("linkSpans offsets are UTF-16, as Telegram counts", () => {
  test("after an astral emoji", () => {
    const text = "🎉 github.com/x，好";
    const [span] = linkSpans(text);
    expect(span?.offset).toBe(3);
    expect(text.slice(span?.offset, (span?.offset ?? 0) + (span?.length ?? 0))).toBe("github.com/x");
  });
});

describe("badLinks — reading back what the server stored", () => {
  const text = "打开 github.com/login/device，用你自己的账号";

  test("a Url entity that swallowed the comma and Chinese is reported", () => {
    const bad = badLinks({
      message: text,
      entities: [{ className: "MessageEntityUrl", offset: 3, length: text.length - 3 }],
    });
    expect(bad).toHaveLength(1);
    expect(bad[0]?.text).toBe("github.com/login/device，用你自己的账号");
  });

  test("an exact Url entity is fine", () => {
    expect(badLinks({ message: text, entities: [{ className: "MessageEntityUrl", offset: 3, length: 23 }] })).toEqual([]);
  });

  test("an exact TextUrl is fine; a swallowing TextUrl is reported", () => {
    const url = "https://github.com/login/device";
    expect(badLinks({ message: text, entities: [{ className: "MessageEntityTextUrl", offset: 3, length: 23, url }] })).toEqual([]);
    expect(
      badLinks({ message: text, entities: [{ className: "MessageEntityTextUrl", offset: 3, length: 25, url }] }),
    ).toHaveLength(1);
  });

  test("a TextUrl showing one host and opening another is reported", () => {
    const bad = badLinks({
      message: "go to github.com/x now",
      entities: [{ className: "MessageEntityTextUrl", offset: 6, length: 12, url: "https://evil.example/x" }],
    });
    expect(bad[0]?.reason).toContain("github.com");
  });

  test("a label with no URL in it, mentions and other entities are fine", () => {
    expect(
      badLinks({
        message: "点这里 Alice 粗体",
        entities: [
          { className: "MessageEntityTextUrl", offset: 0, length: 3, url: "https://example.com/a" },
          { className: "MessageEntityTextUrl", offset: 4, length: 5, url: "tg://user?id=1" },
          { className: "MessageEntityBold", offset: 10, length: 2 },
        ],
      }),
    ).toEqual([]);
  });

  test("a message without entities has no bad links", () => {
    expect(badLinks({ message: text })).toEqual([]);
    expect(badLinks({ message: text, entities: null })).toEqual([]);
  });
});

describe("badLinks — a link that swallowed a bracket and the Chinese after it (2026-12-04)", () => {
  const url = "https://tailscale.com/download/windows";

  // The server's greedy Url entity runs from the URL to the next whitespace (or the end of the text).
  const greedy = (text: string) => {
    const at = text.indexOf("https");
    const ws = text.slice(at).search(/\s/);
    return { className: "MessageEntityUrl", offset: at, length: ws === -1 ? text.length - at : ws };
  };
  const exact = (text: string) => ({ className: "MessageEntityTextUrl", offset: text.indexOf("https"), length: url.length, url });

  test("full-width （ glued to the URL: the greedy link is reported, the exact one is fine", () => {
    const text = `在 ${url}（不用登入）。開始時，我們會把一行指令傳到你的私人聊天，請轉給 IT`;
    const bad = badLinks({ message: text, entities: [greedy(text)] });
    expect(bad).toHaveLength(1);
    expect(bad[0]?.text).toBe(`${url}（不用登入）。開始時，我們會把一行指令傳到你的私人聊天，請轉給`);
    expect(badLinks({ message: text, entities: [exact(text)] })).toEqual([]);
  });

  test("ASCII ( glued to the URL: the greedy link is reported, the exact one is fine", () => {
    const text = `Tailscale：${url}(不用登入)。`;
    const bad = badLinks({ message: text, entities: [greedy(text)] });
    expect(bad).toHaveLength(1);
    expect(bad[0]?.text).toBe(`${url}(不用登入)。`);
    expect(badLinks({ message: text, entities: [exact(text)] })).toEqual([]);
  });

  test("ASCII ( after a space: the server's link stops at the space, and that is fine", () => {
    const text = `Tailscale：${url} (不用登入)。`;
    expect(greedy(text).length).toBe(url.length);
    expect(badLinks({ message: text, entities: [greedy(text)] })).toEqual([]);
    expect(badLinks({ message: text, entities: [exact(text)] })).toEqual([]);
  });

  test("a link that ends on the unclosed ( is reported, as Url or TextUrl", () => {
    const text = `Tailscale：${url}(不用登入)。`;
    const at = text.indexOf("https");
    const urlBad = badLinks({ message: text, entities: [{ className: "MessageEntityUrl", offset: at, length: url.length + 1 }] });
    expect(urlBad[0]?.reason).toContain("bracket");
    const textUrlBad = badLinks({
      message: text,
      entities: [{ className: "MessageEntityTextUrl", offset: at, length: url.length + 1, url: `${url}(` }],
    });
    expect(textUrlBad[0]?.reason).toContain("bracket");
  });

  test("a bracket in a label before the URL it shows is not flagged", () => {
    const text = "docs (https://x.com/a";
    expect(badLinks({ message: text, entities: [{ className: "MessageEntityTextUrl", offset: 0, length: text.length, url: "https://x.com/a" }] })).toEqual([]);
  });

  test("a Wikipedia-style link with balanced parentheses is fine", () => {
    const wiki = "https://en.wikipedia.org/wiki/Foo_(bar)";
    expect(badLinks({ message: `看 ${wiki}，好`, entities: [{ className: "MessageEntityUrl", offset: 2, length: wiki.length }] })).toEqual([]);
  });
});

describe("hostOf", () => {
  test("strips scheme, port, path and case", () => {
    expect(hostOf("HTTPS://GitHub.com:443/login?x=1")).toBe("github.com");
    expect(hostOf("t.me/x")).toBe("t.me");
  });
});

describe("badLinks — e-mail entities (a group message, 2026-11-23)", () => {
  const text = "联系方式是ann@example.com，谢谢";
  const at = text.indexOf("ann");

  test("an e-mail entity that swallowed the Chinese before the address is reported", () => {
    const bad = badLinks({ message: text, entities: [{ className: "MessageEntityEmail", offset: at - 1, length: 16 }] });
    expect(bad).toHaveLength(1);
    expect(bad[0]?.text).toBe("是ann@example.com");
    expect(bad[0]?.reason).toContain("e-mail");
  });

  test("an exact e-mail entity is fine", () => {
    expect(badLinks({ message: text, entities: [{ className: "MessageEntityEmail", offset: at, length: 15 }] })).toEqual([]);
  });

  test("emailSpan finds the address inside the covered text", () => {
    expect(emailSpan("是ann@example.com，")).toEqual({ offset: 1, length: 15 });
    expect(emailSpan("no address")).toBeUndefined();
  });
});

// Linked text, not bare links (ruling of 2026-11-28). Every URL here is made up.
const refusedHtml = (text: string): string[] => bareGithubLinks(text, { html: true }).map((b) => b.text);
const refusedPlain = (text: string): string[] => bareGithubLinks(text, { html: false }).map((b) => b.text);

describe("bareGithubLinks — GitHub URLs shown as raw text are refused", () => {
  const urls = {
    issue: "https://github.com/example/repo/issues/1",
    pr: "https://github.com/example/repo/pull/2",
    commit: "https://github.com/example/repo/commit/0123abc",
    file: "https://github.com/example/repo/blob/main/docs/a.md",
  };
  for (const [name, url] of Object.entries(urls)) {
    test(`a bare ${name} URL is refused, in HTML and plain text`, () => {
      expect(refusedHtml(`see ${url} today`)).toEqual([url]);
      expect(refusedPlain(`see ${url}，今天`)).toEqual([url]);
    });
    test(`a ${name} URL inside a labelled <a> is accepted`, () => {
      expect(refusedHtml(`see <a href="${url}">The ${name} title (#1)</a> today`)).toEqual([]);
    });
  }

  test("without a scheme, as exactLinks would linkify it, it is refused too", () => {
    expect(refusedPlain("打开 github.com/example/repo/issues/1，看一下")).toEqual(["github.com/example/repo/issues/1"]);
  });

  test("a label equal to the URL is refused", () => {
    const url = "https://github.com/example/repo/issues/1";
    expect(refusedHtml(`<a href="${url}">${url}</a>`)).toEqual([url]);
    expect(refusedHtml(`<a href="${url}"><b>github.com/example/repo</b></a>`)).toEqual(["github.com/example/repo"]);
  });

  test("the measured shape: English and Chinese labels, Chinese text right after", () => {
    const text =
      '<a href="https://github.com/example/repo/issues/36">Lineage in the ledger\'s shape (#36)</a>；' +
      '<a href="https://github.com/example/repo/pull/37">账本血缘 (repo#37)</a>继续';
    expect(bareLinks(text, { html: true })).toEqual([]);
  });

  test("gist and www subdomains count as GitHub; github.io does not", () => {
    expect(isGithubHost("gist.github.com")).toBe(true);
    expect(isGithubHost("WWW.GitHub.com")).toBe(true);
    expect(isGithubHost("example.github.io")).toBe(false);
    expect(isGithubHost("notgithub.com")).toBe(false);
  });
});

describe("bareGithubLinks — bare references", () => {
  test("#N, repo#N and owner/repo#N alone are refused", () => {
    expect(refusedPlain("fixed in #36, see repo#37 and example/repo#38.")).toEqual(["#36", "repo#37", "example/repo#38"]);
    expect(refusedHtml("<b>#36</b> 已修复")).toEqual(["#36"]);
    expect(refusedPlain("问题#36已修复")).toEqual(["#36"]);
  });

  test("#N inside a link label is the label's reference and is accepted", () => {
    expect(refusedHtml('<a href="https://github.com/example/repo/issues/36">Title (#36)</a>')).toEqual([]);
  });

  test("what is not a reference: hashtags, C#, character references, URL fragments", () => {
    expect(refusedHtml("#release C# &#35;1 ##2 #3a")).toEqual([]);
    expect(bareLinks("docs.example.org/a#12", { html: false }).map((b) => b.kind)).toEqual(["url"]);
  });
});

describe("bareLinks — code is left alone, other hosts are advised", () => {
  test("<code> and <pre> are left alone", () => {
    expect(bareLinks("<code>https://github.com/example/repo #1</code> <pre>repo#2\ngithub.com/x/y</pre>", { html: true })).toEqual([]);
  });

  test("a non-GitHub bare URL is reported but not refused", () => {
    const bare = bareLinks("看 docs.example.org/a/b，再说", { html: true });
    expect(bare.map((b) => [b.kind, b.text, b.refused])).toEqual([["url", "docs.example.org/a/b", false]]);
    expect(bareGithubLinks("看 docs.example.org/a/b，再说", { html: true })).toEqual([]);
  });

  test("offsets point into the HTML source", () => {
    const text = "<b>x</b> #5";
    const [b] = bareLinks(text, { html: true });
    expect(text.slice(b?.offset, (b?.offset ?? 0) + (b?.length ?? 0))).toBe("#5");
  });
});

describe("bareLinksInMessage — text plus entities (parsed markdown or read-back)", () => {
  const url = "https://github.com/example/repo/issues/1";
  test("a TextUrl label with a title is accepted; one showing the URL is refused", () => {
    const label = "Title (#1)";
    expect(bareLinksInMessage({ message: label, entities: [{ className: "MessageEntityTextUrl", offset: 0, length: label.length, url }] })).toEqual([]);
    const shown = bareLinksInMessage({ message: url, entities: [{ className: "MessageEntityTextUrl", offset: 0, length: url.length, url }] });
    expect(shown.map((b) => b.refused)).toEqual([true]);
  });

  test("Code and Pre ranges are left alone; the rest is visible", () => {
    const message = "#1 code: repo#2";
    const bare = bareLinksInMessage({ message, entities: [{ className: "MessageEntityCode", offset: 9, length: 6 }] });
    expect(bare.map((b) => b.text)).toEqual(["#1"]);
  });
});

describe("linkedTextVerdict — the send policy and --show-url", () => {
  const bare = bareLinks("see https://github.com/example/repo/pull/2 and docs.example.org/x", { html: false });
  test("GitHub is refused and other hosts advised", () => {
    const v = linkedTextVerdict(bare, { showUrl: false });
    expect(v.refused.map((b) => b.text)).toEqual(["https://github.com/example/repo/pull/2"]);
    expect(v.advised.map((b) => b.text)).toEqual(["docs.example.org/x"]);
  });
  test("--show-url lets a refused one through", () => {
    expect(linkedTextVerdict(bare, { showUrl: true })).toEqual({ refused: [], advised: [] });
  });
});
