import { closeSync, openSync, readFileSync, readSync, writeSync } from "node:fs";
import { AccountManager, type AccountConfig } from "./accounts.js";
import { createProvider } from "./provider-factory.js";
import { loadAttachments } from "./security/attachment-loader.js";
import { checkOutgoing, replyRecipients, reserveDailySlot } from "./security/send-guard.js";
import { redactTokens, ResponseFence, stripInvisibleChars } from "./security/sanitize.js";
import { recordSend } from "./sendlog.js";
import { applyLabelChange, UNLOGGED } from "./label-ops.js";
import { extractAddress } from "./providers/headers.js";
import { PartialSendError } from "./providers/partial.js";
import { allRecipients, claimPending, isExpired, listInterrupted, listPending, readInterrupted, readPendingWithDigest, removeInterrupted, removePending, restorePending, type PendingSend } from "./pending.js";
import type { Attachment, MailProvider } from "./providers/interface.js";

// The approve CLI is the other half of approval: "external". It is the only
// thing that can turn a pending file into a sent message, and it insists on a
// human at a terminal: the confirmation is read from /dev/tty (the console on
// Windows), never stdin.

export interface Terminal {
  write(text: string): void;
  readLine(): string;
  close(): void;
}

export interface CliDeps {
  openTerminal?: () => Terminal;
  getProvider?: (alias: string, config: AccountConfig, configDir: string) => Promise<MailProvider>;
  print?: (line: string) => void;
  printErr?: (line: string) => void;
  now?: () => number;
  readStdin?: () => string;
}

const USAGE = [
  "Usage:",
  "  mailbox-mcp                 start the MCP server on stdio",
  "  mailbox-mcp pending         list sends waiting for approval",
  "  mailbox-mcp show <id>       print one pending send in full",
  "  mailbox-mcp approve <id>    send it, after you confirm at the terminal",
  "  mailbox-mcp reject <id>     drop it without sending",
  "  mailbox-mcp search <account> <query> [--max N] [--ids-only]",
  "                              print matching messages as a JSON array (exit 3 when N is reached);",
  "                              --ids-only prints just id and threadId, without fetching each message",
  "  mailbox-mcp modify <account> [--add L1,L2] [--remove L3,L4]",
  "                              change labels on the message ids read from stdin, one per line",
].join("\n");

const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

// A process with no controlling terminal, which is what an agent's shell is,
// cannot open /dev/tty. Piping "yes" into stdin does nothing here. Windows has
// no /dev/tty: the console's input and output buffers are separate devices,
// and a process without a console cannot open them either.
export function openTty(os: NodeJS.Platform = process.platform): Terminal {
  const windows = os === "win32";
  let input: number | undefined;
  let output: number;
  try {
    input = openSync(windows ? "\\\\.\\CONIN$" : "/dev/tty", "r+");
    output = windows ? openSync("\\\\.\\CONOUT$", "r+") : input;
  } catch (err) {
    if (input !== undefined) closeSync(input);
    const code = (err as NodeJS.ErrnoException).code ?? "error";
    throw new Error(`approve needs an interactive terminal and ${windows ? "the console" : "/dev/tty"} could not be opened (${code}). Run it yourself in a terminal; it is deliberately impossible from a non-interactive shell.`);
  }
  const fdIn = input;
  return {
    write: (text) => { writeSync(output, text); },
    readLine: () => {
      const bytes: number[] = [];
      const byte = Buffer.alloc(1);
      while (readSync(fdIn, byte, 0, 1, null) === 1) {
        if (byte[0] === 0x0a) break;
        bytes.push(byte[0]);
      }
      return Buffer.from(bytes).toString("utf-8").replace(/\r$/, "");
    },
    close: () => {
      closeSync(fdIn);
      if (output !== fdIn) closeSync(output);
    },
  };
}

// Terminal escapes, bidi overrides and zero-width characters can make the
// screen show something other than what will be sent. Such a message is never
// approved from here: the count is reported and the user rejects it. A line
// break belongs only in the body, where a CRLF counts as one but a lone \r does
// not; anywhere else it could draw a line that looks like another field.
export function hiddenCharacterCount(spec: PendingSend): number {
  const target = spec.action.kind === "send" ? "" : spec.action.kind === "sendDraft" ? spec.action.draftId : spec.action.messageId;
  const oneLine = [spec.account, spec.from ?? "", ...spec.to, ...spec.cc, ...spec.bcc, spec.subject, target, ...spec.attachments.flatMap((a) => [a.name, a.path])];
  const count = (f: string) => stripInvisibleChars(f).removed + (f.match(CONTROL_CHARS)?.length ?? 0);
  return oneLine.reduce((n, f) => n + count(f) + (f.match(/\n/g)?.length ?? 0), count(lineBreaks(spec.body)));
}

const lineBreaks = (text: string): string => text.replace(/\r\n/g, "\n");

function display(text: string): string {
  return stripInvisibleChars(text).text.replace(CONTROL_CHARS, "?");
}

const displayLine = (text: string): string => display(text).replace(/\n/g, "?").replace(/\t/g, " ");

function describeAction(spec: PendingSend): string | null {
  switch (spec.action.kind) {
    case "reply":
      return `Reply to message ${displayLine(spec.action.messageId)}${spec.action.replyAll ? " (reply all)" : ""}.`;
    case "forward":
      return `Forward of message ${displayLine(spec.action.messageId)}; the provider appends the original below the note.`;
    case "sendDraft":
      return `Sends draft ${displayLine(spec.action.draftId)} exactly as it was when queued; approve refuses if the draft changed since. Open the draft in your mail client to review its body.`;
    default:
      return null;
  }
}

const INTERRUPTED = "interrupted, may already have been sent";

export function formatPending(spec: PendingSend, now: number = Date.now(), full = true, interrupted = false): string {
  const status = interrupted ? `  ${INTERRUPTED}` : isExpired(spec, now) ? "  EXPIRED" : "";
  const lines = [
    `${spec.id}  ${displayLine(spec.account)}  ${displayLine(spec.tool)}  queued ${displayLine(spec.createdAt)}${status}`,
    `  reason:      ${spec.reason === "untrusted-read" ? `untrusted-read lock (${displayLine(spec.taintedBy ?? "")})` : "approval: external"}`,
    `  from:        ${spec.from ? displayLine(spec.from) : "(account default)"}`,
    `  to:          ${displayLine(spec.to.join(", "))}`,
  ];
  if (spec.cc.length) lines.push(`  cc:          ${displayLine(spec.cc.join(", "))}`);
  if (spec.bcc.length) lines.push(`  bcc:         ${displayLine(spec.bcc.join(", "))}`);
  lines.push(`  subject:     ${spec.subject ? displayLine(spec.subject) : "(draft subject)"}`);
  if (spec.attachments.length) {
    lines.push(`  attachments: ${spec.attachments.map((a) => `${displayLine(a.name)} (${a.size} bytes)`).join(", ")}`);
  }
  const note = describeAction(spec);
  if (note) lines.push(`  note:        ${note}`);
  const omitted = spec.action.kind === "forward" ? spec.action.omitted ?? [] : [];
  if (omitted.length) {
    lines.push(
      `  not included: ${omitted.length} attachment(s) of the original message:`,
      ...new ResponseFence().header(omitted.map(displayLine).join("\n"), "filename").split("\n").map((l) => `    ${l}`),
      "    To include them, reject this and ask for them to be saved with download_attachment and passed in attachments.",
    );
  }
  if (full) {
    if (spec.attachments.length) {
      for (const a of spec.attachments) lines.push(`  attachment path: ${displayLine(a.path)}`);
    }
    if (spec.html) lines.push("  body is HTML");
    lines.push("  body:", "  ----", ...(spec.body ? display(lineBreaks(spec.body)).split("\n").map((l) => `  ${l}`) : ["  (see note)"]), "  ----");
  }
  return lines.join("\n");
}

export async function runCli(argv: string[], deps: CliDeps = {}): Promise<number> {
  const print = deps.print ?? ((line: string) => { process.stdout.write(line + "\n"); });
  const printErr = deps.printErr ?? ((line: string) => { process.stderr.write(line + "\n"); });
  const now = deps.now?.() ?? Date.now();
  const [command, id] = argv;

  if (command === "pending") {
    const interrupted = listInterrupted();
    const queue = listPending();
    if (queue.length + interrupted.length === 0) {
      print("No sends waiting for approval.");
      return 0;
    }
    print([...interrupted.map((spec) => formatPending(spec, now, false, true)), ...queue.map((spec) => formatPending(spec, now, false))].join("\n\n"));
    return 0;
  }

  if (command === "show" || command === "approve" || command === "reject") {
    if (!id) {
      print(`${command} needs a pending id.\n${USAGE}`);
      return 2;
    }
    let found: { spec: PendingSend; digest: string } | undefined;
    let interrupted: PendingSend | undefined;
    try {
      if (command === "reject") return reject(id, print);
      found = readPendingWithDigest(id);
      if (!found) interrupted = readInterrupted(id);
    } catch (err) {
      print((err as Error).message);
      return 1;
    }
    if (interrupted) {
      print(formatPending(interrupted, now, true, true));
      if (command === "show") return 0;
      print(`Not sent: an earlier approval of ${id} was ${INTERRUPTED}. Check the Sent folder, then run \`mailbox-mcp reject ${id}\` to clear it.`);
      return 1;
    }
    if (!found) {
      print(notFound(id));
      return 1;
    }
    if (command === "show") {
      print(formatPending(found.spec, now));
      return 0;
    }
    try {
      return await approve(id, found.spec, found.digest, deps, print, now);
    } catch (err) {
      print(`Not sent: ${failure(err)}`);
      return 1;
    }
  }

  if (command === "search" || command === "modify") {
    try {
      return await (command === "search" ? searchCommand : modifyCommand)(argv.slice(1), deps, print, printErr);
    } catch (err) {
      printErr(`${command} failed: ${failure(err)}`);
      return 1;
    }
  }

  if (command === "help" || command === "--help" || command === "-h") {
    print(USAGE);
    return 0;
  }
  print(`Unknown command "${command}".\n${USAGE}`);
  return 2;
}

function failure(err: unknown): string {
  return redactTokens(display(((err as Error).message ?? String(err)).split("\n")[0]));
}

const notFound = (id: string): string => `No pending send with id ${id}. Run \`mailbox-mcp pending\` to list the queue.`;

// Works by id alone, so an entry too damaged to parse can still be cleared.
function reject(id: string, print: (line: string) => void): number {
  if (removePending(id)) print(`Rejected ${id}. Nothing was sent.`);
  else if (removeInterrupted(id)) print(`Removed ${id}. It was ${INTERRUPTED}; check the Sent folder.`);
  else {
    print(notFound(id));
    return 1;
  }
  return 0;
}

async function approve(id: string, spec: PendingSend, digest: string, deps: CliDeps, print: (line: string) => void, now: number): Promise<number> {
  print(formatPending(spec, now));
  if (isExpired(spec, now)) {
    print(`Not sent: ${spec.id} was queued more than 7 days ago and has expired. Run \`mailbox-mcp reject ${spec.id}\` to remove it, or ask for the message again.`);
    return 1;
  }
  const hidden = hiddenCharacterCount(spec);
  if (hidden > 0) {
    print(`Not sent: the message contains ${hidden} control, bidirectional or zero-width characters, which can make the terminal show something other than what would be sent. Run \`mailbox-mcp reject ${spec.id}\` and ask for it again without them.`);
    return 1;
  }

  let tty: Terminal;
  try {
    tty = (deps.openTerminal ?? openTty)();
  } catch (err) {
    print(`Not sent: ${(err as Error).message}`);
    return 1;
  }

  try {
    const manager = new AccountManager();
    let config: AccountConfig;
    try {
      config = manager.getAccount(spec.account);
    } catch (err) {
      print(`Not sent: ${(err as Error).message}`);
      return 1;
    }
    if (config.readOnly) {
      print(`Not sent: account "${spec.account}" is configured read-only.`);
      return 1;
    }
    if (config.draftsOnly) {
      print(`Not sent: account "${spec.account}" is configured draftsOnly.`);
      return 1;
    }

    const provider = await (deps.getProvider ?? createProvider)(spec.account, config, manager.getConfigDir());
    let recipients = allRecipients(spec);
    if (spec.action.kind === "sendDraft") {
      const unchanged = await draftUnchanged(spec, provider);
      if (unchanged !== null) {
        print(`Not sent: ${unchanged}`);
        return 1;
      }
      recipients = await provider.getDraftRecipients!(spec.action.draftId);
    }
    if (spec.action.kind === "reply") {
      const original = await provider.readMessage(spec.action.messageId);
      const derived = await replyRecipients(provider, config, original, !!spec.action.replyAll, spec.from);
      const cc = [...derived.cc, ...(spec.action.extraCc ?? [])];
      if (addressSet(derived.to) !== addressSet(spec.to) || addressSet(cc) !== addressSet(spec.cc)) {
        print("Not sent: the reply would now go to different recipients than the ones shown. Reject this entry and queue the reply again.");
        return 1;
      }
    }
    // The user is approving in person, so the two confirmations are given;
    // the allowlist and the daily cap are re-checked against today's state.
    const error = await checkOutgoing({
      account: spec.account, config, provider, recipients,
      confirmNewRecipient: true, isForward: spec.action.kind === "forward", confirmExternalForward: true,
    });
    if (error) {
      print(`Not sent: ${error}`);
      return 1;
    }

    let attachments: Attachment[] | undefined;
    try {
      attachments = loadAttachments(spec.attachments.map((a) => a.path));
      spec.attachments.forEach((a, i) => {
        const size = attachments![i].data.length;
        if (size !== a.size) throw new Error(`Attachment ${a.path} changed since it was queued (${a.size} bytes then, ${size} now).`);
      });
    } catch (err) {
      print(`Not sent: ${(err as Error).message}`);
      return 1;
    }

    tty.write(`Send this message from account "${spec.account}"? Type yes to send: `);
    const answer = tty.readLine().trim();
    if (answer !== "yes") {
      print("Not sent. The message stays in the queue.");
      return 1;
    }

    const slot = reserveDailySlot(spec.account, config);
    if (typeof slot === "string") {
      print(`Not sent: ${slot}`);
      return 1;
    }
    try {
      // What was displayed came from memory; the claim makes sure the file on
      // disk is still that same message and that nobody else is sending it.
      if (!claimPending(id, digest)) {
        print(`Not sent: the pending file for ${id} changed or disappeared while you were approving. Run \`mailbox-mcp show ${id}\` and start again.`);
        return 1;
      }
      let messageId: string;
      let refused = "";
      try {
        messageId = await dispatch(spec, provider, attachments).catch((err) => {
          if (!(err instanceof PartialSendError)) throw err;
          refused = err.message;
          return err.messageId;
        });
      } catch (err) {
        if (outcomeUnknown(err)) {
          print(`Send interrupted: ${failure(err)}. The connection dropped, so the message may already have been sent. Check the Sent folder, then run \`mailbox-mcp reject ${id}\` to clear the entry.`);
          return 1;
        }
        restorePending(id);
        print(`Send failed: ${failure(err)}. The message stays in the queue.`);
        return 1;
      }
      print(`Sent. Message ID: ${messageId}`);
      if (refused) print(display(refused));
      if (!recordSend(spec.account, spec.tool, recipients)) {
        print("The message went out, but it could not be written to the send log, so it does not count towards the daily limit.");
      }
      try {
        removeInterrupted(id);
      } catch {
        print(`The message went out, but its queue entry could not be removed. Run \`mailbox-mcp reject ${id}\` to clear it.`);
      }
      return 0;
    } finally {
      slot();
    }
  } finally {
    try {
      tty.close();
    } catch {
      // The outcome is already printed.
    }
  }
}

// A connection lost mid-send says nothing about whether the server took the
// message, unlike a refusal from the server or a failure to connect.
function outcomeUnknown(err: unknown): boolean {
  const { code, cause, message } = err as { code?: unknown; cause?: { code?: unknown }; message?: string };
  return /^(ETIMEDOUT|ECONNRESET|ECONNABORTED|EPIPE|ESOCKET|UND_ERR_SOCKET|UND_ERR_(HEADERS|BODY)_TIMEOUT)$/.test(String(cause?.code ?? code))
    || /socket hang up|timed? ?out/i.test(message ?? "");
}

const addressSet = (list: string[]): string => list.map(extractAddress).sort().join(",");

// A queued send_draft is bound to the draft as it was at queue time: same
// provider fingerprint and the same recipient set, or it is refused.
async function draftUnchanged(spec: PendingSend, provider: MailProvider): Promise<string | null> {
  if (spec.action.kind !== "sendDraft") return null;
  if (!provider.draftFingerprint || !provider.getDraftRecipients) {
    return "this provider cannot verify that the draft is unchanged since it was queued.";
  }
  const current = await provider.draftFingerprint(spec.action.draftId);
  if (current !== spec.action.fingerprint) {
    return `draft ${spec.action.draftId} changed since it was queued. Reject this entry and queue the send again after reviewing the draft.`;
  }
  if (addressSet(await provider.getDraftRecipients(spec.action.draftId)) !== addressSet(allRecipients(spec))) {
    return `draft ${spec.action.draftId} now has different recipients than when it was queued. Reject this entry and queue the send again.`;
  }
  return null;
}

function dispatch(spec: PendingSend, provider: MailProvider, attachments: Attachment[] | undefined): Promise<string> {
  const cc = spec.cc.length ? spec.cc : undefined;
  const bcc = spec.bcc.length ? spec.bcc : undefined;
  switch (spec.action.kind) {
    case "send":
      return provider.sendMessage(spec.to, spec.subject, spec.body, { from: spec.from, cc, bcc, html: spec.html, attachments });
    case "reply":
      return provider.replyToMessage(spec.action.messageId, spec.body, { from: spec.from, replyAll: spec.action.replyAll, cc: spec.action.extraCc?.length ? spec.action.extraCc : undefined, bcc, html: spec.html, attachments });
    case "forward":
      return provider.forwardMessage(spec.action.messageId, spec.to, { from: spec.from, message: spec.body || undefined, html: spec.html, attachments });
    case "sendDraft":
      return provider.sendDraft(spec.action.draftId);
  }
}

const MAX_MODIFY_IDS = 1000;

function parseFlags(args: string[], allowed: string[], maxPositional: number, booleanFlags: string[] = []): { positional: string[]; flags: Map<string, string> } | string {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      if (booleanFlags.includes(args[i])) {
        flags.set(args[i], "true");
        continue;
      }
      if (!allowed.includes(args[i])) return `unknown option ${args[i]}`;
      const value = args[++i];
      if (value === undefined || value.startsWith("--")) return `${args[i - 1]} needs a value`;
      flags.set(args[i - 1], value);
    } else positional.push(args[i]);
  }
  if (positional.length > maxPositional) return `unexpected argument ${positional[maxPositional]}`;
  return { positional, flags };
}

const splitLabels = (value: string | undefined): string[] => (value ?? "").split(",").map((l) => l.trim()).filter(Boolean);

async function searchCommand(args: string[], deps: CliDeps, print: (line: string) => void, printErr: (line: string) => void): Promise<number> {
  const parsed = parseFlags(args, ["--max"], 2, ["--ids-only"]);
  if (typeof parsed === "string") {
    printErr(`${parsed}\n${USAGE}`);
    return 2;
  }
  const { positional: [alias, query], flags } = parsed;
  if (!alias || query === undefined) {
    printErr(`search needs an account and a query.\n${USAGE}`);
    return 2;
  }
  const max = flags.has("--max") ? Number(flags.get("--max")) : 500;
  if (!Number.isInteger(max) || max < 1) {
    printErr("--max must be a positive integer.");
    return 2;
  }
  const manager = new AccountManager();
  let config: AccountConfig;
  try {
    config = manager.getAccount(alias);
  } catch (err) {
    printErr((err as Error).message);
    return 1;
  }
  const provider = await (deps.getProvider ?? createProvider)(alias, config, manager.getConfigDir());
  if (flags.has("--ids-only")) {
    const refs = provider.findMessageRefs
      ? await provider.findMessageRefs(query, undefined, max)
      : (await provider.searchMessages(query, max)).map((m) => ({ id: m.id, threadId: m.threadId }));
    print(JSON.stringify(refs.map((m) => ({ id: m.id, threadId: m.threadId }))));
    return refs.length >= max ? 3 : 0;
  }
  const found = await provider.searchMessages(query, max);
  print(JSON.stringify(found.map((m) => ({ id: m.id, threadId: m.threadId, date: m.date, from: display(m.from), subject: display(m.subject), snippet: display(m.snippet), labels: m.labels }))));
  return found.length >= max ? 3 : 0;
}

async function modifyCommand(args: string[], deps: CliDeps, print: (line: string) => void, printErr: (line: string) => void): Promise<number> {
  const parsed = parseFlags(args, ["--add", "--remove"], 1);
  if (typeof parsed === "string") {
    printErr(`${parsed}\n${USAGE}`);
    return 2;
  }
  const { positional: [alias], flags } = parsed;
  if (!alias) {
    printErr(`modify needs an account.\n${USAGE}`);
    return 2;
  }
  const add = splitLabels(flags.get("--add"));
  const remove = splitLabels(flags.get("--remove"));
  if (add.length === 0 && remove.length === 0) {
    printErr("Refused: give --add and/or --remove.");
    return 1;
  }
  const ids = (deps.readStdin ?? (() => readFileSync(0, "utf-8")))().split("\n").map((l) => l.trim()).filter(Boolean);
  if (ids.length === 0) {
    printErr("Refused: no message ids on stdin.");
    return 1;
  }
  if (ids.length > MAX_MODIFY_IDS) {
    printErr(`Refused: ${ids.length} ids is more than the ${MAX_MODIFY_IDS} limit.`);
    return 1;
  }
  const manager = new AccountManager();
  let config: AccountConfig;
  try {
    config = manager.getAccount(alias);
  } catch (err) {
    printErr((err as Error).message);
    return 1;
  }
  if (config.readOnly) {
    printErr(`Refused: account "${alias}" is configured read-only.`);
    return 1;
  }
  if (config.draftsOnly) {
    printErr(`Refused: account "${alias}" is configured draftsOnly.`);
    return 1;
  }
  const provider = await (deps.getProvider ?? createProvider)(alias, config, manager.getConfigDir());
  if (add.length > 0) {
    const known = new Set((await provider.listLabels()).flatMap((l) => [l.id.toLowerCase(), l.name.toLowerCase()]));
    for (const name of add) {
      // Outside Gmail these are message flags, not folders to create.
      const isFlag = provider.type !== "gmail" && /^(starred|unread|\\.+)$/i.test(name);
      if (!isFlag && !known.has(name.toLowerCase())) {
        await provider.createLabel(name);
        known.add(name.toLowerCase());
      }
    }
  }
  const tx = await applyLabelChange(provider, alias, ids, add, remove, "cli_modify");
  if (!tx.id) printErr(UNLOGGED);
  print(JSON.stringify({ tx: tx.id, count: ids.length }));
  return 0;
}
