/** Marks an error with the messages that were changed before it, so they can still be logged and undone. */
export function withChanged(err: unknown, changed: string[], archived: string[] = []): unknown {
  return err instanceof Error && changed.length > 0 ? Object.assign(err, { changed, archived }) : err;
}

export function changedBefore(err: unknown): { changed: string[]; archived: string[] } {
  const { changed = [], archived = [] } = (err ?? {}) as { changed?: string[]; archived?: string[] };
  return { changed, archived };
}

/** The message went out, but the mail server refused some of its recipients. Never a reason to send it to everyone again. */
export class PartialSendError extends Error {
  constructor(readonly messageId: string, refused: string[]) {
    super(`The mail server refused these recipients, so they did not get the message: ${refused.join(", ")}. The others did, so do not send it to everyone again.`);
  }
}

/** Carries the filenames apart from the message: they are the sender's words, so the caller has to fence them. */
export class AttachmentNotFoundError extends Error {
  constructor(attachmentId: string, readonly available: string[]) {
    super(`Attachment "${attachmentId}" not found.`);
  }
}

// A connection lost mid-send, or a gateway error, says nothing about whether the
// server took the message. A refusal, or never having connected, does.
export function mayHaveBeenSent(err: unknown): boolean {
  if (err instanceof SyntaxError) return true;
  const { code, status, response, command, cause, message = "" } = (err ?? {}) as {
    code?: unknown; status?: unknown; response?: { status?: unknown }; command?: string; cause?: { code?: unknown }; message?: string;
  };
  const codes = `${code} ${cause?.code}`;
  if (/\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)\b/.test(`${codes} ${message}`)) return false;
  if (/^(connect |Connection timeout|Greeting never received)/.test(message) || /^(API|EHLO|HELO)$/.test(command ?? "")) return false;
  return /\b(ECONNECTION|ETIMEDOUT|ECONNRESET|ECONNABORTED|EPIPE|ESOCKET|UND_ERR_SOCKET|UND_ERR_(HEADERS|BODY)_TIMEOUT)\b/.test(codes)
    || Number(status ?? response?.status ?? code) >= 500
    || /socket hang up|timed? ?out|^JMAP API error: 5|^JMAP response missing/i.test(message);
}
