// tests/providers/jmap.test.ts
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JmapProvider } from "../../src/providers/jmap.js";
import { handleToolCall, type ToolContext } from "../../src/tools/registry.js";
import "../../src/tools/actions.js";
import "../../src/tools/manage.js";
import "../../src/tools/read.js";

process.env.MAILBOX_MCP_LOG_DIR = mkdtempSync(join(tmpdir(), "mailbox-mcp-jmap-"));
delete process.env.MAILBOX_MCP_TOOLS;
delete process.env.MAILBOX_MCP_PROFILE;

// Mock global fetch
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

function mockSessionResponse() {
  return {
    ok: true,
    json: async () => ({
      apiUrl: "https://api.fastmail.com/jmap/api/",
      downloadUrl: "https://api.fastmail.com/jmap/download/{accountId}/{blobId}/{name}?accept={type}",
      uploadUrl: "https://api.fastmail.com/jmap/upload/{accountId}/",
      accounts: { "u1234": { name: "test@fastmail.com", isPersonal: true } },
      primaryAccounts: { "urn:ietf:params:jmap:mail": "u1234" },
    }),
  };
}

function mockApiResponse(methodResponses: any[]) {
  return {
    ok: true,
    json: async () => ({ methodResponses }),
  };
}

function mockIdentityResponse(emails: string[] = ["test@fastmail.com"]) {
  return mockApiResponse([["Identity/get", { list: emails.map((email, i) => ({ id: `i${i + 1}`, email })) }, "0"]]);
}

function mockMailboxResponse() {
  return mockApiResponse([["Mailbox/get", { list: [
    { id: "mbox-drafts", name: "Drafts", role: "drafts" },
    { id: "mbox-sent", name: "Sent", role: "sent" },
  ] }, "0"]]);
}

describe("JmapProvider", () => {
  let provider: JmapProvider;

  beforeEach(() => {
    mockFetch.mockReset();
    provider = new JmapProvider("fastmail.com", "test@fastmail.com", "testuser", "testpass");
  });

  it("has correct type and capabilities", () => {
    expect(provider.type).toBe("jmap");
    expect(provider.capabilities.threads).toBe(true);
    expect(provider.capabilities.attachments).toBe(true);
    expect(provider.capabilities.inboxSummary).toBe(true);
    expect(provider.capabilities.filters).toBe(false);
    expect(provider.capabilities.signatures).toBe(false);
    expect(provider.capabilities.vacation).toBe(false);
  });

  it("discovers session on first API call", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockApiResponse([
        ["Email/query", { ids: ["m1"] }, "0"],
        ["Email/get", { list: [{
          id: "m1", threadId: "t1",
          from: [{ name: "Sender", email: "sender@example.com" }],
          to: [{ name: "Me", email: "test@fastmail.com" }],
          subject: "Test", preview: "Hello world",
          receivedAt: "2026-03-31T10:00:00Z",
          mailboxIds: { "inbox-id": true },
          hasAttachment: false,
        }] }, "1"],
      ]));

    const results = await provider.searchMessages("Test");
    expect(results).toHaveLength(1);
    expect(results[0].subject).toBe("Test");
    expect(results[0].from).toContain("sender@example.com");

    // Verify session discovery was called
    expect(mockFetch).toHaveBeenCalledWith(
      "https://fastmail.com/.well-known/jmap",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: expect.stringContaining("Basic") }),
      })
    );
  });

  it("caches session after first discovery", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockApiResponse([
        ["Email/query", { ids: [] }, "0"],
        ["Email/get", { list: [] }, "1"],
      ]))
      .mockResolvedValueOnce(mockApiResponse([
        ["Email/query", { ids: [] }, "0"],
        ["Email/get", { list: [] }, "1"],
      ]));

    await provider.searchMessages("first");
    await provider.searchMessages("second");

    const sessionCalls = mockFetch.mock.calls.filter(
      (c: any) => c[0].includes(".well-known")
    );
    expect(sessionCalls).toHaveLength(1);
  });

  it("readMessage returns full raw email (fencing applied at MCP exit)", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockApiResponse([
        ["Email/get", { list: [{
          id: "m1", threadId: "t1",
          from: [{ name: "Sender", email: "sender@example.com" }],
          to: [{ name: "Me", email: "test@fastmail.com" }],
          cc: [{ email: "cc@example.com" }],
          bcc: [],
          replyTo: [{ email: "reply@example.com" }],
          subject: "Important",
          preview: "Preview text",
          receivedAt: "2026-03-31T10:00:00Z",
          mailboxIds: { "inbox-id": true },
          hasAttachment: true,
          textBody: [{ partId: "1" }],
          bodyValues: { "1": { value: "Hello there" } },
          attachments: [{ blobId: "b1", name: "doc.pdf", type: "application/pdf", size: 1024 }],
        }] }, "0"],
      ]));

    const msg = await provider.readMessage("m1");
    expect(msg.id).toBe("m1");
    expect(msg.body).toBe("Hello there");
    expect(msg.subject).toBe("Important");
    expect(msg.attachments).toHaveLength(1);
    expect(msg.attachments[0].filename).toBe("doc.pdf");
  });

  it("readThread returns native thread with multiple messages", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockApiResponse([
        ["Thread/get", { list: [{ id: "t1", emailIds: ["m1", "m2"] }] }, "0"],
        ["Email/get", { list: [
          {
            id: "m1", threadId: "t1",
            from: [{ email: "a@example.com" }], to: [{ email: "b@example.com" }],
            subject: "Thread subject", preview: "First",
            receivedAt: "2026-03-31T09:00:00Z",
            mailboxIds: {}, hasAttachment: false,
            textBody: [{ partId: "1" }], bodyValues: { "1": { value: "First message" } },
            attachments: [],
          },
          {
            id: "m2", threadId: "t1",
            from: [{ email: "b@example.com" }], to: [{ email: "a@example.com" }],
            subject: "Re: Thread subject", preview: "Second",
            receivedAt: "2026-03-31T10:00:00Z",
            mailboxIds: {}, hasAttachment: false,
            textBody: [{ partId: "1" }], bodyValues: { "1": { value: "Second message" } },
            attachments: [],
          },
        ] }, "1"],
      ]));

    const thread = await provider.readThread("t1");
    expect(thread.id).toBe("t1");
    expect(thread.messages).toHaveLength(2);
    expect(thread.messages[0].body).toContain("First message");
    expect(thread.messages[1].body).toContain("Second message");
  });

  it("inboxSummary returns counts and recent messages", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      // Step 1: Find inbox mailbox
      .mockResolvedValueOnce(mockApiResponse([
        ["Mailbox/query", { ids: ["mbox-inbox"] }, "0"],
        ["Mailbox/get", { list: [{ id: "mbox-inbox", name: "Inbox", role: "inbox", totalEmails: 42, unreadEmails: 5 }] }, "1"],
      ]))
      // Step 2: Get recent emails from inbox
      .mockResolvedValueOnce(mockApiResponse([
        ["Email/query", { ids: ["m1"] }, "0"],
        ["Email/get", { list: [{
          id: "m1", threadId: "t1",
          from: [{ email: "sender@example.com" }],
          to: [{ email: "test@fastmail.com" }],
          subject: "Recent", preview: "Latest",
          receivedAt: "2026-03-31T10:00:00Z",
          mailboxIds: { "mbox-inbox": true },
          hasAttachment: false,
        }] }, "1"],
      ]));

    const summary = await provider.inboxSummary();
    expect(summary.total).toBe(42);
    expect(summary.unread).toBe(5);
    expect(summary.recent).toHaveLength(1);
  });

  it("sendMessage creates and submits an email", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockIdentityResponse())
      .mockResolvedValueOnce(mockMailboxResponse())
      .mockResolvedValueOnce(mockApiResponse([
        ["Email/set", { created: { "draft0": { id: "m-new" } } }, "0"],
        ["EmailSubmission/set", { created: { "sub0": { id: "s1" } } }, "1"],
      ]));
    const id = await provider.sendMessage(["to@example.com"], "Hello", "Body text");
    expect(id).toBe("m-new");
    const apiCall = JSON.parse(mockFetch.mock.calls[3][1].body);
    const emailSet = apiCall.methodCalls[0];
    expect(emailSet[0]).toBe("Email/set");
    const created = emailSet[1].create.draft0;
    expect(created.to).toEqual([{ email: "to@example.com" }]);
    expect(created.subject).toBe("Hello");
  });

  it("sendMessage includes cc and bcc when provided", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockIdentityResponse())
      .mockResolvedValueOnce(mockMailboxResponse())
      .mockResolvedValueOnce(mockApiResponse([
        ["Email/set", { created: { "draft0": { id: "m-cc" } } }, "0"],
        ["EmailSubmission/set", { created: { "sub0": {} } }, "1"],
      ]));
    await provider.sendMessage(["to@example.com"], "Test", "Body", {
      cc: ["cc@example.com"], bcc: ["bcc@example.com"],
    });
    const apiCall = JSON.parse(mockFetch.mock.calls[3][1].body);
    const created = apiCall.methodCalls[0][1].create.draft0;
    expect(created.cc).toEqual([{ email: "cc@example.com" }]);
    expect(created.bcc).toEqual([{ email: "bcc@example.com" }]);
  });

  it("replyToMessage fetches original and sends reply", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockApiResponse([
        ["Email/get", { list: [{
          id: "m-orig", threadId: "t1",
          from: [{ email: "original@example.com" }],
          to: [{ email: "test@fastmail.com" }],
          cc: [], bcc: [], replyTo: [],
          subject: "Original", preview: "",
          receivedAt: "2026-03-31T10:00:00Z",
          mailboxIds: {}, hasAttachment: false,
          textBody: [{ partId: "1" }],
          bodyValues: { "1": { value: "Original body" } },
          attachments: [],
        }] }, "0"],
      ]))
      .mockResolvedValueOnce(mockIdentityResponse())
      .mockResolvedValueOnce(mockMailboxResponse())
      .mockResolvedValueOnce(mockApiResponse([
        ["Email/set", { created: { "draft0": { id: "m-reply" } } }, "0"],
        ["EmailSubmission/set", { created: { "sub0": {} } }, "1"],
      ]));
    const id = await provider.replyToMessage("m-orig", "Reply body");
    expect(id).toBe("m-reply");
  });

  it("createDraft creates email in drafts mailbox", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockIdentityResponse())
      .mockResolvedValueOnce(mockApiResponse([
        ["Mailbox/query", { ids: ["mbox-drafts"] }, "0"],
        ["Mailbox/get", { list: [{ id: "mbox-drafts", name: "Drafts", role: "drafts" }] }, "1"],
      ]))
      .mockResolvedValueOnce(mockApiResponse([
        ["Email/set", { created: { "draft0": { id: "d-new" } } }, "0"],
      ]));
    const id = await provider.createDraft(["to@example.com"], "Draft Subject", "Draft body");
    expect(id).toBe("d-new");
  });

  it("sendMessage uploads attachments and references blobIds", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockIdentityResponse())
      .mockResolvedValueOnce(mockMailboxResponse())
      // blob upload response
      .mockResolvedValueOnce({ ok: true, json: async () => ({ blobId: "B1", size: 13, type: "application/pdf" }) })
      .mockResolvedValueOnce(mockApiResponse([
        ["Email/set", { created: { "draft0": { id: "m-att" } } }, "0"],
        ["EmailSubmission/set", { created: { "sub0": { id: "s1" } } }, "1"],
      ]));

    const id = await provider.sendMessage(["to@example.com"], "Hi", "Body", {
      attachments: [{ filename: "report.pdf", mimeType: "application/pdf", data: Buffer.from("%PDF-1.4\nhi") }],
    });
    expect(id).toBe("m-att");

    // The upload follows the identity and mailbox lookups
    const uploadCall = mockFetch.mock.calls[3];
    expect(uploadCall[0]).toBe("https://api.fastmail.com/jmap/upload/u1234/");
    expect(uploadCall[1].method).toBe("POST");
    expect(uploadCall[1].headers["Content-Type"]).toBe("application/pdf");

    // Then the Email/set with attachments referencing the blobId
    const apiCall = JSON.parse(mockFetch.mock.calls[4][1].body);
    const created = apiCall.methodCalls[0][1].create.draft0;
    expect(created.attachments).toHaveLength(1);
    expect(created.attachments[0]).toMatchObject({
      blobId: "B1",
      type: "application/pdf",
      name: "report.pdf",
      disposition: "attachment",
    });
  });

  it("createDraft uploads attachments and references blobIds", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockIdentityResponse())
      // Drafts mailbox lookup
      .mockResolvedValueOnce(mockApiResponse([
        ["Mailbox/query", { ids: ["mbox-drafts"] }, "0"],
        ["Mailbox/get", { list: [{ id: "mbox-drafts", name: "Drafts", role: "drafts" }] }, "1"],
      ]))
      // Blob upload
      .mockResolvedValueOnce({ ok: true, json: async () => ({ blobId: "B2", size: 5, type: "text/plain" }) })
      // Email/set
      .mockResolvedValueOnce(mockApiResponse([
        ["Email/set", { created: { "draft0": { id: "d-att" } } }, "0"],
      ]));

    const id = await provider.createDraft(["to@example.com"], "Draft", "Body", {
      attachments: [{ filename: "notes.txt", mimeType: "text/plain", data: Buffer.from("hello") }],
    });
    expect(id).toBe("d-att");

    const apiCall = JSON.parse(mockFetch.mock.calls[4][1].body);
    const created = apiCall.methodCalls[0][1].create.draft0;
    expect(created.attachments).toHaveLength(1);
    expect(created.attachments[0].blobId).toBe("B2");
    expect(created.attachments[0].name).toBe("notes.txt");
  });

  it("trashMessages moves emails to trash mailbox", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockApiResponse([
        ["Mailbox/query", { ids: ["mbox-trash"] }, "0"],
        ["Mailbox/get", { list: [{ id: "mbox-trash", name: "Trash", role: "trash" }] }, "1"],
      ]))
      .mockResolvedValueOnce(mockApiResponse([
        ["Email/set", { updated: { "m1": null, "m2": null } }, "0"],
      ]));
    await provider.trashMessages(["m1", "m2"]);
    const apiCall = JSON.parse(mockFetch.mock.calls[2][1].body);
    const emailSet = apiCall.methodCalls[0];
    expect(emailSet[0]).toBe("Email/set");
    expect(emailSet[1].update.m1.mailboxIds).toEqual({ "mbox-trash": true });
    expect(emailSet[1].update.m2.mailboxIds).toEqual({ "mbox-trash": true });
  });

  it("listLabels returns mailboxes as labels", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockApiResponse([
        ["Mailbox/get", { list: [
          { id: "mbox-inbox", name: "Inbox", role: "inbox" },
          { id: "mbox-sent", name: "Sent", role: "sent" },
          { id: "mbox-custom", name: "Projects", role: null },
        ] }, "0"],
      ]));
    const labels = await provider.listLabels();
    expect(labels).toHaveLength(3);
    expect(labels[0]).toEqual({ id: "mbox-inbox", name: "Inbox", type: "system" });
    expect(labels[2]).toEqual({ id: "mbox-custom", name: "Projects", type: "user" });
  });

  it("createLabel creates a new mailbox", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockApiResponse([
        ["Mailbox/set", { created: { "mbox0": { id: "mbox-new" } } }, "0"],
      ]));
    const label = await provider.createLabel("New Label");
    expect(label).toEqual({ id: "mbox-new", name: "New Label", type: "user" });
  });

  it("deleteLabel destroys a mailbox", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockApiResponse([
        ["Mailbox/set", { destroyed: ["mbox-del"] }, "0"],
      ]));
    await provider.deleteLabel("mbox-del");
    const apiCall = JSON.parse(mockFetch.mock.calls[1][1].body);
    expect(apiCall.methodCalls[0][1].destroy).toEqual(["mbox-del"]);
  });

  it("readMessage falls back to HTML body when no plain-text part exists", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockApiResponse([
        ["Email/get", { list: [{
          id: "m-html", threadId: "t1",
          from: [{ email: "sender@example.com" }],
          to: [{ email: "me@example.com" }],
          cc: [], bcc: [], replyTo: [],
          subject: "HTML only",
          preview: "Rich content",
          receivedAt: "2026-03-31T10:00:00Z",
          mailboxIds: {},
          hasAttachment: false,
          textBody: [],
          htmlBody: [{ partId: "html-1" }],
          bodyValues: { "html-1": { value: "<p>Hello</p>" } },
          attachments: [],
        }] }, "0"],
      ]));
    const msg = await provider.readMessage("m-html");
    expect(msg.body).toBe("<p>Hello</p>");
  });

  it("readMessage prefers plain text when both plain and html are present", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockApiResponse([
        ["Email/get", { list: [{
          id: "m-both", threadId: "t1",
          from: [{ email: "sender@example.com" }],
          to: [{ email: "me@example.com" }],
          cc: [], bcc: [], replyTo: [],
          subject: "Multipart",
          preview: "",
          receivedAt: "2026-03-31T10:00:00Z",
          mailboxIds: {},
          hasAttachment: false,
          textBody: [{ partId: "text-1" }],
          htmlBody: [{ partId: "html-1" }],
          bodyValues: {
            "text-1": { value: "Plain version" },
            "html-1": { value: "<p>HTML version</p>" },
          },
          attachments: [],
        }] }, "0"],
      ]));
    const msg = await provider.readMessage("m-both");
    expect(msg.body).toBe("Plain version");
  });

  it("downloadAttachment fetches blob", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockApiResponse([
        ["Email/get", { list: [{
          id: "m1", threadId: "t1",
          from: [{ email: "a@b.com" }], to: [{ email: "test@fastmail.com" }],
          subject: "With attachment", preview: "",
          receivedAt: "2026-03-31T10:00:00Z",
          mailboxIds: {}, hasAttachment: true,
          textBody: [{ partId: "1" }], bodyValues: { "1": { value: "" } },
          cc: [], bcc: [], replyTo: [],
          attachments: [{ blobId: "blob-1", name: "file.pdf", type: "application/pdf", size: 2048 }],
        }] }, "0"],
      ]))
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
    const result = await provider.downloadAttachment("m1", "blob-1");
    expect(result.filename).toBe("file.pdf");
    expect(result.mimeType).toBe("application/pdf");
    expect(result.data).toBeInstanceOf(Buffer);
  });
});

describe("JmapProvider from address", () => {
  let provider: JmapProvider;

  beforeEach(() => {
    mockFetch.mockReset();
    provider = new JmapProvider("fastmail.com", "test@fastmail.com", "testuser", "testpass");
  });

  it("sends as a matching identity and passes its identityId on the submission", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockApiResponse([["Identity/get", { list: [
        { id: "i1", email: "test@fastmail.com" },
        { id: "i2", email: "alias@fastmail.com" },
      ] }, "0"]]))
      .mockResolvedValueOnce(mockMailboxResponse())
      .mockResolvedValueOnce(mockApiResponse([
        ["Email/set", { created: { draft0: { id: "e1" } } }, "0"],
        ["EmailSubmission/set", { created: { sub0: { id: "s1" } } }, "1"],
      ]));

    await provider.sendMessage(["a@b.com"], "Hi", "Body", { from: "alias@fastmail.com" });

    const sendBody = JSON.parse(mockFetch.mock.calls[3][1].body);
    const emailSet = sendBody.methodCalls.find((c: any[]) => c[0] === "Email/set");
    const submission = sendBody.methodCalls.find((c: any[]) => c[0] === "EmailSubmission/set");
    expect(emailSet[1].create.draft0.from).toEqual([{ email: "alias@fastmail.com" }]);
    expect(submission[1].create.sub0.identityId).toBe("i2");
  });

  it("rejects a from with no matching identity, naming the ones that exist", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockApiResponse([["Identity/get", { list: [
        { id: "i1", email: "test@fastmail.com" },
      ] }, "0"]]));

    await expect(
      provider.sendMessage(["a@b.com"], "Hi", "Body", { from: "nope@x.com" }),
    ).rejects.toThrow(/Cannot send as "nope@x\.com".*test@fastmail\.com/s);
  });

  it("sends as the identity matching the account address when from is omitted", async () => {
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockIdentityResponse(["alias@fastmail.com", "test@fastmail.com"]))
      .mockResolvedValueOnce(mockMailboxResponse())
      .mockResolvedValueOnce(mockApiResponse([
        ["Email/set", { created: { draft0: { id: "e1" } } }, "0"],
        ["EmailSubmission/set", { created: { sub0: { id: "s1" } } }, "1"],
      ]));

    await provider.sendMessage(["a@b.com"], "Hi", "Body", {});

    const [emailSet, submission] = JSON.parse(mockFetch.mock.calls[3][1].body).methodCalls;
    expect(emailSet[1].create.draft0.from).toEqual([{ email: "test@fastmail.com" }]);
    expect(submission[1].create.sub0.identityId).toBe("i2");
  });
});

describe("JmapProvider untrusted-read lock support", () => {
  it("hasCorrespondedWith narrows with the contains filter, then requires an exact From/To/Cc/Bcc address", async () => {
    mockFetch.mockReset();
    const provider = new JmapProvider("fastmail.com", "test@fastmail.com", "testuser", "testpass");
    const candidates = (emails: any[]) => mockApiResponse([["Email/query", { ids: emails.map((e) => e.id) }, "0"], ["Email/get", { list: emails }, "1"]]);
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(candidates([
        { id: "e1", to: [{ email: "xfriend@example.net" }] },
        { id: "e2", from: [{ email: "FRIEND@example.net" }], to: [{ email: "o@example.org" }] },
      ]));
    expect(await provider.hasCorrespondedWith("friend@example.net")).toBe(true);
    const calls = JSON.parse(mockFetch.mock.calls[1][1].body).methodCalls;
    expect(calls[0][0]).toBe("Email/query");
    expect(calls[0][1].filter).toEqual({ operator: "AND", conditions: [
      { notKeyword: "$draft" },
      { operator: "OR", conditions: [{ from: "friend@example.net" }, { to: "friend@example.net" }] },
    ] });
    expect(calls[0][1].limit).toBe(50);
    expect(calls[1][0]).toBe("Email/get");
    expect(calls[1][1].properties).toEqual(["id", "from", "to", "cc", "bcc"]);

    mockFetch.mockResolvedValueOnce(candidates([{ id: "e1", to: [{ email: "xfriend@example.net" }] }]));
    expect(await provider.hasCorrespondedWith("friend@example.net")).toBe(false);
    expect((provider as any).hasSentTo).toBeUndefined();
  });

  it("asks for Authentication-Results on every listing and carries it as evidence, with no mailbox lookups", async () => {
    mockFetch.mockReset();
    const provider = new JmapProvider("fastmail.com", "test@fastmail.com", "testuser", "testpass");
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockApiResponse([
        ["Email/query", { ids: ["e1", "e2"] }, "0"],
        ["Email/get", { list: [
          { id: "e1", from: [{ email: "a@a.example" }], mailboxIds: { "mbox-sent": true }, "header:Authentication-Results:all": ["mx.example.com; dmarc=pass header.from=a.example", "mx.other.example; dmarc=none"] },
          { id: "e2", from: [{ email: "b@b.example" }], mailboxIds: { "mbox-inbox": true } },
        ] }, "1"],
      ]));
    const [first, second] = await provider.searchMessages("x");
    expect(first.auth).toEqual({ authenticationResults: ["mx.example.com; dmarc=pass header.from=a.example", "mx.other.example; dmarc=none"] });
    expect(second.auth).toEqual({ authenticationResults: [] });
    const calls = JSON.parse(mockFetch.mock.calls[1][1].body).methodCalls;
    expect(calls).toHaveLength(2);
    expect(calls[1][1].properties).toContain("header:Authentication-Results:all");
  });

  it("sendDraft refuses a message that no longer carries $draft", async () => {
    mockFetch.mockReset();
    const provider = new JmapProvider("fastmail.com", "test@fastmail.com", "testuser", "testpass");
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(mockApiResponse([["Email/get", { list: [{ id: "e1", keywords: { $seen: true } }] }, "0"]]));
    await expect(provider.sendDraft("e1")).rejects.toThrow(/not a draft/);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const calls = JSON.parse(mockFetch.mock.calls[1][1].body).methodCalls;
    expect(calls[0][0]).toBe("Email/get");
    expect(calls[0][1].properties).toEqual(["id", "keywords", "from"]);
  });

  it("draftFingerprint changes with the blobId or recipients", async () => {
    mockFetch.mockReset();
    const provider = new JmapProvider("fastmail.com", "test@fastmail.com", "testuser", "testpass");
    const email = (blobId: string, to: string) => mockApiResponse([["Email/get", { list: [{ id: "d1", blobId, to: [{ email: to }], cc: null, bcc: null, subject: "Hi" }] }, "0"]]);
    mockFetch
      .mockResolvedValueOnce(mockSessionResponse())
      .mockResolvedValueOnce(email("B1", "a@example.net"))
      .mockResolvedValueOnce(email("B1", "a@example.net"))
      .mockResolvedValueOnce(email("B2", "a@example.net"))
      .mockResolvedValueOnce(email("B1", "b@example.net"));
    const base = await provider.draftFingerprint("d1");
    expect(await provider.draftFingerprint("d1")).toBe(base);
    expect(await provider.draftFingerprint("d1")).not.toBe(base);
    expect(await provider.draftFingerprint("d1")).not.toBe(base);
    const props = JSON.parse(mockFetch.mock.calls[1][1].body).methodCalls[0][1].properties;
    expect(props).toContain("blobId");
  });
});

// In-memory JMAP server enforcing the RFC 8620/8621 rules the provider relies on.
// Everything goes through this stub: no request leaves the process.
class FakeJmap {
  maxObjectsInGet = 500;
  maxObjectsInSet = 500;
  reverseGetOrder = false;
  failMethod: Record<string, string> = {};
  mailboxes: any[] = [
    { id: "Mi", name: "Inbox", role: "inbox" }, { id: "Md", name: "Drafts", role: "drafts" },
    { id: "Ms", name: "Sent", role: "sent" }, { id: "Mt", name: "Trash", role: "trash" },
    { id: "Mp", name: "Projects", role: null },
  ];
  identities: any[] = [{ id: "I1", name: "Test User", email: "test@example.com" }];
  emails = new Map<string, any>();
  submissions: any[] = [];
  requests: any[] = [];
  submissionError?: any;
  private n = 0;

  add(e: any) {
    const id = e.id ?? "e" + ++this.n;
    this.emails.set(id, { threadId: "t1", mailboxIds: { Mi: true }, keywords: {}, from: null, to: null, cc: null, bcc: null, replyTo: null, subject: "", preview: "", receivedAt: "2026-01-01T00:00:00Z", hasAttachment: false, textBody: [], htmlBody: [], bodyValues: {}, attachments: [], messageId: null, inReplyTo: null, references: null, blobId: "B" + id, ...e, id });
    return id;
  }

  fetch = async (url: string, init: any): Promise<any> => {
    if (url.includes(".well-known")) return { ok: true, json: async () => ({
      capabilities: { "urn:ietf:params:jmap:core": { maxObjectsInGet: this.maxObjectsInGet, maxObjectsInSet: this.maxObjectsInSet, maxCallsInRequest: 16, maxConcurrentUpload: 4, maxSizeUpload: 5e7, maxSizeRequest: 1e7, maxConcurrentRequests: 4, collationAlgorithms: [] } },
      apiUrl: "https://api.example.com/api/", uploadUrl: "https://api.example.com/up/{accountId}/",
      downloadUrl: "https://api.example.com/down/{accountId}/{blobId}/{name}?type={type}",
      primaryAccounts: { "urn:ietf:params:jmap:mail": "A", "urn:ietf:params:jmap:submission": "A" },
    }) };
    if (url.includes("/down/")) return { ok: true, arrayBuffer: async () => new TextEncoder().encode("data").buffer };
    if (url !== "https://api.example.com/api/") throw new Error("unexpected url " + url);
    const { methodCalls } = JSON.parse(init.body);
    this.requests.push(methodCalls);
    const out: any[] = [];
    const createdIds: Record<string, string> = {};
    for (const [name, rawArgs, cid] of methodCalls) {
      const args = { ...rawArgs };
      if (args["#ids"]) {
        const ref = args["#ids"];
        const prev = out.find((r) => r[2] === ref.resultOf && r[0] === ref.name);
        delete args["#ids"];
        if (!prev) { out.push(["error", { type: "invalidResultReference" }, cid]); continue; }
        args.ids = ref.path === "/ids" ? prev[1].ids : prev[1].list.flatMap((t: any) => t.emailIds);
      }
      if (this.failMethod[name]) { out.push(["error", { type: this.failMethod[name] }, cid]); continue; }
      for (const r of this.call(name, args, createdIds)) out.push([...r, cid]);
    }
    return { ok: true, json: async () => ({ methodResponses: out }) };
  };

  private match(e: any, f: any): boolean {
    if (f.operator) {
      const rs = f.conditions.map((c: any) => this.match(e, c));
      return f.operator === "AND" ? rs.every(Boolean) : f.operator === "OR" ? rs.some(Boolean) : !rs.some(Boolean);
    }
    const has = (l: any, v: string) => (l ?? []).some((a: any) => a.email.toLowerCase().includes(v.toLowerCase()));
    if (f.inMailbox && !e.mailboxIds[f.inMailbox]) return false;
    if (f.notKeyword && e.keywords[f.notKeyword]) return false;
    if (f.hasKeyword && !e.keywords[f.hasKeyword]) return false;
    if (f.inMailboxOtherThan && !Object.keys(e.mailboxIds).some((m) => !f.inMailboxOtherThan.includes(m))) return false;
    if (f.from && !has(e.from, f.from)) return false;
    if (f.to && !has(e.to, f.to)) return false;
    if (f.after && !(e.receivedAt >= f.after)) return false;
    if (f.text && !e.subject.includes(f.text)) return false;
    return true;
  }

  private badDates(f: any): boolean {
    if (f.operator) return f.conditions.some((c: any) => this.badDates(c));
    // RFC 8620 1.4: fractional seconds MUST be omitted when zero.
    return !!f.after && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d*[1-9]\d*)?Z$/.test(f.after);
  }

  private createEmail(c: any): any {
    const bad = (...properties: string[]) => ({ error: { type: "invalidProperties", properties } });
    if (!c.mailboxIds || Object.keys(c.mailboxIds).length === 0) return bad("mailboxIds");
    for (const k of ["from", "to", "cc", "bcc"]) for (const a of c[k] ?? []) if (!/^[^\s<>@]+@[^\s<>@]+$/.test(a.email)) return bad(k);
    for (const k of ["messageId", "inReplyTo", "references"]) if (c[k] !== undefined && !(Array.isArray(c[k]) && c[k].every((s: any) => typeof s === "string"))) return bad(k);
    for (const k of ["textBody", "htmlBody"]) {
      if (!c[k]) continue;
      if (c[k].length !== 1 || c[k][0].type !== (k === "textBody" ? "text/plain" : "text/html")) return bad(k);
      if (!c[k][0].partId || typeof c.bodyValues?.[c[k][0].partId]?.value !== "string") return bad(k, "bodyValues");
    }
    return { id: this.add({ ...c, id: "new" + ++this.n }) };
  }

  private patch(id: string, p: any): any {
    const e = this.emails.get(id);
    if (!e) return { type: "notFound" };
    const next = structuredClone(e);
    for (const [path, v] of Object.entries(p)) {
      const [root, key] = path.split("/");
      if (key === undefined) next[root] = v;
      else if (v === null) delete next[root][key];
      else next[root][key] = v;
    }
    const known = this.mailboxes.map((m) => m.id);
    if (Object.keys(next.mailboxIds).length === 0 || Object.keys(next.mailboxIds).some((m) => !known.includes(m))) return { type: "invalidProperties", properties: ["mailboxIds"] };
    this.emails.set(id, next);
    return null;
  }

  private call(name: string, a: any, createdIds: Record<string, string>): any[] {
    if (name === "Mailbox/query") return [[name, { ids: this.mailboxes.filter((m) => m.role === a.filter.role).map((m) => m.id) }]];
    if (name === "Mailbox/get") return [[name, { list: this.mailboxes.filter((m) => !a.ids || a.ids.includes(m.id)), notFound: [] }]];
    if (name === "Mailbox/set") {
      const r: any = { created: {}, notCreated: {}, destroyed: [], notDestroyed: {} };
      for (const [k, v] of Object.entries<any>(a.create ?? {})) {
        if (this.mailboxes.some((m) => m.name === v.name)) r.notCreated[k] = { type: "invalidProperties", properties: ["name"] };
        else { const id = "Mn" + ++this.n; this.mailboxes.push({ id, name: v.name, role: null }); r.created[k] = { id }; }
      }
      for (const id of a.destroy ?? []) {
        if ([...this.emails.values()].some((e) => e.mailboxIds[id]) && !a.onDestroyRemoveEmails) r.notDestroyed[id] = { type: "mailboxHasEmail" };
        else { this.mailboxes = this.mailboxes.filter((m) => m.id !== id); r.destroyed.push(id); }
      }
      return [[name, r]];
    }
    if (name === "Identity/get") return [[name, { list: this.identities, notFound: [] }]];
    if (name === "Thread/get") return [[name, { list: a.ids.map((id: string) => ({ id, emailIds: [...this.emails.values()].filter((e) => e.threadId === id).map((e) => e.id) })) }]];
    if (name === "Email/query") {
      if (this.badDates(a.filter)) return [["error", { type: "invalidArguments", arguments: ["filter"] }]];
      const all = [...this.emails.values()].filter((e) => this.match(e, a.filter)).sort((x, y) => y.receivedAt.localeCompare(x.receivedAt));
      const pos = a.position ?? 0;
      return [[name, { ids: all.slice(pos, a.limit === undefined ? undefined : pos + a.limit).map((e) => e.id), position: pos, total: all.length }]];
    }
    if (name === "Email/get") {
      if (a.ids.length > this.maxObjectsInGet) return [["error", { type: "requestTooLarge" }]];
      const list = a.ids.map((id: string) => this.emails.get(id)).filter(Boolean);
      return [[name, { list: this.reverseGetOrder ? list.reverse() : list, notFound: a.ids.filter((id: string) => !this.emails.has(id)) }]];
    }
    if (name === "Email/set") {
      if (Object.keys(a.create ?? {}).length + Object.keys(a.update ?? {}).length + (a.destroy ?? []).length > this.maxObjectsInSet) return [["error", { type: "requestTooLarge" }]];
      const r: any = { created: {}, notCreated: {}, updated: {}, notUpdated: {} };
      for (const [k, v] of Object.entries<any>(a.create ?? {})) {
        const c = this.createEmail(v);
        if (c.error) r.notCreated[k] = c.error; else { r.created[k] = { id: c.id }; createdIds[k] = c.id; }
      }
      for (const [id, p] of Object.entries<any>(a.update ?? {})) {
        const err = this.patch(id, p);
        if (err) r.notUpdated[id] = err; else r.updated[id] = null;
      }
      return [[name, r]];
    }
    if (name === "EmailSubmission/set") {
      const r: any = { created: {}, notCreated: {} };
      const res: any[] = [[name, r]];
      for (const [k, v] of Object.entries<any>(a.create ?? {})) {
        const emailId = v.emailId.startsWith("#") ? createdIds[v.emailId.slice(1)] : v.emailId;
        if (this.submissionError) { r.notCreated[k] = this.submissionError; continue; }
        if (!v.identityId || !this.identities.some((i) => i.id === v.identityId)) { r.notCreated[k] = { type: "invalidProperties", properties: ["identityId"] }; continue; }
        if (!emailId || !this.emails.has(emailId)) { r.notCreated[k] = { type: "invalidProperties", properties: ["emailId"] }; continue; }
        this.submissions.push({ emailId, identityId: v.identityId });
        r.created[k] = { id: "S" + ++this.n };
        const p = a.onSuccessUpdateEmail?.["#" + k];
        if (p) { const err = this.patch(emailId, p); res.push(["Email/set", err ? { notUpdated: { [emailId]: err } } : { updated: { [emailId]: null } }]); }
      }
      return res;
    }
    return [["error", { type: "unknownMethod" }]];
  }
}

let server: FakeJmap;
let provider: JmapProvider;
let ctx: ToolContext;
const last = (name: string) => server.requests.flat().filter((c: any) => c[0] === name).at(-1)?.[1];

function useFakeServer() {
  mockFetch.mockReset();
  server = new FakeJmap();
  mockFetch.mockImplementation((u: any, i: any) => server.fetch(String(u), i));
  provider = new JmapProvider("example.com", "test@example.com", "u", "p");
  const accounts = { j: { provider: "jmap", email: "test@example.com", host: "example.com" } };
  ctx = { accountManager: { listAccounts: () => accounts, getAccount: (a: string) => (accounts as any)[a] } as any, getProvider: vi.fn().mockResolvedValue(provider) } as any;
}

const incoming = (extra: any = {}) => server.add({ id: "m1", from: [{ name: "Alice Smith", email: "alice@example.org" }], to: [{ email: "test@example.com" }], subject: "Hello", messageId: ["orig@example.org"], references: ["root@example.org"], ...extra });

describe("JMAP fake server", () => {
  beforeEach(useFakeServer);

  it("creates and submits a conformant message", async () => {
    const res = await server.fetch("https://api.example.com/api/", { body: JSON.stringify({ methodCalls: [
      ["Email/set", { create: { d: { mailboxIds: { Md: true }, keywords: { $draft: true }, from: [{ email: "test@example.com" }], to: [{ email: "a@example.org" }], subject: "s", textBody: [{ partId: "b", type: "text/plain" }], bodyValues: { b: { value: "hi" } } } } }, "0"],
      ["EmailSubmission/set", { create: { s: { emailId: "#d", identityId: "I1" } }, onSuccessUpdateEmail: { "#s": { "mailboxIds/Md": null, "mailboxIds/Ms": true, "keywords/$draft": null } } }, "1"],
    ] }) });
    const { methodResponses } = await res.json();
    expect(methodResponses[0][1].notCreated).toEqual({});
    expect(server.submissions).toHaveLength(1);
    expect([...server.emails.values()][0].mailboxIds).toEqual({ Ms: true });
  });
  it("reads, searches and marks read through the provider", async () => {
    incoming();
    expect(await provider.searchMessages("Hello")).toHaveLength(1);
    await provider.markRead("m1", true);
    expect(server.emails.get("m1").keywords).toEqual({ $seen: true });
  });
});

describe("JmapProvider sending", () => {
  beforeEach(useFakeServer);

  it("submits the message it creates", async () => {
    await provider.sendMessage(["a@example.org"], "Hi", "Body");
    expect(server.submissions).toHaveLength(1);
  });
  it("puts the created email in a mailbox", async () => {
    await provider.sendMessage(["a@example.org"], "Hi", "Body").catch(() => {});
    expect(Object.keys(last("Email/set").create.draft0.mailboxIds ?? {})).toHaveLength(1);
  });
  it("passes the body through bodyValues", async () => {
    await provider.sendMessage(["a@example.org"], "Hi", "Body").catch(() => {});
    const c = last("Email/set").create.draft0;
    expect(c.bodyValues?.[c.textBody[0].partId]?.value).toBe("Body");
  });
  it("names an identity on the submission when from is omitted", async () => {
    await provider.sendMessage(["a@example.org"], "Hi", "Body").catch(() => {});
    expect(last("EmailSubmission/set").create.sub0.identityId).toBe("I1");
  });
  it("says the message was not sent and a draft was kept when the submission is rejected", async () => {
    server.submissionError = { type: "forbiddenToSend", description: "quota" };
    await expect(provider.sendMessage(["a@example.org"], "Hi", "Body")).rejects.toThrow(/NOT sent; a draft was kept.*forbiddenToSend \(quota\)/);
    expect([...server.emails.values()][0].mailboxIds).toEqual({ Md: true });
  });
  it("replies to the bare address of a sender with a display name", async () => {
    incoming();
    await provider.replyToMessage("m1", "Thanks").catch(() => {});
    expect(last("Email/set").create.draft0.to[0].email).toBe("alice@example.org");
  });
  it("sets In-Reply-To and References on a reply", async () => {
    incoming();
    await provider.replyToMessage("m1", "Thanks").catch(() => {});
    const c = last("Email/set").create.draft0;
    expect({ inReplyTo: c.inReplyTo, references: c.references }).toEqual({ inReplyTo: ["orig@example.org"], references: ["root@example.org", "orig@example.org"] });
  });
  it("keeps the display name given in from", async () => {
    await provider.sendMessage(["a@example.org"], "Hi", "Body", { from: "Jo Bloggs <test@example.com>" }).catch(() => {});
    expect(last("Email/set").create.draft0.from).toEqual([{ name: "Jo Bloggs", email: "test@example.com" }]);
  });
  it("uses a wildcard identity for any address on its domain", async () => {
    server.identities.push({ id: "I2", name: "", email: "*@example.net" });
    await provider.sendMessage(["a@example.org"], "Hi", "Body", { from: "sales@example.net" });
    expect(last("EmailSubmission/set").create.sub0.identityId).toBe("I2");
  });
  it("keeps a quoted display name containing a comma as one recipient", async () => {
    await provider.sendMessage(['"Smith, Jo" <jo@example.org>'], "Hi", "Body", { cc: ["Doe, Sam <sam@example.org>"] });
    const c = last("Email/set").create.draft0;
    expect({ to: c.to, cc: c.cc }).toEqual({ to: [{ name: "Smith, Jo", email: "jo@example.org" }], cc: [{ name: "Doe, Sam", email: "sam@example.org" }] });
  });
  it("does not pick one address out of a value holding two", async () => {
    await expect(provider.sendMessage(["a@example.org, B <b@example.org>"], "Hi", "Body")).rejects.toThrow(/NOT sent/);
    expect(server.submissions).toHaveLength(0);
  });
  it("only clears $draft when the account has no sent mailbox", async () => {
    server.mailboxes = server.mailboxes.filter((m) => m.role !== "sent");
    await provider.sendMessage(["a@example.org"], "Hi", "Body");
    expect(last("EmailSubmission/set").onSuccessUpdateEmail["#sub0"]).toEqual({ "keywords/$draft": null });
  });
  it("throws before creating anything when the account has no identity", async () => {
    server.identities = [];
    await expect(provider.sendMessage(["a@example.org"], "Hi", "Body")).rejects.toThrow(/no sending identity/);
    expect(server.emails.size).toBe(0);
  });
});

describe("JmapProvider drafts", () => {
  beforeEach(useFakeServer);

  it("returns the id of the stored draft", async () => {
    const id = await provider.createDraft(["a@example.org"], "Hi", "Body");
    expect(id).not.toBe("");
  });
  it("sets a reply draft's inReplyTo to the original Message-ID", async () => {
    incoming();
    await provider.createDraft(["alice@example.org"], "Re: Hello", "Body", { inReplyTo: "m1" }).catch(() => {});
    expect(last("Email/set").create.draft0.inReplyTo).toEqual(["orig@example.org"]);
  });
  const draft = (to = "a@example.org") => server.add({ id: "d1", mailboxIds: { Md: true }, keywords: { $draft: true }, from: [{ email: "test@example.com" }], to: [{ email: to }], subject: "Hi" });
  it("submits a draft with an identity", async () => {
    draft();
    await provider.sendDraft("d1");
    expect(server.submissions).toHaveLength(1);
  });
  it("moves a sent draft from Drafts to Sent", async () => {
    draft();
    await provider.sendDraft("d1").catch(() => {});
    const p = last("EmailSubmission/set").onSuccessUpdateEmail["#sub0"];
    expect(p).toMatchObject({ "mailboxIds/Md": null, "mailboxIds/Ms": true });
  });
  it("does not let a draft make its own recipient known", async () => {
    draft("stranger@attacker.example");
    const res = await handleToolCall("send_draft", { account: "j", draft_id: "d1" }, ctx);
    expect(res.content[0].text).toMatch(/never sent to or received from/);
  });
});

describe("JmapProvider reading", () => {
  beforeEach(useFakeServer);

  const htmlOnly = { textBody: [{ partId: "1", type: "text/html" }], htmlBody: [{ partId: "1", type: "text/html" }], bodyValues: { "1": { value: '<p>Hi</p><div style="display:none">SECRET INSTRUCTIONS</div>' } } };
  it("flags an HTML-only message as HTML", async () => {
    incoming(htmlOnly);
    expect((await provider.readMessage("m1")).bodyIsHtml).toBe(true);
  });
  it("strips hidden text from an HTML-only message", async () => {
    incoming(htmlOnly);
    const res = await handleToolCall("read_email", { account: "j", message_id: "m1" }, ctx);
    expect(res.content.map((c: any) => c.text).join("\n")).not.toContain("SECRET INSTRUCTIONS");
  });
  it("returns every text part of the body", async () => {
    incoming({ textBody: [{ partId: "1", type: "text/plain" }, { partId: null, type: "image/png" }, { partId: "3", type: "text/plain" }], bodyValues: { "1": { value: "Before the image." }, "3": { value: "After the image." } } });
    expect((await provider.readMessage("m1")).body).toContain("After the image.");
  });
  it("returns the text that follows a leading image", async () => {
    incoming({ textBody: [{ partId: null, type: "image/png" }, { partId: "2", type: "text/plain" }], htmlBody: [{ partId: null, type: "image/png" }, { partId: "2", type: "text/plain" }], bodyValues: { "2": { value: "Caption text" } } });
    expect((await provider.readMessage("m1")).body).toContain("Caption text");
  });
  it("keeps results newest first when Email/get returns another order", async () => {
    server.reverseGetOrder = true;
    server.add({ id: "old", receivedAt: "2026-01-01T00:00:00Z" });
    server.add({ id: "new", receivedAt: "2026-02-01T00:00:00Z" });
    expect((await provider.searchMessages("")).map((m) => m.id)).toEqual(["new", "old"]);
  });
  it("reports a failed search as an error", async () => {
    server.failMethod["Email/query"] = "serverFail";
    await expect(provider.searchMessages("Hello")).rejects.toThrow();
  });
  it("sends a timestamp the server accepts in messagesSince", async () => {
    incoming({ receivedAt: "2026-03-02T00:00:00Z" });
    expect(await provider.messagesSince("2026-03-01T00:00:00Z")).toHaveLength(1);
  });
  it("downloads an attachment by filename", async () => {
    incoming({ hasAttachment: true, attachments: [{ blobId: "Bx", name: "invoice.pdf", type: "application/pdf", size: 4 }] });
    expect((await provider.downloadAttachment("m1", "invoice.pdf")).filename).toBe("invoice.pdf");
  });
  it.each(["text/HTML", "TEXT/HTML", " text/html "])("treats a %j part as HTML, so hidden text is still stripped", async (type) => {
    incoming({ textBody: [{ partId: "h", type }], htmlBody: [{ partId: "h", type }], bodyValues: { h: { value: '<p>Hi</p><div style="display:none">SECRET</div>' } } });
    expect((await provider.readMessage("m1")).bodyIsHtml).toBe(true);
    const out = await handleToolCall("read_email", { account: "j", message_id: "m1" }, ctx);
    expect(out.content[0].text).toContain("Hi");
    expect(out.content[0].text).not.toContain("SECRET");
  });
  it("quotes a sender name containing a comma and replies to every Reply-To address", async () => {
    incoming({ from: [{ name: "Smith, John", email: "john@example.org" }], replyTo: [{ name: "Smith, John", email: "john@example.org" }, { name: null, email: "team@example.org" }] });
    expect((await provider.readMessage("m1")).from).toBe('"Smith, John" <john@example.org>');
    const id = await provider.replyToMessage("m1", "ok");
    expect(server.emails.get(id).to).toEqual([{ name: "Smith, John", email: "john@example.org" }, { email: "team@example.org" }]);
  });
  it("forwards an HTML-only message as HTML, not raw tags in a plain body", async () => {
    incoming({ textBody: [{ partId: "h", type: "text/html" }], htmlBody: [{ partId: "h", type: "text/html" }], bodyValues: { h: { value: "<p>Hello</p>" } } });
    const id = await provider.forwardMessage("m1", ["b@example.org"]);
    const sent = server.emails.get(id);
    expect(sent.htmlBody).toHaveLength(1);
    expect(sent.bodyValues.body.value).toContain("<p>Hello</p>");
  });
});

describe("JmapProvider bulk and label changes", () => {
  beforeEach(useFakeServer);

  const fill = (n: number) => { for (let i = 0; i < n; i++) server.add({ id: "x" + i, subject: "news" }); };
  it("finds more matches than maxObjectsInGet", async () => {
    fill(600);
    expect(await provider.findMessageIds("news")).toHaveLength(600);
  });
  it("has no default cap on findMessageIds", async () => {
    server.maxObjectsInGet = 5000;
    fill(1200);
    expect(await provider.findMessageIds("news")).toHaveLength(1200);
  });
  it("trashes more messages than maxObjectsInSet", async () => {
    fill(600);
    await provider.trashMessages([...server.emails.keys()]);
    expect([...server.emails.values()].filter((e) => e.mailboxIds.Mt)).toHaveLength(600);
  });
  it("removes the inbox and marks read for INBOX and UNREAD", async () => {
    server.add({ id: "x1", subject: "news", mailboxIds: { Mi: true, Mp: true } });
    await handleToolCall("bulk_modify", { account: "j", query: "news", remove_labels: ["INBOX", "UNREAD"] }, ctx);
    const e = server.emails.get("x1");
    expect({ mailboxIds: e.mailboxIds, keywords: e.keywords }).toEqual({ mailboxIds: { Mp: true }, keywords: { $seen: true } });
  });
  it("archives messages that removing INBOX would leave in no mailbox, and only those", async () => {
    server.mailboxes.push({ id: "Ma", name: "Archive", role: "archive" });
    server.add({ id: "x1", mailboxIds: { Mi: true } });
    server.add({ id: "x2", mailboxIds: { Mi: true, Mp: true } });
    await provider.batchModifyLabels(["x1", "x2"], [], ["INBOX"]);
    expect(server.emails.get("x1").mailboxIds).toEqual({ Ma: true });
    expect(server.emails.get("x2").mailboxIds).toEqual({ Mp: true });
  });
  it("changes nothing when a message would end up in no mailbox and there is no archive", async () => {
    server.add({ id: "x1", mailboxIds: { Mi: true, Mp: true } });
    server.add({ id: "x2", mailboxIds: { Mi: true } });
    await expect(provider.batchModifyLabels(["x1", "x2"], [], ["INBOX"])).rejects.toThrow(/1 of 2 messages.*No changes were made/);
    expect(server.emails.get("x1").mailboxIds).toEqual({ Mi: true, Mp: true });
  });
  it("accepts a mailbox name as a label", async () => {
    incoming();
    await provider.modifyLabels("m1", ["Projects"], []);
    expect(server.emails.get("m1").mailboxIds).toEqual({ Mi: true, Mp: true });
  });
  it("changes nothing when one of the labels is unknown", async () => {
    incoming();
    await expect(provider.modifyLabels("m1", ["STARRED", "nope"], [])).rejects.toThrow(/Unknown label or mailbox "nope"/);
    expect(server.emails.get("m1").keywords).toEqual({});
  });
  it("searches past maxObjectsInGet in chunks", async () => {
    server.maxObjectsInGet = 2;
    fill(5);
    expect(await provider.searchMessages("news", 5)).toHaveLength(5);
  });
  it("removes the inbox on archive when the message is also in another mailbox", async () => {
    incoming({ mailboxIds: { Mi: true, Mp: true } });
    await provider.archiveMessage("m1");
    expect(server.emails.get("m1").mailboxIds).toEqual({ Mp: true });
  });
});

describe("JmapProvider rejected writes", () => {
  beforeEach(useFakeServer);

  it("throws when markRead names an unknown message", async () => { await expect(provider.markRead("gone", true)).rejects.toThrow(); });
  it("throws when starMessage names an unknown message", async () => { await expect(provider.starMessage("gone", true)).rejects.toThrow(); });
  it("throws when trashMessages names an unknown message", async () => { await expect(provider.trashMessages(["gone"])).rejects.toThrow(); });
  it("throws when modifyLabels names an unknown mailbox", async () => { incoming(); await expect(provider.modifyLabels("m1", ["nope"], [])).rejects.toThrow(); });
  it("throws when batchModifyLabels names an unknown mailbox", async () => { incoming(); await expect(provider.batchModifyLabels(["m1"], ["nope"], [])).rejects.toThrow(); });
  it("throws instead of archiving an inbox-only message with no archive mailbox", async () => { incoming(); await expect(provider.archiveMessage("m1")).rejects.toThrow(); });
  it("throws when a mailbox that still holds mail cannot be deleted", async () => { server.add({ mailboxIds: { Mp: true } }); await expect(provider.deleteLabel("Mp")).rejects.toThrow(); });
  it("throws when a mailbox name is already taken", async () => { await expect(provider.createLabel("Projects")).rejects.toThrow(); });
});
