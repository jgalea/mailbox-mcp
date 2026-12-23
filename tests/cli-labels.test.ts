import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runCli } from "../src/cli.js";
import { UNLOGGED } from "../src/label-ops.js";
import type { AccountConfig } from "../src/accounts.js";
import { GmailProvider } from "../src/providers/gmail.js";
import { ImapProvider } from "../src/providers/imap.js";
import type { MailProvider } from "../src/providers/interface.js";

let dir: string;
let provider: MailProvider;
let output: string[];
let errors: string[];

function configure(config: Partial<AccountConfig> = {}): void {
  writeFileSync(join(dir, "accounts.json"), JSON.stringify({ accounts: { a: { provider: "gmail", email: "me@example.com", ...config } } }));
}

function run(argv: string[], stdin = "") {
  return runCli(argv, { getProvider: async () => provider, print: (l) => { output.push(l); }, printErr: (l) => { errors.push(l); }, readStdin: () => stdin });
}

const summary = (id: string) => ({ id, threadId: `t-${id}`, from: "x@example.net", to: [], subject: "s", snippet: "hi", date: "2026-12-01", labels: ["INBOX"], hasAttachments: false });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mbx-cli-labels-"));
  process.env.MAILBOX_MCP_CONFIG_DIR = dir;
  process.env.MAILBOX_MCP_LOG_DIR = dir;
  configure();
  output = [];
  errors = [];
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
    expect(parsed[0]).toEqual({ id: "m1", threadId: "t-m1", date: "2026-12-01", from: "x@example.net", subject: "s", snippet: "hi", labels: ["INBOX"] });
    expect(provider.searchMessages).toHaveBeenCalledWith("in:inbox", 500);
  });

  it("strips bidi, zero-width and control characters from text fields", async () => {
    vi.mocked(provider.searchMessages).mockResolvedValue([{ ...summary("m1"), subject: "a\u202Eb\u200Bc\u0085d", from: "x\u202E@example.net", snippet: "s\u200B1" }]);
    await run(["search", "a", "q"]);
    const [m] = JSON.parse(output[0]);
    expect(m.subject).toBe("abc?d");
    expect(m.from).toBe("x@example.net");
    expect(m.snippet).toBe("s1");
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

  it("exits 0 and says undo is unavailable when the change cannot be logged", async () => {
    const file = join(dir, "file");
    writeFileSync(file, "");
    process.env.MAILBOX_MCP_LOG_DIR = join(file, "sub");
    expect(await run(["modify", "a", "--add", "Promos"], "m1\n")).toBe(0);
    expect(provider.batchModifyLabels).toHaveBeenCalledTimes(1);
    expect(output.map((l) => JSON.parse(l))).toEqual([{ count: 1 }]);
    expect(errors).toEqual([UNLOGGED]);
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

  it.each([["STARRED"], ["UNREAD"], ["\\Seen"]])("sets %s as a flag on IMAP without creating a folder", async (label) => {
    const imap = {
      list: vi.fn().mockResolvedValue([{ path: "INBOX" }]), mailboxCreate: vi.fn(),
      getMailboxLock: vi.fn().mockResolvedValue({ release: () => {} }),
      messageFlagsAdd: vi.fn().mockResolvedValue(true), messageFlagsRemove: vi.fn().mockResolvedValue(true),
    };
    provider = new ImapProvider(imap as never, {} as never, "me@example.com");
    expect(await run(["modify", "a", "--add", label], "INBOX:1\n")).toBe(0);
    expect(imap.messageFlagsAdd.mock.calls.length + imap.messageFlagsRemove.mock.calls.length).toBe(1);
    expect(imap.mailboxCreate).not.toHaveBeenCalled();
  });

  it.each([
    ["empty stdin", ["modify", "a", "--add", "X"], ""],
    ["1001 ids", ["modify", "a", "--add", "X"], Array.from({ length: 1001 }, (_, i) => `m${i}`).join("\n")],
    ["no add or remove", ["modify", "a"], "m1\n"],
  ])("refuses %s", async (_name, argv, stdin) => {
    const code = await run(argv, stdin);
    expect(code).toBe(1);
    expect(output).toEqual([]);
    expect(errors.join("\n").length).toBeGreaterThan(0);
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

describe("mailbox-mcp search over paged Gmail results", () => {
  function pagedGmail() {
    const ids = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: `g${from + i}` }));
    const list = vi.fn().mockImplementation(async ({ pageToken, maxResults }: { pageToken?: string; maxResults: number }) =>
      pageToken ? { data: { messages: ids(500, 120).slice(0, maxResults) } } : { data: { messages: ids(0, 500).slice(0, maxResults), nextPageToken: "p2" } });
    const get = vi.fn().mockImplementation(async ({ id }: { id: string }) => ({ data: { id, threadId: `t-${id}`, labelIds: ["INBOX"], payload: { headers: [] } } }));
    return { gmail: { users: { messages: { list, get } } }, list };
  }

  const runGmail = (argv: string[], gmail: unknown) =>
    runCli(argv, { getProvider: async () => new GmailProvider(gmail as never), print: (l) => { output.push(l); }, printErr: (l) => { errors.push(l); } });

  it("follows nextPageToken and exits 0 when fewer than --max exist", async () => {
    const { gmail, list } = pagedGmail();
    const code = await runGmail(["search", "a", "in:inbox", "--max", "1000"], gmail);
    expect(code).toBe(0);
    expect(JSON.parse(output[0])).toHaveLength(620);
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[0][0].maxResults).toBe(500);
  });

  it("stops at --max across pages and exits 3", async () => {
    const { gmail, list } = pagedGmail();
    const code = await runGmail(["search", "a", "in:inbox", "--max", "600"], gmail);
    expect(code).toBe(3);
    expect(JSON.parse(output[0])).toHaveLength(600);
    expect(list.mock.calls[1][0].maxResults).toBe(100);
  });
});

describe("Gmail metadata fetch under quota pressure", () => {
  const quotaError = (reason: string, code = 403) => Object.assign(new Error("quota"), { code, errors: [{ reason }] });
  const setup = (get: ReturnType<typeof vi.fn>) => {
    const gmail = { users: { messages: { list: vi.fn().mockResolvedValue({ data: { messages: [{ id: "g1" }] } }), get } } };
    const sleep = vi.fn().mockResolvedValue(undefined);
    return { provider: new GmailProvider(gmail as never, sleep), sleep };
  };
  const ok = { data: { id: "g1", threadId: "t1", labelIds: ["INBOX"], payload: { headers: [] } } };

  it("retries rateLimitExceeded and succeeds on the third call", async () => {
    const get = vi.fn().mockRejectedValueOnce(quotaError("rateLimitExceeded")).mockRejectedValueOnce(quotaError("userRateLimitExceeded")).mockResolvedValue(ok);
    const { provider: p, sleep } = setup(get);
    const found = await p.searchMessages("q", 10);
    expect(found.map((m) => m.id)).toEqual(["g1"]);
    expect(get).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("retries on 429", async () => {
    const get = vi.fn().mockRejectedValueOnce(quotaError("x", 429)).mockResolvedValue(ok);
    const { provider: p } = setup(get);
    expect(await p.searchMessages("q", 10)).toHaveLength(1);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("fails immediately on a non-quota 403", async () => {
    const get = vi.fn().mockRejectedValue(quotaError("forbidden"));
    const { provider: p, sleep } = setup(get);
    await expect(p.searchMessages("q", 10)).rejects.toThrow("quota");
    expect(get).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("gives up after 6 attempts", async () => {
    const get = vi.fn().mockRejectedValue(quotaError("rateLimitExceeded"));
    const { provider: p } = setup(get);
    await expect(p.searchMessages("q", 10)).rejects.toThrow();
    expect(get).toHaveBeenCalledTimes(6);
  });
});

describe("CLI error handling", () => {
  it("prints one line and exits 1 when search throws", async () => {
    vi.mocked(provider.searchMessages).mockRejectedValue(new Error("boom\n    at stack"));
    expect(await run(["search", "a", "q"])).toBe(1);
    expect(output).toEqual([]);
    expect(errors).toEqual(["search failed: boom"]);
  });

  it("prints one line and exits 1 when modify throws", async () => {
    vi.mocked(provider.batchModifyLabels).mockRejectedValue(new Error("nope"));
    expect(await run(["modify", "a", "--add", "Promos"], "m1\n")).toBe(1);
    expect(output).toEqual([]);
    expect(errors).toEqual(["modify failed: nope"]);
  });
});

describe("argument validation", () => {
  it.each([
    ["flag value that is a flag", ["modify", "a", "--add", "--remove", "INBOX"], "m1\n"],
    ["unknown flag", ["modify", "a", "--rmove", "INBOX,UNREAD"], "m1\n"],
    ["extra positional on modify", ["modify", "a", "b", "--add", "X"], "m1\n"],
    ["unknown flag on search", ["search", "a", "q", "--limit", "5"], ""],
    ["extra positional on search", ["search", "a", "q", "extra"], ""],
  ])("rejects %s with exit 2", async (_n, argv, stdin) => {
    expect(await run(argv, stdin)).toBe(2);
    expect(output).toEqual([]);
    expect(errors.join("\n")).toMatch(/Usage:/);
    expect(provider.batchModifyLabels).not.toHaveBeenCalled();
    expect(provider.createLabel).not.toHaveBeenCalled();
    expect(provider.searchMessages).not.toHaveBeenCalled();
  });
});

describe("search --ids-only", () => {
  function pagedGmail() {
    const ids = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: `g${from + i}`, threadId: `t${from + i}` }));
    const list = vi.fn().mockImplementation(async ({ pageToken, maxResults }: { pageToken?: string; maxResults: number }) =>
      pageToken ? { data: { messages: ids(500, 120).slice(0, maxResults) } } : { data: { messages: ids(0, 500).slice(0, maxResults), nextPageToken: "p2" } });
    const get = vi.fn();
    return { gmail: { users: { messages: { list, get } } }, list, get };
  }
  const runGmail = (argv: string[], gmail: unknown) =>
    runCli(argv, { getProvider: async () => new GmailProvider(gmail as never), print: (l) => { output.push(l); }, printErr: (l) => { errors.push(l); } });

  it("returns only id and threadId and never fetches metadata", async () => {
    const { gmail, get } = pagedGmail();
    const code = await runGmail(["search", "a", "in:inbox", "--max", "3", "--ids-only"], gmail);
    expect(JSON.parse(output[0])).toEqual([{ id: "g0", threadId: "t0" }, { id: "g1", threadId: "t1" }, { id: "g2", threadId: "t2" }]);
    expect(code).toBe(3);
    expect(get).not.toHaveBeenCalled();
  });

  it("pages across two list calls and exits 0 below the cap", async () => {
    const { gmail, list, get } = pagedGmail();
    const code = await runGmail(["search", "a", "in:inbox", "--max", "1000", "--ids-only"], gmail);
    expect(code).toBe(0);
    expect(JSON.parse(output[0])).toHaveLength(620);
    expect(list).toHaveBeenCalledTimes(2);
    expect(get).not.toHaveBeenCalled();
  });

  it("exits 3 at the cap across pages", async () => {
    const { gmail, list } = pagedGmail();
    const code = await runGmail(["search", "a", "in:inbox", "--ids-only", "--max", "600"], gmail);
    expect(code).toBe(3);
    expect(JSON.parse(output[0])).toHaveLength(600);
    expect(list.mock.calls[1][0].maxResults).toBe(100);
  });

  it("accepts --ids-only before the positionals and still rejects unknown flags", async () => {
    const { gmail } = pagedGmail();
    expect(await runGmail(["search", "--ids-only", "a", "q", "--max", "2"], gmail)).toBe(3);
    expect(await runGmail(["search", "a", "q", "--ids"], gmail)).toBe(2);
  });

  it("falls back to searchMessages for providers without findMessageRefs", async () => {
    const code = await run(["search", "a", "in:inbox", "--ids-only"]);
    expect(code).toBe(0);
    expect(JSON.parse(output[0])).toEqual([{ id: "m1", threadId: "t-m1" }, { id: "m2", threadId: "t-m2" }]);
  });
});

describe("Gmail retries", () => {
  const httpError = (status: number, reason?: string, message = "err") => Object.assign(new Error(message), { code: status, errors: reason ? [{ reason }] : [] });
  const okList = { data: { messages: [{ id: "g1", threadId: "t1" }] } };

  it("retries 400 failedPrecondition twice then succeeds", async () => {
    const list = vi.fn().mockRejectedValueOnce(httpError(400, "failedPrecondition")).mockRejectedValueOnce(httpError(400, undefined, "Precondition check failed.")).mockResolvedValue(okList);
    const sleep = vi.fn().mockResolvedValue(undefined);
    const p = new GmailProvider({ users: { messages: { list } } } as never, sleep);
    expect(await p.findMessageRefs("q")).toEqual([{ id: "g1", threadId: "t1" }]);
    expect(list).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("retries a quota error on a list page", async () => {
    const list = vi.fn().mockRejectedValueOnce(httpError(429)).mockResolvedValue(okList);
    const p = new GmailProvider({ users: { messages: { list } } } as never, vi.fn().mockResolvedValue(undefined));
    expect(await p.findMessageIds("q")).toEqual(["g1"]);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("does not retry other 400 errors", async () => {
    const list = vi.fn().mockRejectedValue(httpError(400, "invalidArgument", "bad"));
    const p = new GmailProvider({ users: { messages: { list } } } as never, vi.fn().mockResolvedValue(undefined));
    await expect(p.findMessageIds("q")).rejects.toThrow("bad");
    expect(list).toHaveBeenCalledTimes(1);
  });
});
