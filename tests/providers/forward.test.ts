import { describe, it, expect } from "vitest";
import { forwardBody } from "../../src/providers/forward.js";

describe("forwardBody", () => {
  it("keeps a plain original plain", () => {
    expect(forwardBody({ body: "a < b" }, "note")).toEqual({ body: "note\n\n---------- Forwarded message ----------\na < b", html: false });
    expect(forwardBody({ body: "x" })).toEqual({ body: "---------- Forwarded message ----------\nx", html: false });
  });

  it("sends an HTML-only original as HTML and escapes a plain note", () => {
    const out = forwardBody({ body: "<p>Hi</p>", bodyIsHtml: true }, "1 < 2\nsee below");
    expect(out.html).toBe(true);
    expect(out.body).toContain("1 &lt; 2<br>\nsee below");
    expect(out.body).toContain("<p>Hi</p>");
  });

  it("escapes a plain original under an HTML note", () => {
    const out = forwardBody({ body: "a <b> & c" }, "<b>note</b>", true);
    expect(out.body).toContain("<b>note</b>");
    expect(out.body).toContain("a &lt;b&gt; &amp; c");
  });
});
