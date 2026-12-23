import type { EmailMessage } from "./interface.js";

const SEPARATOR = "---------- Forwarded message ----------";

export function textToHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r?\n/g, "<br>\n");
}

// `html` says whether the caller's own note is HTML. The original decides for
// itself: an HTML-only message is forwarded as HTML, with a plain note escaped.
export function forwardBody(original: Pick<EmailMessage, "body" | "bodyIsHtml">, message?: string, html?: boolean): { body: string; html: boolean } {
  if (!html && !original.bodyIsHtml) {
    return { body: `${message ? `${message}\n\n` : ""}${SEPARATOR}\n${original.body}`, html: false };
  }
  const note = message ? `${html ? message : textToHtml(message)}<br><br>\n` : "";
  return { body: `${note}${SEPARATOR}<br>\n${original.bodyIsHtml ? original.body : textToHtml(original.body)}`, html: true };
}
