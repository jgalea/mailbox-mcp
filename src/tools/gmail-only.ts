import { Readable } from "node:stream";
import { lookupAccount, registerTool, sanitizeErrorMessage } from "./registry.js";
import { redactTokens, stripFencing } from "../security/sanitize.js";
import { isTainted } from "../security/taint.js";
import type { AccountConfig } from "../accounts.js";
import { deliver, gateOutgoing, isRefusal, queueOutgoing } from "./write.js";
import { buildEmailBuffer, shouldUseMediaUpload, type GmailEncodeOptions, type GmailProvider } from "../providers/gmail.js";
import { loadAttachments } from "../security/attachment-loader.js";
import type { SenderAuth } from "../providers/interface.js";

function getGmailApi(provider: any) {
  if (provider.type !== "gmail" || !provider.gmailApi) {
    throw new Error("This tool requires a Gmail account");
  }
  return provider.gmailApi;
}

function senderFromMetadata(data: any): { from: string; auth: SenderAuth } {
  const headers: Array<{ name?: string; value?: string }> = data?.payload?.headers ?? [];
  const named = (name: string) => headers.filter((h) => h.name?.toLowerCase() === name).map((h) => h.value ?? "");
  return {
    from: named("from")[0] ?? "",
    auth: { authenticationResults: named("authentication-results") },
  };
}

// --- Filters ---
registerTool(
  { name: "list_filters", description: "List Gmail filters",
    inputSchema: { type: "object" as const, properties: { account: { type: "string", description: "Account alias" } }, required: ["account"] } },
  async (args, ctx) => {
    const provider = await ctx.getProvider(args.account as string);
    const gmail = getGmailApi(provider);
    const res = await gmail.users.settings.filters.list({ userId: "me" });
    const filters = res.data.filter ?? [];
    if (filters.length === 0) return { content: [{ type: "text", text: "No filters configured." }] };
    const names = await (provider as GmailProvider).labelNamesById();
    const describe = (part: unknown, withNames = false) => {
      if (!part) return "{}";
      const value = withNames ? mapLabelIdsToNames(part as Record<string, unknown>, names) : part;
      return ctx.fence.content(JSON.stringify(value));
    };
    const lines = filters.map((f: any) => `- **${f.id}**: ${describe(f.criteria)} → ${describe(f.action, true)}`);
    return { content: [{ type: "text", text: lines.join("\n") }] };
  }, "filters"
);

function mapLabelIdsToNames(action: Record<string, unknown>, names: Map<string, string>): Record<string, unknown> {
  const named = (ids: unknown) =>
    Array.isArray(ids) ? ids.map((id) => names.get(id as string) ?? id) : ids;
  return { ...action, addLabelIds: named(action.addLabelIds), removeLabelIds: named(action.removeLabelIds) };
}

registerTool(
  { name: "create_filter", description: "Create a Gmail filter",
    inputSchema: { type: "object" as const, properties: {
      account: { type: "string", description: "Account alias" },
      from: { type: "string", description: "Filter by sender" }, to: { type: "string", description: "Filter by recipient" },
      subject: { type: "string", description: "Filter by subject" }, query: { type: "string", description: "Filter by search query" },
      add_label: { type: "string", description: "Label to apply, by name (e.g. 'Investing' or 'Newsletters/Investing') or by label ID" },
      remove_label: { type: "string", description: "Label to remove, by name or ID" },
      create_label: { type: "boolean", description: "Create add_label if no label with that name exists (default false)" },
      archive: { type: "boolean", description: "Skip inbox" }, mark_read: { type: "boolean", description: "Mark as read" },
    }, required: ["account"] } },
  async (args, ctx) => {
    const provider = await ctx.getProvider(args.account as string);
    const gmail = getGmailApi(provider);
    const criteria: Record<string, string> = {};
    if (args.from) criteria.from = args.from as string;
    if (args.to) criteria.to = args.to as string;
    if (args.subject) criteria.subject = args.subject as string;
    if (args.query) criteria.query = args.query as string;
    if (Object.keys(criteria).length === 0) {
      return { content: [{ type: "text", text: "A filter needs at least one criterion (from, to, subject, or query)." }], isError: true };
    }
    const action: Record<string, any> = {};
    if (args.add_label) {
      const resolved = await (provider as GmailProvider).resolveLabelIds(
        [args.add_label as string], { create: args.create_label as boolean | undefined }
      );
      // A filter applying TRASH or SPAM is persistent server-side state: it keeps
      // destroying or junking matching mail long after the call that created it,
      // and nothing in the client transcript shows it working. Checked after
      // resolution rather than on the raw argument, so a label *named* "Trash"
      // cannot smuggle the system ID through.
      const destructive = resolved.filter((id) => id === "TRASH" || id === "SPAM");
      if (destructive.length > 0) {
        return {
          content: [{ type: "text", text: `Refusing to create a filter that applies ${destructive.join(", ")}: it would silently destroy or junk every future matching message. Use an ordinary label, or create this filter in Gmail directly.` }],
          isError: true,
        };
      }
      action.addLabelIds = resolved;
    }
    if (args.remove_label) {
      action.removeLabelIds = await (provider as GmailProvider).resolveLabelIds([args.remove_label as string]);
    }
    if (args.archive) action.removeLabelIds = [...(action.removeLabelIds ?? []), "INBOX"];
    if (args.mark_read) action.removeLabelIds = [...(action.removeLabelIds ?? []), "UNREAD"];
    const res = await gmail.users.settings.filters.create({ userId: "me", requestBody: { criteria, action } });
    return { content: [{ type: "text", text: `Filter created: ${res.data.id}` }] };
  }, "filters"
);

registerTool(
  { name: "delete_filter", description: "Delete a Gmail filter",
    inputSchema: { type: "object" as const, properties: { account: { type: "string", description: "Account alias" }, filter_id: { type: "string", description: "Filter ID to delete" } }, required: ["account", "filter_id"] } },
  async (args, ctx) => {
    const gmail = getGmailApi(await ctx.getProvider(args.account as string));
    await gmail.users.settings.filters.delete({ userId: "me", id: args.filter_id as string });
    return { content: [{ type: "text", text: `Filter "${args.filter_id}" deleted.` }] };
  }, "filters"
);

// --- Templates ---
registerTool(
  { name: "save_template", description: "Save an email template (stored as a Gmail draft with TEMPLATE label)",
    inputSchema: { type: "object" as const, properties: {
      account: { type: "string", description: "Account alias" }, name: { type: "string", description: "Template name" },
      subject: { type: "string", description: "Template subject" }, body: { type: "string", description: "Template body" },
    }, required: ["account", "name", "subject", "body"] } },
  async (args, ctx) => {
    const provider = await ctx.getProvider(args.account as string);
    // send_template cuts the prefix at the first closing bracket.
    const name = (args.name as string).replace(/\[/g, "(").replace(/\]/g, ")");
    const id = await provider.createDraft([], `[TEMPLATE:${name}] ${args.subject}`, args.body as string);
    return { content: [{ type: "text", text: `Template "${name}" saved as draft ${id}.` }] };
  }, "templates"
);

registerTool(
  { name: "list_templates", description: "List saved email templates",
    inputSchema: { type: "object" as const, properties: { account: { type: "string", description: "Account alias" } }, required: ["account"] } },
  async (args, ctx) => {
    const provider = await ctx.getProvider(args.account as string);
    const results = await provider.searchMessages("subject:[TEMPLATE:", 50);
    if (results.length === 0) return { content: [{ type: "text", text: "No templates saved." }] };
    const lines = results.map((m) => `- **${m.id}**: ${ctx.fence.content(m.subject, "subject")}`);
    return { content: [{ type: "text", text: lines.join("\n") }] };
  }, "templates"
);

registerTool(
  { name: "delete_template", description: "Delete a saved template",
    inputSchema: { type: "object" as const, properties: { account: { type: "string", description: "Account alias" }, message_id: { type: "string", description: "Template message ID" } }, required: ["account", "message_id"] } },
  async (args, ctx) => {
    const provider = await ctx.getProvider(args.account as string);
    await provider.trashMessages([args.message_id as string]);
    return { content: [{ type: "text", text: `Template deleted.` }] };
  }, "templates"
);

registerTool(
  { name: "send_template", description: "Send an email using a saved template",
    inputSchema: { type: "object" as const, properties: {
      account: { type: "string", description: "Account alias" }, message_id: { type: "string", description: "Template message ID" },
      to: { type: "array", items: { type: "string" }, description: "Recipients" },
      confirm_new_recipient: { type: "boolean", description: "Required (true) for recipients this account has never sent to or received from. Only set it when the user explicitly asked." },
    }, required: ["account", "message_id", "to"] } },
  async (args, ctx) => {
    const account = args.account as string;
    const to = (args.to as string[]) ?? [];
    const gate = await gateOutgoing(args, ctx, { account, recipients: to });
    if (isRefusal(gate)) return gate;
    const template = await gate.provider.readMessage(args.message_id as string);
    const subject = stripFencing(template.subject).replace(/\[TEMPLATE:[^\]]+\]\s*/, "");
    const body = stripFencing(template.body);
    if (gate.draftsOnly) {
      const id = await gate.provider.createDraft(to, subject, body);
      return { content: [{ type: "text", text: `Account "${account}" is configured draftsOnly, so nothing was sent. Draft created from the template. Draft ID: ${id}` }] };
    }
    if (gate.queueReason) {
      return queueOutgoing(gate, { account, tool: "send_template", action: { kind: "send" }, to, cc: [], bcc: [], subject, body, attachments: [] });
    }
    return deliver(ctx, { account, tool: "send_template", recipients: to, done: "Sent from template" }, () => gate.provider.sendMessage(to, subject, body));
  }, "templates"
);

// --- Signatures ---
registerTool(
  { name: "get_signature", description: "Get the email signature for a Gmail account",
    inputSchema: { type: "object" as const, properties: { account: { type: "string", description: "Account alias" } }, required: ["account"] } },
  async (args, ctx) => {
    const gmail = getGmailApi(await ctx.getProvider(args.account as string));
    const res = await gmail.users.settings.sendAs.list({ userId: "me" });
    const primary = res.data.sendAs?.find((s: any) => s.isPrimary);
    return { content: [{ type: "text", text: primary?.signature ? ctx.fence.body(primary.signature, true) : ctx.fence.content("(no signature set)") }] };
  }, "signatures"
);

registerTool(
  { name: "set_signature", description: "Update the email signature for a Gmail account",
    inputSchema: { type: "object" as const, properties: { account: { type: "string", description: "Account alias" }, signature: { type: "string", description: "HTML signature content" } }, required: ["account", "signature"] } },
  async (args, ctx) => {
    const gmail = getGmailApi(await ctx.getProvider(args.account as string));
    const res = await gmail.users.settings.sendAs.list({ userId: "me" });
    const primary = res.data.sendAs?.find((s: any) => s.isPrimary);
    if (!primary) throw new Error("No primary send-as address found");
    await (gmail.users.settings.sendAs as any).patch({ userId: "me", sendAsEmail: primary.sendAsEmail, requestBody: { signature: args.signature as string } });
    return { content: [{ type: "text", text: "Signature updated." }] };
  }, "signatures"
);

// --- Vacation ---
registerTool(
  { name: "get_vacation", description: "Get vacation auto-reply settings",
    inputSchema: { type: "object" as const, properties: { account: { type: "string", description: "Account alias" } }, required: ["account"] } },
  async (args, ctx) => {
    const gmail = getGmailApi(await ctx.getProvider(args.account as string));
    const res = await gmail.users.settings.getVacation({ userId: "me" });
    const v = res.data;
    const status = v.enableAutoReply ? "enabled" : "disabled";
    const text = [`**Status:** ${status}`, v.responseSubject ? `**Subject:** ${ctx.fence.content(v.responseSubject, "subject")}` : "", v.responseBodyHtml ? `**Body:** ${ctx.fence.body(v.responseBodyHtml, true)}` : ""].filter(Boolean).join("\n");
    return { content: [{ type: "text", text }] };
  }, "vacation"
);

// A date on its own is a whole local day, so as an end it runs to the next midnight.
function vacationTime(value: string, end: boolean): number | null {
  const date = /^(\d{4})-(\d{2})-(\d{2})(?=$|[T ])/.exec(value);
  if (!date) return null;
  const [year, month, day] = date.slice(1).map(Number);
  if (new Date(year, month - 1, day).getMonth() !== month - 1 || day < 1) return null;
  const time = value.length > 10 ? Date.parse(value) : new Date(year, month - 1, end ? day + 1 : day).getTime();
  return Number.isNaN(time) ? null : time;
}

// Gmail sends auto-replies by itself, to whoever writes in, so none of the
// send guards can run on them. Any setting that limits sending rules them out.
function vacationBlock(account: string, config: AccountConfig | undefined): string | null {
  if (config?.draftsOnly) return "is configured draftsOnly, and an auto-reply sends mail that nobody reviews";
  if (config?.approval === "external") return 'is configured approval: "external", and an auto-reply sends mail that nobody reviews';
  if (config?.allowedRecipients?.length) return "has allowedRecipients set, and an auto-reply can go to anyone who writes in";
  if (config?.dailySendLimit !== undefined) return "has dailySendLimit set, and auto-replies are not counted towards it";
  if (config?.untrustedReadLock && isTainted(account)) return "is locked by untrustedReadLock because this session has shown untrusted mail";
  return null;
}

registerTool(
  { name: "set_vacation", description: "Configure vacation auto-reply. Refuses on accounts whose settings limit sending.",
    inputSchema: { type: "object" as const, properties: {
      account: { type: "string", description: "Account alias" }, enabled: { type: "boolean", description: "Enable or disable auto-reply" },
      subject: { type: "string", description: "Auto-reply subject" }, body: { type: "string", description: "Auto-reply body (HTML)" },
      start_time: { type: "string", description: "Start, as an ISO date or timestamp, e.g. '2026-03-10'" },
      end_time: { type: "string", description: "End, as an ISO date or timestamp, e.g. '2026-03-20'. A date on its own includes that whole day" },
      contacts_only: { type: "boolean", description: "Only reply to contacts" },
      domain_only: { type: "boolean", description: "Only reply to same domain" },
    }, required: ["account", "enabled"] } },
  async (args, ctx) => {
    const block = vacationBlock(args.account as string, lookupAccount(ctx, args.account as string));
    if (block) {
      return { content: [{ type: "text", text: `Refused: account "${args.account}" ${block}. Nothing was changed. The user can set it in Gmail, under Settings, Vacation responder.` }], isError: true };
    }
    const gmail = getGmailApi(await ctx.getProvider(args.account as string));
    const settings: Record<string, any> = { enableAutoReply: args.enabled as boolean };
    if (args.subject) settings.responseSubject = args.subject as string;
    if (args.body) settings.responseBodyHtml = args.body as string;
    for (const [arg, key] of [["start_time", "startTime"], ["end_time", "endTime"]]) {
      if (!args[arg]) continue;
      const time = vacationTime(args[arg] as string, arg === "end_time");
      if (time === null) {
        return { content: [{ type: "text", text: `Refused: ${arg} "${args[arg]}" is not a valid date. Use ISO format, e.g. '2026-03-20'. Nothing was changed.` }], isError: true };
      }
      settings[key] = time;
    }
    if (args.contacts_only !== undefined) settings.restrictToContacts = args.contacts_only as boolean;
    if (args.domain_only !== undefined) settings.restrictToDomain = args.domain_only as boolean;
    await gmail.users.settings.updateVacation({ userId: "me", requestBody: settings });
    return { content: [{ type: "text", text: `Vacation auto-reply ${args.enabled ? "enabled" : "disabled"}.` }] };
  }, "vacation"
);

// --- Unsubscribe ---
registerTool(
  { name: "unsubscribe", description: "Unsubscribe from a mailing list by finding the List-Unsubscribe header",
    inputSchema: { type: "object" as const, properties: { account: { type: "string", description: "Account alias" }, message_id: { type: "string", description: "Message ID from the mailing list" } }, required: ["account", "message_id"] } },
  async (args, ctx) => {
    const gmail = getGmailApi(await ctx.getProvider(args.account as string));
    const res = await gmail.users.messages.get({ userId: "me", id: args.message_id as string, format: "metadata", metadataHeaders: ["List-Unsubscribe", "From", "Authentication-Results"] });
    const headers = res.data.payload?.headers ?? [];
    const header = headers.find((h: any) => h.name?.toLowerCase() === "list-unsubscribe");
    if (!header?.value) return { content: [{ type: "text", text: "No List-Unsubscribe header found on this message." }], isError: true };
    return { content: [{ type: "text", text: `Unsubscribe link for ${ctx.fence.sender(senderFromMetadata(res.data))}: ${ctx.fence.content(header.value)}\n\nOpen this URL to unsubscribe.` }] };
  }, "unsubscribe"
);

registerTool(
  { name: "bulk_unsubscribe", description: "Find unsubscribe links for multiple mailing list messages",
    inputSchema: { type: "object" as const, properties: { account: { type: "string", description: "Account alias" }, message_ids: { type: "array", items: { type: "string" }, description: "Message IDs" } }, required: ["account", "message_ids"] } },
  async (args, ctx) => {
    const gmail = getGmailApi(await ctx.getProvider(args.account as string));
    const results: string[] = [];
    const errors: unknown[] = [];
    for (const msgId of args.message_ids as string[]) {
      let res: any;
      try {
        res = await gmail.users.messages.get({ userId: "me", id: msgId, format: "metadata", metadataHeaders: ["List-Unsubscribe", "From", "Authentication-Results"] });
      } catch (err) {
        errors.push(err);
        results.push(`- ${msgId}: could not be read (${sanitizeErrorMessage(err instanceof Error ? err.message : String(err), redactTokens)})`);
        continue;
      }
      const headers = res.data.payload?.headers ?? [];
      const unsub = headers.find((h: any) => h.name?.toLowerCase() === "list-unsubscribe")?.value;
      const sender = ctx.fence.sender(senderFromMetadata(res.data));
      results.push(unsub ? `- ${sender}: ${ctx.fence.content(unsub)}` : `- ${sender}: no unsubscribe link`);
    }
    if (errors.length > 0 && errors.length === results.length) throw errors[0];
    return { content: [{ type: "text", text: results.join("\n") }] };
  }, "unsubscribe"
);

// --- Drafts (update/delete) ---
registerTool(
  {
    name: "update_draft",
    description: "Replace the contents of an existing Gmail draft. The draft's thread association and reply headers are preserved automatically.",
    inputSchema: {
      type: "object" as const,
      properties: {
        account: { type: "string", description: "Account alias" },
        draft_id: { type: "string", description: "Draft ID returned by create_draft" },
        to: { type: "array", items: { type: "string" }, description: "Recipient email addresses" },
        subject: { type: "string", description: "Email subject" },
        body: { type: "string", description: "Email body" },
        from: {
          type: "string",
          description: "Sender address. Must be a verified send-as alias on the account. Defaults to the primary address.",
        },
        cc: { type: "array", items: { type: "string" }, description: "CC recipients" },
        bcc: { type: "array", items: { type: "string" }, description: "BCC recipients" },
        html: { type: "boolean", description: "Send as HTML (default false)" },
        attachments: {
          type: "array", items: { type: "string" },
          description: "Optional list of local file paths to attach. Each must be a regular file under 25 MB.",
        },
      },
      required: ["account", "draft_id", "to", "subject", "body"],
    },
  },
  async (args, ctx) => {
    const to = args.to as string[];
    const cc = args.cc as string[] | undefined;
    const bcc = args.bcc as string[] | undefined;
    const gate = await gateOutgoing(args, ctx, { account: args.account as string, recipients: [...to, ...(cc ?? []), ...(bcc ?? [])], draftOnly: true });
    if (isRefusal(gate)) return gate;
    const provider = gate.provider;
    const gmail = getGmailApi(provider);
    if (args.from) await (provider as GmailProvider).assertCanSendAs(args.from as string);
    const existing = await gmail.users.drafts.get({ userId: "me", id: args.draft_id as string, format: "metadata" });
    const threadId = existing.data.message?.threadId ?? undefined;
    const existingHeader = (name: string): string | undefined =>
      existing.data.message?.payload?.headers?.find((h: any) => h.name?.toLowerCase() === name)?.value ?? undefined;
    const attachments = loadAttachments(args.attachments as string[] | undefined);
    const encodeOpts: GmailEncodeOptions = {
      from: args.from as string | undefined,
      cc,
      bcc,
      html: args.html as boolean | undefined,
      inReplyTo: existingHeader("in-reply-to"),
      references: existingHeader("references"),
      attachments,
    };
    const rawBuffer = buildEmailBuffer(to, stripFencing(args.subject as string), stripFencing(args.body as string), encodeOpts);
    if (shouldUseMediaUpload(rawBuffer, encodeOpts)) {
      await gmail.users.drafts.update({
        userId: "me",
        id: args.draft_id as string,
        requestBody: { message: { threadId } },
        media: { mimeType: "message/rfc822", body: Readable.from(rawBuffer) },
      });
    } else {
      await gmail.users.drafts.update({
        userId: "me",
        id: args.draft_id as string,
        requestBody: { message: { raw: rawBuffer.toString("base64url"), threadId } },
      });
    }
    return { content: [{ type: "text", text: `Draft ${args.draft_id} updated.` }] };
  }
);

registerTool(
  {
    name: "delete_draft",
    description: "Permanently delete a Gmail draft. This cannot be undone.",
    inputSchema: {
      type: "object" as const,
      properties: {
        account: { type: "string", description: "Account alias" },
        draft_id: { type: "string", description: "Draft ID to delete" },
      },
      required: ["account", "draft_id"],
    },
  },
  async (args, ctx) => {
    const gmail = getGmailApi(await ctx.getProvider(args.account as string));
    await gmail.users.drafts.delete({ userId: "me", id: args.draft_id as string });
    return { content: [{ type: "text", text: `Draft ${args.draft_id} deleted.` }] };
  }
);

// --- Send As ---
registerTool(
  { name: "list_send_as", description: "List send-as aliases configured on a Gmail account",
    inputSchema: { type: "object" as const, properties: { account: { type: "string", description: "Account alias" } }, required: ["account"] } },
  async (args, ctx) => {
    const gmail = getGmailApi(await ctx.getProvider(args.account as string));
    const res = await gmail.users.settings.sendAs.list({ userId: "me" });
    const aliases = res.data.sendAs ?? [];
    const lines = aliases.map((a: any) => `- ${a.sendAsEmail}${a.isPrimary ? " (primary)" : ""}`);
    return { content: [{ type: "text", text: lines.join("\n") }] };
  }, "signatures"
);
