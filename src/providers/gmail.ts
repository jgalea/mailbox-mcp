import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { buildRawMimeMessage } from "./mime.js";
import { ensureReplyPrefix, ensureForwardPrefix, splitAddressList, extractAddress, replyAllRecipients, replyAddressList, withoutAddressInName } from "./headers.js";
import { forwardBody, textToHtml } from "./forward.js";

// Lightweight types matching the gmail_v1 shapes we use, to avoid importing
// the massive googleapis type definitions (which add ~2min to tsc builds).
interface GmailMessagePartHeader { name?: string | null; value?: string | null; }
interface GmailMessagePartBody { data?: string | null; attachmentId?: string | null; size?: number | null; }
interface GmailMessagePart {
  mimeType?: string | null;
  filename?: string | null;
  headers?: GmailMessagePartHeader[] | null;
  body?: GmailMessagePartBody | null;
  parts?: GmailMessagePart[] | null;
}
interface GmailMessage {
  id?: string | null;
  threadId?: string | null;
  labelIds?: string[] | null;
  snippet?: string | null;
  payload?: GmailMessagePart | null;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GmailClient = any;
import type {
  MailProvider, ProviderCapabilities, EmailSummary, EmailMessage,
  EmailThread, Label, SendOptions, ReplyOptions, ForwardOptions,
  DraftOptions, AttachmentInfo, DraftSummary, UnreadCount, ExportedMessage,
} from "./interface.js";

function getHeader(headers: GmailMessagePartHeader[] | undefined, name: string): string {
  return headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? "";
}

const LABEL_ID_PATTERN = /^(Label_\d+|INBOX|SENT|DRAFT|TRASH|SPAM|UNREAD|STARRED|IMPORTANT|CHAT|CATEGORY_(PERSONAL|SOCIAL|PROMOTIONS|UPDATES|FORUMS))$/;

// Gmail's search syntax writes a space in a label name as a hyphen.
function labelTerm(folder: string): string {
  return `label:${folder.trim().replace(/\s+/g, "-")}`;
}

function* chunkIds(ids: string[], size: number): Generator<string[]> {
  for (let i = 0; i < ids.length; i += size) yield ids.slice(i, i + size);
}

interface DecodedBody {
  text: string;
  html: boolean;
}

function decodeBody(payload: GmailMessagePart, root = true): DecodedBody {
  const type = (payload.mimeType ?? "").toLowerCase();
  const isText = type === "text/plain" || type === "text/html";
  if (!root && payload.filename) return { text: "", html: false };
  if (payload.body?.data && (root || isText)) {
    return { text: Buffer.from(payload.body.data, "base64url").toString("utf-8"), html: type.startsWith("text/html") };
  }
  const read = (parts: GmailMessagePart[]) => parts.map((p) => decodeBody(p, false)).filter((d) => d.text.trim());
  const isMessage = (p: GmailMessagePart) => /^message\//i.test(p.mimeType ?? "");
  const parts = payload.parts ?? [];
  // An attached message is not part of the body, unless there is nothing else to show.
  let found = read(parts.filter((p) => !isMessage(p)));
  if (found.length === 0) found = read(parts.filter(isMessage));
  if (found.length === 0) return { text: "", html: false };
  if (type === "multipart/alternative") return found.find((d) => !d.html) ?? found[0];
  const html = found.some((d) => d.html);
  return { text: found.map((d) => (html && !d.html ? textToHtml(d.text) : d.text)).join("\n"), html };
}

function extractAttachments(payload: GmailMessagePart): AttachmentInfo[] {
  const attachments: AttachmentInfo[] = [];
  if (payload.filename && payload.body?.attachmentId) {
    attachments.push({
      id: payload.body.attachmentId,
      filename: payload.filename,
      mimeType: payload.mimeType ?? "application/octet-stream",
      size: payload.body.size ?? 0,
    });
  }
  if (payload.parts) {
    for (const part of payload.parts) {
      attachments.push(...extractAttachments(part));
    }
  }
  return attachments;
}

function parseMessage(data: GmailMessage): EmailMessage {
  const headers = data.payload?.headers ?? [];
  const decoded = decodeBody(data.payload!);
  const attachments = extractAttachments(data.payload!);

  return {
    id: data.id!,
    threadId: data.threadId ?? undefined,
    from: getHeader(headers, "From"),
    to: splitAddressList(getHeader(headers, "To")),
    cc: splitAddressList(getHeader(headers, "Cc")),
    bcc: splitAddressList(getHeader(headers, "Bcc")),
    replyTo: getHeader(headers, "Reply-To") || undefined,
    subject: getHeader(headers, "Subject"),
    snippet: data.snippet ?? "",
    date: getHeader(headers, "Date"),
    labels: data.labelIds ?? [],
    hasAttachments: attachments.length > 0,
    body: decoded.text,
    bodyIsHtml: decoded.html || undefined,
    attachments,
    auth: { authenticationResults: headers.filter((h) => h.name?.toLowerCase() === "authentication-results").map((h) => h.value ?? "") },
  };
}

function isQuotaError(err: unknown): boolean {
  const e = err as { code?: number | string; status?: number; errors?: { reason?: string }[]; response?: { data?: { error?: { errors?: { reason?: string }[] } } } };
  const status = Number(e.status ?? e.code);
  if (status === 429) return true;
  const reasons = [...(e.errors ?? []), ...(e.response?.data?.error?.errors ?? [])].map((x) => x.reason);
  if (status === 400) {
    // Gmail returns this transiently under load.
    return reasons.includes("failedPrecondition") || /precondition check failed/i.test((err as Error)?.message ?? "");
  }
  if (status !== 403) return false;
  return reasons.some((r) => r === "rateLimitExceeded" || r === "userRateLimitExceeded");
}

function toSummary(msg: EmailMessage): EmailSummary {
  return {
    id: msg.id, threadId: msg.threadId, from: msg.from, to: msg.to,
    subject: msg.subject, snippet: msg.snippet, date: msg.date,
    labels: msg.labels, hasAttachments: msg.hasAttachments, auth: msg.auth,
  };
}

const CORRESPONDENCE_MATCH_LIMIT = 50;

export type GmailEncodeOptions = SendOptions & { inReplyTo?: string; references?: string };

export function buildEmailBuffer(to: string[], subject: string, body: string, options?: GmailEncodeOptions): Buffer {
  return buildRawMimeMessage({
    from: options?.from,
    to, subject, body,
    cc: options?.cc, bcc: options?.bcc,
    replyTo: options?.replyTo,
    inReplyTo: options?.inReplyTo,
    references: options?.references,
    html: options?.html,
    attachments: options?.attachments,
  });
}

/**
 * Gmail's JSON endpoints accept the raw RFC 2822 message as a base64url
 * string up to ~10 MB total payload. Messages with binary attachments are
 * better served by the multipart upload endpoint, which supports up to
 * 35 MB. We flip to media upload whenever attachments are present or the
 * raw payload is large enough to risk the JSON limit.
 */
const MEDIA_UPLOAD_THRESHOLD = 3 * 1024 * 1024;
export function shouldUseMediaUpload(raw: Buffer, options?: GmailEncodeOptions): boolean {
  if (options?.attachments && options.attachments.length > 0) return true;
  return raw.length > MEDIA_UPLOAD_THRESHOLD;
}

export class GmailProvider implements MailProvider {
  readonly type = "gmail";
  readonly capabilities: ProviderCapabilities = {
    threads: true, filters: true, templates: true,
    signatures: true, vacation: true, unsubscribe: true,
    attachments: true, inboxSummary: true,
  };

  constructor(
    private gmail: GmailClient,
    private sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  private sendAsCache?: string[];

  /**
   * Gmail silently falls back to the primary address when the From header
   * names an address that isn't a verified send-as alias, so a wrong sender
   * looks like a successful send. Check up front and fail loudly instead.
   * Pending (unverified) aliases are rejected; Gmail will not send as them.
   */
  async assertCanSendAs(from: string): Promise<void> {
    const address = extractAddress(from);
    let allowed = this.sendAsCache;
    // An alias can be verified while the server is running, so a miss refetches.
    if (!allowed?.includes(address)) allowed = await this.loadSendAs();
    if (!allowed.includes(address)) {
      throw new Error(
        `Cannot send as "${address}". Verified send-as addresses on this account: ${allowed.join(", ")}.`,
      );
    }
  }

  private async loadSendAs(): Promise<string[]> {
    const res = await this.gmail.users.settings.sendAs.list({ userId: "me" });
    const addresses: string[] = (res.data.sendAs ?? [])
      .filter((a: any) => a.verificationStatus !== "pending")
      .map((a: any) => String(a.sendAsEmail).toLowerCase());
    this.sendAsCache = addresses;
    return addresses;
  }

  async ownAddresses(): Promise<string[]> {
    const profile = await this.gmail.users.getProfile({ userId: "me" });
    const aliases = this.sendAsCache ?? await this.loadSendAs().catch(() => []);
    return [profile.data.emailAddress, ...aliases].filter((a): a is string => !!a);
  }

  async searchMessages(query: string, maxResults: number = 20, folder?: string): Promise<EmailSummary[]> {
    const messages = (await this.findMessageIds(query, folder, maxResults)).map((id) => ({ id }));
    // Fetch metadata with bounded concurrency. Sequential per-message gets caused
    // search_emails to exceed Claude Code's MCP request timeout on large pages
    // (500 messages × ~50ms = ~25s) and the client closed the transport silently.
    const CONCURRENCY = messages.length > 500 ? 8 : 20;
    const results: EmailSummary[] = new Array(messages.length);
    let cursor = 0;
    async function worker(this: GmailProvider) {
      while (true) {
        const i = cursor++;
        if (i >= messages.length) return;
        try {
          const full = await this.withQuotaRetry<any>(() => this.gmail.users.messages.get({
            userId: "me", id: messages[i].id!, format: "metadata",
            metadataHeaders: ["From", "To", "Subject", "Date", "Authentication-Results"],
          }));
          results[i] = toSummary(parseMessage(full.data));
        } catch (err) {
          // Deleted between the list and the get.
          const e = err as { code?: number | string; status?: number };
          if (Number(e.status ?? e.code) !== 404) throw err;
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, messages.length) }, () => worker.call(this)));
    return results.filter(Boolean);
  }

  private async withQuotaRetry<T = any>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await call();
      } catch (err) {
        if (attempt >= 6 || !isQuotaError(err)) throw err;
        const delay = Math.min(32000, 1000 * 2 ** (attempt - 1));
        await this.sleep(delay / 2 + Math.random() * (delay / 2));
      }
    }
  }

  async findMessageIds(query: string, folder?: string, maxResults?: number): Promise<string[]> {
    return (await this.findMessageRefs(query, folder, maxResults)).map((m) => m.id);
  }

  async findMessageRefs(query: string, folder?: string, maxResults?: number): Promise<{ id: string; threadId?: string }[]> {
    const q = folder ? `${labelTerm(folder)} ${query}`.trim() : query;
    const refs: { id: string; threadId?: string }[] = [];
    let pageToken: string | undefined;
    do {
      const remaining = maxResults != null ? maxResults - refs.length : undefined;
      if (remaining != null && remaining <= 0) break;
      const pageSize = remaining != null ? Math.min(500, remaining) : 500;
      const res = await this.withQuotaRetry<any>(() => this.gmail.users.messages.list({
        userId: "me", q, maxResults: pageSize, pageToken,
      }));
      for (const m of res.data.messages ?? []) {
        if (m.id) refs.push({ id: m.id, threadId: m.threadId ?? undefined });
        if (maxResults != null && refs.length >= maxResults) return refs;
      }
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);
    return refs;
  }

  async readMessage(messageId: string): Promise<EmailMessage> {
    return this.fetchMessage(messageId);
  }

  private async fetchMessage(messageId: string): Promise<EmailMessage> {
    const res = await this.gmail.users.messages.get({ userId: "me", id: messageId, format: "full" });
    return parseMessage(res.data);
  }

  async readThread(threadId: string): Promise<EmailThread> {
    const res = await this.gmail.users.threads.get({ userId: "me", id: threadId, format: "full" });
    const messages = (res.data.messages ?? []).map((m: GmailMessage) => parseMessage(m));
    return { id: threadId, subject: messages[0]?.subject ?? "", messages };
  }

  async sendMessage(to: string[], subject: string, body: string, options?: SendOptions): Promise<string> {
    if (options?.from) await this.assertCanSendAs(options.from);
    const rawBuffer = buildEmailBuffer(to, subject, body, options);
    if (shouldUseMediaUpload(rawBuffer, options)) {
      const res = await this.gmail.users.messages.send({
        userId: "me",
        requestBody: {},
        media: { mimeType: "message/rfc822", body: Readable.from(rawBuffer) },
      });
      return res.data.id!;
    }
    const res = await this.gmail.users.messages.send({
      userId: "me",
      requestBody: { raw: rawBuffer.toString("base64url") },
    });
    return res.data.id!;
  }

  async replyToMessage(messageId: string, body: string, options?: ReplyOptions): Promise<string> {
    if (options?.from) await this.assertCanSendAs(options.from);
    const original = await this.gmail.users.messages.get({
      userId: "me", id: messageId, format: "metadata",
      metadataHeaders: ["From", "To", "Cc", "Subject", "Message-ID", "References", "Reply-To"],
    });
    const headers = original.data.payload?.headers ?? [];
    const from = getHeader(headers, "From");
    const replyTo = getHeader(headers, "Reply-To");
    const to = getHeader(headers, "To");
    const cc = getHeader(headers, "Cc");
    const subject = getHeader(headers, "Subject");
    const msgId = getHeader(headers, "Message-ID");

    const replyAddress = replyTo || from;
    let recipients = replyAddressList(replyAddress);
    let replyCc = options?.cc;
    if (options?.replyAll) {
      const self = [...await this.ownAddresses(), options.from].filter((a): a is string => !!a);
      const all = replyAllRecipients(replyAddress, splitAddressList(to), splitAddressList(cc), self);
      recipients = all.to;
      replyCc = [...all.cc, ...(options.cc ?? [])];
    }

    const reSubject = ensureReplyPrefix(subject);
    const encodeOpts: GmailEncodeOptions = {
      from: options?.from,
      html: options?.html,
      cc: replyCc?.length ? replyCc : undefined,
      bcc: options?.bcc,
      inReplyTo: msgId,
      references: [getHeader(headers, "References"), msgId].filter(Boolean).join(" "),
      attachments: options?.attachments,
    };
    const rawBuffer = buildEmailBuffer(recipients, reSubject, body, encodeOpts);
    const threadId = original.data.threadId ?? undefined;
    if (shouldUseMediaUpload(rawBuffer, encodeOpts)) {
      const res = await this.gmail.users.messages.send({
        userId: "me",
        requestBody: { threadId },
        media: { mimeType: "message/rfc822", body: Readable.from(rawBuffer) },
      });
      return res.data.id!;
    }
    const res = await this.gmail.users.messages.send({
      userId: "me",
      requestBody: { raw: rawBuffer.toString("base64url"), threadId },
    });
    return res.data.id!;
  }

  async forwardMessage(messageId: string, to: string[], options?: ForwardOptions): Promise<string> {
    const original = await this.fetchMessage(messageId);
    const fwd = forwardBody(original, options?.message, options?.html);
    return this.sendMessage(to, ensureForwardPrefix(original.subject), fwd.body, { from: options?.from, html: fwd.html, attachments: options?.attachments });
  }

  async createDraft(to: string[], subject: string, body: string, options?: DraftOptions): Promise<string> {
    if (options?.from) await this.assertCanSendAs(options.from);
    let threadId: string | undefined;
    let replyHeaders: { inReplyTo?: string; references?: string } | undefined;

    if (options?.inReplyTo) {
      const original = await this.gmail.users.messages.get({
        userId: "me", id: options.inReplyTo, format: "metadata",
        metadataHeaders: ["Message-ID", "References"],
      });
      const headers = original.data.payload?.headers ?? [];
      const origMessageId = getHeader(headers, "Message-ID");
      const origReferences = getHeader(headers, "References");
      threadId = original.data.threadId ?? undefined;
      replyHeaders = {
        inReplyTo: origMessageId,
        references: origReferences ? `${origReferences} ${origMessageId}` : origMessageId,
      };
    }

    const encodeOpts: GmailEncodeOptions = { ...options, ...replyHeaders };
    const rawBuffer = buildEmailBuffer(to, subject, body, encodeOpts);
    if (shouldUseMediaUpload(rawBuffer, encodeOpts)) {
      const res = await this.gmail.users.drafts.create({
        userId: "me",
        requestBody: { message: { threadId } },
        media: { mimeType: "message/rfc822", body: Readable.from(rawBuffer) },
      });
      return res.data.id!;
    }
    const res = await this.gmail.users.drafts.create({
      userId: "me",
      requestBody: { message: { raw: rawBuffer.toString("base64url"), threadId } },
    });
    return res.data.id!;
  }

  async trashMessages(messageIds: string[]): Promise<void> {
    // Gmail's batchModify accepts up to 1000 ids per call; adding the TRASH label
    // is equivalent to users.messages.trash but avoids N sequential round trips
    // (which stalls the MCP connection on large batches).
    for (const chunk of chunkIds(messageIds, 1000)) {
      await this.gmail.users.messages.batchModify({
        userId: "me",
        requestBody: { ids: chunk, addLabelIds: ["TRASH"] },
      });
    }
  }

  async listLabels(): Promise<Label[]> {
    const res = await this.gmail.users.labels.list({ userId: "me" });
    return (res.data.labels ?? []).map((l: any) => ({
      id: l.id!, name: l.name!,
      type: (l.type === "system" ? "system" : "user") as "system" | "user",
    }));
  }

  async createLabel(name: string): Promise<Label> {
    const res = await this.gmail.users.labels.create({
      userId: "me", requestBody: { name, labelListVisibility: "labelShow", messageListVisibility: "show" },
    });
    return { id: res.data.id!, name: res.data.name!, type: "user" };
  }

  async deleteLabel(labelId: string): Promise<void> {
    await this.gmail.users.labels.delete({ userId: "me", id: labelId });
  }

  // Gmail's API takes label IDs, not names. Callers (and models) naturally pass
  // names like "Investing" or "Newsletters/Investing", which the API rejects with
  // "Invalid label". Map names to IDs here; anything that already looks like an ID
  // (system labels, Label_123) passes through untouched.
  async resolveLabelIds(labels: string[], opts: { create?: boolean } = {}): Promise<string[]> {
    if (labels.length === 0) return [];
    // Anything already in ID form (INBOX, UNREAD, CATEGORY_SOCIAL, Label_12) needs no lookup.
    if (labels.every((l) => LABEL_ID_PATTERN.test(l))) return labels;
    const all = await this.listLabels();
    const byId = new Set(all.map((l) => l.id));
    const byName = new Map(all.map((l) => [l.name.toLowerCase(), l.id]));
    const resolved: string[] = [];
    for (const label of labels) {
      if (byId.has(label)) { resolved.push(label); continue; }
      const hit = byName.get(label.toLowerCase());
      if (hit) { resolved.push(hit); continue; }
      if (opts.create) {
        const created = await this.createLabel(label);
        byId.add(created.id);
        byName.set(created.name.toLowerCase(), created.id);
        resolved.push(created.id);
        continue;
      }
      const names = all.filter((l) => l.type === "user").map((l) => l.name).sort();
      throw new Error(`No label named "${label}". Existing user labels: ${names.join(", ")}`);
    }
    return resolved;
  }

  async labelNamesById(): Promise<Map<string, string>> {
    return new Map((await this.listLabels()).map((l) => [l.id, l.name]));
  }

  async modifyLabels(messageId: string, add: string[], remove: string[]): Promise<void> {
    await this.gmail.users.messages.modify({
      userId: "me", id: messageId,
      requestBody: {
        addLabelIds: await this.resolveLabelIds(add),
        removeLabelIds: await this.resolveLabelIds(remove),
      },
    });
  }

  async batchModifyLabels(messageIds: string[], add: string[], remove: string[]): Promise<void> {
    const addIds = await this.resolveLabelIds(add);
    const removeIds = await this.resolveLabelIds(remove);
    // Single API call per 1000 ids. Previously a per-message loop, which stalled
    // the MCP connection on batches in the hundreds.
    for (const chunk of chunkIds(messageIds, 1000)) {
      await this.gmail.users.messages.batchModify({
        userId: "me",
        requestBody: { ids: chunk, addLabelIds: addIds, removeLabelIds: removeIds },
      });
    }
  }

  async downloadAttachment(messageId: string, attachmentId: string): Promise<{ filename: string; data: Buffer; mimeType: string }> {
    // Gmail attachment IDs are ephemeral — they rotate between API calls. We re-fetch
    // the message and resolve by current ID OR filename (filenames are stable). Callers
    // can therefore pass either the ID from read_email OR the filename.
    const msg = await this.gmail.users.messages.get({ userId: "me", id: messageId, format: "full" });
    const attachments = extractAttachments(msg.data.payload!);
    const info = attachments.find((a) => a.id === attachmentId || a.filename === attachmentId);
    if (!info) {
      const available = attachments.map((a) => a.filename).join(", ") || "(none)";
      throw new Error(`Attachment "${attachmentId}" not found. Available filenames: ${available}`);
    }
    const res = await this.gmail.users.messages.attachments.get({ userId: "me", messageId, id: info.id });
    return { filename: info.filename, data: Buffer.from(res.data.data!, "base64url"), mimeType: info.mimeType };
  }

  async inboxSummary(): Promise<{ total: number; unread: number; recent: EmailSummary[] }> {
    const [totalRes, unreadRes] = await Promise.all([
      this.gmail.users.messages.list({ userId: "me", q: "in:inbox", maxResults: 1 }),
      this.gmail.users.messages.list({ userId: "me", q: "in:inbox is:unread", maxResults: 1 }),
    ]);
    const recent = await this.searchMessages("in:inbox", 5);
    return {
      total: totalRes.data.resultSizeEstimate ?? 0,
      unread: unreadRes.data.resultSizeEstimate ?? 0,
      recent,
    };
  }

  async markRead(messageId: string, read: boolean): Promise<void> {
    if (read) await this.modifyLabels(messageId, [], ["UNREAD"]);
    else await this.modifyLabels(messageId, ["UNREAD"], []);
  }

  async starMessage(messageId: string, starred: boolean): Promise<void> {
    if (starred) await this.modifyLabels(messageId, ["STARRED"], []);
    else await this.modifyLabels(messageId, [], ["STARRED"]);
  }

  async archiveMessage(messageId: string): Promise<void> {
    await this.modifyLabels(messageId, [], ["INBOX"]);
  }

  async listDrafts(maxResults: number = 20): Promise<DraftSummary[]> {
    const res = await this.gmail.users.drafts.list({ userId: "me", maxResults });
    const drafts = res.data.drafts ?? [];
    const results: DraftSummary[] = [];
    for (const d of drafts) {
      const full = await this.gmail.users.drafts.get({ userId: "me", id: d.id!, format: "metadata" });
      const headers = full.data.message?.payload?.headers ?? [];
      results.push({
        id: d.id!,
        messageId: full.data.message?.id ?? undefined,
        subject: getHeader(headers, "Subject"),
        to: splitAddressList(getHeader(headers, "To")),
        snippet: full.data.message?.snippet ?? "",
        updatedAt: full.data.message?.internalDate
          ? new Date(parseInt(full.data.message.internalDate, 10)).toISOString()
          : "",
      });
    }
    return results;
  }

  // Gmail's from:/to: operators match tokens rather than whole addresses, so
  // the candidates are held to an exact address on their headers.
  async hasCorrespondedWith(address: string): Promise<boolean> {
    const res = await this.gmail.users.messages.list({ userId: "me", q: `from:${address} OR to:${address}`, maxResults: CORRESPONDENCE_MATCH_LIMIT });
    const ids = (res.data.messages ?? []).map((m: any) => m.id).filter(Boolean) as string[];
    if (ids.length === 0) return false;
    const needle = extractAddress(address);
    const found = await Promise.all(ids.map((id) => this.gmail.users.messages.get({
      userId: "me", id, format: "metadata", metadataHeaders: ["From", "To", "Cc", "Bcc"],
    })));
    return found.some((m: any) => {
      // An unsent draft is not correspondence, and creating one needs no confirmation.
      if (m.data.labelIds?.includes("DRAFT")) return false;
      const headers = m.data.payload?.headers ?? [];
      return ["From", "To", "Cc", "Bcc"].flatMap((h) => splitAddressList(getHeader(headers, h))).map(extractAddress).includes(needle);
    });
  }

  async getDraftRecipients(draftId: string): Promise<string[]> {
    const full = await this.gmail.users.drafts.get({ userId: "me", id: draftId, format: "metadata" });
    const headers = full.data.message?.payload?.headers ?? [];
    return ["To", "Cc", "Bcc"].flatMap((h) => splitAddressList(getHeader(headers, h))).map(withoutAddressInName);
  }

  // drafts.update replaces the underlying message, so its id, headers and
  // snippet together change whenever the draft does.
  async draftFingerprint(draftId: string): Promise<string> {
    const full = await this.gmail.users.drafts.get({ userId: "me", id: draftId, format: "metadata" });
    const message = full.data.message ?? {};
    const headers = (message.payload?.headers ?? []).map((h: any) => [h.name, h.value]);
    return createHash("sha256").update(JSON.stringify([message.id, message.snippet, headers])).digest("hex");
  }

  async sendDraft(draftId: string): Promise<string> {
    const res = await this.gmail.users.drafts.send({
      userId: "me",
      requestBody: { id: draftId },
    });
    return res.data.id ?? "";
  }

  async countUnreadByLabel(): Promise<UnreadCount[]> {
    const list = await this.gmail.users.labels.list({ userId: "me" });
    const labels = (list.data.labels ?? []) as any[];
    // Sequential per-label gets caused this tool to take 20-80s on accounts with
    // many labels and exceed the MCP request timeout (silent client disconnect).
    // Same fan-out pattern as searchMessages.
    const CONCURRENCY = 20;
    const results: (UnreadCount | null)[] = new Array(labels.length).fill(null);
    let cursor = 0;
    const self = this;
    async function worker() {
      while (true) {
        const i = cursor++;
        if (i >= labels.length) return;
        const detail = await self.gmail.users.labels.get({ userId: "me", id: labels[i].id });
        const unread = detail.data.messagesUnread ?? 0;
        if (unread > 0) {
          results[i] = { labelId: labels[i].id, name: labels[i].name, unread };
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, labels.length) }, () => worker()));
    return (results.filter(Boolean) as UnreadCount[]).sort((a, b) => b.unread - a.unread);
  }

  async exportMessage(messageId: string): Promise<ExportedMessage> {
    const res = await this.gmail.users.messages.get({ userId: "me", id: messageId, format: "raw" });
    const raw = res.data.raw as string | undefined;
    if (!raw) throw new Error(`Message ${messageId} has no raw content`);
    return {
      filename: `${messageId}.eml`,
      data: Buffer.from(raw, "base64url"),
      mimeType: "message/rfc822",
    };
  }

  async messagesSince(since: string, folder?: string, maxResults: number = 50): Promise<EmailSummary[]> {
    const epoch = Math.floor(new Date(since).getTime() / 1000);
    if (!Number.isFinite(epoch)) throw new Error(`Invalid since timestamp: ${since}`);
    const labelPart = folder ? ` ${labelTerm(folder)}` : "";
    return this.searchMessages(`after:${epoch}${labelPart}`, maxResults);
  }

  get gmailApi() { return this.gmail; }
}
