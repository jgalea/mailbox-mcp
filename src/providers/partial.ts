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
