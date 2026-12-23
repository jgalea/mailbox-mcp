import { describe, it, expect, vi } from "vitest";
import { handleToolCall, type ToolContext } from "../../src/tools/registry.js";
import "../../src/tools/manage.js";
import "../../src/tools/write.js";

const context = (provider: unknown, clearProviderCache = vi.fn()) =>
  ({ accountManager: { getAccount: vi.fn() } as any, getProvider: vi.fn().mockReturnValue(provider), clearProviderCache }) as unknown as ToolContext;

describe("argument validation", () => {
  const base = { account: "a", to: ["a@example.com"], subject: "s", body: "b" };

  it.each([
    ["a string where an array is expected", { cc: "boss@example.com" }, '"cc" of send_email must be of type array of string items'],
    ["a wrong array item type", { attachments: [1] }, '"attachments" of send_email must be of type array of string items'],
    ["a wrong primitive type", { subject: 5 }, '"subject" of send_email must be of type string'],
    ["a null required value", { body: null }, 'Missing required parameter "body" (string)'],
  ])("refuses %s", async (_case, override, message) => {
    const ctx = context({});
    const res = await handleToolCall("send_email", { ...base, ...override }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain(message);
    expect(ctx.getProvider).not.toHaveBeenCalled();
  });

  it("treats a null optional value as absent", async () => {
    const provider = { findMessageIds: vi.fn().mockResolvedValue([]) };
    await handleToolCall("bulk_trash", { account: "a", query: "x", folder: null, max: null }, context(provider));
    expect(provider.findMessageIds).toHaveBeenCalledWith("x", undefined, undefined);
  });
});

describe("cached provider", () => {
  const failing = (error: Error) => ({ listLabels: vi.fn().mockRejectedValue(error) });

  it("is cleared when a tool handler hits an auth error", async () => {
    const clear = vi.fn();
    const res = await handleToolCall("list_labels", { account: "a" }, context(failing(Object.assign(new Error("invalid_grant"), { code: 401 })), clear));
    expect(res.isError).toBe(true);
    expect(clear).toHaveBeenCalledWith("a");
  });

  it("is kept after other errors", async () => {
    const clear = vi.fn();
    await handleToolCall("list_labels", { account: "a" }, context(failing(new Error("not found")), clear));
    expect(clear).not.toHaveBeenCalled();
  });
});
