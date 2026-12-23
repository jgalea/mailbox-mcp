import type { MailProvider } from "./providers/interface.js";
import { recordTransaction, type TransactionRecord } from "./transactions.js";

const CHUNK = 1000;

export const UNLOGGED = "Undo is unavailable: the change could not be written to the transaction log.";

// Records what was actually changed, so a failure partway stays accounted for.
// A missing id means the change happened but could not be logged.
export async function applyInChunks(
  ids: string[],
  change: Omit<TransactionRecord, "id" | "ts" | "message_ids">,
  apply: (chunk: string[]) => Promise<void>,
  undoable = true,
): Promise<{ id?: string }> {
  let done = 0;
  const record = (): { id?: string } => {
    try {
      return { id: recordTransaction({ ...change, message_ids: ids.slice(0, done) }).id };
    } catch {
      return {};
    }
  };
  do {
    const chunk = ids.slice(done, done + CHUNK);
    try {
      await apply(chunk);
    } catch (err) {
      if (done === 0 || !(err instanceof Error)) throw err;
      const { id } = record();
      const log = !id ? UNLOGGED : undoable ? `Undo those with undo_bulk_op id=${id}` : `Logged as op id=${id}`;
      err.message = `Stopped partway: at least ${done} of ${ids.length} messages were changed. ${log}. Cause: ${err.message}`;
      throw err;
    }
    done += chunk.length;
  } while (done < ids.length);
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
