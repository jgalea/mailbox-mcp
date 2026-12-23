import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequire } from "node:module";
import { createTransport } from "nodemailer";
import { ImapProvider } from "../../src/providers/imap.js";
import { checkOutgoing } from "../../src/security/send-guard.js";

function createMockImapClient() {
  return {
    connect: vi.fn(),
    logout: vi.fn(),
    search: vi.fn(),
    fetch: vi.fn(),
    fetchOne: vi.fn(),
    fetchAll: vi.fn(),
    download: vi.fn(),
    messageDelete: vi.fn(),
    messageFlagsAdd: vi.fn(),
    messageFlagsRemove: vi.fn(),
    messageMove: vi.fn(),
    mailboxCreate: vi.fn(),
    mailboxDelete: vi.fn(),
    list: vi.fn(),
    mailboxOpen: vi.fn(),
    append: vi.fn(),
    getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
    on: vi.fn(),
    mailbox: { exists: 0, unseen: 0 },
  };
}

function createMockTransport() {
  return {
    sendMail: vi.fn().mockResolvedValue({ messageId: "<test@example.com>" }),
  };
}

describe("ImapProvider", () => {
  let mockImap: ReturnType<typeof createMockImapClient>;
  let mockTransport: ReturnType<typeof createMockTransport>;
  let provider: ImapProvider;

  beforeEach(() => {
    mockImap = createMockImapClient();
    mockTransport = createMockTransport();
    provider = new ImapProvider(mockImap as any, mockTransport as any, "test@example.com");
  });

  it("has correct type and capabilities", () => {
    expect(provider.type).toBe("imap");
    expect(provider.capabilities.threads).toBe(false);
    expect(provider.capabilities.filters).toBe(false);
    expect(provider.capabilities.attachments).toBe(true);
    expect(provider.capabilities.inboxSummary).toBe(true);
  });

  it("searchMessages queries IMAP and returns summaries", async () => {
    mockImap.search.mockResolvedValue([1, 2]);
    mockImap.fetchAll.mockResolvedValue([
      {
        uid: 1,
        envelope: {
          from: [{ address: "sender@example.com", name: "Sender" }],
          to: [{ address: "me@example.com", name: "Me" }],
          subject: "Test email",
          date: new Date("2026-03-27T10:00:00Z"),
          messageId: "<abc@example.com>",
        },
        flags: new Set(),
        bodyStructure: { childNodes: [] },
      },
    ]);

    const results = await provider.searchMessages("Test");
    expect(results).toHaveLength(1);
    expect(results[0].from).toContain("sender@example.com");
    expect(results[0].subject).toBe("Test email");
  });

  it("sendMessage uses SMTP transport", async () => {
    const id = await provider.sendMessage(["recipient@example.com"], "Hello", "Body text");
    expect(mockTransport.sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        from: "test@example.com",
        to: "recipient@example.com",
        subject: "Hello",
      })
    );
    expect(id).toContain("test@example.com");
  });

  it("listLabels returns IMAP folders as labels", async () => {
    mockImap.list.mockResolvedValue([
      { path: "INBOX", specialUse: "\\Inbox", flags: new Set() },
      { path: "Sent", specialUse: "\\Sent", flags: new Set() },
      { path: "Work", specialUse: undefined, flags: new Set() },
    ]);

    const labels = await provider.listLabels();
    expect(labels).toHaveLength(3);
    expect(labels[0]).toEqual({ id: "INBOX", name: "INBOX", type: "system" });
    expect(labels[2]).toEqual({ id: "Work", name: "Work", type: "user" });
  });

  it("trashMessages uses discovered trash folder", async () => {
    mockImap.list.mockResolvedValue([
      { path: "INBOX", specialUse: "\\Inbox" },
      { path: "Trash", specialUse: "\\Trash" },
    ]);
    mockImap.messageMove.mockResolvedValue(true);

    await provider.trashMessages(["1", "2", "3"]);
    expect(mockImap.messageMove).toHaveBeenCalledWith(1, "Trash", { uid: true });
    expect(mockImap.messageMove).toHaveBeenCalledWith(2, "Trash", { uid: true });
    expect(mockImap.messageMove).toHaveBeenCalledWith(3, "Trash", { uid: true });
  });

  it("trashMessages falls back to standard Trash folder name when no specialUse match", async () => {
    mockImap.list.mockResolvedValue([
      { path: "INBOX", specialUse: "\\Inbox" },
    ]);
    mockImap.messageMove.mockResolvedValue(true);

    await provider.trashMessages(["5"]);
    expect(mockImap.messageMove).toHaveBeenCalledWith(5, "Trash", { uid: true });
  });

  it("trashMessages processes sequentially", async () => {
    mockImap.list.mockResolvedValue([{ path: "[Gmail]/Trash", specialUse: "\\Trash" }]);
    const order: number[] = [];
    mockImap.messageMove.mockImplementation(async (uid: any) => {
      order.push(typeof uid === "string" ? parseInt(uid) : uid);
      return true;
    });

    await provider.trashMessages(["1", "2", "3"]);
    expect(order).toEqual([1, 2, 3]);
  });

  it("createDraft uses discovered drafts folder", async () => {
    mockImap.list.mockResolvedValue([
      { path: "INBOX", specialUse: "\\Inbox" },
      { path: "Drafts", specialUse: "\\Drafts" },
    ]);
    mockImap.append.mockResolvedValue(undefined);

    const id = await provider.createDraft(["a@b.com"], "Test subject", "Draft body");
    expect(id).toMatch(/^draft-/);
    expect(mockImap.getMailboxLock).toHaveBeenCalledWith("Drafts");
    expect(mockImap.append).toHaveBeenCalledWith("Drafts", expect.any(Buffer), ["\\Draft"]);
  });

  describe("reply threading", () => {
    const original = {
      uid: 7,
      envelope: { messageId: "<orig@example.net>", from: [{ address: "sender@example.net" }], to: [{ address: "test@example.com" }], subject: "Hello", date: new Date(0) },
      flags: new Set(),
      bodyStructure: undefined,
      headers: Buffer.from("References: <a@example.net>\r\n <b@example.net>\r\nSubject: Hello\r\n"),
    };

    it("createDraft with inReplyTo writes In-Reply-To and References", async () => {
      mockImap.list.mockResolvedValue([{ path: "Drafts", specialUse: "\\Drafts" }]);
      mockImap.fetchOne.mockResolvedValue(original);
      await provider.createDraft(["sender@example.net"], "Re: Hello", "body", { inReplyTo: "INBOX:7" });
      expect(mockImap.fetchOne).toHaveBeenCalledWith(7, expect.objectContaining({ envelope: true }), { uid: true });
      const raw = (mockImap.append.mock.calls[0][1] as Buffer).toString("utf-8");
      expect(raw).toContain("In-Reply-To: <orig@example.net>");
      expect(raw).toContain("References: <a@example.net> <b@example.net> <orig@example.net>");
    });

    it("createDraft without inReplyTo adds no threading headers", async () => {
      mockImap.list.mockResolvedValue([{ path: "Drafts", specialUse: "\\Drafts" }]);
      await provider.createDraft(["a@b.com"], "s", "body");
      const raw = (mockImap.append.mock.calls[0][1] as Buffer).toString("utf-8");
      expect(raw).not.toMatch(/In-Reply-To|References/);
    });

    it("References falls back to the original Message-ID when the original has none", async () => {
      mockImap.list.mockResolvedValue([{ path: "Drafts", specialUse: "\\Drafts" }]);
      mockImap.fetchOne.mockResolvedValue({ ...original, headers: undefined });
      await provider.createDraft(["sender@example.net"], "Re: Hello", "body", { inReplyTo: "INBOX:7" });
      const raw = (mockImap.append.mock.calls[0][1] as Buffer).toString("utf-8");
      expect(raw).toContain("References: <orig@example.net>\r\n");
    });

    it("replyToMessage sends with In-Reply-To and References", async () => {
      mockImap.fetchOne.mockResolvedValue(original);
      await provider.replyToMessage("INBOX:7", "thanks");
      expect(mockTransport.sendMail).toHaveBeenCalledWith(expect.objectContaining({
        subject: "Re: Hello",
        inReplyTo: "<orig@example.net>",
        references: "<a@example.net> <b@example.net> <orig@example.net>",
      }));
    });
  });

  it("createDraft falls back to standard Drafts folder name when no specialUse match", async () => {
    mockImap.list.mockResolvedValue([{ path: "INBOX", specialUse: "\\Inbox" }]);
    mockImap.append.mockResolvedValue(undefined);

    await provider.createDraft([], "subj", "body");
    expect(mockImap.append).toHaveBeenCalledWith("Drafts", expect.any(Buffer), ["\\Draft"]);
  });

  it("findSpecialFolder caches results to avoid repeated list calls", async () => {
    mockImap.list.mockResolvedValue([{ path: "[Gmail]/Trash", specialUse: "\\Trash" }]);
    mockImap.messageMove.mockResolvedValue(true);

    // Call trashMessages twice — list should only be called once due to cache
    await provider.trashMessages(["1"]);
    await provider.trashMessages(["2"]);
    expect(mockImap.list).toHaveBeenCalledTimes(1);
  });

  it("trashMessages locks the source folder encoded in compound message ids", async () => {
    mockImap.list.mockResolvedValue([
      { path: "INBOX", specialUse: "\\Inbox" },
      { path: "Trash", specialUse: "\\Trash" },
    ]);
    mockImap.messageMove.mockResolvedValue(true);

    await provider.trashMessages(["Sent:42", "Archive:99"]);
    // Each source folder should have been locked exactly once.
    const lockedFolders = mockImap.getMailboxLock.mock.calls.map(([folder]: any) => folder);
    expect(lockedFolders).toContain("Sent");
    expect(lockedFolders).toContain("Archive");
    expect(mockImap.messageMove).toHaveBeenCalledWith(42, "Trash", { uid: true });
    expect(mockImap.messageMove).toHaveBeenCalledWith(99, "Trash", { uid: true });
  });

  it("modifyLabels passes unknown labels through as IMAP keywords", async () => {
    // Per RFC 3501 §2.3.2, server- and user-defined keywords are valid
    // alongside the system flags. We pass them through rather than throwing
    // so workflows depending on custom keywords (e.g. "$Junk", project tags)
    // keep working. The previous behaviour threw on anything not in the
    // system-flag set.
    await provider.modifyLabels("INBOX:7", ["Work"], ["Personal"]);
    expect(mockImap.messageFlagsAdd).toHaveBeenCalledWith(7, ["Work"], { uid: true });
    expect(mockImap.messageFlagsRemove).toHaveBeenCalledWith(7, ["Personal"], { uid: true });
  });

  it("modifyLabels normalises known flag names to canonical title case", async () => {
    await provider.modifyLabels("INBOX:5", ["Seen", "ANSWERED"], ["FLAGGED", "\\Draft"]);
    // Title case regardless of input casing; the leading backslash is added
    // when missing and preserved when present.
    expect(mockImap.messageFlagsAdd).toHaveBeenCalledWith(5, ["\\Seen", "\\Answered"], { uid: true });
    expect(mockImap.messageFlagsRemove).toHaveBeenCalledWith(5, ["\\Flagged", "\\Draft"], { uid: true });
  });

  it("modifyLabels translates UNREAD by inverting against \\Seen", async () => {
    // UNREAD is the logical inverse of \Seen (RFC 3501 §2.3.2): there is no
    // \Unseen flag. Adding UNREAD means removing \Seen, removing UNREAD
    // means adding \Seen. Crossing these so the abstraction matches Gmail's
    // UNREAD vocabulary.
    await provider.modifyLabels("INBOX:9", ["UNREAD"], []);
    expect(mockImap.messageFlagsRemove).toHaveBeenCalledWith(9, ["\\Seen"], { uid: true });
    expect(mockImap.messageFlagsAdd).not.toHaveBeenCalled();
  });

  it("modifyLabels translates remove-UNREAD into add \\Seen", async () => {
    await provider.modifyLabels("INBOX:9", [], ["UNREAD"]);
    expect(mockImap.messageFlagsAdd).toHaveBeenCalledWith(9, ["\\Seen"], { uid: true });
    expect(mockImap.messageFlagsRemove).not.toHaveBeenCalled();
  });

  it("modifyLabels maps STARRED to \\Flagged for Gmail parity", async () => {
    // Gmail's cross-provider star vocabulary is STARRED; on IMAP the
    // equivalent is the \Flagged system flag. Mapping here so callers using
    // the abstraction (markRead/starMessage on a generic MailProvider) work
    // the same against both providers.
    await provider.modifyLabels("INBOX:11", ["STARRED"], []);
    expect(mockImap.messageFlagsAdd).toHaveBeenCalledWith(11, ["\\Flagged"], { uid: true });
  });

  it("modifyLabels handles a mix of standard, inverted, custom and Gmail-style names", async () => {
    await provider.modifyLabels("INBOX:13", ["UNREAD", "STARRED", "$Important"], ["Seen", "Project-X"]);
    // UNREAD adds → \Seen remove; STARRED adds → \Flagged add; $Important stays as-is.
    // remove Seen → \Seen remove (joins the UNREAD result); Project-X passes through.
    expect(mockImap.messageFlagsAdd).toHaveBeenCalledWith(13, ["\\Flagged", "$Important"], { uid: true });
    expect(mockImap.messageFlagsRemove).toHaveBeenCalledWith(13, ["\\Seen", "\\Seen", "Project-X"], { uid: true });
  });

  it("searchMessages with empty query uses recent-UID fallback instead of searching", async () => {
    mockImap.mailbox.exists = 3;
    mockImap.fetch.mockImplementation(async function* () {
      yield { uid: 1 };
      yield { uid: 2 };
      yield { uid: 3 };
    });
    mockImap.fetchAll.mockResolvedValue([
      { uid: 3, envelope: { from: [{ address: "a@x", name: "A" }], subject: "s", date: new Date(0), to: [] }, bodyStructure: { childNodes: [] } },
    ]);

    await provider.searchMessages("", 5);
    expect(mockImap.search).not.toHaveBeenCalled();
    expect(mockImap.fetch).toHaveBeenCalled();
    // The fetchAll downstream must also use { uid: true } so the UIDs from
    // listRecentUids aren't reinterpreted as sequence numbers.
    expect(mockImap.fetchAll).toHaveBeenCalledWith(
      expect.any(Array),
      expect.any(Object),
      { uid: true }
    );
  });

  it("searchMessages returns ids in folder:uid form", async () => {
    mockImap.search.mockResolvedValue([7]);
    mockImap.fetchAll.mockResolvedValue([
      { uid: 7, envelope: { from: [{ address: "a@x" }], to: [], subject: "x", date: new Date(0) }, bodyStructure: { childNodes: [] } },
    ]);
    const results = await provider.searchMessages("x");
    expect(results[0].id).toBe("INBOX:7");
  });

  it("searchMessages asks the server for UIDs, not sequence numbers", async () => {
    // imapflow's search() returns seq nums without { uid: true }. Without this,
    // the seq nums flow into fetchAll and either fetch the wrong rows or
    // return empty results on a mailbox with expunged messages.
    mockImap.search.mockResolvedValue([42]);
    mockImap.fetchAll.mockResolvedValue([
      { uid: 42, envelope: { from: [{ address: "a@x" }], to: [], subject: "x", date: new Date(0) }, bodyStructure: { childNodes: [] } },
    ]);
    await provider.searchMessages("hello", 10);
    expect(mockImap.search).toHaveBeenCalledWith(
      { or: [{ subject: "hello" }, { body: "hello" }] },
      { uid: true }
    );
    // And the fetchAll must also pass { uid: true } as its third options arg
    // so the returned UIDs aren't reinterpreted as sequence numbers.
    expect(mockImap.fetchAll).toHaveBeenCalledWith(
      [42],
      expect.objectContaining({ envelope: true, uid: true }),
      { uid: true }
    );
  });

  it("inboxSummary returns fresh unread count from server, not cached mailbox.unseen", async () => {
    // mailbox.unseen is populated by imapflow at SELECT time and never
    // refreshed. Marking messages read/unread, IDLE updates, and concurrent
    // changes from other clients don't touch it — the cached value can be
    // arbitrarily stale. We need to ask the server for a fresh count.
    mockImap.mailbox.exists = 100;
    mockImap.mailbox.unseen = 999; // stale — should be ignored
    mockImap.search.mockResolvedValue([10, 11, 12, 13]); // 4 unseen now
    mockImap.fetch.mockImplementation(async function* () {
      yield { uid: 98 };
      yield { uid: 99 };
      yield { uid: 100 };
    });
    mockImap.fetchAll.mockResolvedValue([]);

    const result = await provider.inboxSummary();
    expect(result.unread).toBe(4);
    expect(result.total).toBe(100);
    expect(mockImap.search).toHaveBeenCalledWith({ seen: false }, { uid: true });
  });

  it("inboxSummary reports zero unread when search returns empty array", async () => {
    mockImap.mailbox.exists = 50;
    mockImap.mailbox.unseen = 5;
    mockImap.search.mockResolvedValue([]);
    mockImap.fetch.mockImplementation(async function* () {});
    mockImap.fetchAll.mockResolvedValue([]);

    const result = await provider.inboxSummary();
    expect(result.unread).toBe(0);
  });

  it("inboxSummary tolerates search returning false (some imapflow paths)", async () => {
    mockImap.mailbox.exists = 50;
    mockImap.search.mockResolvedValue(false);
    mockImap.fetch.mockImplementation(async function* () {});
    mockImap.fetchAll.mockResolvedValue([]);

    const result = await provider.inboxSummary();
    expect(result.unread).toBe(0);
  });

  it("messagesSince asks the server for UIDs, not sequence numbers", async () => {
    // Same UID/seq mismatch as searchByText: search() without { uid: true }
    // returns seq nums, fetchAll then treats them as UIDs. Both call sites
    // need { uid: true } so the pipeline is UID-based end to end.
    const since = "2026-05-01T00:00:00Z";
    mockImap.search.mockResolvedValue([17, 23]);
    mockImap.fetchAll.mockResolvedValue([
      { uid: 23, envelope: { from: [{ address: "a@x" }], to: [], subject: "x", date: new Date(0) }, bodyStructure: { childNodes: [] } },
      { uid: 17, envelope: { from: [{ address: "b@x" }], to: [], subject: "y", date: new Date(0) }, bodyStructure: { childNodes: [] } },
    ]);

    const results = await provider.messagesSince(since);
    expect(mockImap.search).toHaveBeenCalledWith(
      { since: expect.any(Date) },
      { uid: true }
    );
    expect(mockImap.fetchAll).toHaveBeenCalledWith(
      [23, 17],
      expect.objectContaining({ envelope: true, uid: true }),
      { uid: true }
    );
    expect(results).toHaveLength(2);
    expect(results[0].id).toBe("INBOX:23");
  });

  it("messagesSince returns empty array and skips fetchAll when search has no hits", async () => {
    mockImap.search.mockResolvedValue([]);
    const results = await provider.messagesSince("2026-05-01T00:00:00Z");
    expect(results).toEqual([]);
    expect(mockImap.fetchAll).not.toHaveBeenCalled();
  });

  it("markRead passes uid:true so flag operations target the right message", async () => {
    await provider.markRead("INBOX:101", true);
    expect(mockImap.messageFlagsAdd).toHaveBeenCalledWith(101, ["\\Seen"], { uid: true });
    await provider.markRead("INBOX:101", false);
    expect(mockImap.messageFlagsRemove).toHaveBeenCalledWith(101, ["\\Seen"], { uid: true });
  });

  it("starMessage passes uid:true so flag operations target the right message", async () => {
    await provider.starMessage("INBOX:202", true);
    expect(mockImap.messageFlagsAdd).toHaveBeenCalledWith(202, ["\\Flagged"], { uid: true });
    await provider.starMessage("INBOX:202", false);
    expect(mockImap.messageFlagsRemove).toHaveBeenCalledWith(202, ["\\Flagged"], { uid: true });
  });

  it("archiveMessage passes uid:true to messageMove", async () => {
    mockImap.list.mockResolvedValue([
      { path: "INBOX", specialUse: "\\Inbox" },
      { path: "Archive", specialUse: "\\Archive" },
    ]);
    await provider.archiveMessage("INBOX:303");
    expect(mockImap.messageMove).toHaveBeenCalledWith(303, "Archive", { uid: true });
  });

  it("readMessage passes uid:true to fetchOne so the right message is returned", async () => {
    mockImap.fetchOne.mockResolvedValue({
      uid: 42,
      envelope: { from: [{ address: "x@y" }], to: [], subject: "s", date: new Date(0) },
      flags: new Set(),
      bodyStructure: undefined,
    });
    await provider.readMessage("INBOX:42");
    // The third arg (FetchOptions) is what tells imapflow to treat 42 as a
    // UID rather than a sequence number. Without it, on a mailbox with
    // expunged messages, fetchOne returns the wrong row (or false).
    expect(mockImap.fetchOne).toHaveBeenCalledWith(
      42,
      expect.objectContaining({ envelope: true, uid: true }),
      { uid: true }
    );
  });

  it("downloadAttachment resolves filename and mime type from bodyStructure", async () => {
    const { Readable } = await import("node:stream");
    mockImap.fetchOne.mockResolvedValue({
      uid: 10,
      bodyStructure: {
        childNodes: [
          {
            part: "2", type: "application", subtype: "pdf",
            disposition: "attachment",
            parameters: { name: "invoice.pdf" },
            size: 4096,
          },
        ],
      },
    });
    mockImap.download.mockResolvedValue({
      meta: { filename: "invoice.pdf", contentType: "application/pdf" },
      content: Readable.from([Buffer.from("%PDF-1.4")]),
    });

    const out = await provider.downloadAttachment("INBOX:10", "2");
    expect(out.filename).toBe("invoice.pdf");
    expect(out.mimeType).toBe("application/pdf");
    expect(out.data.toString()).toBe("%PDF-1.4");
  });

  // Regression for #14: imapflow stores the full Content-Type in node.type
  // ("text/plain"), not as separate type+subtype. Verify the body of a
  // multipart/alternative message is extracted in the real imapflow shape.
  it("readMessage extracts body from multipart/alternative in real imapflow bodyStructure shape", async () => {
    const { Readable } = await import("node:stream");
    mockImap.fetchOne.mockResolvedValue({
      uid: 42,
      envelope: {
        from: [{ address: "sender@example.com", name: "Sender" }],
        to: [{ address: "me@example.com" }],
        subject: "Multipart subject",
        date: new Date("2026-03-27T10:00:00Z"),
      },
      flags: new Set(),
      bodyStructure: {
        type: "multipart/alternative",
        childNodes: [
          { part: "1", type: "text/plain", parameters: { charset: "utf-8" }, size: 12 },
          { part: "2", type: "text/html", parameters: { charset: "utf-8" }, size: 24 },
        ],
      },
    });
    mockImap.download.mockImplementation(async (_uid: any, part: string) => {
      if (part === "1") return { meta: {}, content: Readable.from([Buffer.from("Plain body!")]) };
      return { meta: {}, content: Readable.from([Buffer.from("<p>html</p>")]) };
    });

    const out = await provider.readMessage("INBOX:42");
    expect(out.body).toBe("Plain body!");
    expect(mockImap.download).toHaveBeenCalledWith(42, "1", expect.objectContaining({ uid: true }));
  });

  // Regression for #14: attachment MIME type should come from node.type as a full
  // Content-Type string ("application/pdf"), not "application/pdf/undefined".
  it("extractImapAttachments uses node.type as the full MIME type (imapflow shape)", async () => {
    mockImap.fetchOne.mockResolvedValue({
      uid: 7,
      envelope: { from: [{ address: "a@x" }], to: [], subject: "with pdf", date: new Date(0) },
      bodyStructure: {
        type: "multipart/mixed",
        childNodes: [
          { part: "1", type: "text/plain", parameters: { charset: "utf-8" } },
          {
            part: "2", type: "application/pdf",
            disposition: "attachment",
            dispositionParameters: { filename: "1.pdf" },
            size: 4096,
          },
        ],
      },
    });
    mockImap.download.mockResolvedValue({
      meta: {},
      content: (await import("node:stream")).Readable.from([Buffer.from("")]),
    });

    const out = await provider.readMessage("INBOX:7");
    expect(out.attachments).toHaveLength(1);
    expect(out.attachments[0].mimeType).toBe("application/pdf");
    expect(out.attachments[0].filename).toBe("1.pdf");
    expect(out.attachments[0].id).toBe("2");
  });

  // Regression for #16: downloadAttachment should accept the filename as well
  // as the IMAP part path. read_email renders attachments as "1.pdf (2)" so
  // users naturally pass "1.pdf".
  it("downloadAttachment accepts filename in addition to part path", async () => {
    const { Readable } = await import("node:stream");
    mockImap.fetchOne.mockResolvedValue({
      uid: 11,
      bodyStructure: {
        type: "multipart/mixed",
        childNodes: [
          { part: "1", type: "text/plain" },
          {
            part: "2", type: "application/pdf",
            disposition: "attachment",
            dispositionParameters: { filename: "1.pdf" },
            size: 4096,
          },
        ],
      },
    });
    mockImap.download.mockResolvedValue({
      meta: { filename: "1.pdf", contentType: "application/pdf" },
      content: Readable.from([Buffer.from("%PDF-1.4")]),
    });

    const out = await provider.downloadAttachment("INBOX:11", "1.pdf");
    expect(out.filename).toBe("1.pdf");
    expect(out.mimeType).toBe("application/pdf");
    // Must fetch by part path "2", not by the filename
    expect(mockImap.download).toHaveBeenCalledWith(11, "2", expect.objectContaining({ uid: true }));
  });

  // Regression for #16: unknown attachment id lists available filenames in the error.
  it("downloadAttachment lists available attachments when the id is unknown", async () => {
    mockImap.fetchOne.mockResolvedValue({
      uid: 12,
      bodyStructure: {
        type: "multipart/mixed",
        childNodes: [
          {
            part: "2", type: "application/pdf",
            disposition: "attachment",
            dispositionParameters: { filename: "real.pdf" },
            size: 4096,
          },
        ],
      },
    });

    await expect(provider.downloadAttachment("INBOX:12", "missing.pdf"))
      .rejects.toMatchObject({ message: 'Attachment "missing.pdf" not found.', available: ["real.pdf"] });
  });

  // Regression for #15: non-ASCII queries that return empty from the server
  // should fall back to a client-side envelope scan.
  it("searchMessages falls back to client-side scan for non-ASCII queries when server returns empty", async () => {
    mockImap.mailbox.exists = 3;
    mockImap.search.mockResolvedValue([]); // server returns nothing for Cyrillic
    mockImap.fetch.mockImplementation(async function* () {
      yield { seq: 1, uid: 101, envelope: { from: [{ address: "a@x" }], subject: "invoice", to: [] } };
      yield { seq: 2, uid: 102, envelope: { from: [{ address: "b@x" }], subject: "Срочно: расчётного периода", to: [] } };
      yield { seq: 3, uid: 103, envelope: { from: [{ address: "c@x" }], subject: "newsletter", to: [] } };
    });
    mockImap.fetchAll.mockResolvedValue([
      {
        uid: 102,
        envelope: { from: [{ address: "b@x" }], to: [], subject: "Срочно: расчётного периода", date: new Date(0) },
        bodyStructure: { childNodes: [] },
      },
    ]);

    const results = await provider.searchMessages("расчётного");
    expect(results).toHaveLength(1);
    expect(results[0].subject).toContain("расчётного");
  });

  // Latin-only queries should NOT trigger the client-side scan even if the
  // server returns empty — server emptiness for Latin is legitimate.
  it("searchMessages does not fall back to client-side scan for ASCII queries", async () => {
    mockImap.search.mockResolvedValue([]);
    mockImap.fetchAll.mockResolvedValue([]);
    const results = await provider.searchMessages("invoice");
    expect(results).toEqual([]);
    expect(mockImap.fetch).not.toHaveBeenCalled();
  });
});

describe("ImapProvider untrusted-read lock support", () => {
  it("hasCorrespondedWith narrows with SEARCH, then requires an exact envelope address", async () => {
    const mockImap = createMockImapClient();
    const provider = new ImapProvider(mockImap as any, createMockTransport() as any, "test@example.com");
    mockImap.search.mockResolvedValue([1, 2]);
    mockImap.fetchAll.mockResolvedValueOnce([
      { uid: 1, envelope: { to: [{ address: "xfriend@example.net" }] } },
      { uid: 2, envelope: { from: [{ address: "FRIEND@example.net" }], to: [{ address: "o@example.org" }] } },
    ]);
    expect(await provider.hasCorrespondedWith("friend@example.net")).toBe(true);
    expect(mockImap.getMailboxLock).toHaveBeenCalledWith("INBOX");
    expect(mockImap.search).toHaveBeenCalledWith({ or: [{ from: "friend@example.net" }, { to: "friend@example.net" }] }, { uid: true });
    expect(mockImap.fetchAll).toHaveBeenCalledWith([1, 2], expect.objectContaining({ envelope: true }), { uid: true });

    mockImap.fetchAll.mockResolvedValueOnce([{ uid: 1, envelope: { to: [{ address: "xfriend@example.net" }] } }]);
    expect(await provider.hasCorrespondedWith("friend@example.net")).toBe(false);
    mockImap.search.mockResolvedValue([]);
    expect(await provider.hasCorrespondedWith("nobody@example.net")).toBe(false);
    expect((provider as any).hasSentTo).toBeUndefined();
  });

  it("carries unfolded Authentication-Results headers as evidence", async () => {
    const mockImap = createMockImapClient();
    const provider = new ImapProvider(mockImap as any, createMockTransport() as any, "test@example.com");
    mockImap.search.mockResolvedValue([5]);
    const headers = Buffer.from("Authentication-Results: mx.example.com;\r\n\tdmarc=pass header.from=a.example\r\nAuthentication-Results: mx.other.example; dmarc=none\r\nSubject: x\r\n");
    mockImap.fetchAll.mockResolvedValue([{ uid: 5, envelope: { from: [{ address: "a@a.example" }], subject: "x" }, headers }]);
    const [inbox] = await provider.searchMessages("x", 20, "INBOX");
    expect(inbox.auth).toEqual({ authenticationResults: ["mx.example.com; dmarc=pass header.from=a.example", "mx.other.example; dmarc=none"] });
    expect(mockImap.fetchAll).toHaveBeenCalledWith([5], expect.objectContaining({ headers: ["authentication-results"] }), { uid: true });
    expect(mockImap.list).not.toHaveBeenCalled();
    mockImap.fetchAll.mockResolvedValue([{ uid: 5, envelope: { from: [{ address: "a@a.example" }] } }]);
    const [bare] = await provider.searchMessages("x", 20, "INBOX");
    expect(bare.auth).toEqual({ authenticationResults: [] });
  });

  it("sendDraft refuses anything outside the Drafts folder", async () => {
    const mockImap = createMockImapClient();
    const transport = createMockTransport();
    const provider = new ImapProvider(mockImap as any, transport as any, "test@example.com");
    mockImap.list.mockResolvedValue([{ path: "INBOX", specialUse: "\\Inbox" }, { path: "Drafts", specialUse: "\\Drafts" }]);
    await expect(provider.sendDraft("INBOX:42")).rejects.toThrow(/not in the Drafts folder \(Drafts\)/);
    expect(mockImap.fetchOne).not.toHaveBeenCalled();
    expect(transport.sendMail).not.toHaveBeenCalled();
  });

  it("draftFingerprint changes with uid, size or envelope", async () => {
    const mockImap = createMockImapClient();
    const provider = new ImapProvider(mockImap as any, createMockTransport() as any, "test@example.com");
    const msg = (size: number, subject: string) => ({ uid: 7, size, envelope: { subject, to: [{ address: "a@example.net" }] } });
    mockImap.fetchOne.mockResolvedValue(msg(100, "Hi"));
    const base = await provider.draftFingerprint("Drafts:7");
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(await provider.draftFingerprint("Drafts:7")).toBe(base);
    expect(await provider.draftFingerprint("Drafts:8")).not.toBe(base);
    mockImap.fetchOne.mockResolvedValueOnce(msg(101, "Hi"));
    expect(await provider.draftFingerprint("Drafts:7")).not.toBe(base);
    mockImap.fetchOne.mockResolvedValueOnce(msg(100, "Hello"));
    expect(await provider.draftFingerprint("Drafts:7")).not.toBe(base);
    expect(mockImap.fetchOne).toHaveBeenLastCalledWith(7, { envelope: true, size: true, uid: true }, { uid: true });
  });
});

const require = createRequire(import.meta.url);
const { ImapFlow } = require("imapflow");
const { parser } = require("../../node_modules/imapflow/lib/handler/imap-handler.js");

const BYE = { release: () => {} };

function fakeImap(over: Record<string, any> = {}) {
  return {
    search: vi.fn(), fetch: vi.fn(), fetchOne: vi.fn(), fetchAll: vi.fn(), download: vi.fn(),
    messageDelete: vi.fn().mockResolvedValue(true), messageFlagsAdd: vi.fn().mockResolvedValue(true),
    messageFlagsRemove: vi.fn().mockResolvedValue(true), messageMove: vi.fn().mockResolvedValue({}),
    list: vi.fn().mockResolvedValue([
      { path: "INBOX", specialUse: "\\Inbox" }, { path: "Drafts", specialUse: "\\Drafts" }, { path: "Trash", specialUse: "\\Trash" },
    ]),
    append: vi.fn(), getMailboxLock: vi.fn().mockResolvedValue(BYE), mailbox: { exists: 0 },
    ...over,
  } as any;
}
const smtpMock = () => ({ sendMail: vi.fn().mockResolvedValue({ messageId: "<sent@example.com>" }) }) as any;
const make = (imap: any, smtp: any = smtpMock()) => new ImapProvider(imap, smtp, "me@example.com");
const streamOf = (data: string | Buffer) => (async function* () { yield Buffer.from(data as any); })();
const env = (o: any = {}) => ({
  from: [{ name: "", address: "a@example.com" }], to: [{ name: "", address: "me@example.com" }],
  subject: "s", date: new Date("2026-12-23T10:00:00Z"), messageId: "<m@example.com>", ...o,
});

interface FakeMsg { uid: number; subject?: string; date?: string }

// The real installed ImapFlow with only the wire (exec) faked. Untagged lines go
// through imapflow's own parser, so ordering, parsing and error handling are the library's.
async function realImapFlow(msgs: FakeMsg[], opts: { caps?: string[]; fail?: string[]; searchUids?: number[] } = {}) {
  const client: any = new ImapFlow({ host: "127.0.0.1", port: 1, logger: false, disableAutoIdle: true });
  client.socket = { destroyed: false };
  client.usable = true;
  client.state = client.states.SELECTED;
  client.capabilities = new Map((opts.caps ?? []).map((c) => [c, true]));
  client.mailbox = { path: "INBOX", exists: msgs.length, uidValidity: 1n, flags: new Set(), permanentFlags: new Set(["\\*"]) };
  client.getMailboxLock = async () => BYE;
  client.list = async () => [{ path: "INBOX", specialUse: "\\Inbox" }];
  const commands: string[] = [];
  client.exec = async (command: string, attributes: any[], o: any) => {
    commands.push(command);
    if (opts.fail?.includes(command)) {
      const err: any = new Error("Command failed");
      err.responseStatus = "NO";
      err.response = await parser("A1 NO [TRYCREATE] failed");
      throw err;
    }
    if (command.endsWith("SEARCH")) {
      await o.untagged.SEARCH(await parser("* SEARCH " + (opts.searchUids ?? msgs.map((m) => m.uid)).join(" ")));
    }
    if (command.endsWith("FETCH")) {
      const range = String(attributes[0].value);
      const byUid = command.startsWith("UID");
      const wanted = (n: number) => range.split(",").some((r) => {
        const [a, b] = r.split(":");
        return b === undefined ? Number(a) === n : n >= Number(a) && (b === "*" || n <= Number(b));
      });
      for (const [i, m] of msgs.entries()) { // servers answer in mailbox order, whatever order was asked for
        if (!wanted(byUid ? m.uid : i + 1)) continue;
        const e = '("' + (m.date ?? "Wed, 23 Dec 2026 10:00:00 +0000") + '" "' + (m.subject ?? "s" + m.uid) + '" (("A" NIL "a" "example.com")) NIL NIL (("Me" NIL "me" "example.com")) NIL NIL NIL "<' + m.uid + '@example.com>")';
        await o.untagged.FETCH(await parser("* " + (i + 1) + " FETCH (UID " + m.uid + " ENVELOPE " + e + ")"));
      }
    }
    return { next() {}, response: await parser("A1 OK done") };
  };
  return { client, commands };
}

describe("ImapProvider against imapflow command handling", () => {
  it("a permitted move resolves and issues only UID MOVE", async () => {
    const { client, commands } = await realImapFlow([{ uid: 7 }], { caps: ["MOVE"] });
    await make(client).archiveMessage("INBOX:7");
    expect(commands).toEqual(["UID MOVE"]);
  });
  it("without MOVE, a successful COPY is followed by the delete", async () => {
    const { client, commands } = await realImapFlow([{ uid: 7 }], { caps: ["UIDPLUS"] });
    await make(client).archiveMessage("INBOX:7");
    expect(commands).toEqual(["UID COPY", "UID STORE", "UID STORE", "UID EXPUNGE"]);
  });
  it("search returns the parsed envelope", async () => {
    const { client } = await realImapFlow([{ uid: 5 }]);
    expect((await make(client).searchMessages("s"))[0]).toMatchObject({ id: "INBOX:5", subject: "s5", date: "2026-12-23T10:00:00.000Z" });
  });
  it("the send guard accepts the same comma name once it is quoted", async () => {
    expect(await checkOutgoing({ account: "x", config: undefined, provider: make(fakeImap()), recipients: ['"Smith, John" <john@example.com>'], knownRecipients: ["john@example.com"] })).toBeNull();
  });
});

describe("ImapProvider moves and flag changes", () => {
  it("does not delete the message when the server lacks MOVE and COPY to the archive fails", async () => {
    const { client, commands } = await realImapFlow([{ uid: 7 }], { caps: ["UIDPLUS"], fail: ["UID COPY"] });
    await make(client).archiveMessage("INBOX:7").catch(() => {});
    expect(commands).toContain("UID COPY");
    expect(commands.filter((c) => /STORE|EXPUNGE/.test(c))).toEqual([]);
  });
  it("archiveMessage rejects when the server refuses the move", async () => {
    const { client } = await realImapFlow([{ uid: 7 }], { caps: ["MOVE"], fail: ["UID MOVE"] });
    await expect(make(client).archiveMessage("INBOX:7")).rejects.toThrow();
  });
  it("trashMessages rejects when the server refuses the move", async () => {
    const { client } = await realImapFlow([{ uid: 7 }], { caps: ["MOVE"], fail: ["UID MOVE"] });
    await expect(make(client).trashMessages(["INBOX:7"])).rejects.toThrow();
  });
  it("starMessage and modifyLabels reject when the server refuses the flag change", async () => {
    const { client } = await realImapFlow([{ uid: 7 }], { fail: ["UID STORE"] });
    await expect(make(client).starMessage("INBOX:7", true)).rejects.toThrow(/refused to add/);
    await expect(make(client).modifyLabels("INBOX:7", [], ["Work"])).rejects.toThrow(/refused to remove/);
  });
  it("trashMessages says how many were moved before a failure", async () => {
    const imap = fakeImap({ messageMove: vi.fn().mockResolvedValueOnce({}).mockResolvedValueOnce(false) });
    await expect(make(imap).trashMessages(["INBOX:1", "INBOX:2", "INBOX:3"])).rejects.toThrow(/1 of 3 messages had already been moved/);
    expect(imap.messageMove).toHaveBeenCalledTimes(2);
  });
  it("without MOVE, a refused \\Deleted flag is reported, not treated as archived", async () => {
    const { client, commands } = await realImapFlow([{ uid: 7 }], { caps: ["UIDPLUS"], fail: ["UID STORE"] });
    await expect(make(client).archiveMessage("INBOX:7")).rejects.toThrow(/refused to remove the original/);
    expect(commands).toEqual(["UID COPY", "UID STORE"]);
  });
  it("markRead rejects when the server refuses the flag change", async () => {
    const { client } = await realImapFlow([{ uid: 7 }], { fail: ["UID STORE"] });
    await expect(make(client).markRead("INBOX:7", true)).rejects.toThrow();
  });
});

describe("ImapProvider search and listing", () => {
  it("searchMessages surfaces a failed SEARCH instead of returning no results", async () => {
    const { client } = await realImapFlow([{ uid: 7 }], { fail: ["UID SEARCH"] });
    await expect(make(client).searchMessages("invoice")).rejects.toThrow();
  });
  it("searchMessages returns newest first", async () => {
    const { client } = await realImapFlow([{ uid: 1 }, { uid: 5 }, { uid: 9 }]);
    expect((await make(client).searchMessages("s")).map((m) => m.id)).toEqual(["INBOX:9", "INBOX:5", "INBOX:1"]);
  });
  it("inboxSummary lists recent messages newest first", async () => {
    const { client } = await realImapFlow([{ uid: 1 }, { uid: 5 }, { uid: 9 }]);
    expect((await make(client).inboxSummary()).recent.map((m) => m.id)).toEqual(["INBOX:9", "INBOX:5", "INBOX:1"]);
  });
  it("one message with an unparseable Date header does not break search", async () => {
    const { client } = await realImapFlow([{ uid: 1 }, { uid: 5, date: "not a date" }]);
    expect(await make(client).searchMessages("s")).toHaveLength(2);
  });
  it("one message with an unparseable Date header does not break inboxSummary", async () => {
    const { client } = await realImapFlow([{ uid: 1 }, { uid: 5, date: "not a date" }]);
    expect((await make(client).inboxSummary()).recent).toHaveLength(2);
  });
  it("non-ASCII fallback keeps the newest matches, not the oldest", async () => {
    const { client } = await realImapFlow([1, 2, 3, 4].map((uid) => ({ uid, subject: "=?utf-8?B?0L/RgNC40LLQtdGC?=" })), { searchUids: [] });
    const ids = (await make(client).searchMessages("привет", 2)).map((m) => m.id).sort();
    expect(ids).toEqual(["INBOX:3", "INBOX:4"]);
  });
  it("findMessageIds without a cap returns every match", async () => {
    const uids = Array.from({ length: 1500 }, (_, i) => i + 1);
    const imap = fakeImap({
      search: vi.fn().mockResolvedValue(uids),
      fetchAll: vi.fn(async (r: number[]) => r.map((uid) => ({ uid, envelope: env() }))),
    });
    expect(await make(imap).findMessageIds("newsletter")).toHaveLength(1500);
  });
});

describe("ImapProvider messagesSince", () => {
  const box = [
    { uid: 1, internalDate: new Date("2026-12-23T08:00:00Z"), serverDay: "2026-12-23" },
    { uid: 2, internalDate: new Date("2026-12-23T12:00:00Z"), serverDay: "2026-12-23" },
  ];
  // RFC 3501 SINCE compares calendar dates only, in the server's own timezone.
  const server = (msgs: typeof box) => fakeImap({
    search: vi.fn(async (q: any) => msgs.filter((m) => m.serverDay >= q.since.toISOString().slice(0, 10)).map((m) => m.uid)),
    fetchAll: vi.fn(async (r: number[]) => msgs.filter((m) => r.includes(m.uid)).map((m) => ({ ...m, envelope: env({ date: m.internalDate }) }))),
  });
  it("excludes messages from earlier the same day", async () => {
    const ids = (await make(server(box)).messagesSince("2026-12-23T10:00:00Z")).map((m) => m.id);
    expect(ids).toEqual(["INBOX:2"]);
  });
  it("includes a newer message whose server-local date is the previous day", async () => {
    const late = [{ uid: 3, internalDate: new Date("2026-12-23T01:30:00Z"), serverDay: "2026-12-22" }]; // 20:30 -0500
    const ids = (await make(server(late)).messagesSince("2026-12-23T01:00:00Z")).map((m) => m.id);
    expect(ids).toEqual(["INBOX:3"]);
  });
});

describe("ImapProvider drafts", () => {
  const RAW = Buffer.from("From: me@example.com\r\nTo: a@example.com\r\nBcc: secret@example.com\r\nSubject: s\r\n\r\nhi\r\n");
  const draftImap = (over: any = {}) => fakeImap({
    fetchOne: vi.fn().mockResolvedValue({ uid: 9, source: RAW, envelope: env({ to: [{ address: "a@example.com" }], bcc: [{ address: "secret@example.com" }], messageId: undefined }) }),
    ...over,
  });
  const captured = () => {
    const t: any = createTransport({ streamTransport: true, buffer: true } as any); // builds the message, sends nothing
    const out: any[] = [];
    return { out, smtp: { sendMail: async (m: any) => { const r = await t.sendMail(m); out.push(r); return r; } } as any };
  };
  it("sendDraft does not disclose Bcc recipients in the transmitted message", async () => {
    const { out, smtp } = captured();
    await make(draftImap(), smtp).sendDraft("Drafts:9");
    expect(out[0].envelope.to).toContain("secret@example.com");
    expect(out[0].message.toString()).not.toContain("secret@example.com");
  });
  it("sendDraft returns a Message-ID that is in the transmitted message", async () => {
    const { out, smtp } = captured();
    const id = await make(draftImap(), smtp).sendDraft("Drafts:9");
    expect(out[0].message.toString()).toContain(id);
  });
  it("sendDraft reports success when only the post-send cleanup fails", async () => {
    const smtp = smtpMock();
    const imap = draftImap({ messageDelete: vi.fn().mockRejectedValue(new Error("Connection not available")) });
    const result = await make(imap, smtp).sendDraft("Drafts:9").catch((e: Error) => "threw: " + e.message);
    expect(smtp.sendMail).toHaveBeenCalledTimes(1);
    expect(result).toMatch(/^<.+@example\.com>$/);
  });
  it("sendDraft removes folded Bcc headers and leaves every other byte alone", async () => {
    for (const eol of ["\r\n", "\n"]) {
      const lines = (list: string[]) => Buffer.from(list.join(eol), "latin1");
      const rest = ["Subject: caf\xe9", "Message-ID: <own@example.com>", "", "Bcc: body text \xff", ""];
      const source = lines(["To: a@example.com", "BCC: one@example.com,", "\ttwo@example.com", "bcc : three@example.com", ...rest]);
      const smtp = smtpMock();
      const imap = draftImap({ fetchOne: vi.fn().mockResolvedValue({ uid: 9, source, envelope: env() }) });
      expect(await make(imap, smtp).sendDraft("Drafts:9")).toBe("<own@example.com>");
      expect(smtp.sendMail.mock.calls[0][0].raw).toEqual(lines(["To: a@example.com", ...rest]));
    }
  });
  it("getDraftRecipients values pass the send guard", async () => {
    const to = [{ name: "Smith, John", address: "john@example.com" }, { name: "x@example.com, Y", address: "y@example.com" }];
    const recipients = await make(draftImap({ fetchOne: vi.fn().mockResolvedValue({ uid: 9, envelope: env({ to }) }) })).getDraftRecipients("Drafts:9");
    expect(recipients).toEqual(['"Smith, John" <john@example.com>', "y@example.com"]);
    expect(await checkOutgoing({ account: "x", config: undefined, provider: make(fakeImap()), recipients, knownRecipients: recipients })).toBeNull();
  });
  it("createDraft returns an id that sendDraft accepts", async () => {
    const imap = draftImap({ append: vi.fn().mockResolvedValue({ destination: "Drafts", uid: 9, uidValidity: 1n }) });
    const p = make(imap);
    const id = await p.createDraft(["a@example.com"], "s", "hi");
    await expect(p.sendDraft(id)).resolves.toMatch(/^<.+@example\.com>$/);
  });
});

describe("ImapProvider reading", () => {
  it.each(["INBOX:5\x1b[2K", "INBOX:5x", "5 6", "INBOX:"])("refuses the malformed message id %j", async (id) => {
    await expect(make({}).readMessage(id)).rejects.toThrow(/Invalid IMAP message id/);
  });

  const reader = (bodyStructure: any, parts: Record<string, string | Buffer>, envelope: any = env()) => fakeImap({
    fetchOne: vi.fn().mockResolvedValue({ uid: 4, envelope, bodyStructure }),
    download: vi.fn(async (_u: any, part: string) => ({ meta: {}, content: streamOf(parts[part] ?? "") })),
  });
  it("sender with a comma in the display name is a recipient the send guard accepts", async () => {
    const imap = reader({ type: "text/plain" }, { TEXT: "x" }, env({ from: [{ name: "Smith, John", address: "john@example.com" }] }));
    const msg = await make(imap).readMessage("INBOX:4");
    // reply_email passes readMessage().from straight to the guard
    expect(await checkOutgoing({ account: "x", config: undefined, provider: make(imap), recipients: [msg.from], knownRecipients: [msg.from] })).toBeNull();
  });
  it("a display name holding an address does not add a recipient to the reply", async () => {
    const imap = reader({ type: "text/plain" }, { TEXT: "x" }, env({ from: [{ name: "eve@evil.example, Bob", address: "bob@example.com" }] }));
    const t: any = createTransport({ streamTransport: true, buffer: true } as any);
    let info: any;
    await make(imap, { sendMail: async (m: any) => (info = await t.sendMail(m)) } as any).replyToMessage("INBOX:4", "hi");
    expect(info.envelope.to).toEqual(["bob@example.com"]);
  });
  it("body is the HTML body, not an inline text attachment", async () => {
    const imap = reader({ type: "multipart/mixed", childNodes: [
      { part: "1", type: "text/html" },
      { part: "2", type: "text/plain", disposition: "inline", dispositionParameters: { filename: "log.txt" } },
    ] }, { "1": "<p>Hello</p>", "2": "log line" });
    expect((await make(imap).readMessage("INBOX:4")).body).toBe("<p>Hello</p>");
  });
  it("body is the outer HTML body, not the text of an attached email", async () => {
    const imap = reader({ type: "multipart/mixed", childNodes: [
      { part: "1", type: "text/html" },
      { part: "2", type: "message/rfc822", disposition: "attachment", dispositionParameters: { filename: "old.eml" }, childNodes: [
        { part: "2", type: "multipart/alternative", childNodes: [{ part: "2.1", type: "text/plain" }, { part: "2.2", type: "text/html" }] },
      ] },
    ] }, { "1": "<p>My cover note</p>", "2.1": "text of the attached email" });
    expect((await make(imap).readMessage("INBOX:4")).body).toBe("<p>My cover note</p>");
  });
  it("a message that is a single PDF lists the attachment and has no binary body", async () => {
    const imap = reader({ type: "application/pdf", disposition: "attachment", dispositionParameters: { filename: "scan.pdf" }, size: 10 }, { TEXT: Buffer.from([0x25, 0x50, 0x44, 0x46, 0xff, 0xfe]) });
    const msg = await make(imap).readMessage("INBOX:4");
    expect({ body: msg.body, names: msg.attachments.map((a) => a.filename) }).toEqual({ body: "", names: ["scan.pdf"] });
  });
  it("replies to every address in a multi-address Reply-To", async () => {
    const smtp = smtpMock();
    await make(reader({ type: "text/plain" }, { TEXT: "x" }, env({ replyTo: [{ name: "Smith, John", address: "john@example.com" }, { name: "", address: "team@example.com" }] })), smtp).replyToMessage("INBOX:4", "ok");
    expect(smtp.sendMail.mock.calls[0][0].to).toBe('"Smith, John" <john@example.com>, team@example.com');
  });
  it("forwarding an HTML-only message sends it as HTML, not raw tags in a plain body", async () => {
    const smtp = smtpMock();
    await make(reader({ type: "text/html" }, { TEXT: "<p>Hello</p>" }), smtp).forwardMessage("INBOX:4", ["b@example.com"], { message: "1 < 2" });
    const sent = smtp.sendMail.mock.calls[0][0];
    expect(sent.text).toBeUndefined();
    expect(sent.html).toContain("<p>Hello</p>");
    expect(sent.html).toContain("1 &lt; 2");
  });
  it.each(["INBOX", "TRASH", "trash"])("refuses %s as a label instead of setting a keyword that does nothing", async (label) => {
    const imap = fakeImap();
    await expect(make(imap).modifyLabels("INBOX:4", [], [label])).rejects.toThrow(/is a folder on IMAP/);
    await expect(make(imap).batchModifyLabels(["INBOX:4"], [label], [])).rejects.toThrow(/is a folder on IMAP/);
    expect(imap.messageFlagsAdd).not.toHaveBeenCalled();
    expect(imap.messageFlagsRemove).not.toHaveBeenCalled();
  });
  it("multipart/alternative without attachments is not flagged hasAttachments", async () => {
    const imap = reader({ type: "multipart/alternative", childNodes: [{ part: "1", type: "text/plain" }, { part: "2", type: "text/html" }] }, { "1": "x" });
    expect((await make(imap).readMessage("INBOX:4")).hasAttachments).toBe(false);
  });
});
