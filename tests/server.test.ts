import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountManager } from "../src/accounts.js";

const h = vi.hoisted(() => ({ createProvider: vi.fn(), transport: undefined as any }));

vi.mock("../src/provider-factory.js", () => ({ createProvider: h.createProvider }));
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: class {
    sent: any[] = [];
    onmessage?: (m: any) => void;
    constructor() { h.transport = this; }
    async start() {}
    async close() {}
    async send(m: any) { this.sent.push(m); }
  },
}));

const CAPS = { threads: true };

describe("provider cache", () => {
  let dir: string;
  let argv: string[];
  let nextId = 1;
  const rpc = async (method: string, params: any) => {
    const id = nextId++;
    h.transport.onmessage({ jsonrpc: "2.0", id, method, params });
    await vi.waitFor(() => expect(h.transport.sent.some((m: any) => m.id === id)).toBe(true));
    return h.transport.sent.find((m: any) => m.id === id);
  };
  const listLabels = () => rpc("tools/call", { name: "list_labels", arguments: { account: "work" } });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "mailbox-mcp-server-"));
    vi.stubEnv("MAILBOX_MCP_CONFIG_DIR", dir);
    vi.stubEnv("HOME", dir);
    new AccountManager(dir).addAccount("work", { provider: "gmail", email: "w@example.com" });
    argv = process.argv;
    process.argv = argv.slice(0, 2);
    vi.spyOn(console, "error").mockImplementation(() => {});
    h.createProvider.mockReset();
    vi.resetModules();
    await import("../src/server.js");
    await vi.waitFor(() => expect(h.transport?.onmessage).toBeTypeOf("function"));
    await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  });
  afterEach(() => {
    process.argv = argv;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("parallel first calls share one connection", async () => {
    h.createProvider.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return { type: "imap", capabilities: CAPS, listLabels: vi.fn().mockResolvedValue([]) };
    });
    await Promise.all([listLabels(), listLabels(), listLabels()]);
    expect(h.createProvider).toHaveBeenCalledTimes(1);
  });

  it("does not cache a failed connection attempt", async () => {
    h.createProvider
      .mockRejectedValueOnce(new Error("connect failed"))
      .mockResolvedValue({ type: "gmail", capabilities: CAPS, listLabels: vi.fn().mockResolvedValue([{ id: "INBOX", name: "INBOX", type: "system" }]) });
    expect((await listLabels()).result.isError).toBe(true);
    expect((await listLabels()).result.content[0].text).toContain("INBOX");
  });

  it("drops the client after invalid_grant so the next call picks up fresh tokens", async () => {
    h.createProvider
      .mockResolvedValueOnce({ type: "gmail", capabilities: CAPS, listLabels: vi.fn().mockRejectedValue(new Error("invalid_grant")) })
      .mockResolvedValue({ type: "gmail", capabilities: CAPS, listLabels: vi.fn().mockResolvedValue([{ id: "INBOX", name: "INBOX", type: "system" }]) });
    expect((await listLabels()).result.isError).toBe(true);
    expect((await listLabels()).result.content[0].text).toContain("INBOX");
  });
});
