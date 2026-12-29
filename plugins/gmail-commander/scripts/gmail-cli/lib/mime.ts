/**
 * Reads a raw MIME message: the RAW answers of Google's MCP server, and the drafts this plugin builds.
 * The private-address check depends on it, so it never guesses: a text it cannot decode, or a multipart
 * without its end, throws, and the caller counts the message as not checked.
 */
import { IncompleteAnswerError, type Header } from "./private-addresses.ts";

export interface MimeFile {
  filename: string;
  type: string;
  /** Bytes as one character each. */
  bytes: string;
  /** The decoded text of a text/* file, which the private-address check reads too. */
  text?: string;
}
export interface MimeMessage {
  headers: Header[];
  /** Every text part that is not a file, decoded, in order. */
  texts: Array<{ type: string; text: string }>;
  files: MimeFile[];
}

export const headerOf = (headers: Header[], name: string): string => headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? "";

/** The base64url content of a RAW answer (or of a draft to upload) as one character per byte. */
function rawBytes(raw: unknown): string {
  const digits = typeof raw === "string" ? raw.trim().replace(/=+$/, "") : "";
  if (!digits || /[^A-Za-z0-9+/_-]/.test(digits)) throw new IncompleteAnswerError();
  return Buffer.from(digits, "base64url").toString("latin1");
}

function split(bytes: string): { headers: Header[]; body: string } {
  const blank = /^\r?\n/.exec(bytes) ?? /\r?\n\r?\n/.exec(bytes);
  const head = blank ? bytes.slice(0, blank.index) : bytes;
  const headers: Header[] = [];
  for (const line of head.replace(/\r?\n(?=[ \t])/g, "").split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (!line) continue;
    if (colon < 1) throw new IncompleteAnswerError();
    // RFC 2047: white space between two encoded words is not part of the text.
    const value = Buffer.from(line.slice(colon + 1), "latin1").toString("utf-8").trim().replace(/(\?=)\s+(?==\?)/g, "$1");
    headers.push({ name: line.slice(0, colon).trim(), value });
  }
  return { headers, body: blank ? bytes.slice(blank.index + blank[0].length) : "" };
}

function parameter(value: string, name: string): string {
  const m = new RegExp(`;\\s*${name}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^;\\s]+))`, "i").exec(value);
  return m?.[1]?.replace(/\\(.)/g, "$1") ?? m?.[2] ?? "";
}

function decoded(body: string, encoding: string): string {
  switch (encoding.trim().toLowerCase()) {
    case "":
    case "7bit":
    case "8bit":
    case "binary":
      return body;
    case "base64":
      return Buffer.from(body, "base64").toString("latin1");
    case "quoted-printable":
      return body.replace(/[ \t]+(?=\r?\n)/g, "").replace(/=\r?\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
    default:
      throw new IncompleteAnswerError();
  }
}

function walk(bytes: string, out: MimeMessage, depth: number): Header[] {
  if (depth > 30) throw new IncompleteAnswerError();
  const { headers, body } = split(bytes);
  const contentType = headerOf(headers, "Content-Type") || "text/plain";
  const type = contentType.split(";")[0]!.trim().toLowerCase();
  if (type.startsWith("multipart/")) {
    const boundary = parameter(contentType, "boundary");
    if (!boundary) throw new IncompleteAnswerError();
    const pieces = `\r\n${body}`.split(new RegExp(`\\r?\\n--${boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=--|[ \\t]*\\r?\\n)`));
    const end = pieces.pop();
    if (!end?.startsWith("--") || pieces.length < 2) throw new IncompleteAnswerError();
    for (const piece of pieces.slice(1)) walk(piece.replace(/^[ \t]*\r?\n/, ""), out, depth + 1);
    return headers;
  }
  const content = decoded(body, headerOf(headers, "Content-Transfer-Encoding"));
  if (type === "message/rfc822") {
    // An attached message is text to be checked, its headers included.
    const inner = walk(content, out, depth + 1);
    out.texts.push({ type: "text/plain", text: inner.map((h) => `${h.name}: ${h.value}`).join("\n") });
    return headers;
  }
  const filename = parameter(headerOf(headers, "Content-Disposition"), "filename") || parameter(contentType, "name");
  let text: string | undefined;
  if (type.startsWith("text/")) {
    try {
      text = new TextDecoder((parameter(contentType, "charset") || "utf-8") as "utf-8").decode(Buffer.from(content, "latin1"));
    } catch {
      throw new IncompleteAnswerError(); // a charset nobody here can read
    }
  }
  if (text !== undefined && !filename) out.texts.push({ type, text });
  else out.files.push({ filename: Buffer.from(filename, "latin1").toString("utf-8"), type, bytes: content, ...(text === undefined ? {} : { text }) });
  return headers;
}

export function readMime(raw: unknown): MimeMessage {
  const out: MimeMessage = { headers: [], texts: [], files: [] };
  out.headers = walk(rawBytes(raw), out, 0);
  if (!headerOf(out.headers, "Subject") && !headerOf(out.headers, "From") && !headerOf(out.headers, "To")) throw new IncompleteAnswerError();
  return out;
}

/** Every address in a header value, lowercased. An apostrophe is part of one (o'neil@example.com), except as a mark around it. */
export const plainAddresses = (v: string): string[] => (v.match(/[^\s<>,;:"'()[\]][^\s<>,;:"()[\]]*@[^\s<>,;:"'()[\]]+/g) ?? []).map((a) => a.toLowerCase());
/** The addresses of a sender or recipient header, without any that only a display name mentions. */
export const recipientsOf = (v: string): string[] =>
  v.replace(/"(?:[^"\\]|\\.)*"/g, "").split(",").flatMap((one) => plainAddresses(/<([^<>]+)>/.exec(one)?.[1] ?? one));
