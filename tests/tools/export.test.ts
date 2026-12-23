import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { handleToolCall, type ToolContext } from "../../src/tools/registry.js";
import "../../src/tools/export.js";

describe("export_thread", () => {
  const dir = mkdtempSync("/tmp/mailbox-mcp-export-");
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const run = (exportMessage: (id: string) => Promise<unknown>) => {
    const provider = { type: "gmail", capabilities: { threads: true }, readThread: vi.fn().mockResolvedValue({ id: "t", messages: [{ id: "e1" }, { id: "e2" }, { id: "e3" }] }), exportMessage };
    const ctx = { accountManager: { getAccount: vi.fn() } as any, getProvider: vi.fn().mockReturnValue(provider) } as unknown as ToolContext;
    return handleToolCall("export_thread", { account: "a", thread_id: "t", save_to: dir }, ctx);
  };

  it("lists what it wrote and what failed when one message cannot be exported", async () => {
    const res = await run(async (id) => {
      if (id === "e2") throw new Error("backendError");
      return { filename: id + ".eml", data: Buffer.from("raw") };
    });
    expect(readdirSync(dir).sort()).toEqual(["e1.eml", "e3.eml"]);
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toContain("e1.eml");
    expect(res.content[0].text).toContain("Failed to export 1:\ne2: backendError");
  });

  it("is an error when nothing could be exported", async () => {
    const res = await run(async () => { throw new Error("backendError"); });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("backendError");
  });
});
