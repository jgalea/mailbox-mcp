import { beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { ImapProvider } from "../../src/providers/imap.js";
import { JmapProvider } from "../../src/providers/jmap.js";
import { handleToolCall } from "../../src/tools/registry.js";
import "../../src/tools/manage.js";
import "../../src/tools/write.js";
import { listTransactions } from "../../src/transactions.js";

const store = createRequire(import.meta.url)("imapflow/lib/commands/store.js");
const ctx = (p: any, config: any = {}) => ({ accountManager: { listAccounts: () => ({ a: config }), getAccount: () => config }, getProvider: async () => p }) as any;
const lock = { getMailboxLock: async () => ({ release() {} }) };

beforeEach(() => {
  process.env.MAILBOX_MCP_LOG_DIR = mkdtempSync(join(tmpdir(), "mailbox-mcp-partial-"));
  mockFetch.mockReset();
});

// Stateful JMAP server: one account, real patch semantics.
function jmapServer(emails: Record<string, any>, identities = ["me@example.com"]) {
  const boxes = [["in","Inbox","inbox"],["arch","Archive","archive"],["dr","Drafts","drafts"],["se","Sent","sent"],["tr","Trash","trash"],["wk","Work",null]].map(([id,name,role]) => ({ id, name, role }));
  const calls: any[] = [];
  mockFetch.mockImplementation(async (url: string, init: any) => {
    if (url.includes("well-known")) return { ok: true, json: async () => ({ apiUrl: "https://jmap.example.com/api", downloadUrl: "https://jmap.example.com/d/{accountId}/{blobId}/{name}", uploadUrl: "https://jmap.example.com/u/{accountId}/", primaryAccounts: { "urn:ietf:params:jmap:mail": "u" } }) };
    const out: any[] = [];
    for (const [name, a, id] of JSON.parse(init.body).methodCalls) {
      calls.push([name, a]);
      if (name === "Mailbox/get") out.push([name, { list: boxes }, id]);
      else if (name === "Mailbox/query") out.push([name, { ids: boxes.filter((b) => b.role === a.filter.role).map((b) => b.id) }, id]);
      else if (name === "Identity/get") out.push([name, { list: identities.map((email, i) => ({ id: "i" + i, email })) }, id]);
      else if (name === "Email/get") out.push([name, { list: (a.ids ?? []).filter((i: string) => emails[i]).map((i: string) => ({ id: i, ...emails[i] })) }, id]);
      else if (name === "Email/set") {
        const updated: any = {}, notUpdated: any = {}, created: any = {};
        for (const [i, patch] of Object.entries<any>(a.update ?? {})) {
          if (!emails[i]) { notUpdated[i] = { type: "notFound" }; continue; }
          for (const [k, v] of Object.entries<any>(patch)) {
            const [root, key] = k.split("/");
            if (!key) emails[i][root] = v; else if (v === null) delete emails[i][root][key]; else emails[i][root][key] = v;
          }
          updated[i] = null;
        }
        for (const [k, v] of Object.entries<any>(a.create ?? {})) { emails["new1"] = v; created[k] = { id: "new1" }; }
        out.push([name, { updated, notUpdated, created }, id]);
      } else if (name === "EmailSubmission/set") out.push([name, { created: { sub0: { id: "s" } } }, id]);
    }
    return { ok: true, json: async () => ({ methodResponses: out }) };
  });
  return calls;
}
const jmap = () => new JmapProvider("jmap.example.com", "me@example.com", "u", "p");

describe("changes that stop inside a batch", () => {
  it("records the IMAP messages changed before a refusal, and undo reverses them", async () => {
    let n = 0;
    const imap: any = { ...lock, messageFlagsAdd: vi.fn(async () => ++n <= 500), messageFlagsRemove: vi.fn(async () => true) };
    const provider = new ImapProvider(imap, {} as any, "me@example.com");
    const ids = Array.from({ length: 800 }, (_, i) => "INBOX:" + (i + 1));
    const res = await handleToolCall("batch_modify_emails", { account: "a", message_ids: ids, add_labels: ["STARRED"] }, ctx(provider));
    const [tx] = listTransactions();
    expect(tx.message_ids).toEqual(ids.slice(0, 500));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain(`at least 500 of 800 messages were changed. Undo those with undo_bulk_op id=${tx.id}`);
    await handleToolCall("undo_bulk_op", { op_id: tx.id }, ctx(provider));
    expect(imap.messageFlagsRemove).toHaveBeenCalledTimes(500);
  });

  it("counts an IMAP message whose second flag change was refused", async () => {
    const imap: any = { ...lock, messageFlagsAdd: async () => true, messageFlagsRemove: async () => false };
    await handleToolCall("batch_modify_emails", { account: "a", message_ids: ["INBOX:1", "INBOX:2"], add_labels: ["STARRED", "UNREAD"] }, ctx(new ImapProvider(imap, {} as any, "me@example.com")));
    expect(listTransactions()[0].message_ids).toEqual(["INBOX:1"]);
  });

  it("records the JMAP messages the server did change", async () => {
    const e: any = { m1: { mailboxIds: { in: true }, keywords: {} }, m2: { mailboxIds: { in: true }, keywords: {} } };
    jmapServer(e);
    const res = await handleToolCall("batch_modify_emails", { account: "a", message_ids: ["m1", "gone", "m2"], add_labels: ["STARRED"] }, ctx(jmap()));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("gone: notFound");
    expect(listTransactions()[0].message_ids).toEqual(["m1", "m2"]);
  });
});

describe("JMAP messages in a single mailbox", () => {
  it("undo of remove INBOX puts archived messages back where they were, and leaves the others alone", async () => {
    const e: any = { m1: { mailboxIds: { in: true }, keywords: {} }, m2: { mailboxIds: { in: true, wk: true }, keywords: {} }, m3: { mailboxIds: { in: true, arch: true }, keywords: {} } };
    const before = structuredClone(e);
    jmapServer(e);
    const provider = jmap();
    await handleToolCall("batch_modify_emails", { account: "a", message_ids: ["m1", "m2", "m3"], remove_labels: ["INBOX"] }, ctx(provider));
    expect(e.m1.mailboxIds).toEqual({ arch: true });
    expect(e.m2.mailboxIds).toEqual({ wk: true });
    const res = await handleToolCall("undo_bulk_op", { op_id: listTransactions()[0].id }, ctx(provider));
    expect(res.isError).toBeUndefined();
    expect(e).toEqual(before);
  });

  it("refuses to take a message out of the archive when that is its only mailbox", async () => {
    const e: any = { m1: { mailboxIds: { arch: true }, keywords: {} } };
    jmapServer(e);
    const res = await handleToolCall("modify_email", { account: "a", message_id: "m1", remove_labels: ["Archive"] }, ctx(jmap()));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("No changes were made");
  });
});

describe("sending", () => {
  it("a JMAP draft without from uses the identity send uses, so it can be sent", async () => {
    jmapServer({}, ["real@example.com"]);
    const provider = jmap();
    const id = await provider.createDraft(["b@example.net"], "s", "b");
    await expect(provider.sendDraft(id)).resolves.toBe(id);
  });

  it("a send some recipients were refused on counts as sent and names them", async () => {
    const smtp: any = { sendMail: async () => ({ messageId: "<x>", accepted: ["a@example.net"], rejected: ["b@example.net"] }) };
    const res = await handleToolCall("send_email", { account: "a", to: ["a@example.net", "b@example.net"], subject: "s", body: "b", confirm_new_recipient: true }, ctx(new ImapProvider(lock as any, smtp, "me@example.com")));
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toMatch(/^Email sent\. Message ID: <x>/);
    expect(res.content[0].text).toMatch(/refused these recipients.*: b@example\.net\..*do not send it to everyone again/);
    const log = join(process.env.MAILBOX_MCP_LOG_DIR!, "sends.jsonl");
    expect(existsSync(log) && readFileSync(log, "utf-8")).toContain("b@example.net");
  });
});

it("IMAP refuses a flag the mailbox cannot store, before changing anything", async () => {
  const sent: any[] = [];
  const mailbox = { permanentFlags: new Set(["\\Seen", "\\Flagged"]) };
  const connection: any = { state: 3, states: { SELECTED: 3 }, capabilities: new Map(), enabled: new Set(), mailbox, log: { warn() {} }, exec: async (_: string, a: any) => { sent.push(a); return { next() {} }; } };
  const imap: any = { ...lock, mailbox, messageFlagsAdd: (uid: number, flags: string[], o: any) => store(connection, String(uid), flags, { operation: "add", ...o }) };
  const provider = new ImapProvider(imap, {} as any, "me@example.com");
  await expect(provider.modifyLabels("INBOX:1", ["STARRED", "Project"], [])).rejects.toThrow("cannot store Project");
  expect(sent).toEqual([]);
  await provider.modifyLabels("INBOX:1", ["STARRED"], []);
  mailbox.permanentFlags.add("\\*");
  await provider.modifyLabels("INBOX:1", ["Project"], []);
  expect(sent).toHaveLength(2);
});
