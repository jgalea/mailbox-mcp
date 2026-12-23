import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GmailProvider } from "../../src/providers/gmail.js";
import { handleToolCall } from "../../src/tools/registry.js";
import { clearSendLimit } from "../../src/tools/write.js";
import "../../src/tools/gmail-only.js";

function createMockGmail() {
  return {
    users: {
      messages: {
        list: vi.fn(),
        get: vi.fn(),
        send: vi.fn(),
        trash: vi.fn(),
        modify: vi.fn(),
        batchModify: vi.fn(),
        attachments: { get: vi.fn() },
      },
      threads: { get: vi.fn() },
      labels: { list: vi.fn(), get: vi.fn(), create: vi.fn(), delete: vi.fn() },
      drafts: { create: vi.fn() },
      settings: {
        filters: { list: vi.fn(), create: vi.fn(), delete: vi.fn() },
        sendAs: { list: vi.fn() },
        getVacation: vi.fn(),
        updateVacation: vi.fn(),
      },
    },
  };
}

describe("GmailProvider", () => {
  let mockGmail: ReturnType<typeof createMockGmail>;
  let provider: GmailProvider;

  beforeEach(() => {
    mockGmail = createMockGmail();
    provider = new GmailProvider(mockGmail as any);
  });

  it("has correct type and capabilities", () => {
    expect(provider.type).toBe("gmail");
    expect(provider.capabilities.threads).toBe(true);
    expect(provider.capabilities.filters).toBe(true);
    expect(provider.capabilities.templates).toBe(true);
    expect(provider.capabilities.attachments).toBe(true);
  });

  it("searchMessages returns EmailSummary array", async () => {
    mockGmail.users.messages.list.mockResolvedValue({
      data: { messages: [{ id: "msg-1", threadId: "thread-1" }] },
    });
    mockGmail.users.messages.get.mockResolvedValue({
      data: {
        id: "msg-1", threadId: "thread-1", labelIds: ["INBOX"], snippet: "Hello there",
        payload: {
          headers: [
            { name: "From", value: "sender@example.com" },
            { name: "To", value: "me@example.com" },
            { name: "Subject", value: "Test email" },
            { name: "Date", value: "Thu, 27 Mar 2026 10:00:00 +0000" },
          ],
          parts: [],
        },
      },
    });

    const results = await provider.searchMessages("in:inbox", 10);
    expect(results).toHaveLength(1);
    expect(results[0].id).toBe("msg-1");
    expect(results[0].from).toBe("sender@example.com");
    expect(results[0].subject).toBe("Test email");
  });

  it("searchMessages fetches metadata in parallel and preserves list order", async () => {
    const ids = ["a", "b", "c", "d", "e"];
    mockGmail.users.messages.list.mockResolvedValue({
      data: { messages: ids.map((id) => ({ id })) },
    });
    // Make "a" resolve last and "c" first to prove the result array is indexed
    // by input position, not completion order. Sequential code would deadlock
    // here because "a" awaits "c" — parallel code completes fine.
    const delays: Record<string, number> = { a: 50, b: 10, c: 0, d: 5, e: 20 };
    mockGmail.users.messages.get.mockImplementation(async ({ id }: { id: string }) => {
      await new Promise((r) => setTimeout(r, delays[id]));
      return {
        data: {
          id, threadId: `t-${id}`, labelIds: ["INBOX"], snippet: "",
          payload: {
            headers: [
              { name: "From", value: `sender-${id}@example.com` },
              { name: "To", value: "me@example.com" },
              { name: "Subject", value: `Subject ${id}` },
              { name: "Date", value: "Thu, 27 Mar 2026 10:00:00 +0000" },
            ],
            parts: [],
          },
        },
      };
    });

    const results = await provider.searchMessages("in:inbox", 5);
    expect(results.map((r) => r.id)).toEqual(["a", "b", "c", "d", "e"]);
    expect(mockGmail.users.messages.get).toHaveBeenCalledTimes(5);
  });

  it("readMessage returns raw EmailMessage (fencing applied at MCP exit)", async () => {
    mockGmail.users.messages.get.mockResolvedValue({
      data: {
        id: "msg-1", threadId: "thread-1", labelIds: ["INBOX"], snippet: "Hello",
        payload: {
          headers: [
            { name: "From", value: "sender@example.com" },
            { name: "To", value: "me@example.com" },
            { name: "Subject", value: "Test" },
            { name: "Date", value: "Thu, 27 Mar 2026 10:00:00 +0000" },
            { name: "Cc", value: "" },
          ],
          parts: [
            { mimeType: "text/plain", body: { data: Buffer.from("Hello world").toString("base64url") } },
          ],
        },
      },
    });

    const msg = await provider.readMessage("msg-1");
    expect(msg.body).toBe("Hello world");
    expect(msg.subject).toBe("Test");
  });

  it("trashMessages uses batchModify with the TRASH label", async () => {
    mockGmail.users.messages.batchModify.mockResolvedValue({});

    await provider.trashMessages(["msg-1", "msg-2", "msg-3"]);
    expect(mockGmail.users.messages.batchModify).toHaveBeenCalledTimes(1);
    expect(mockGmail.users.messages.batchModify).toHaveBeenCalledWith({
      userId: "me",
      requestBody: { ids: ["msg-1", "msg-2", "msg-3"], addLabelIds: ["TRASH"] },
    });
    // trash should never be called per-message now
    expect(mockGmail.users.messages.trash).not.toHaveBeenCalled();
  });

  it("trashMessages chunks batches larger than 1000 ids", async () => {
    mockGmail.users.messages.batchModify.mockResolvedValue({});
    const ids = Array.from({ length: 2500 }, (_, i) => `m-${i}`);

    await provider.trashMessages(ids);
    expect(mockGmail.users.messages.batchModify).toHaveBeenCalledTimes(3);
    const calls = mockGmail.users.messages.batchModify.mock.calls;
    expect(calls[0][0].requestBody.ids).toHaveLength(1000);
    expect(calls[1][0].requestBody.ids).toHaveLength(1000);
    expect(calls[2][0].requestBody.ids).toHaveLength(500);
  });

  it("findMessageIds paginates through nextPageToken without fetching metadata", async () => {
    mockGmail.users.messages.list
      .mockResolvedValueOnce({ data: { messages: [{ id: "a" }, { id: "b" }], nextPageToken: "p2" } })
      .mockResolvedValueOnce({ data: { messages: [{ id: "c" }] } });

    const ids = await provider.findMessageIds("label:Newsletters");

    expect(ids).toEqual(["a", "b", "c"]);
    expect(mockGmail.users.messages.list).toHaveBeenCalledTimes(2);
    expect(mockGmail.users.messages.list.mock.calls[0][0]).toMatchObject({ q: "label:Newsletters", maxResults: 500 });
    expect(mockGmail.users.messages.list.mock.calls[1][0]).toMatchObject({ pageToken: "p2" });
    expect(mockGmail.users.messages.get).not.toHaveBeenCalled();
  });

  it("findMessageIds applies the folder as a label: prefix", async () => {
    mockGmail.users.messages.list.mockResolvedValue({ data: { messages: [] } });

    await provider.findMessageIds("older_than:30d", "Meetups");

    expect(mockGmail.users.messages.list.mock.calls[0][0].q).toBe("label:Meetups older_than:30d");
  });

  it("findMessageIds caps results at maxResults and stops paginating", async () => {
    mockGmail.users.messages.list.mockResolvedValue({
      data: { messages: Array.from({ length: 10 }, (_, i) => ({ id: `m-${i}` })) },
    });

    const ids = await provider.findMessageIds("foo", undefined, 7);

    expect(ids).toHaveLength(7);
    expect(mockGmail.users.messages.list).toHaveBeenCalledTimes(1);
    expect(mockGmail.users.messages.list.mock.calls[0][0].maxResults).toBe(7);
  });

  it("batchModifyLabels uses a single batchModify call for small batches", async () => {
    mockGmail.users.messages.batchModify.mockResolvedValue({});

    await provider.batchModifyLabels(["a", "b"], ["STARRED"], ["UNREAD"]);
    expect(mockGmail.users.messages.batchModify).toHaveBeenCalledTimes(1);
    expect(mockGmail.users.messages.batchModify).toHaveBeenCalledWith({
      userId: "me",
      requestBody: { ids: ["a", "b"], addLabelIds: ["STARRED"], removeLabelIds: ["UNREAD"] },
    });
    // per-message modify should not be called
    expect(mockGmail.users.messages.modify).not.toHaveBeenCalled();
  });

  it("batchModifyLabels chunks batches larger than 1000 ids", async () => {
    mockGmail.users.messages.batchModify.mockResolvedValue({});
    const ids = Array.from({ length: 1500 }, (_, i) => `m-${i}`);

    await provider.batchModifyLabels(ids, [], ["UNREAD", "INBOX"]);
    expect(mockGmail.users.messages.batchModify).toHaveBeenCalledTimes(2);
    const calls = mockGmail.users.messages.batchModify.mock.calls;
    expect(calls[0][0].requestBody.ids).toHaveLength(1000);
    expect(calls[1][0].requestBody.ids).toHaveLength(500);
  });

  describe("outbound attachments", () => {
    const pdfAttachment = {
      filename: "report.pdf",
      mimeType: "application/pdf",
      data: Buffer.from("%PDF-1.4\nhello"),
    };

    it("sendMessage uses media upload when attachments are present", async () => {
      mockGmail.users.messages.send.mockResolvedValue({ data: { id: "sent-1" } });
      const id = await provider.sendMessage(["x@y.com"], "s", "b", { attachments: [pdfAttachment] });
      expect(id).toBe("sent-1");
      const call = mockGmail.users.messages.send.mock.calls[0][0];
      expect(call.media).toBeDefined();
      expect(call.media.mimeType).toBe("message/rfc822");
      // media.body must be a Readable stream (googleapis requirement for media uploads)
      expect(typeof call.media.body.pipe).toBe("function");
      expect(call.requestBody.raw).toBeUndefined();
      // Raw body should contain the attachment filename in a Content-Disposition header
      const bodyChunks: Buffer[] = [];
      for await (const chunk of call.media.body as AsyncIterable<Buffer>) bodyChunks.push(chunk);
      const bodyStr = Buffer.concat(bodyChunks).toString();
      expect(bodyStr).toContain("report.pdf");
      expect(bodyStr).toContain("multipart/mixed");
    });

    it("sendMessage still uses raw base64 path for small plain emails", async () => {
      mockGmail.users.messages.send.mockResolvedValue({ data: { id: "sent-2" } });
      await provider.sendMessage(["x@y.com"], "s", "b");
      const call = mockGmail.users.messages.send.mock.calls[0][0];
      expect(call.media).toBeUndefined();
      expect(typeof call.requestBody.raw).toBe("string");
    });

    it("createDraft uses media upload when attachments are present and preserves threadId", async () => {
      mockGmail.users.drafts.create.mockResolvedValue({ data: { id: "draft-1" } });
      const id = await provider.createDraft(["x@y.com"], "s", "b", { attachments: [pdfAttachment] });
      expect(id).toBe("draft-1");
      const call = mockGmail.users.drafts.create.mock.calls[0][0];
      expect(call.media).toBeDefined();
      expect(call.media.mimeType).toBe("message/rfc822");
      expect(call.requestBody.message.raw).toBeUndefined();
    });
  });

  it("listLabels returns Label array", async () => {
    mockGmail.users.labels.list.mockResolvedValue({
      data: {
        labels: [
          { id: "INBOX", name: "INBOX", type: "system" },
          { id: "Label_1", name: "Work", type: "user" },
        ],
      },
    });

    const labels = await provider.listLabels();
    expect(labels).toHaveLength(2);
    expect(labels[0]).toEqual({ id: "INBOX", name: "INBOX", type: "system" });
    expect(labels[1]).toEqual({ id: "Label_1", name: "Work", type: "user" });
  });

  it("countUnreadByLabel fans out label.get in parallel and skips zero-unread labels", async () => {
    const labelDefs = [
      { id: "INBOX",   name: "INBOX",    unread: 4,  delay: 30 },
      { id: "Label_1", name: "Work",     unread: 0,  delay: 5  },
      { id: "Label_2", name: "Personal", unread: 12, delay: 0  },
      { id: "Label_3", name: "Promos",   unread: 1,  delay: 20 },
      { id: "Label_4", name: "Old",      unread: 0,  delay: 10 },
    ];
    mockGmail.users.labels.list.mockResolvedValue({
      data: { labels: labelDefs.map(({ id, name }) => ({ id, name })) },
    });
    mockGmail.users.labels.get.mockImplementation(async ({ id }: { id: string }) => {
      const def = labelDefs.find((l) => l.id === id)!;
      await new Promise((r) => setTimeout(r, def.delay));
      return { data: { messagesUnread: def.unread } };
    });

    const counts = await provider.countUnreadByLabel();
    expect(counts).toEqual([
      { labelId: "Label_2", name: "Personal", unread: 12 },
      { labelId: "INBOX",   name: "INBOX",    unread: 4 },
      { labelId: "Label_3", name: "Promos",   unread: 1 },
    ]);
    expect(mockGmail.users.labels.get).toHaveBeenCalledTimes(5);
  });
});

describe("GmailProvider label resolution", () => {
  let mockGmail: ReturnType<typeof createMockGmail>;
  let provider: GmailProvider;

  beforeEach(() => {
    mockGmail = createMockGmail();
    provider = new GmailProvider(mockGmail as any);
    mockGmail.users.labels.list.mockResolvedValue({
      data: {
        labels: [
          { id: "INBOX", name: "INBOX", type: "system" },
          { id: "Label_7", name: "Investing", type: "user" },
          { id: "Label_9", name: "Newsletters", type: "user" },
        ],
      },
    });
  });

  it("maps a label name to its ID, case-insensitively", async () => {
    expect(await provider.resolveLabelIds(["investing"])).toEqual(["Label_7"]);
  });

  it("passes through values that are already label IDs", async () => {
    expect(await provider.resolveLabelIds(["Label_7", "INBOX"])).toEqual(["Label_7", "INBOX"]);
  });

  it("throws with the available label names when the name is unknown", async () => {
    await expect(provider.resolveLabelIds(["Newsletters/Investing"])).rejects.toThrow(/Investing, Newsletters/);
  });

  it("creates the label when asked to", async () => {
    mockGmail.users.labels.create.mockResolvedValue({ data: { id: "Label_42", name: "Newsletters/Investing" } });
    expect(await provider.resolveLabelIds(["Newsletters/Investing"], { create: true })).toEqual(["Label_42"]);
  });

  it("batchModifyLabels sends IDs, not names", async () => {
    await provider.batchModifyLabels(["m1"], ["Investing"], ["INBOX"]);
    const body = mockGmail.users.messages.batchModify.mock.calls[0][0].requestBody;
    expect(body.addLabelIds).toEqual(["Label_7"]);
    expect(body.removeLabelIds).toEqual(["INBOX"]);
  });
});

describe("GmailProvider untrusted-read lock support", () => {
  it("hasCorrespondedWith searches, then requires an exact address on From/To/Cc/Bcc", async () => {
    const mockGmail = createMockGmail();
    const provider = new GmailProvider(mockGmail as any);
    const meta = (name: string, value: string) => ({ data: { payload: { headers: [{ name, value }] } } });
    mockGmail.users.messages.list.mockResolvedValue({ data: { messages: [{ id: "m1" }, { id: "m2" }] } });
    mockGmail.users.messages.get
      .mockResolvedValueOnce(meta("To", "xfriend@example.net"))
      .mockResolvedValueOnce(meta("From", "Friend <FRIEND@example.net>"));
    expect(await provider.hasCorrespondedWith("friend@example.net")).toBe(true);
    expect(mockGmail.users.messages.list).toHaveBeenCalledWith({ userId: "me", q: "from:friend@example.net OR to:friend@example.net", maxResults: 50 });
    expect(mockGmail.users.messages.get).toHaveBeenCalledWith(expect.objectContaining({ id: "m1", format: "metadata", metadataHeaders: ["From", "To", "Cc", "Bcc"] }));

    mockGmail.users.messages.get.mockReset();
    mockGmail.users.messages.get.mockResolvedValueOnce(meta("To", "xfriend@example.net")).mockResolvedValueOnce(meta("From", "friend@example.net.attacker.example"));
    expect(await provider.hasCorrespondedWith("friend@example.net")).toBe(false);

    mockGmail.users.messages.list.mockResolvedValue({ data: {} });
    expect(await provider.hasCorrespondedWith("nobody@example.net")).toBe(false);
    expect((provider as any).hasSentTo).toBeUndefined();
  });

  it("carries every Authentication-Results header, in order, as evidence on every message", async () => {
    const mockGmail = createMockGmail();
    const provider = new GmailProvider(mockGmail as any);
    const data = {
      id: "m1", threadId: "t1", labelIds: ["SENT"], snippet: "s",
      payload: { headers: [
        { name: "Authentication-Results", value: "mx.google.com; dmarc=pass header.from=example.net" },
        { name: "From", value: "a@example.net" },
        { name: "Authentication-Results", value: "mx.example.net; dmarc=none" },
      ], parts: [] },
    };
    mockGmail.users.messages.list.mockResolvedValue({ data: { messages: [{ id: "m1" }] } });
    mockGmail.users.messages.get.mockResolvedValue({ data });
    const [summary] = await provider.searchMessages("x");
    expect(summary.auth).toEqual({ authenticationResults: ["mx.google.com; dmarc=pass header.from=example.net", "mx.example.net; dmarc=none"] });
    expect(mockGmail.users.messages.get).toHaveBeenCalledWith(expect.objectContaining({ metadataHeaders: expect.arrayContaining(["Authentication-Results"]) }));
    expect((await provider.readMessage("m1")).auth).toEqual(summary.auth);
  });

  it("draftFingerprint changes when the draft's message, headers or snippet change", async () => {
    const mockGmail = createMockGmail();
    (mockGmail.users.drafts as any).get = vi.fn();
    const provider = new GmailProvider(mockGmail as any);
    const draft = (id: string, to: string, snippet: string) => ({ data: { message: { id, snippet, payload: { headers: [{ name: "To", value: to }, { name: "Subject", value: "Hi" }] } } } });
    mockGmail.users.drafts.get
      .mockResolvedValueOnce(draft("msg-1", "a@example.net", "hello"))
      .mockResolvedValueOnce(draft("msg-1", "a@example.net", "hello"))
      .mockResolvedValueOnce(draft("msg-2", "a@example.net", "hello"))
      .mockResolvedValueOnce(draft("msg-1", "b@example.net", "hello"))
      .mockResolvedValueOnce(draft("msg-1", "a@example.net", "changed"));
    const base = await provider.draftFingerprint("d1");
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(await provider.draftFingerprint("d1")).toBe(base);
    expect(await provider.draftFingerprint("d1")).not.toBe(base);
    expect(await provider.draftFingerprint("d1")).not.toBe(base);
    expect(await provider.draftFingerprint("d1")).not.toBe(base);
  });
});

type Hdr = { name: string; value: string };
const h = (o: Record<string, string>): Hdr[] => Object.entries(o).map(([name, value]) => ({ name, value }));
const b64 = (s: string) => Buffer.from(s, "utf-8").toString("base64url");
const text = (s: string) => ({ mimeType: "text/plain", filename: "", body: { data: b64(s), size: s.length } });
const html = (s: string) => ({ mimeType: "text/html", filename: "", body: { data: b64(s), size: s.length } });
const file = (filename: string, mimeType: string, attachmentId = "att-1") => ({ mimeType, filename, body: { attachmentId, size: 10 } });

function mockMailbox() {
  return {
    users: {
      getProfile: vi.fn().mockResolvedValue({ data: { emailAddress: "me@example.com" } }),
      messages: {
        list: vi.fn().mockResolvedValue({ data: { messages: [] } }), get: vi.fn(),
        send: vi.fn().mockResolvedValue({ data: { id: "sent-1" } }),
        modify: vi.fn().mockResolvedValue({}), batchModify: vi.fn().mockResolvedValue({}),
        attachments: { get: vi.fn().mockResolvedValue({ data: { data: b64("%PDF-original") } }) },
      },
      labels: { list: vi.fn(), create: vi.fn(), get: vi.fn() },
      drafts: { create: vi.fn().mockResolvedValue({ data: { id: "draft-1" } }), get: vi.fn(), update: vi.fn().mockResolvedValue({}) },
      settings: { sendAs: { list: vi.fn().mockResolvedValue({ data: { sendAs: [
        { sendAsEmail: "me@example.com", isPrimary: true },
        { sendAsEmail: "sales@example.com", verificationStatus: "accepted" },
      ] } }) } },
    },
  };
}

async function rawOf(call: any): Promise<string> {
  const raw = call.requestBody?.raw ?? call.requestBody?.message?.raw;
  if (raw) return Buffer.from(raw, "base64url").toString("utf-8");
  const chunks: Buffer[] = [];
  for await (const c of call.media.body) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString("utf-8");
}
const headerLine = (raw: string, name: string) =>
  raw.split("\r\n\r\n")[0].split("\r\n").find((l) => l.toLowerCase().startsWith(name.toLowerCase() + ":")) ?? "";

describe("GmailProvider against a mailbox mock", () => {
  let g: ReturnType<typeof mockMailbox>;
  let p: GmailProvider;
  beforeEach(() => { g = mockMailbox(); p = new GmailProvider(g as any); });

  describe("reading bodies", () => {
    const read = async (payload: any) => {
      g.users.messages.get.mockResolvedValue({ data: { id: "m1", threadId: "t1", payload: { headers: h({ From: "a@example.net" }), ...payload } } });
      return p.readMessage("m1");
    };
    it("a .txt attachment does not blank the body", async () => {
      const msg = await read({ mimeType: "multipart/mixed", parts: [
        { mimeType: "multipart/alternative", parts: [text("The real message"), html("<p>The real message</p>")] },
        file("notes.txt", "text/plain"),
      ] });
      expect(msg.body).toBe("The real message");
    });
    it("a mailing-list footer part does not replace the body", async () => {
      const msg = await read({ mimeType: "multipart/mixed", parts: [
        { mimeType: "multipart/alternative", parts: [text("The real message"), html("<p>The real message</p>")] },
        text("_____\nTo unsubscribe visit example.com"),
      ] });
      expect(msg.body).toContain("The real message");
    });
    it("text after an inline attachment is kept", async () => {
      const msg = await read({ mimeType: "multipart/mixed", parts: [text("Before the PDF."), file("a.pdf", "application/pdf"), text("After the PDF.")] });
      expect(msg.body).toContain("Before the PDF.");
      expect(msg.body).toContain("After the PDF.");
    });
    it("an empty text/plain alternative falls back to the HTML", async () => {
      const msg = await read({ mimeType: "multipart/alternative", parts: [
        { mimeType: "text/plain", filename: "", body: { size: 0 } }, html("<p>Only here</p>"),
      ] });
      expect(msg.body).toContain("Only here");
    });
    it("leaves the text of an attached message out of the body", async () => {
      const msg = await read({ mimeType: "multipart/mixed", parts: [
        text("Outer"), { mimeType: "message/rfc822", filename: "old.eml", body: {}, parts: [text("Inner")] },
      ] });
      expect(msg.body).toBe("Outer");
    });
    it("does the same when the attached message has no filename, unless it is all there is", async () => {
      const attached = { mimeType: "message/rfc822", filename: "", body: {}, parts: [text("Inner")] };
      expect((await read({ mimeType: "multipart/mixed", parts: [text("Outer"), attached] })).body).toBe("Outer");
      expect((await read({ mimeType: "multipart/mixed", parts: [attached] })).body).toBe("Inner");
    });
    it("escapes a plain footer joined onto an HTML body", async () => {
      const msg = await read({ mimeType: "multipart/mixed", parts: [html("<p>Hi</p>"), text("a <b> footer")] });
      expect(msg.bodyIsHtml).toBe(true);
      expect(msg.body).toBe("<p>Hi</p>\na &lt;b&gt; footer");
    });
  });

  describe("labels and folders", () => {
    beforeEach(() => {
      g.users.labels.list.mockResolvedValue({ data: { labels: [
        { id: "INBOX", name: "INBOX", type: "system" },
        { id: "Label_7", name: "TODO", type: "user" },
      ] } });
      g.users.labels.create.mockResolvedValue({ data: { id: "Label_8", name: "CLIENTS" } });
    });
    it("an all-caps user label is resolved to its ID", async () => {
      await p.modifyLabels("m1", ["TODO"], []);
      expect(g.users.messages.modify.mock.calls[0][0].requestBody.addLabelIds).toEqual(["Label_7"]);
    });
    it("a missing all-caps label is created when create is set", async () => {
      expect(await p.resolveLabelIds(["CLIENTS"], { create: true })).toEqual(["Label_8"]);
    });
    it("a folder name with a space stays one label: term", async () => {
      await p.findMessageIds("older_than:30d", "Work Old");
      const q = g.users.messages.list.mock.calls[0][0].q as string;
      expect(q).toMatch(/^label:("Work Old"|\(Work Old\)|work-old) older_than:30d$/i);
    });
    it("messagesSince keeps a folder name with a space as one label: term", async () => {
      await p.messagesSince("2026-12-01T00:00:00Z", "Work Old");
      const q = g.users.messages.list.mock.calls[0][0].q as string;
      expect(q).toMatch(/ label:("Work Old"|\(Work Old\)|work-old)$/i);
    });
    it("passes system label IDs through without a lookup", async () => {
      const ids = ["INBOX", "UNREAD", "STARRED", "IMPORTANT", "SENT", "DRAFT", "TRASH", "SPAM", "CHAT", "CATEGORY_PERSONAL", "CATEGORY_FORUMS", "Label_12"];
      expect(await p.resolveLabelIds(ids)).toEqual(ids);
      expect(g.users.labels.list).not.toHaveBeenCalled();
    });
  });

  describe("replies", () => {
    const original = (headers: Record<string, string>) =>
      g.users.messages.get.mockResolvedValue({ data: { id: "m1", threadId: "t1", payload: { mimeType: "text/plain", headers: h(headers), body: { data: b64("orig") } } } });
    it("a reply carries the whole References chain", async () => {
      original({ From: "a@example.net", Subject: "Hi", "Message-ID": "<3@x>", References: "<1@x> <2@x>" });
      await p.replyToMessage("m1", "ok");
      expect(g.users.messages.get.mock.calls[0][0].metadataHeaders).toContain("References");
      expect(headerLine(await rawOf(g.users.messages.send.mock.calls[0][0]), "References")).toBe("References: <1@x> <2@x> <3@x>");
    });
    it("reply-all does not send to the account's own alias", async () => {
      original({ From: "a@example.net", To: "sales@example.com, b@example.org", Subject: "Hi", "Message-ID": "<3@x>" });
      await p.replyToMessage("m1", "ok", { replyAll: true });
      expect(headerLine(await rawOf(g.users.messages.send.mock.calls[0][0]), "To")).toBe("To: a@example.net, b@example.org");
    });
    it("replies to every address in a two-address Reply-To", async () => {
      original({ From: "a@example.net", "Reply-To": "a@example.net, team@example.net", Subject: "Hi", "Message-ID": "<3@x>" });
      await p.replyToMessage("m1", "ok");
      expect(headerLine(await rawOf(g.users.messages.send.mock.calls[0][0]), "To")).toBe("To: a@example.net, team@example.net");
    });
    it("drops an empty recipient group from reply-all", async () => {
      original({ From: "a@example.net", To: "undisclosed-recipients:;", Subject: "Hi", "Message-ID": "<3@x>" });
      await p.replyToMessage("m1", "ok", { replyAll: true });
      expect(headerLine(await rawOf(g.users.messages.send.mock.calls[0][0]), "To")).toBe("To: a@example.net");
    });
    it.each([false, true])("refuses a message with no usable reply address (replyAll: %s)", async (replyAll) => {
      original({ Subject: "Hi", "Message-ID": "<3@x>" });
      await expect(p.replyToMessage("m1", "ok", { replyAll })).rejects.toThrow(/no usable Reply-To or From/);
      expect(g.users.messages.send).not.toHaveBeenCalled();
    });
  });

  describe("forwards", () => {
    it("forwarding an HTML-only message does not send its markup as plain text", async () => {
      g.users.messages.get.mockResolvedValue({ data: { id: "m1", payload: { mimeType: "text/html", headers: h({ From: "a@example.net", Subject: "Hi" }), body: { data: b64("<p>Hello <b>there</b></p>") } } } });
      await p.forwardMessage("m1", ["b@example.org"]);
      const raw = await rawOf(g.users.messages.send.mock.calls[0][0]);
      const plainWithTags = /Content-Type: text\/plain/.test(raw) && raw.includes("<b>there</b>");
      expect(plainWithTags).toBe(false);
    });
  });

  it("skips a message deleted between the list and the get", async () => {
    g.users.messages.list.mockResolvedValue({ data: { messages: [{ id: "gone" }, { id: "kept" }] } });
    g.users.messages.get.mockImplementation(async ({ id }: any) => {
      if (id === "gone") throw Object.assign(new Error("Requested entity was not found."), { code: 404 });
      return { data: { id, payload: { headers: [] } } };
    });
    expect((await p.searchMessages("x")).map((m) => m.id)).toEqual(["kept"]);
  });

  describe("new-recipient check", () => {
    let logDir: string;
    let ctx: any;
    beforeEach(() => {
      logDir = mkdtempSync(join(tmpdir(), "mbx-gmail-"));
      process.env.MAILBOX_MCP_LOG_DIR = logDir;
      clearSendLimit("personal");
      ctx = { accountManager: { listAccounts: vi.fn(), getAccount: () => ({ provider: "gmail", email: "me@example.com" }) }, getProvider: async () => p };
    });
    afterEach(() => { delete process.env.MAILBOX_MCP_LOG_DIR; rmSync(logDir, { recursive: true, force: true }); });

    it("creating a draft to a new address does not satisfy the new-recipient check", async () => {
      // Stateful mailbox: a created draft shows up in messages.list, as Gmail does with the DRAFT label.
      const mailbox: any[] = [];
      g.users.drafts.create.mockImplementation(async (call: any) => {
        const to = headerLine(await rawOf(call), "To").slice(4);
        mailbox.push({ id: "d-msg", labelIds: ["DRAFT"], payload: { headers: h({ From: "me@example.com", To: to }) } });
        return { data: { id: "draft-1" } };
      });
      g.users.messages.list.mockImplementation(async ({ q }: any) => ({ data: { messages: /-in:drafts?|-label:drafts?/i.test(q) ? [] : mailbox.map((m) => ({ id: m.id })) } }));
      g.users.messages.get.mockImplementation(async ({ id }: any) => ({ data: mailbox.find((m) => m.id === id) }));
      const send = () => handleToolCall("send_email", { account: "personal", to: ["new@example.net"], subject: "s", body: "b" }, ctx);
      expect((await send()).content[0].text).toContain("confirm_new_recipient"); // control: refused before the draft exists
      await handleToolCall("create_draft", { account: "personal", to: ["new@example.net"], subject: "s", body: "b" }, ctx);
      expect((await send()).content[0].text).toContain("confirm_new_recipient");
      expect(g.users.messages.send).not.toHaveBeenCalled();
    });
  });
});
