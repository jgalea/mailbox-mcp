import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { buildRawMimeMessage, encodeAddressList } from "../../src/providers/mime.js";

const req = createRequire(import.meta.url);
const parseAddresses = req("nodemailer/lib/addressparser") as (s: string) => { address?: string; name: string; group?: unknown[] }[];

describe("buildRawMimeMessage subject encoding", () => {
  it("passes ASCII subjects through unchanged", () => {
    const raw = buildRawMimeMessage({
      to: ["a@example.com"],
      subject: "Hello world",
      body: "body",
    }).toString("utf-8");
    expect(raw).toContain("Subject: Hello world\r\n");
  });

  it("RFC 2047 encodes non-ASCII subjects so headers stay 7-bit clean", () => {
    const raw = buildRawMimeMessage({
      to: ["a@example.com"],
      subject: "Café — résumé update",
      body: "body",
    }).toString("utf-8");

    const match = raw.match(/^Subject: (.+)\r\n/m);
    expect(match).not.toBeNull();
    const headerValue = match![1];

    // The emitted header value must not contain raw non-ASCII bytes.
    // eslint-disable-next-line no-control-regex
    expect(/^[\x20-\x7e]+$/.test(headerValue)).toBe(true);

    // And it must round-trip back to the original string via RFC 2047 decoding.
    const m = headerValue.match(/^=\?utf-8\?B\?([^?]+)\?=$/);
    expect(m).not.toBeNull();
    const decoded = Buffer.from(m![1], "base64").toString("utf-8");
    expect(decoded).toBe("Café — résumé update");
  });
});

describe("encodeAddressList", () => {
  it("leaves a plain ASCII display name alone", () => {
    expect(encodeAddressList("Jean Galea <jean@example.com>")).toBe("Jean Galea <jean@example.com>");
  });

  it("encodes an accented display name as an RFC 2047 word", () => {
    const out = encodeAddressList("Administración LANTANA <admin@example.com>");
    expect(out).toMatch(/^=\?utf-8\?B\?[A-Za-z0-9+/=]+\?= <admin@example\.com>$/);
    const b64 = out.slice(out.indexOf("?B?") + 3, out.indexOf("?="));
    expect(Buffer.from(b64, "base64").toString("utf-8")).toBe("Administración LANTANA");
  });

  it("leaves a bare address untouched", () => {
    expect(encodeAddressList("admin@example.com")).toBe("admin@example.com");
  });

  it("keeps each address when several are present", () => {
    const out = encodeAddressList("Ana Pérez <a@x.com>, Bob <b@y.com>, c@z.com");
    expect(out.split(", ")).toHaveLength(3);
    expect(out).toContain("<a@x.com>");
    expect(out).toContain("Bob <b@y.com>");
    expect(out).toContain("c@z.com");
  });

  it("encodes a name containing a comma rather than splitting the address", () => {
    const out = encodeAddressList('"Galea, Jean" <jean@example.com>');
    expect(out).toContain("<jean@example.com>");
    expect(out.split("<")).toHaveLength(2);
  });

  it("does not double-encode a name that is already an encoded-word", () => {
    const already = "=?utf-8?B?QWRtaW5pc3RyYWNpw7Nu?= <admin@example.com>";
    expect(encodeAddressList(already)).toBe(already);
  });

  it("drops an empty display name cleanly", () => {
    expect(encodeAddressList("<admin@example.com>")).toBe("<admin@example.com>");
  });
});

describe("buildRawMimeMessage address headers", () => {
  it("emits a 7-bit clean To header when a recipient name is accented", () => {
    const raw = buildRawMimeMessage({
      to: ['"Administración LANTANA PREMIUM" <admin@example.com>'],
      subject: "Hola",
      body: "cuerpo",
    } as Parameters<typeof buildRawMimeMessage>[0]).toString("utf-8");
    const toLine = raw.split("\r\n").find((l) => l.startsWith("To: "))!;
    expect(toLine).toBeDefined();
    // The whole header must be 7-bit; raw UTF-8 here is what relays mangle.
    // eslint-disable-next-line no-control-regex
    expect(/^[\x00-\x7f]*$/.test(toLine)).toBe(true);
    expect(toLine).toContain("<admin@example.com>");
    expect(toLine).toContain("=?utf-8?B?");
  });
});

describe("encodeAddressList quoting", () => {
  it("a quoted name with a comma and an accent does not swallow the next recipient", () => {
    const parsed = parseAddresses(encodeAddressList('"García, José" <jose@example.net>, bob@example.org'));
    expect(parsed.map((a) => a.address)).toEqual(["jose@example.net", "bob@example.org"]);
  });
  it("a quoted ASCII name with a colon keeps its quotes and does not become a group", () => {
    const parsed = parseAddresses(encodeAddressList('"Support: Billing" <billing@example.net>, bob@example.org'));
    expect(parsed.map((a) => a.address)).toEqual(["billing@example.net", "bob@example.org"]);
  });
  it("a quoted name with an accent before the comma is still 7-bit clean", () => {
    // eslint-disable-next-line no-control-regex
    expect(encodeAddressList('"Pérez, Ana" <ana@example.net>')).toMatch(/^[\x00-\x7f]*$/);
  });
});

describe("buildRawMimeMessage attachment names and line limits", () => {
  const disposition = (filename: string) =>
    buildRawMimeMessage({ to: ["a@example.net"], subject: "s", body: "b", attachments: [{ filename, mimeType: "application/pdf", data: Buffer.from("x") }] })
      .toString("utf-8").split("\r\n").find((l) => l.startsWith("Content-Disposition"))!;
  // RFC 2045 5.1: a parameter value is a token or a quoted-string; "=", "?" and "/" are not allowed in a token.
  const validParam = /filename\*?=("(?:[^"\\]|\\.)*"|[^\s()<>@,;:\\"/[\]?=]+)(;|$)/;
  it("a non-ASCII filename is emitted as a valid MIME parameter", () => {
    expect(disposition("Übersicht März.pdf")).toMatch(validParam);
  });
  it("a plain ASCII filename containing = is emitted as a valid MIME parameter", () => {
    expect(disposition("Q1=Q2.pdf")).toMatch(validParam);
  });
  it("no line exceeds the 998-octet limit when the body has one long paragraph", () => {
    const raw = buildRawMimeMessage({ to: ["a@example.net"], subject: "s", body: "word ".repeat(400) });
    const longest = Math.max(...raw.toString("latin1").split("\r\n").map((l) => l.length));
    expect(longest).toBeLessThanOrEqual(998);
  });
  it("encoded-words in a long accented subject stay within 75 characters", () => {
    const raw = buildRawMimeMessage({ to: ["a@example.net"], subject: "Actualización del presupuesto de renovación de la página web para diciembre", body: "b" }).toString("utf-8");
    const words = raw.match(/=\?utf-8\?[BQ]\?[^?]*\?=/gi)!;
    expect(words.length).toBeGreaterThan(0);
    expect(Math.max(...words.map((w) => w.length))).toBeLessThanOrEqual(75);
  });

  it("sends a long-lined body as base64 that decodes to the original", () => {
    const body = "é".repeat(600) + "\nsecond line";
    const raw = buildRawMimeMessage({ to: ["a@example.net"], subject: "s", body }).toString("utf-8");
    const [head, encoded] = raw.split("\r\n\r\n");
    expect(head).toContain("Content-Transfer-Encoding: base64");
    expect(Buffer.from(encoded, "base64").toString("utf-8")).toBe(body.replace("\n", "\r\n"));
  });

  it("folds a References chain that would exceed the line limit", () => {
    const ids = Array.from({ length: 40 }, (_, i) => `<${i}-${"x".repeat(30)}@example.net>`).join(" ");
    const raw = buildRawMimeMessage({ to: ["a@example.net"], subject: "s", body: "b", references: ids }).toString("utf-8");
    expect(Math.max(...raw.split("\r\n").map((l) => l.length))).toBeLessThanOrEqual(998);
    expect(raw.replace(/\r\n /g, " ")).toContain(`References: ${ids}\r\n`);
  });
});

describe("buildRawMimeMessage line endings", () => {
  const attachments = [{ filename: "a.txt", mimeType: "text/plain", data: Buffer.from("x".repeat(200)) }];
  const body = "one\ntwo\r\nthree\rfour\n\nfive";

  for (const [label, extra] of [["plain", {}], ["html", { html: true }], ["multipart", { attachments }]] as const) {
    it(`uses CRLF throughout a ${label} message`, () => {
      const raw = buildRawMimeMessage({ to: ["a@example.com"], subject: "s", body, ...extra }).toString("utf-8");
      expect(raw).toContain("one\r\ntwo\r\nthree\r\nfour\r\n\r\nfive");
      expect(raw.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
    });
  }
});
