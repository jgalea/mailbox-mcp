import { describe, it, expect, beforeEach, vi } from "vitest";
import { appendFileSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MailProvider } from "../src/providers/interface.js";
import { handleToolCall, type ToolContext } from "../src/tools/registry.js";

process.env.MAILBOX_MCP_LOG_DIR = mkdtempSync(join(tmpdir(), "mailbox-mcp-labelops-"));

import "../src/tools/manage.js";
import { applyLabelChange } from "../src/label-ops.js";
import { findTransaction, listTransactions, markReversed, recordTransaction } from "../src/transactions.js";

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

  const many = Array.from({ length: 1500 }, (_, i) => "m" + i);
  const context = (provider: MailProvider) => ({ accountManager: { listAccounts: vi.fn(), getAccount: vi.fn() } as any, getProvider: vi.fn().mockReturnValue(provider) }) as ToolContext;
  const unwritableLog = () => {
    const file = join(process.env.MAILBOX_MCP_LOG_DIR!, "file");
    writeFileSync(file, "");
    process.env.MAILBOX_MCP_LOG_DIR = join(file, "sub");
  };

  it("keeps the applied part undoable when a later chunk fails", async () => {
    const batch = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("backendError"));
    const fake = { type: "gmail", batchModifyLabels: batch, findMessageIds: vi.fn().mockResolvedValue(many) } as unknown as MailProvider;
    const res = await handleToolCall("bulk_modify", { account: "a", query: "in:inbox", remove_labels: ["INBOX"] }, context(fake));
    const [rec] = listTransactions();
    expect(rec.message_ids).toEqual(many.slice(0, 1000));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain(`Stopped partway: at least 1000 of 1500 messages were changed. Undo those with undo_bulk_op id=${rec.id}. Cause: backendError`);
  });

  it("does the same for bulk_trash", async () => {
    const trash = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("backendError"));
    const fake = { type: "gmail", trashMessages: trash, findMessageIds: vi.fn().mockResolvedValue(many) } as unknown as MailProvider;
    const res = await handleToolCall("bulk_trash", { account: "a", query: "x" }, context(fake));
    expect(trash.mock.calls.map((c) => c[0].length)).toEqual([1000, 500]);
    expect(listTransactions()[0].message_ids).toHaveLength(1000);
    expect(res.content[0].text).toContain("Stopped partway: at least 1000 of 1500");
  });

  it("reports success with a warning when the change cannot be logged", async () => {
    unwritableLog();
    const fake = { type: "gmail", batchModifyLabels: vi.fn(), trashMessages: vi.fn(), findMessageIds: vi.fn().mockResolvedValue(["m1"]) } as unknown as MailProvider;
    for (const [name, args] of [["bulk_modify", { query: "x", add_labels: ["A"] }], ["bulk_trash", { query: "x" }], ["batch_modify_emails", { message_ids: ["m1"], add_labels: ["A"] }]] as const) {
      const res = await handleToolCall(name, { account: "a", ...args }, context(fake));
      expect(res.isError, name).toBeUndefined();
      expect(res.content[0].text, name).toContain("Undo is unavailable");
    }
  });

  it("finds and marks an op after the log rotates", () => {
    const log = join(process.env.MAILBOX_MCP_LOG_DIR!, "transactions.jsonl");
    const base = { account: "a", tool: "bulk_modify" as const, query: "", add_labels: ["A"], remove_labels: [] };
    const first = recordTransaction({ ...base, message_ids: ["m1"] });
    appendFileSync(log, "x".repeat(50 * 1024 * 1024) + "\n");
    const second = recordTransaction({ ...base, message_ids: ["m2"] });
    expect(existsSync(log + ".old")).toBe(true);
    expect(listTransactions().map((t) => t.id)).toEqual([second.id, first.id]);
    markReversed(first.id, "undo_bulk_op");
    expect(findTransaction(first.id)?.reversed_by).toBe("undo_bulk_op");
    expect(findTransaction(second.id)?.reversed_at).toBeUndefined();
  });

  it("logs no transaction when the provider throws", async () => {
    const fake = fakeProvider(vi.fn().mockRejectedValue(new Error("boom")));
    await expect(applyLabelChange(fake, "a", ["m1"], ["X"], [], "cli_modify")).rejects.toThrow("boom");
    expect(listTransactions()).toEqual([]);
  });
});
