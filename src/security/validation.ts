import { URL } from "node:url";
import { BlockList, isIP } from "node:net";

// IPv4 rules also match IPv4-mapped IPv6 addresses such as ::ffff:7f00:1.
const PRIVATE_RANGES = new BlockList();
PRIVATE_RANGES.addSubnet("127.0.0.0", 8);
PRIVATE_RANGES.addSubnet("10.0.0.0", 8);
PRIVATE_RANGES.addSubnet("172.16.0.0", 12);
PRIVATE_RANGES.addSubnet("192.168.0.0", 16);
PRIVATE_RANGES.addSubnet("169.254.0.0", 16);
PRIVATE_RANGES.addAddress("0.0.0.0");
// ::/96 holds ::, ::1 and IPv4-compatible addresses; 64:ff9b::/96 is NAT64.
PRIVATE_RANGES.addSubnet("::", 96, "ipv6");
PRIVATE_RANGES.addSubnet("64:ff9b::", 96, "ipv6");
PRIVATE_RANGES.addSubnet("fc00::", 7, "ipv6");
PRIVATE_RANGES.addSubnet("fe80::", 10, "ipv6");

/** Blocked hostnames that resolve to localhost or cloud metadata endpoints. */
const BLOCKED_HOSTNAMES = [
  "localhost",
  "metadata.google.internal",
  "169.254.169.254", // AWS/GCP metadata
];

export function isPrivateIP(ip: string): boolean {
  const version = isIP(ip);
  return version !== 0 && PRIVATE_RANGES.check(ip, version === 6 ? "ipv6" : "ipv4");
}

/**
 * Normalise an IP string to catch common SSRF evasion techniques:
 * hex (0x7f000001), octal (0177.0.0.1) and decimal (2130706433).
 */
function normalizeIP(h: string): string | null {
  // Decimal integer form: e.g. 2130706433 = 127.0.0.1
  if (/^\d{1,10}$/.test(h)) {
    const num = parseInt(h, 10);
    if (num >= 0 && num <= 0xFFFFFFFF) {
      return `${(num >>> 24) & 0xFF}.${(num >>> 16) & 0xFF}.${(num >>> 8) & 0xFF}.${num & 0xFF}`;
    }
  }

  // Hex form: 0x7f000001
  if (/^0x[0-9a-fA-F]{1,8}$/.test(h)) {
    const num = parseInt(h, 16);
    return `${(num >>> 24) & 0xFF}.${(num >>> 16) & 0xFF}.${(num >>> 8) & 0xFF}.${num & 0xFF}`;
  }

  // Octal octets: 0177.0.0.01
  if (/^0\d+(\.\d+){0,3}$/.test(h)) {
    const parts = h.split(".").map(p => parseInt(p, 8));
    if (parts.length === 4 && parts.every(p => p >= 0 && p <= 255)) {
      return parts.join(".");
    }
  }

  return null;
}

export function validateNoSSRF(urlString: string): void {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new Error(`Invalid URL: blocked`);
  }

  // URL keeps the brackets around an IPv6 host and the trailing root dot.
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");

  // Block known dangerous hostnames
  if (BLOCKED_HOSTNAMES.includes(hostname) || hostname.endsWith(".localhost")) {
    throw new Error(`URL targets a private/reserved address: blocked`);
  }

  // Check hostname as-is
  if (isPrivateIP(hostname)) {
    throw new Error(`URL targets a private/reserved address: blocked`);
  }

  // Check normalised form to catch hex/octal/decimal evasion
  const normalized = normalizeIP(hostname);
  if (normalized && isPrivateIP(normalized)) {
    throw new Error(`URL targets a private/reserved address: blocked`);
  }
}

export function stripCRLF(value: string): string {
  return value.split("\r").join("").split("\n").join("");
}

export function validateAttachmentPath(filename: string): void {
  if (filename.split(/[\\/]/).includes("..") || filename.startsWith("/") || filename.startsWith("\\")) {
    throw new Error(`Invalid attachment filename: path traversal blocked`);
  }
}
