import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runCli } from "../src/cli.js";
import type { AccountConfig } from "../src/accounts.js";
import type { MailProvider } from "../src/providers/interface.js";

let dir: string;
let provider: MailProvider;
let output: string[];

function configure(config: Partial<AccountConfig> = {}): void {
  writeFileSync(join(dir, "accounts.json"), JSON.stringify({ accounts: { a: { provider: "gmail", email: "me@example.com", ...config } } }));
}

function run(argv: string[], stdin = "") {
  return runCli(argv, { getProvider: async () => provider, print: (l) => { output.push(l); }, readStdin: () => stdin });
}

const summary = (id: string) => ({ id, threadId: `t-${id}`, from: "x@example.net", to: [], subject: "s", snippet: "", date: "2026-12-01", labels: ["INBOX"], hasAttachments: false });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mbx-cli-labels-"));
  process.env.MAILBOX_MCP_CONFIG_DIR = dir;
  process.env.MAILBOX_MCP_LOG_DIR = dir;
  configure();
  output = [];
  provider = {
    searchMessages: vi.fn().mockResolvedValue([summary("m1"), summary("m2")]),
    listLabels: vi.fn().mockResolvedValue([{ id: "INBOX", name: "INBOX", type: "system" }, { id: "UNREAD", name: "UNREAD", type: "system" }, { id: "L1", name: "Promos", type: "user" }]),
    createLabel: vi.fn().mockResolvedValue({ id: "L2", name: "New", type: "user" }),
    batchModifyLabels: vi.fn().mockResolvedValue(undefined),
  } as unknown as MailProvider;
});

afterEach(() => {
  delete process.env.MAILBOX_MCP_CONFIG_DIR;
  delete process.env.MAILBOX_MCP_LOG_DIR;
  rmSync(dir, { recursive: true, force: true });
});

describe("mailbox-mcp search", () => {
  it("prints JSON summaries", async () => {
    const code = await run(["search", "a", "in:inbox"]);
    expect(code).toBe(0);
    expect(output).toHaveLength(1);
    const parsed = JSON.parse(output[0]);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual({ id: "m1", threadId: "t-m1", date: "2026-12-01", from: "x@example.net", subject: "s", labels: ["INBOX"] });
    expect(provider.searchMessages).toHaveBeenCalledWith("in:inbox", 500);
  });

  it("exits 3 at the cap", async () => {
    const code = await run(["search", "a", "in:inbox", "--max", "2"]);
    expect(code).toBe(3);
    expect(JSON.parse(output[0])).toHaveLength(2);
  });
});

describe("mailbox-mcp modify", () => {
  it("applies ids from stdin and logs", async () => {
    const code = await run(["modify", "a", "--add", "Promos", "--remove", "INBOX,UNREAD"], "m1\nm2\n");
    expect(code).toBe(0);
    expect(provider.batchModifyLabels).toHaveBeenCalledTimes(1);
    expect(provider.batchModifyLabels).toHaveBeenCalledWith(["m1", "m2"], ["Promos"], ["INBOX", "UNREAD"]);
    expect(output).toHaveLength(1);
    const out = JSON.parse(output[0]);
    expect(out.tx).toMatch(/^[0-9a-f]{16}$/);
    expect(out.count).toBe(2);
  });

  it("creates a missing add label before modifying", async () => {
    const order: string[] = [];
    vi.mocked(provider.createLabel).mockImplementation(async () => { order.push("create"); return { id: "L2", name: "New", type: "user" }; });
    vi.mocked(provider.batchModifyLabels).mockImplementation(async () => { order.push("modify"); });
    const code = await run(["modify", "a", "--add", "New,INBOX,promos"], "m1\n");
    expect(code).toBe(0);
    expect(provider.createLabel).toHaveBeenCalledTimes(1);
    expect(provider.createLabel).toHaveBeenCalledWith("New");
    expect(order).toEqual(["create", "modify"]);
  });

  it.each([
    ["empty stdin", ["modify", "a", "--add", "X"], ""],
    ["5001 ids", ["modify", "a", "--add", "X"], Array.from({ length: 5001 }, (_, i) => `m${i}`).join("\n")],
    ["no add or remove", ["modify", "a"], "m1\n"],
  ])("refuses %s", async (_name, argv, stdin) => {
    const code = await run(argv, stdin);
    expect(code).toBe(1);
    expect(output.join("\n").length).toBeGreaterThan(0);
    expect(provider.batchModifyLabels).not.toHaveBeenCalled();
    expect(provider.createLabel).not.toHaveBeenCalled();
  });

  it.each([["readOnly"], ["draftsOnly"]])("refuses %s account", async (flag) => {
    configure({ [flag]: true });
    const code = await run(["modify", "a", "--add", "X"], "m1\n");
    expect(code).toBe(1);
    expect(provider.batchModifyLabels).not.toHaveBeenCalled();
    expect(provider.createLabel).not.toHaveBeenCalled();
  });
});
