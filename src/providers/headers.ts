import { stripInvisibleChars } from "../security/sanitize.js";

/**
 * Return `subject` with an `Re: ` prefix added unless one already exists.
 * Matches `Re:`, `RE:`, `re:`, `Re :` etc. — but not non-reply strings like
 * "Are: the books ready" where `includes("Re:")` would give a false positive.
 */
export function ensureReplyPrefix(subject: string): string {
  return /^\s*re\s*:/i.test(subject) ? subject : `Re: ${subject}`;
}

/**
 * Return `subject` with a `Fwd: ` prefix added unless one already exists.
 * Accepts the common variants `Fwd:`, `Fw:`, `FWD:`, case-insensitive.
 */
export function ensureForwardPrefix(subject: string): string {
  return /^\s*fwd?\s*:/i.test(subject) ? subject : `Fwd: ${subject}`;
}

/**
 * Pull the bare addr-spec out of a header value, so `Name <user@example.com>` and
 * `user@example.com` both compare equal. Lowercased because mail domains are
 * case-insensitive and alias lists are matched by equality.
 */
export function extractAddress(raw: string): string {
  const angled = raw.match(/<([^>]*)>/);
  return (angled ? angled[1] : raw).trim().toLowerCase();
}

const ADDR_SPEC = /^[^\s@<>"(),;:]+@[^\s@<>"(),;:]+\.[^\s@<>"(),;:.]+$/;

// Reduces a header value to one bare lowercase address, or to null when a
// parser could read it two ways: several addresses, a display name carrying
// its own angle brackets or @, invisible or control characters, or no usable
// address at all. Used wherever an address feeds a guard decision, so every
// ambiguity lands on the safe side.
export function strictAddress(raw: string): string | null {
  const { text, removed } = stripInvisibleChars(raw);
  if (removed > 0 || /[\u0000-\u001f\u007f]/.test(text)) return null;
  const parts = splitAddressList(text);
  if (parts.length !== 1) return null;
  const part = parts[0];
  const angled = [...part.matchAll(/<([^<>]*)>/g)];
  if (angled.length > 1) return null;
  let address = part.trim();
  if (angled.length === 1) {
    const match = angled[0];
    address = match[1].trim();
    const display = part.slice(0, match.index) + part.slice(match.index! + match[0].length);
    if (/[<>]/.test(display)) return null;
    // An open quote or comment would swallow the recipients after it.
    if (/["()]/.test(display.replace(/"(?:[^"\\]|\\.)*"/g, "").replace(/\([^()]*\)/g, ""))) return null;
    // Some clients name a contact after its own address, which reads one way only.
    const name = display.trim().replace(/^(["'])(.*)\1$/, "$2");
    if (name.includes("@") && name.toLowerCase() !== address.toLowerCase()) return null;
  }
  if (!ADDR_SPEC.test(address)) return null;
  return address.toLowerCase();
}

/**
 * Split a header value like `"Smith, John" <j@x>, Other <o@y>` into the
 * individual address strings. Commas inside double-quoted display names or
 * inside angle brackets are preserved.
 */
export function splitAddressList(raw: string): string[] {
  const out: string[] = [];
  let buf = "";
  let inQuotes = false;
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\" && inQuotes && i + 1 < raw.length) {
      buf += ch + raw[i + 1];
      i++;
      continue;
    }
    if (ch === '"') { inQuotes = !inQuotes; buf += ch; continue; }
    if (!inQuotes) {
      if (ch === "<") depth++;
      else if (ch === ">") depth = Math.max(0, depth - 1);
    }
    if (!inQuotes && depth === 0 && ch === ",") {
      const trimmed = buf.trim();
      if (trimmed) out.push(trimmed);
      buf = "";
      continue;
    }
    buf += ch;
  }
  const trimmed = buf.trim();
  if (trimmed) out.push(trimmed);
  return out;
}

// Providers hand back display names unquoted, where a comma or @ would read as
// a second address.
export function formatAddress(name: string | undefined, address: string): string {
  if (!name || name.toLowerCase() === address.toLowerCase()) return address;
  const phrase = /[()<>[\]:;@\\,."]/.test(name) ? `"${name.replace(/[\\"]/g, "\\$&")}"` : name;
  return `${phrase} <${address}>`;
}

const hasAddress = (a: string) => extractAddress(a).includes("@");

// strictAddress refuses a name that holds another address, as in
// "ann@example.com via Docs" <noreply@example.net>. When the name is one complete
// quoted string the address is certain, so the reply goes to it without the name.
export function withoutAddressInName(raw: string): string {
  const match = /^\s*"(?:[^"\\<>]|\\[^<>])*"\s*<([^<>\s]+)>\s*$/.exec(raw);
  return match && strictAddress(raw) === null && strictAddress(match[1]) ? match[1] : raw;
}

export function replyAddressList(replyAddress: string): string[] {
  const addresses = splitAddressList(replyAddress).filter(hasAddress).map(withoutAddressInName);
  if (addresses.length === 0) throw new Error("Cannot reply: the message has no usable Reply-To or From address.");
  return addresses;
}

export function replyAllRecipients(replyAddress: string, to: string[], cc: string[], self: string[]): { to: string[]; cc: string[] } {
  const replyTo = replyAddressList(replyAddress);
  const own = new Set(self.map((a) => extractAddress(a)));
  const seen = new Set<string>();
  const keep = (list: string[]) => list.filter((a) => {
    const key = extractAddress(a);
    if (!hasAddress(a) || own.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map(withoutAddressInName);
  const primary = keep([...replyTo, ...to]);
  return { to: primary.length ? primary : replyTo, cc: keep(cc) };
}
