import { describe, it, expect } from "vitest";
import {
  isPrivateIP,
  validateNoSSRF,
  stripCRLF,
  validateAttachmentPath,
} from "../../src/security/validation.js";

describe("SSRF prevention", () => {
  it("blocks private IPv4 addresses", () => {
    expect(isPrivateIP("127.0.0.1")).toBe(true);
    expect(isPrivateIP("10.0.0.1")).toBe(true);
    expect(isPrivateIP("192.168.1.1")).toBe(true);
    expect(isPrivateIP("172.16.0.1")).toBe(true);
  });

  it("blocks IPv6 loopback", () => {
    expect(isPrivateIP("::1")).toBe(true);
    expect(isPrivateIP("0:0:0:0:0:0:0:1")).toBe(true);
  });

  it("blocks cloud metadata endpoints", () => {
    expect(isPrivateIP("169.254.169.254")).toBe(true);
  });

  it("allows public IPs", () => {
    expect(isPrivateIP("8.8.8.8")).toBe(false);
    expect(isPrivateIP("142.250.80.46")).toBe(false);
  });

  it("validateNoSSRF throws on private URLs", () => {
    expect(() => validateNoSSRF("http://127.0.0.1/secret")).toThrow("blocked");
    expect(() => validateNoSSRF("http://169.254.169.254/metadata")).toThrow("blocked");
  });

  it("validateNoSSRF allows public URLs", () => {
    expect(() => validateNoSSRF("https://example.com")).not.toThrow();
    expect(() => validateNoSSRF("https://example.com./jmap")).not.toThrow();
    expect(() => validateNoSSRF("https://[2606:4700::1111]/")).not.toThrow();
    expect(() => validateNoSSRF("https://fd-mail.example.com/")).not.toThrow();
  });

  it.each([
    "https://[::1]/", "https://[::]/", "https://[::ffff:127.0.0.1]/", "https://[::ffff:10.1.2.3]/",
    "https://[fd12:3456::1]/", "https://[fc80::1]/", "https://[fe90::1]/", "https://localhost./", "https://a.localhost/", "https://[::127.0.0.1]/", "https://[64:ff9b::7f00:1]/",
    "https://metadata.google.internal./", "https://127.0.0.1./", "https://2130706433/", "https://0x7f000001/", "https://0177.0.0.1/",
  ])("validateNoSSRF blocks %s", (url) => {
    expect(() => validateNoSSRF(url)).toThrow("blocked");
  });
});

describe("CRLF injection prevention", () => {
  it("strips carriage return and newline from headers", () => {
    expect(stripCRLF("Subject: Test\r\nBcc: evil@attacker.com")).toBe(
      "Subject: TestBcc: evil@attacker.com"
    );
  });

  it("leaves clean strings unchanged", () => {
    expect(stripCRLF("Hello World")).toBe("Hello World");
  });
});

describe("attachment path validation", () => {
  it("blocks path traversal", () => {
    expect(() => validateAttachmentPath("../../etc/passwd")).toThrow();
    expect(() => validateAttachmentPath("/etc/passwd")).toThrow();
    expect(() => validateAttachmentPath("a/../../b")).toThrow();
    expect(() => validateAttachmentPath("..\\..\\b")).toThrow();
    expect(() => validateAttachmentPath("..")).toThrow();
  });

  it("allows consecutive dots inside a filename", () => {
    expect(() => validateAttachmentPath("Quote...final.pdf")).not.toThrow();
  });

  it("allows simple filenames", () => {
    expect(() => validateAttachmentPath("invoice.pdf")).not.toThrow();
    expect(() => validateAttachmentPath("report 2026.xlsx")).not.toThrow();
  });
});
