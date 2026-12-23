import type { MailProvider } from "./providers/interface.js";
import { changedBefore } from "./providers/partial.js";
import { recordTransaction, type TransactionRecord } from "./transactions.js";

const CHUNK = 1000;

export const UNLOGGED = "Undo is unavailable: the change could not be written to the transaction log.";

// Records what was actually changed, so a failure partway stays accounted for.
// A missing id means the change happened but could not be logged.
export async function applyInChunks(
  ids: string[],
  change: Omit<TransactionRecord, "id" | "ts" | "message_ids" | "archived_ids">,
  apply: (chunk: string[]) => Promise<{ archived: string[] } | void>,
  undoable = true,
): Promise<{ id?: string }> {
  const changed: string[] = [];
  const archived: string[] = [];
  const record = (): { id?: string } => {
    try {
      return { id: recordTransaction({ ...change, message_ids: changed, archived_ids: archived.length ? archived : undefined }).id };
    } catch {
      return {};
    }
  };
  for (let start = 0; start === 0 || start < ids.length; start += CHUNK) {
    const chunk = ids.slice(start, start + CHUNK);
    try {
      archived.push(...((await apply(chunk))?.archived ?? []));
      changed.push(...chunk);
    } catch (err) {
      const partial = changedBefore(err);
      changed.push(...partial.changed);
      archived.push(...partial.archived);
      if (changed.length === 0 || !(err instanceof Error)) throw err;
      const { id } = record();
      const log = !id ? UNLOGGED : undoable ? `Undo those with undo_bulk_op id=${id}` : `Logged as op id=${id}`;
      err.message = `Stopped partway: at least ${changed.length} of ${ids.length} messages were changed. ${log}. Cause: ${err.message}`;
      throw err;
    }
  }
  return record();
}

export async function applyLabelChange(
  provider: MailProvider,
  account: string,
  ids: string[],
  add: string[],
  remove: string[],
  tool: TransactionRecord["tool"],
  query = "",
  folder?: string,
): Promise<{ id?: string }> {
  return applyInChunks(ids, { account, tool, query, folder, add_labels: add, remove_labels: remove },
    (chunk) => provider.batchModifyLabels(chunk, add, remove));
}
