import { describe, it, expect } from "vitest";
import {
  ensureReplyPrefix,
  ensureForwardPrefix,
  splitAddressList,
  replyAllRecipients,
  strictAddress,
  withoutAddressInName,
} from "../../src/providers/headers.js";

describe("ensureReplyPrefix", () => {
  it("adds Re: when missing", () => {
    expect(ensureReplyPrefix("Hello")).toBe("Re: Hello");
  });
  it("keeps existing Re: prefix", () => {
    expect(ensureReplyPrefix("Re: Hello")).toBe("Re: Hello");
  });
  it("matches case-insensitively", () => {
    expect(ensureReplyPrefix("RE: hi")).toBe("RE: hi");
    expect(ensureReplyPrefix("re: hi")).toBe("re: hi");
  });
  it("ignores substrings that start with Re but aren't the prefix", () => {
    expect(ensureReplyPrefix("Are: the books ready?")).toBe("Re: Are: the books ready?");
    expect(ensureReplyPrefix("Report: status")).toBe("Re: Report: status");
  });
});

describe("ensureForwardPrefix", () => {
  it("adds Fwd: when missing", () => {
    expect(ensureForwardPrefix("Hello")).toBe("Fwd: Hello");
  });
  it("accepts Fwd: and Fw: variants", () => {
    expect(ensureForwardPrefix("Fwd: Hi")).toBe("Fwd: Hi");
    expect(ensureForwardPrefix("Fw: Hi")).toBe("Fw: Hi");
    expect(ensureForwardPrefix("FWD: Hi")).toBe("FWD: Hi");
  });
  it("doesn't trigger on unrelated Fw-starting words", () => {
    expect(ensureForwardPrefix("Fwoosh effect")).toBe("Fwd: Fwoosh effect");
  });
});

describe("splitAddressList", () => {
  it("splits plain comma-separated addresses", () => {
    expect(splitAddressList("a@x.com, b@y.com")).toEqual(["a@x.com", "b@y.com"]);
  });
  it("preserves commas inside quoted display names", () => {
    expect(splitAddressList('"Smith, John" <john@x.com>, other@y.com')).toEqual([
      '"Smith, John" <john@x.com>',
      "other@y.com",
    ]);
  });
  it("preserves commas inside angle brackets", () => {
    // Not RFC-legal, but defensive — e.g. group display names or malformed addresses.
    expect(splitAddressList("<a,b@x.com>, c@y.com")).toEqual(["<a,b@x.com>", "c@y.com"]);
  });
  it("handles escaped quotes inside quoted strings", () => {
    expect(splitAddressList('"he said \\"hi\\"" <a@x.com>, b@y.com')).toEqual([
      '"he said \\"hi\\"" <a@x.com>',
      "b@y.com",
    ]);
  });
  it("returns empty array for empty input", () => {
    expect(splitAddressList("")).toEqual([]);
    expect(splitAddressList("   ")).toEqual([]);
  });
  it("trims surrounding whitespace", () => {
    expect(splitAddressList("  a@x.com  ,  b@y.com  ")).toEqual(["a@x.com", "b@y.com"]);
  });
});

describe("replyAllRecipients", () => {
  it("drops the account's own address from To and Cc", () => {
    const r = replyAllRecipients("a@example.com", ["me@example.com", "b@example.com"], ["Me <ME@example.com>", "c@example.com"], ["me@example.com"]);
    expect(r.to).toEqual(["a@example.com", "b@example.com"]);
    expect(r.cc).toEqual(["c@example.com"]);
  });

  it("removes duplicates across To and Cc, keeping the To entry", () => {
    const r = replyAllRecipients("a@example.com", ["A <a@example.com>", "b@example.com"], ["b@example.com", "c@example.com"], []);
    expect(r.to).toEqual(["a@example.com", "b@example.com"]);
    expect(r.cc).toEqual(["c@example.com"]);
  });

  it("falls back to the reply address when it is the sender's own", () => {
    const r = replyAllRecipients("me@example.com", [], [], ["me@example.com"]);
    expect(r.to).toEqual(["me@example.com"]);
    expect(r.cc).toEqual([]);
  });
});

describe("replyAllRecipients with awkward headers", () => {
  it("splits a multi-address Reply-To", () => {
    const r = replyAllRecipients("a@example.com, Team <team@example.com>", ["team@example.com"], [], []);
    expect(r.to).toEqual(["a@example.com", "Team <team@example.com>"]);
  });

  it("drops entries without an address", () => {
    const r = replyAllRecipients("a@example.com", ["undisclosed-recipients:;"], ["Nobody"], []);
    expect(r).toEqual({ to: ["a@example.com"], cc: [] });
  });

  it("throws when there is no usable reply address", () => {
    expect(() => replyAllRecipients("", ["b@example.com"], [], [])).toThrow(/no usable Reply-To or From/);
  });
});

describe("strictAddress display names containing @", () => {
  it.each(['"a@example.com" <a@example.com>', "'a@example.com' <a@example.com>", "A@Example.com <a@example.com>"])("accepts %s", (raw) => {
    expect(strictAddress(raw)).toBe("a@example.com");
  });

  it.each([
    '"a@example.net" <b@example.org>',
    "'a@example.net' <b@example.org>",
    '"a@example.com via list" <a@example.com>',
    '"a@example.com" <a@example.com> x@example.net',
    '"<a@example.com>" <a@example.com>',
  ])("still refuses %s", (raw) => {
    expect(strictAddress(raw)).toBeNull();
  });

  it.each(['(( <a@example.com>', '"open <a@example.com>', 'Ann" <a@example.com>', "Ann (work <a@example.com>"])("refuses the unbalanced name in %s, which would swallow the next recipient", (raw) => {
    expect(strictAddress(raw)).toBeNull();
  });

  it.each(["Ann (work) <a@example.com>", '"Ann (work" <a@example.com>', '"Ann \\"A\\" B" <a@example.com>'])("accepts %s", (raw) => {
    expect(strictAddress(raw)).toBe("a@example.com");
  });
});

describe("withoutAddressInName", () => {
  it("keeps only the address when a quoted name holds another one", () => {
    expect(withoutAddressInName('"ann@example.com via Docs" <noreply@example.net>')).toBe("noreply@example.net");
    expect(replyAllRecipients('"ann@example.com via Docs" <noreply@example.net>', ["me@example.com"], ['"bob@example.org (list)" <list@example.net>'], ["me@example.com"]))
      .toEqual({ to: ["noreply@example.net"], cc: ["list@example.net"] });
  });

  it.each([
    "Ann <a@example.com>",
    "ann@example.com via Docs <noreply@example.net>",
    '"a@example.com" <b@example.net> <c@example.org>',
    '"a@example.com" x@example.org <b@example.net>',
    '"<a@example.com>" <b@example.net>',
  ])("leaves %s as it is", (raw) => {
    expect(withoutAddressInName(raw)).toBe(raw);
  });
});
