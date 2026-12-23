import { registerTool } from "./registry.js";
import { clearSendLimit } from "./write.js";
import { guardNames, hasGuards, type AccountGuards } from "../accounts.js";

// The env credentials go only to the servers the env also names. Without
// that pin a session could pass its own host and have the server send the
// configured password there.
function envCredentials(
  prefix: "IMAP" | "JMAP",
  targets: Array<[envVar: string, value: string | undefined]>
): { username?: string; password?: string; refusal?: string } {
  const username = process.env[`MAILBOX_MCP_${prefix}_USERNAME`];
  const password = process.env[`MAILBOX_MCP_${prefix}_PASSWORD`];
  if (!username && !password) return {};
  const names = [...new Set(targets.map(([v]) => v))];
  for (const [envVar, value] of targets) {
    const pinned = process.env[envVar]?.trim().toLowerCase();
    if (!pinned || !value || value.trim().toLowerCase() !== pinned) {
      return { refusal: `Refused: the ${prefix} credentials in the server environment are only used when ${names.join(" and ")} ${names.length > 1 ? "are set and the account's hosts match them" : "is set and the account's host matches it"}. Pass username and password explicitly for any other server.` };
    }
  }
  return { username, password };
}

registerTool(
  {
    name: "list_accounts",
    description: "List all configured email accounts with their provider type and email address",
    inputSchema: { type: "object" as const, properties: {} },
  },
  async (_args, ctx) => {
    const accounts = ctx.accountManager.listAccounts();
    const entries = Object.entries(accounts);
    if (entries.length === 0) {
      return { content: [{ type: "text", text: "No accounts configured. Use authenticate to add one." }] };
    }
    const lines = entries.map(([alias, config]) => {
      const flags: string[] = [];
      if (config.readOnly) flags.push("read-only");
      if (config.draftsOnly) flags.push("drafts-only");
      if (config.allowedRecipients?.length) flags.push(`allowlist: ${config.allowedRecipients.join(", ")}`);
      if (config.dailySendLimit !== undefined) flags.push(`daily send limit: ${config.dailySendLimit}`);
      if (config.approval) flags.push(`approval: ${config.approval}`);
      if (config.untrustedReadLock) flags.push(`untrusted-read lock: ${config.untrustedReadLock}`);
      if (config.trustedSenders?.length) flags.push(`trusted senders: ${config.trustedSenders.join(", ")}`);
      if (config.authservId) flags.push(`authserv-id: ${config.authservId}`);
      return `- **${alias}** (${config.provider}): ${config.email}${flags.length ? ` [${flags.join("; ")}]` : ""}`;
    });
    return { content: [{ type: "text", text: lines.join("\n") }] };
  }
);

registerTool(
  {
    name: "authenticate",
    description: "Add a new email account. Refuses an alias that already exists (edit accounts.json or use reauth). For Gmail: opens a browser for OAuth. For IMAP/JMAP: stores encrypted credentials. Sensitive fields (username, password) can also come from MAILBOX_MCP_IMAP_USERNAME/PASSWORD or MAILBOX_MCP_JMAP_USERNAME/PASSWORD, which are only used for the hosts pinned in MAILBOX_MCP_IMAP_HOST and MAILBOX_MCP_IMAP_SMTP_HOST, or MAILBOX_MCP_JMAP_HOST.",
    inputSchema: {
      type: "object" as const,
      properties: {
        alias: { type: "string", description: "Short name for this account (e.g. 'personal', 'work')" },
        provider: { type: "string", enum: ["gmail", "imap", "jmap"], description: "Email provider type" },
        email: { type: "string", description: "Email address" },
        host: { type: "string", description: "IMAP server hostname (IMAP only)" },
        port: { type: "number", description: "IMAP server port (IMAP only, default 993)" },
        smtpHost: { type: "string", description: "SMTP server hostname (IMAP only)" },
        smtpPort: { type: "number", description: "SMTP server port (IMAP only, default 587)" },
        username: { type: "string", description: "IMAP/SMTP username (IMAP only)" },
        password: { type: "string", description: "IMAP/SMTP password or app password (IMAP only)" },
        sessionUrl: { type: "string", description: "JMAP session URL override (JMAP only, auto-discovered from host by default)" },
        read_only: { type: "boolean", description: "Refuse every write tool on this account (search and read still work). Can only be turned off by editing accounts.json." },
        drafts_only: { type: "boolean", description: "Send tools create drafts instead of sending. Can only be turned off by editing accounts.json." },
        allowed_recipients: { type: "array", items: { type: "string" }, description: "Recipient allowlist: exact addresses and/or @domain patterns. Sends to anyone else are refused. Can only be changed by editing accounts.json." },
        daily_send_limit: { type: "number", description: "Maximum messages this account may send per rolling 24 hours (default 100)." },
        approval: { type: "string", enum: ["external"], description: "Hold every send in a queue on disk; nothing leaves until the user runs `mailbox-mcp approve <id>` in a terminal. Can only be turned off by editing accounts.json." },
        untrusted_read_lock: { type: "string", enum: ["approval", "refuse"], description: "Once this session has shown mail from an address the account never wrote to, route sends through the approval queue or refuse them until the server restarts. Can only be turned off by editing accounts.json." },
      },
      required: ["alias", "provider", "email"],
    },
  },
  async (args, ctx) => {
    const alias = args.alias as string;
    const provider = args.provider as string;
    const email = args.email as string;
    const guards: AccountGuards = {};
    if (args.read_only === true) guards.readOnly = true;
    if (args.drafts_only === true) guards.draftsOnly = true;
    if (Array.isArray(args.allowed_recipients)) guards.allowedRecipients = args.allowed_recipients as string[];
    if (typeof args.daily_send_limit === "number") guards.dailySendLimit = args.daily_send_limit;
    if (args.approval === "external") guards.approval = "external";
    if (args.untrusted_read_lock === "approval" || args.untrusted_read_lock === "refuse") guards.untrustedReadLock = args.untrusted_read_lock;

    // An existing alias is never touched from here: that would let a session
    // swap the address, provider or host under its safety settings.
    const existing = ctx.accountManager.listAccounts()[alias];
    if (existing) {
      return {
        content: [{ type: "text", text: `Refused: account "${alias}" already exists${hasGuards(existing) ? ` and has safety settings (${guardNames(existing)})` : ""}. Nothing about it can be changed from here. Use reauth to refresh a Gmail token, or edit accounts.json.` }],
        isError: true,
      };
    }

    if (provider === "gmail") {
      const config = { provider: "gmail" as const, email, ...guards };
      ctx.accountManager.assertCanAdd(alias, config);
      const { authenticateGmail } = await import("../auth/gmail-oauth.js");
      await authenticateGmail(ctx.accountManager.getConfigDir(), alias);
      ctx.accountManager.addAccount(alias, config);
      ctx.clearProviderCache?.(alias);
      return { content: [{ type: "text", text: `Gmail account "${alias}" (${email}) authenticated successfully.` }] };
    }

    if (provider === "imap") {
      const host = args.host as string;
      const port = (args.port as number) ?? 993;
      const smtpHost = args.smtpHost as string;
      const smtpPort = (args.smtpPort as number) ?? 587;
      let username = args.username as string;
      let password = args.password as string;
      if (!username || !password) {
        const env = envCredentials("IMAP", [["MAILBOX_MCP_IMAP_HOST", host], ["MAILBOX_MCP_IMAP_SMTP_HOST", smtpHost]]);
        if (env.refusal) return { content: [{ type: "text", text: env.refusal }], isError: true };
        username ||= env.username as string;
        password ||= env.password as string;
      }
      const passphrase = process.env.MAILBOX_MCP_PASSPHRASE ?? "";

      if (!host || !smtpHost || !username || !password) {
        return { content: [{ type: "text", text: "IMAP accounts require: host, smtpHost, username, and password" }], isError: true };
      }

      if (!passphrase) {
        return { content: [{ type: "text", text: "IMAP accounts require a passphrase for credential encryption. Set MAILBOX_MCP_PASSPHRASE in the server environment." }], isError: true };
      }

      ctx.accountManager.addAccount(alias, { provider: "imap", email, host, port, smtpHost, smtpPort, ...guards });
      const { encryptCredentials } = await import("../auth/imap-auth.js");
      encryptCredentials(ctx.accountManager.getConfigDir(), alias, { username, password }, passphrase);
      ctx.clearProviderCache?.(alias);
      return { content: [{ type: "text", text: `IMAP account "${alias}" (${email}) configured. Credentials encrypted.` }] };
    }

    if (provider === "jmap") {
      const host = args.host as string;
      const sessionUrl = args.sessionUrl as string | undefined;
      let username = args.username as string;
      let password = args.password as string;
      if (!username || !password) {
        let sessionHost: string | undefined = host;
        if (sessionUrl) {
          try { sessionHost = new URL(sessionUrl).hostname; } catch { sessionHost = undefined; }
        }
        const env = envCredentials("JMAP", [["MAILBOX_MCP_JMAP_HOST", host], ["MAILBOX_MCP_JMAP_HOST", sessionHost]]);
        if (env.refusal) return { content: [{ type: "text", text: env.refusal }], isError: true };
        username ||= env.username as string;
        password ||= env.password as string;
      }
      const passphrase = process.env.MAILBOX_MCP_PASSPHRASE ?? "";

      if (!host || !username || !password) {
        return { content: [{ type: "text", text: "JMAP accounts require: host, username, and password" }], isError: true };
      }

      if (!passphrase) {
        return { content: [{ type: "text", text: "JMAP accounts require a passphrase for credential encryption. Set MAILBOX_MCP_PASSPHRASE in the server environment." }], isError: true };
      }

      // Validate sessionUrl early: must be HTTPS and not target private networks
      if (sessionUrl) {
        const { validateNoSSRF } = await import("../security/validation.js");
        try {
          const parsed = new URL(sessionUrl);
          if (parsed.protocol !== "https:") {
            return { content: [{ type: "text", text: "JMAP sessionUrl must use HTTPS." }], isError: true };
          }
          validateNoSSRF(sessionUrl);
        } catch (e: any) {
          return { content: [{ type: "text", text: `Invalid JMAP sessionUrl: ${e.message}` }], isError: true };
        }
      }

      const config: any = { provider: "jmap" as const, email, host, ...guards };
      if (sessionUrl) config.sessionUrl = sessionUrl;
      ctx.accountManager.addAccount(alias, config);
      const { encryptJmapCredentials } = await import("../auth/jmap-auth.js");
      encryptJmapCredentials(ctx.accountManager.getConfigDir(), alias, { username, password }, passphrase);
      ctx.clearProviderCache?.(alias);
      return { content: [{ type: "text", text: `JMAP account "${alias}" (${email}) configured. Credentials encrypted.` }] };
    }

    return { content: [{ type: "text", text: `Unknown provider: ${provider}` }], isError: true };
  }
);

registerTool(
  {
    name: "reauth",
    description: "Re-run OAuth for an existing Gmail account without removing it. Opens a browser for Google sign-in. Use when the refresh token expires (invalid_grant) or scopes change.",
    inputSchema: {
      type: "object" as const,
      properties: { alias: { type: "string", description: "Account alias to re-authenticate" } },
      required: ["alias"],
    },
  },
  async (args, ctx) => {
    const alias = args.alias as string;
    const account = ctx.accountManager.getAccount(alias);
    if (account.provider !== "gmail") {
      return {
        content: [{ type: "text", text: `reauth is Gmail-only. Account "${alias}" is ${account.provider}; to rotate its credentials, remove it with remove_account and add it again with authenticate.${hasGuards(account) ? " It has safety settings, so remove it by editing accounts.json and restart the server first." : ""}` }],
        isError: true,
      };
    }
    const { authenticateGmail } = await import("../auth/gmail-oauth.js");
    await authenticateGmail(ctx.accountManager.getConfigDir(), alias);
    ctx.clearProviderCache?.(alias);
    return { content: [{ type: "text", text: `Gmail account "${alias}" (${account.email}) re-authenticated successfully.` }] };
  }
);

registerTool(
  {
    name: "remove_account",
    description: "Remove a configured email account and its stored credentials. Refuses for an account with any safety setting; those are removed by editing accounts.json.",
    inputSchema: {
      type: "object" as const,
      properties: { alias: { type: "string", description: "Account alias to remove" } },
      required: ["alias"],
    },
  },
  async (args, ctx) => {
    const alias = args.alias as string;
    ctx.accountManager.removeAccount(alias);
    ctx.clearProviderCache?.(alias);
    clearSendLimit(alias);
    return { content: [{ type: "text", text: `Account "${alias}" removed.` }] };
  }
);
