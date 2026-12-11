import { describe, it, expect, beforeEach, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MailProvider } from "../src/providers/interface.js";
import { handleToolCall, type ToolContext } from "../src/tools/registry.js";

process.env.MAILBOX_MCP_LOG_DIR = mkdtempSync(join(tmpdir(), "mailbox-mcp-labelops-"));

import "../src/tools/manage.js";
import { applyLabelChange } from "../src/label-ops.js";
import { listTransactions } from "../src/transactions.js";

function fakeProvider(batch = vi.fn().mockResolvedValue(undefined)): MailProvider {
  return { type: "gmail", batchModifyLabels: batch } as unknown as MailProvider;
}

describe("label ops", () => {
  beforeEach(() => {
    process.env.MAILBOX_MCP_LOG_DIR = mkdtempSync(join(tmpdir(), "mailbox-mcp-labelops-"));
  });

  it("records a transaction with the exact ids, add and remove", async () => {
    const fake = fakeProvider();
    await applyLabelChange(fake, "a", ["m1", "m2"], ["Promos"], ["INBOX", "UNREAD"], "cli_modify");
    const rec = listTransactions()[0];
    expect(rec.message_ids).toEqual(["m1", "m2"]);
    expect(rec.add_labels).toEqual(["Promos"]);
    expect(rec.remove_labels).toEqual(["INBOX", "UNREAD"]);
    expect(rec.tool).toBe("cli_modify");
    expect(fake.batchModifyLabels).toHaveBeenCalledWith(["m1", "m2"], ["Promos"], ["INBOX", "UNREAD"]);
  });

  it("batch_modify_emails returns a reversible op id and undo reverses it", async () => {
    const fake = fakeProvider();
    const ctx = { accountManager: { listAccounts: vi.fn(), getAccount: vi.fn() } as any, getProvider: vi.fn().mockReturnValue(fake) } as ToolContext;
    const res = await handleToolCall("batch_modify_emails", { account: "a", message_ids: ["m1", "m2"], add_labels: ["Promos"], remove_labels: ["INBOX", "UNREAD"] }, ctx);
    const text = res.content[0].text;
    expect(text).toMatch(/Reversible via undo_bulk_op id=[0-9a-f]{16}/);
    const id = text.match(/id=([0-9a-f]{16})/)![1];

    await handleToolCall("undo_bulk_op", { op_id: id }, ctx);
    expect(fake.batchModifyLabels).toHaveBeenLastCalledWith(["m1", "m2"], ["INBOX", "UNREAD"], ["Promos"]);
  });

  it("logs no transaction when the provider throws", async () => {
    const fake = fakeProvider(vi.fn().mockRejectedValue(new Error("boom")));
    await expect(applyLabelChange(fake, "a", ["m1"], ["X"], [], "cli_modify")).rejects.toThrow("boom");
    expect(listTransactions()).toEqual([]);
  });
});
