// src/providers/jmap.ts
import { createHash } from "node:crypto";
import { stripCRLF, validateNoSSRF } from "../security/validation.js";
import { forwardBody } from "./forward.js";
import { ensureReplyPrefix, ensureForwardPrefix, extractAddress, formatAddress, replyAddressList, replyAllRecipients, withoutAddressInName } from "./headers.js";
import { AttachmentNotFoundError, changedBefore, withChanged } from "./partial.js";
import type {
  MailProvider, ProviderCapabilities, EmailSummary, EmailMessage,
  EmailThread, Label, SendOptions, ReplyOptions, ForwardOptions,
  DraftOptions, AttachmentInfo, Attachment, DraftSummary, UnreadCount, ExportedMessage, SenderAuth,
} from "./interface.js";

interface JmapSession {
  apiUrl: string;
  downloadUrl: string;
  uploadUrl: string;
  accountId: string;
  maxObjectsInGet: number;
  maxObjectsInSet: number;
}

interface JmapAddress {
  name?: string;
  email: string;
}

/** Validate that a URL uses HTTPS and does not target private/internal networks. */
function requireSecureUrl(url: string, context: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${context}: invalid URL`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${context}: HTTPS required, got ${parsed.protocol}`);
  }
  validateNoSSRF(url);
}

/**
 * Extract a readable body from a JMAP Email/get response, preferring plain
 * text when present and falling back to HTML for HTML-only messages.
 */
function extractJmapBody(e: any): { text: string; html: boolean } {
  const values = e.bodyValues ?? {};
  // HTML-only messages list their text/html part in textBody too, so the
  // part's type decides, not the list it came from.
  const textParts = (list: any[] | undefined, fallbackType: string) => (list ?? [])
    .map((p: any) => ({ type: String(p.type ?? fallbackType).trim().toLowerCase(), value: values[p.partId]?.value as string }))
    .filter((p) => p.type.startsWith("text/") && p.value);
  let parts = textParts(e.textBody, "text/plain");
  if (parts.length === 0) parts = textParts(e.htmlBody, "text/html");
  const html = parts.some((p) => p.type === "text/html");
  const text = parts
    .map((p) => (html && p.type !== "text/html" ? `<pre>${escapeHtml(p.value)}</pre>` : p.value))
    .join("\n");
  return { text, html };
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Anything that could be read as more than one recipient is passed through
// whole, so the server rejects it instead of one address being picked.
function parseAddress(raw: string): JmapAddress {
  const text = stripCRLF(raw).trim();
  const angled = text.match(/^([^<>]*)<([^<>]*)>$/);
  if (!angled) return { email: text };
  const display = angled[1].trim();
  const unquoted = display.replace(/"(?:\\.|[^"\\])*"/g, "");
  if (unquoted.includes("@") && /[,;]/.test(unquoted)) return { email: text };
  const quoted = display.match(/^"((?:\\.|[^"\\])*)"$/);
  const name = quoted ? quoted[1].replace(/\\(.)/g, "$1") : display;
  const email = angled[2].trim();
  return name ? { name, email } : { email };
}

function threadHeaders(e: any): { inReplyTo?: string[]; references?: string[] } {
  if (!e.messageId?.length) return {};
  return { inReplyTo: e.messageId, references: [...(e.references ?? e.inReplyTo ?? []), ...e.messageId] };
}

function methodFailure([name, args]: any[]): string | undefined {
  const describe = (e: any) => (e?.description ? `${e.type} (${e.description})` : String(e?.type));
  if (name === "error") return `JMAP request failed: ${describe(args)}`;
  for (const key of ["notCreated", "notUpdated", "notDestroyed"]) {
    const failed = Object.entries(args?.[key] ?? {});
    if (failed.length === 0) continue;
    const shown = failed.slice(0, 3).map(([id, e]) => `${id}: ${describe(e)}`).join("; ");
    const rest = failed.length > 3 ? `; and ${failed.length - 3} more` : "";
    return `JMAP ${name} ${key}: ${shown}${rest}`;
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function inOrderOf(emails: any[], ids: string[]): any[] {
  const position = new Map(ids.map((id, i) => [id, i]));
  return [...emails].sort((a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0));
}

function toSummary(e: any): EmailSummary {
  return {
    id: e.id,
    threadId: e.threadId,
    from: formatJmapAddress(e.from?.[0]),
    to: formatJmapAddresses(e.to),
    subject: e.subject ?? "",
    snippet: e.preview ?? "",
    date: e.receivedAt ?? "",
    labels: Object.keys(e.mailboxIds ?? {}),
    hasAttachments: e.hasAttachment ?? false,
    auth: jmapAuth(e),
  };
}

function toMessage(e: any): EmailMessage {
  const decoded = extractJmapBody(e);
  return {
    ...toSummary(e),
    cc: formatJmapAddresses(e.cc),
    bcc: formatJmapAddresses(e.bcc),
    replyTo: formatJmapAddresses(e.replyTo).join(", ") || undefined,
    body: decoded.text,
    bodyIsHtml: decoded.html || undefined,
    attachments: (e.attachments ?? []).map((a: any) => ({
      id: a.blobId,
      filename: a.name ?? "attachment",
      mimeType: a.type ?? "application/octet-stream",
      size: a.size ?? 0,
    })),
  };
}

function formatJmapAddress(addr: JmapAddress | undefined): string {
  return addr?.email ? formatAddress(addr.name, addr.email) : "";
}

function formatJmapAddresses(addrs: JmapAddress[] | undefined): string[] {
  return (addrs ?? []).map(formatJmapAddress).filter(Boolean);
}

export class JmapProvider implements MailProvider {
  readonly type = "jmap";
  readonly capabilities: ProviderCapabilities = {
    threads: true, filters: false, templates: false,
    signatures: false, vacation: false, unsubscribe: false,
    attachments: true, inboxSummary: true,
  };

  private session: JmapSession | null = null;
  private authHeader: string;

  constructor(
    private host: string,
    private email: string,
    username: string,
    password: string,
    private sessionUrl?: string,
  ) {
    this.authHeader = "Basic " + Buffer.from(`${username}:${password}`).toString("base64");
  }

  private async ensureSession(): Promise<JmapSession> {
    if (this.session) return this.session;

    const url = this.sessionUrl ?? `https://${this.host}/.well-known/jmap`;
    requireSecureUrl(url, "JMAP session URL");

    const res = await fetch(url, {
      headers: { Authorization: this.authHeader },
      redirect: "error", // Prevent redirect-based SSRF
    });
    if (!res.ok) {
      throw new Error(`JMAP session discovery failed: ${res.status}`);
    }

    const data = await res.json() as any;
    const accountId = data.primaryAccounts?.["urn:ietf:params:jmap:mail"];
    if (!accountId) {
      throw new Error("JMAP session has no mail account");
    }

    // Validate all server-provided URLs before trusting them
    const apiUrl = data.apiUrl;
    const downloadUrl = data.downloadUrl;
    const uploadUrl = data.uploadUrl;

    if (!apiUrl || typeof apiUrl !== "string") throw new Error("JMAP session missing apiUrl");
    if (!downloadUrl || typeof downloadUrl !== "string") throw new Error("JMAP session missing downloadUrl");
    if (!uploadUrl || typeof uploadUrl !== "string") throw new Error("JMAP session missing uploadUrl");

    requireSecureUrl(apiUrl, "JMAP apiUrl");
    // downloadUrl/uploadUrl are templates with {placeholders}; validate the base origin
    requireSecureUrl(downloadUrl.replace(/\{[^}]+\}/g, "placeholder"), "JMAP downloadUrl");
    requireSecureUrl(uploadUrl.replace(/\{[^}]+\}/g, "placeholder"), "JMAP uploadUrl");

    const core = data.capabilities?.["urn:ietf:params:jmap:core"];
    this.session = {
      apiUrl, downloadUrl, uploadUrl, accountId,
      maxObjectsInGet: core?.maxObjectsInGet || DEFAULT_MAX_OBJECTS,
      maxObjectsInSet: core?.maxObjectsInSet || DEFAULT_MAX_OBJECTS,
    };
    return this.session;
  }

  private async apiCall(methodCalls: any[][]): Promise<any[][]> {
    const responses = await this.request(methodCalls);
    for (const response of responses) {
      const failure = methodFailure(response);
      if (failure) throw new Error(failure);
    }
    return responses;
  }

  private async request(methodCalls: any[][]): Promise<any[][]> {
    const session = await this.ensureSession();
    const res = await fetch(session.apiUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: this.authHeader,
      },
      body: JSON.stringify({
        using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"],
        methodCalls,
      }),
      redirect: "error",
    });
    if (!res.ok) {
      throw new Error(`JMAP API error: ${res.status}`);
    }
    const body = await res.json() as any;
    if (!Array.isArray(body.methodResponses)) throw new Error("JMAP response missing methodResponses");
    return body.methodResponses;
  }

  private async searchFilter(query: string, folder?: string): Promise<any> {
    if (!folder) return query ? { text: query } : {};
    const mbox = await this.findMailboxByNameOrId(folder);
    if (!query) return { inMailbox: mbox.id };
    return { operator: "AND", conditions: [{ text: query }, { inMailbox: mbox.id }] };
  }

  /** Newest first. Pages until `max` ids or the end, since a server may cap the page size. */
  private async queryIds(filter: any, max: number): Promise<string[]> {
    const session = await this.ensureSession();
    const ids = new Set<string>();
    while (ids.size < max) {
      const responses = await this.apiCall([
        ["Email/query", {
          accountId: session.accountId,
          filter,
          sort: [{ property: "receivedAt", isAscending: false }],
          position: ids.size,
          limit: Math.min(max - ids.size, DEFAULT_MAX_OBJECTS),
        }, "0"],
      ]);
      const page: string[] = responses.find((r: any) => r[0] === "Email/query")?.[1]?.ids ?? [];
      const before = ids.size;
      for (const id of page) ids.add(id);
      if (ids.size === before) break;
    }
    return [...ids];
  }

  private async getEmails(ids: string[], properties: string[]): Promise<any[]> {
    const session = await this.ensureSession();
    const emails: any[] = [];
    for (const part of chunk(ids, session.maxObjectsInGet)) {
      const responses = await this.apiCall([
        ["Email/get", { accountId: session.accountId, ids: part, properties }, "0"],
      ]);
      emails.push(...(responses.find((r: any) => r[0] === "Email/get")?.[1]?.list ?? []));
    }
    return emails;
  }

  private async queryEmails(filter: any, limit: number, properties: string[]): Promise<any[]> {
    const session = await this.ensureSession();
    if (limit > session.maxObjectsInGet) {
      const ids = await this.queryIds(filter, limit);
      return inOrderOf(await this.getEmails(ids, properties), ids);
    }
    const responses = await this.apiCall([
      ["Email/query", {
        accountId: session.accountId,
        filter,
        sort: [{ property: "receivedAt", isAscending: false }],
        limit,
      }, "0"],
      ["Email/get", {
        accountId: session.accountId,
        "#ids": { resultOf: "0", name: "Email/query", path: "/ids" },
        properties,
      }, "1"],
    ]);
    const ids = responses.find((r: any) => r[0] === "Email/query")?.[1]?.ids ?? [];
    return inOrderOf(responses.find((r: any) => r[0] === "Email/get")?.[1]?.list ?? [], ids);
  }

  async searchMessages(query: string, maxResults: number = 20, folder?: string): Promise<EmailSummary[]> {
    const filter = await this.searchFilter(query, folder);
    return (await this.queryEmails(filter, maxResults, SUMMARY_PROPS)).map(toSummary);
  }

  async findMessageIds(query: string, folder?: string, maxResults?: number): Promise<string[]> {
    return this.queryIds(await this.searchFilter(query, folder), maxResults ?? Infinity);
  }

  async readMessage(messageId: string): Promise<EmailMessage> {
    return toMessage(await this.fetchEmail(messageId));
  }

  private async fetchEmail(messageId: string): Promise<any> {
    const session = await this.ensureSession();
    const responses = await this.apiCall([
      ["Email/get", {
        accountId: session.accountId,
        ids: [messageId],
        properties: [...MESSAGE_PROPS, "messageId", "inReplyTo", "references"],
        fetchTextBodyValues: true,
        fetchHTMLBodyValues: true,
      }, "0"],
    ]);

    const list = responses.find((r: any) => r[0] === "Email/get")?.[1]?.list ?? [];
    if (list.length === 0) throw new Error(`Message ${messageId} not found`);
    return list[0];
  }

  async readThread(threadId: string): Promise<EmailThread> {
    const session = await this.ensureSession();
    const responses = await this.apiCall([
      ["Thread/get", {
        accountId: session.accountId,
        ids: [threadId],
      }, "0"],
      ["Email/get", {
        accountId: session.accountId,
        "#ids": { resultOf: "0", name: "Thread/get", path: "/list/*/emailIds" },
        properties: MESSAGE_PROPS,
        fetchTextBodyValues: true,
        fetchHTMLBodyValues: true,
      }, "1"],
    ]);

    const threads = responses.find((r: any) => r[0] === "Thread/get")?.[1]?.list ?? [];
    if (threads.length === 0) throw new Error(`Thread ${threadId} not found`);

    const emails = responses.find((r: any) => r[0] === "Email/get")?.[1]?.list ?? [];
    const messages = inOrderOf(emails, threads[0].emailIds ?? []).map(toMessage);

    return {
      id: threadId,
      subject: messages[0]?.subject ?? "",
      messages,
    };
  }

  async inboxSummary(): Promise<{ total: number; unread: number; recent: EmailSummary[] }> {
    const session = await this.ensureSession();

    // Step 1: Find inbox mailbox and get counts
    const mboxResponses = await this.apiCall([
      ["Mailbox/query", {
        accountId: session.accountId,
        filter: { role: "inbox" },
      }, "0"],
      ["Mailbox/get", {
        accountId: session.accountId,
        "#ids": { resultOf: "0", name: "Mailbox/query", path: "/ids" },
        properties: ["id", "name", "role", "totalEmails", "unreadEmails"],
      }, "1"],
    ]);

    const mailboxes = mboxResponses.find((r: any) => r[0] === "Mailbox/get")?.[1]?.list ?? [];
    const inbox = mailboxes[0];
    if (!inbox) return { total: 0, unread: 0, recent: [] };

    // Step 2: Get recent emails filtered to inbox
    const recent = (await this.queryEmails({ inMailbox: inbox.id }, 5, SUMMARY_PROPS)).map(toSummary);

    return {
      total: inbox?.totalEmails ?? 0,
      unread: inbox?.unreadEmails ?? 0,
      recent,
    };
  }

  private async findMailboxByRole(role: string): Promise<{ id: string; name: string }> {
    const session = await this.ensureSession();
    const responses = await this.apiCall([
      ["Mailbox/query", { accountId: session.accountId, filter: { role } }, "0"],
      ["Mailbox/get", {
        accountId: session.accountId,
        "#ids": { resultOf: "0", name: "Mailbox/query", path: "/ids" },
        properties: ["id", "name", "role"],
      }, "1"],
    ]);
    const list = responses.find((r: any) => r[0] === "Mailbox/get")?.[1]?.list ?? [];
    if (list.length === 0) throw new Error(`Mailbox with role "${role}" not found`);
    return { id: list[0].id, name: list[0].name };
  }

  private async listMailboxes(): Promise<any[]> {
    const session = await this.ensureSession();
    const responses = await this.apiCall([
      ["Mailbox/get", { accountId: session.accountId, properties: ["id", "name", "role"] }, "0"],
    ]);
    return responses.find((r: any) => r[0] === "Mailbox/get")?.[1]?.list ?? [];
  }

  /** Resolve a mailbox by its id or display name. Prefers exact id match. */
  private async findMailboxByNameOrId(nameOrId: string): Promise<{ id: string; name: string }> {
    const list = await this.listMailboxes();
    const byId = list.find((m: any) => m.id === nameOrId);
    if (byId) return { id: byId.id, name: byId.name };
    const byName = list.find((m: any) => m.name?.toLowerCase() === nameOrId.toLowerCase());
    if (byName) return { id: byName.id, name: byName.name };
    throw new Error(`Mailbox "${nameOrId}" not found`);
  }

  /**
   * Upload an attachment blob to the JMAP server and return a reference
   * to the server-assigned blobId. Used as the first step in sending or
   * drafting an email with attachments.
   */
  private async uploadBlob(attachment: Attachment): Promise<{ blobId: string; size: number }> {
    const session = await this.ensureSession();
    const url = session.uploadUrl.replace("{accountId}", encodeURIComponent(session.accountId));
    requireSecureUrl(url, "JMAP upload URL");
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: this.authHeader,
        "Content-Type": attachment.mimeType,
      },
      body: new Uint8Array(attachment.data),
      redirect: "error",
    });
    if (!res.ok) {
      throw new Error(`JMAP upload failed: ${res.status}`);
    }
    const data = await res.json() as any;
    if (!data.blobId || typeof data.blobId !== "string") {
      throw new Error("JMAP upload response missing blobId");
    }
    return { blobId: data.blobId, size: data.size ?? attachment.data.length };
  }

  /** Upload each attachment and return JMAP EmailBodyPart entries referencing the blobIds. */
  private async buildAttachmentParts(attachments: Attachment[] | undefined): Promise<any[] | undefined> {
    if (!attachments || attachments.length === 0) return undefined;
    const parts = [];
    for (const att of attachments) {
      const { blobId, size } = await this.uploadBlob(att);
      parts.push({
        blobId,
        type: att.mimeType,
        name: stripCRLF(att.filename),
        disposition: "attachment",
        size,
      });
    }
    return parts;
  }

  private identityCache?: { email: string; id: string }[];

  /**
   * A JMAP server only accepts a submission whose From matches one of the
   * account's identities, and it needs that identity's id to do so. Resolve
   * both here, or fail with the addresses that would have worked.
   */
  private async resolveIdentity(from?: string): Promise<{ name?: string; email: string; identityId: string }> {
    if (!this.identityCache) {
      const responses = await this.apiCall([["Identity/get", { accountId: (await this.ensureSession()).accountId }, "0"]]);
      const list = responses.find((r: any) => r[0] === "Identity/get")?.[1]?.list ?? [];
      this.identityCache = list.map((i: any) => ({ email: String(i.email), id: i.id }));
    }
    const identities = this.identityCache!;
    if (identities.length === 0) throw new Error("This account has no sending identity, so it cannot send mail.");

    const requested = parseAddress(from ?? this.email);
    const address = requested.email.toLowerCase();
    const exact = identities.find((i) => i.email.toLowerCase() === address);
    if (exact) return { name: requested.name, email: exact.email, identityId: exact.id };
    const domain = address.slice(address.lastIndexOf("@"));
    const wildcard = identities.find((i) => i.email.toLowerCase() === `*${domain}`);
    if (wildcard) return { name: requested.name, email: requested.email, identityId: wildcard.id };

    const fallback = from ? undefined : identities.find((i) => !i.email.startsWith("*"));
    if (fallback) return { email: fallback.email, identityId: fallback.id };
    const known = identities.map((i) => i.email).join(", ");
    throw new Error(`Cannot send as "${address}". Identities on this account: ${known}.`);
  }

  private async buildEmail(
    from: JmapAddress,
    to: string[],
    subject: string,
    body: string,
    options: SendOptions | DraftOptions | undefined,
    draftsId: string,
  ): Promise<any> {
    const attachmentParts = await this.buildAttachmentParts(options?.attachments);
    const email: any = {
      mailboxIds: { [draftsId]: true },
      keywords: { $draft: true, $seen: true },
      from: [from],
      to: to.map(parseAddress),
      subject: stripCRLF(subject),
      bodyValues: { body: { value: body } },
    };
    if (options?.cc) email.cc = options.cc.map(parseAddress);
    if (options?.bcc) email.bcc = options.bcc.map(parseAddress);
    if (options?.html) email.htmlBody = [{ partId: "body", type: "text/html" }];
    else email.textBody = [{ partId: "body", type: "text/plain" }];
    if (attachmentParts) email.attachments = attachmentParts;
    return email;
  }

  /** The changes the server applies to a message once it has accepted it for delivery. */
  private sentPatch(mailboxes: any[]): Record<string, any> {
    const patch: Record<string, any> = { "keywords/$draft": null };
    const drafts = mailboxes.find((m: any) => m.role === "drafts");
    const sent = mailboxes.find((m: any) => m.role === "sent");
    if (sent) {
      if (drafts) patch[`mailboxIds/${drafts.id}`] = null;
      patch[`mailboxIds/${sent.id}`] = true;
    }
    return patch;
  }

  private async send(
    to: string[],
    subject: string,
    body: string,
    options?: SendOptions,
    headers: { inReplyTo?: string[]; references?: string[] } = {},
  ): Promise<string> {
    const session = await this.ensureSession();
    const { identityId, ...from } = await this.resolveIdentity(options?.from);
    const mailboxes = await this.listMailboxes();
    const drafts = mailboxes.find((m: any) => m.role === "drafts");
    if (!drafts) throw new Error('Mailbox with role "drafts" not found');
    const email = await this.buildEmail(from.name ? from : { email: from.email }, to, subject, body, options, drafts.id);
    const responses = await this.request([
      ["Email/set", { accountId: session.accountId, create: { draft0: { ...email, ...headers } } }, "0"],
      ["EmailSubmission/set", {
        accountId: session.accountId,
        create: { sub0: { emailId: "#draft0", identityId } },
        onSuccessUpdateEmail: { "#sub0": this.sentPatch(mailboxes) },
      }, "1"],
    ]);
    const failure = (callId: string) => responses.filter((r: any) => r[2] === callId).map(methodFailure).find(Boolean);
    const created = responses.find((r: any) => r[0] === "Email/set" && r[2] === "0")?.[1]?.created?.draft0;
    if (!created) throw new Error(`The message was NOT sent. ${failure("0") ?? "JMAP did not create it."}`);
    if (!responses.find((r: any) => r[0] === "EmailSubmission/set")?.[1]?.created?.sub0) {
      throw new Error(`The message was NOT sent; a draft was kept (ID ${created.id}). ${failure("1") ?? "JMAP did not accept the submission."}`);
    }
    return created.id;
  }

  async sendMessage(to: string[], subject: string, body: string, options?: SendOptions): Promise<string> {
    return this.send(to, subject, body, options);
  }

  async replyToMessage(messageId: string, body: string, options?: ReplyOptions): Promise<string> {
    const email = await this.fetchEmail(messageId);
    const original = toMessage(email);
    const replyAddress = original.replyTo || original.from;
    let to = replyAddressList(replyAddress);
    let cc = options?.cc;
    if (options?.replyAll) {
      const all = replyAllRecipients(replyAddress, original.to, original.cc, [this.email, ...(options.from ? [options.from] : [])]);
      to = all.to;
      cc = [...all.cc, ...(options.cc ?? [])];
    }
    const subject = ensureReplyPrefix(original.subject);
    return this.send(to, subject, body, { from: options?.from, cc: cc?.length ? cc : undefined, bcc: options?.bcc, html: options?.html, attachments: options?.attachments }, threadHeaders(email));
  }

  async forwardMessage(messageId: string, to: string[], options?: ForwardOptions): Promise<string> {
    const original = await this.readMessage(messageId);
    const { body, html } = forwardBody(original, options?.message, options?.html);
    const subject = ensureForwardPrefix(original.subject);
    return this.sendMessage(to, subject, body, { from: options?.from, html, attachments: options?.attachments });
  }

  async createDraft(to: string[], subject: string, body: string, options?: DraftOptions): Promise<string> {
    const session = await this.ensureSession();
    // The address send would use, so the draft can be sent. Without an identity it can still be saved.
    const sender = options?.from
      ? await this.resolveIdentity(options.from)
      : await this.resolveIdentity().catch(() => ({ name: undefined, email: this.email }));
    const from: JmapAddress = sender.name ? { name: sender.name, email: sender.email } : { email: sender.email };
    const draftsMailbox = await this.findMailboxByRole("drafts");
    const headers = options?.inReplyTo ? threadHeaders(await this.fetchEmail(options.inReplyTo)) : {};
    const email = await this.buildEmail(from, to, subject, body, options, draftsMailbox.id);
    const responses = await this.apiCall([
      ["Email/set", { accountId: session.accountId, create: { draft0: { ...email, ...headers } } }, "0"],
    ]);
    const created = responses.find((r: any) => r[0] === "Email/set")?.[1]?.created?.draft0;
    if (!created) throw new Error("JMAP did not create the draft");
    return created.id;
  }

  private async updateEmails(messageIds: string[], patch: Record<string, any>): Promise<void> {
    const session = await this.ensureSession();
    const changed: string[] = [];
    for (const part of chunk(messageIds, session.maxObjectsInSet)) {
      const update = Object.fromEntries(part.map((id) => [id, { ...patch }]));
      try {
        const responses = await this.request([
          ["Email/set", { accountId: session.accountId, update }, "0"],
        ]);
        const failure = responses.map(methodFailure).find(Boolean);
        changed.push(...(failure ? Object.keys(responses.find((r: any) => r[0] === "Email/set")?.[1]?.updated ?? {}) : part));
        if (failure) throw new Error(failure);
      } catch (err) {
        throw withChanged(err, changed);
      }
    }
  }

  async trashMessages(messageIds: string[]): Promise<void> {
    const trashMailbox = await this.findMailboxByRole("trash");
    await this.updateEmails(messageIds, { mailboxIds: { [trashMailbox.id]: true } });
  }

  async listLabels(): Promise<Label[]> {
    const session = await this.ensureSession();
    const responses = await this.apiCall([
      ["Mailbox/get", { accountId: session.accountId, properties: ["id", "name", "role"] }, "0"],
    ]);
    const list = responses.find((r: any) => r[0] === "Mailbox/get")?.[1]?.list ?? [];
    return list.map((m: any) => ({
      id: m.id, name: m.name,
      type: m.role ? ("system" as const) : ("user" as const),
    }));
  }

  async createLabel(name: string): Promise<Label> {
    const session = await this.ensureSession();
    const responses = await this.apiCall([
      ["Mailbox/set", { accountId: session.accountId, create: { mbox0: { name } } }, "0"],
    ]);
    const created = responses.find((r: any) => r[0] === "Mailbox/set")?.[1]?.created?.mbox0;
    return { id: created?.id ?? "", name, type: "user" };
  }

  async deleteLabel(labelId: string): Promise<void> {
    const session = await this.ensureSession();
    await this.apiCall([
      ["Mailbox/set", { accountId: session.accountId, destroy: [labelId] }, "0"],
    ]);
  }

  /** Every value is resolved before anything is written, so an unknown one changes nothing. */
  private async labelPatch(add: string[], remove: string[]): Promise<Record<string, any>> {
    const mailboxes = add.length || remove.length ? await this.listMailboxes() : [];
    const patch: Record<string, any> = {};
    const apply = (value: string, adding: boolean) => {
      const wanted = value.toLowerCase();
      let mailbox = mailboxes.find((m: any) => m.id === value);
      if (!mailbox && wanted === "unread") { patch["keywords/$seen"] = adding ? null : true; return; }
      if (!mailbox && wanted === "starred") { patch["keywords/$flagged"] = adding ? true : null; return; }
      mailbox ??= mailboxes.find((m: any) => m.role?.toLowerCase() === wanted)
        ?? mailboxes.find((m: any) => m.name?.toLowerCase() === wanted);
      if (!mailbox) throw new Error(`Unknown label or mailbox "${value}". No changes were made.`);
      patch[`mailboxIds/${mailbox.id}`] = adding ? true : null;
    };
    for (const value of add) apply(value, true);
    for (const value of remove) apply(value, false);
    return patch;
  }

  async modifyLabels(messageId: string, add: string[], remove: string[]): Promise<void> {
    await this.batchModifyLabels([messageId], add, remove);
  }

  async batchModifyLabels(messageIds: string[], add: string[], remove: string[]): Promise<{ archived: string[] }> {
    const patch = await this.labelPatch(add, remove);
    const stranded = await this.leftWithoutMailbox(messageIds, patch);
    if (stranded.size === 0) {
      await this.updateEmails(messageIds, patch);
      return { archived: [] };
    }
    const archive = (await this.listMailboxes()).find((m: any) => m.role === "archive");
    if (!archive || `mailboxIds/${archive.id}` in patch) {
      const why = archive ? "and cannot be taken out of the archive as well" : "and this account has no archive mailbox";
      throw new Error(`${stranded.size} of ${messageIds.length} messages are in no other mailbox ${why}. No changes were made.`);
    }
    const archived: string[] = [];
    try {
      await this.updateEmails([...stranded], { ...patch, [`mailboxIds/${archive.id}`]: true });
      archived.push(...stranded);
      await this.updateEmails(messageIds.filter((id) => !stranded.has(id)), patch);
    } catch (err) {
      const { changed } = changedBefore(err);
      if (archived.length === 0) throw withChanged(err, changed, changed);
      throw withChanged(err, [...archived, ...changed], archived);
    }
    return { archived };
  }

  // Every message must stay in at least one mailbox, so one losing its last
  // mailbox goes to the archive, as removing INBOX does on Gmail.
  private async leftWithoutMailbox(messageIds: string[], patch: Record<string, any>): Promise<Set<string>> {
    const mailboxChanges = Object.entries(patch).filter(([key]) => key.startsWith("mailboxIds/"));
    if (mailboxChanges.length === 0 || mailboxChanges.some(([, value]) => value === true)) return new Set();
    const emails = await this.getEmails(messageIds, ["id", "mailboxIds"]);
    return new Set(emails
      .filter((e: any) => Object.keys(e.mailboxIds ?? {}).every((id) => `mailboxIds/${id}` in patch))
      .map((e: any) => e.id));
  }

  async downloadAttachment(messageId: string, attachmentId: string): Promise<{ filename: string; data: Buffer; mimeType: string }> {
    const session = await this.ensureSession();
    const msg = await this.readMessage(messageId);
    const attachment = msg.attachments.find(a => a.id === attachmentId)
      ?? msg.attachments.find(a => a.filename === attachmentId);
    if (!attachment) throw new AttachmentNotFoundError(attachmentId, msg.attachments.map((a) => a.filename));
    const url = session.downloadUrl
      .replace("{accountId}", encodeURIComponent(session.accountId))
      .replace("{blobId}", encodeURIComponent(attachment.id))
      .replace("{name}", encodeURIComponent(attachment.filename))
      .replace("{type}", encodeURIComponent(attachment.mimeType));
    requireSecureUrl(url, "JMAP download URL");
    const res = await fetch(url, { headers: { Authorization: this.authHeader }, redirect: "error" });
    if (!res.ok) throw new Error(`Failed to download attachment: ${res.status}`);
    const buffer = Buffer.from(await res.arrayBuffer());
    return { filename: attachment.filename, data: buffer, mimeType: attachment.mimeType };
  }

  async markRead(messageId: string, read: boolean): Promise<void> {
    const session = await this.ensureSession();
    await this.apiCall([
      ["Email/set", {
        accountId: session.accountId,
        update: { [messageId]: { "keywords/$seen": read ? true : null } },
      }, "0"],
    ]);
  }

  async starMessage(messageId: string, starred: boolean): Promise<void> {
    const session = await this.ensureSession();
    await this.apiCall([
      ["Email/set", {
        accountId: session.accountId,
        update: { [messageId]: { "keywords/$flagged": starred ? true : null } },
      }, "0"],
    ]);
  }

  async archiveMessage(messageId: string): Promise<void> {
    const mailboxes = await this.listMailboxes();
    const inbox = mailboxes.find((m: any) => m.role === "inbox");
    if (!inbox) throw new Error('Mailbox with role "inbox" not found');
    const archive = mailboxes.find((m: any) => m.role === "archive");
    const patch: Record<string, any> = { [`mailboxIds/${inbox.id}`]: null };
    if (archive) {
      patch[`mailboxIds/${archive.id}`] = true;
    } else {
      const [email] = await this.getEmails([messageId], ["id", "mailboxIds"]);
      if (!email) throw new Error(`Message ${messageId} not found`);
      if (!Object.keys(email.mailboxIds ?? {}).some((id) => id !== inbox.id)) {
        throw new Error("This account has no archive mailbox, so the message was left in the inbox.");
      }
    }
    await this.updateEmails([messageId], patch);
  }

  async listDrafts(maxResults: number = 20): Promise<DraftSummary[]> {
    const drafts = await this.findMailboxByRole("drafts");
    const emails = await this.queryEmails({ inMailbox: drafts.id }, maxResults, ["id", "subject", "to", "preview", "receivedAt"]);
    return emails.map((e: any) => ({
      id: e.id,
      subject: e.subject ?? "",
      to: formatJmapAddresses(e.to),
      snippet: e.preview ?? "",
      updatedAt: e.receivedAt ?? "",
    }));
  }

  // The JMAP from/to filters are "contains" matches (RFC 8621), so the
  // candidates are fetched and held to an exact address.
  async hasCorrespondedWith(address: string): Promise<boolean> {
    // Drafts are excluded, or writing one would make its recipient known.
    const filter = {
      operator: "AND",
      conditions: [{ notKeyword: "$draft" }, { operator: "OR", conditions: [{ from: address }, { to: address }] }],
    };
    const list = await this.queryEmails(filter, CORRESPONDENCE_MATCH_LIMIT, ["id", "from", "to", "cc", "bcc"]);
    const needle = extractAddress(address);
    return list.some((e: any) => [...(e.from ?? []), ...(e.to ?? []), ...(e.cc ?? []), ...(e.bcc ?? [])].some((a: any) => (a?.email ?? "").toLowerCase() === needle));
  }

  async getDraftRecipients(draftId: string): Promise<string[]> {
    const session = await this.ensureSession();
    const responses = await this.apiCall([
      ["Email/get", { accountId: session.accountId, ids: [draftId], properties: ["id", "to", "cc", "bcc"] }, "0"],
    ]);
    const list = responses.find((r: any) => r[0] === "Email/get")?.[1]?.list ?? [];
    if (list.length === 0) throw new Error(`Draft ${draftId} not found`);
    const e = list[0];
    return [...formatJmapAddresses(e.to), ...formatJmapAddresses(e.cc), ...formatJmapAddresses(e.bcc)].map(withoutAddressInName);
  }

  // Email blobs are immutable, so the blobId changes with any edit to the draft.
  async draftFingerprint(draftId: string): Promise<string> {
    const session = await this.ensureSession();
    const responses = await this.apiCall([
      ["Email/get", { accountId: session.accountId, ids: [draftId], properties: ["id", "blobId", "to", "cc", "bcc", "subject"] }, "0"],
    ]);
    const list = responses.find((r: any) => r[0] === "Email/get")?.[1]?.list ?? [];
    if (list.length === 0) throw new Error(`Draft ${draftId} not found`);
    const e = list[0];
    return createHash("sha256").update(JSON.stringify([e.id, e.blobId, e.to, e.cc, e.bcc, e.subject])).digest("hex");
  }

  async sendDraft(draftId: string): Promise<string> {
    const session = await this.ensureSession();
    // Only a message still carrying $draft may be submitted; otherwise any
    // received message could be relayed as if the account had written it.
    const check = await this.apiCall([
      ["Email/get", { accountId: session.accountId, ids: [draftId], properties: ["id", "keywords", "from"] }, "0"],
    ]);
    const draft = check.find((r: any) => r[0] === "Email/get")?.[1]?.list?.[0];
    if (!draft) throw new Error(`Draft ${draftId} not found`);
    if (!draft.keywords?.["$draft"]) throw new Error(`${draftId} is not a draft; only drafts can be sent.`);
    const { identityId } = await this.resolveIdentity(draft.from?.[0]?.email);
    const patch = this.sentPatch(await this.listMailboxes());
    const responses = await this.request([
      ["EmailSubmission/set", {
        accountId: session.accountId,
        create: { sub0: { emailId: draftId, identityId } },
        onSuccessUpdateEmail: { "#sub0": patch },
      }, "0"],
    ]);
    if (!responses.find((r: any) => r[0] === "EmailSubmission/set")?.[1]?.created?.sub0) {
      const failure = responses.map(methodFailure).find(Boolean);
      throw new Error(`The draft ${draftId} was NOT sent and is still a draft. ${failure ?? "JMAP did not accept the submission."}`);
    }
    return draftId;
  }

  async countUnreadByLabel(): Promise<UnreadCount[]> {
    const session = await this.ensureSession();
    const responses = await this.apiCall([
      ["Mailbox/get", {
        accountId: session.accountId,
        properties: ["id", "name", "unreadEmails"],
      }, "0"],
    ]);
    const list = responses.find((r: any) => r[0] === "Mailbox/get")?.[1]?.list ?? [];
    return list
      .filter((m: any) => (m.unreadEmails ?? 0) > 0)
      .map((m: any) => ({ labelId: m.id, name: m.name, unread: m.unreadEmails }))
      .sort((a: UnreadCount, b: UnreadCount) => b.unread - a.unread);
  }

  async exportMessage(messageId: string): Promise<ExportedMessage> {
    const session = await this.ensureSession();
    const responses = await this.apiCall([
      ["Email/get", {
        accountId: session.accountId,
        ids: [messageId],
        properties: ["id", "blobId"],
      }, "0"],
    ]);
    const list = responses.find((r: any) => r[0] === "Email/get")?.[1]?.list ?? [];
    if (list.length === 0) throw new Error(`Message ${messageId} not found`);
    const blobId = list[0].blobId;
    if (!blobId) throw new Error(`Message ${messageId} has no blobId`);

    const url = session.downloadUrl
      .replace("{accountId}", encodeURIComponent(session.accountId))
      .replace("{blobId}", encodeURIComponent(blobId))
      .replace("{name}", encodeURIComponent(`${messageId}.eml`))
      .replace("{type}", encodeURIComponent("message/rfc822"));
    requireSecureUrl(url, "JMAP export URL");
    const res = await fetch(url, { headers: { Authorization: this.authHeader }, redirect: "error" });
    if (!res.ok) throw new Error(`Failed to export message: ${res.status}`);
    const buffer = Buffer.from(await res.arrayBuffer());
    return { filename: `${messageId}.eml`, data: buffer, mimeType: "message/rfc822" };
  }

  async messagesSince(since: string, folder?: string, maxResults: number = 50): Promise<EmailSummary[]> {
    const date = new Date(since);
    if (Number.isNaN(date.getTime())) throw new Error(`Invalid since timestamp: ${since}`);
    // RFC 8620 forbids fractional seconds that are zero.
    const after = date.toISOString().replace(".000Z", "Z");
    let filter: any = { after };
    if (folder) {
      const mbox = await this.findMailboxByNameOrId(folder);
      filter = { operator: "AND", conditions: [{ after }, { inMailbox: mbox.id }] };
    }
    return (await this.queryEmails(filter, maxResults, SUMMARY_PROPS)).map(toSummary);
  }
}

const AUTH_HEADER_PROP = "header:Authentication-Results:all";
const CORRESPONDENCE_MATCH_LIMIT = 50;
const DEFAULT_MAX_OBJECTS = 500;
const SUMMARY_PROPS = ["id", "threadId", "from", "to", "subject", "preview", "receivedAt", "mailboxIds", "hasAttachment", AUTH_HEADER_PROP];
const MESSAGE_PROPS = [
  "id", "threadId", "from", "to", "cc", "bcc", "replyTo",
  "subject", "preview", "receivedAt", "mailboxIds",
  "hasAttachment", "textBody", "htmlBody", "bodyValues", "attachments", AUTH_HEADER_PROP,
];

function jmapAuth(e: any): SenderAuth {
  const values = e[AUTH_HEADER_PROP];
  return { authenticationResults: Array.isArray(values) ? values.map((v: unknown) => String(v).trim()) : [] };
}
