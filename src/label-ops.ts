import type { MailProvider } from "./providers/interface.js";
import { recordTransaction, type TransactionRecord } from "./transactions.js";

export async function applyLabelChange(
  provider: MailProvider,
  account: string,
  ids: string[],
  add: string[],
  remove: string[],
  tool: TransactionRecord["tool"],
  query = "",
  folder?: string,
): Promise<TransactionRecord> {
  await provider.batchModifyLabels(ids, add, remove);
  return recordTransaction({ account, tool, query, folder, add_labels: add, remove_labels: remove, message_ids: ids });
}
