import { registerTool, lookupAccount } from "./registry.js";
import { AttachmentNotFoundError } from "../providers/partial.js";
import { markTainted } from "../security/taint.js";
import { validateAttachmentPath } from "../security/validation.js";
import { DEFAULT_DOWNLOAD_DIR, saveFile } from "../security/save-path.js";

registerTool(
  {
    name: "download_attachment",
    description: "Download an email attachment to a safe directory",
    inputSchema: {
      type: "object" as const,
      properties: {
        account: { type: "string", description: "Account alias" },
        message_id: { type: "string", description: "Message ID" },
        attachment_id: { type: "string", description: "Attachment filename (recommended — stable) or ID from read_email (Gmail IDs are ephemeral)" },
        save_to: { type: "string", description: `Directory to save to (default ~/Downloads/mailbox-mcp). Allowed: ~/Downloads/mailbox-mcp or /tmp.` },
      },
      required: ["account", "message_id", "attachment_id"],
    },
  },
  async (args, ctx) => {
    const provider = await ctx.getProvider(args.account as string);
    const taint = () => markTainted(args.account as string, lookupAccount(ctx, args.account as string), "download_attachment", `attachment from message ${args.message_id}`);
    let result: Awaited<ReturnType<typeof provider.downloadAttachment>>;
    try {
      result = await provider.downloadAttachment(args.message_id as string, args.attachment_id as string);
    } catch (err) {
      if (!(err instanceof AttachmentNotFoundError)) throw err;
      let text = `${err.message} The message has no attachments.`;
      if (err.available.length) {
        taint();
        text = `${err.message} Available: ${ctx.fence.header(err.available.join("\n"), "filename")}`;
      }
      return { content: [{ type: "text", text }], isError: true };
    }
    // Attachment content lands on disk outside the fence, so the lock treats it as untrusted content.
    taint();

    validateAttachmentPath(result.filename);
    const filePath = saveFile((args.save_to as string) ?? DEFAULT_DOWNLOAD_DIR, result.filename, result.data);

    return { content: [{ type: "text", text: `Downloaded ${ctx.fence.header(result.filename, "filename")} (${ctx.fence.header(result.mimeType, "mime_type")}, ${result.data.length} bytes) to ${ctx.fence.header(filePath, "path")}` }] };
  }
);
