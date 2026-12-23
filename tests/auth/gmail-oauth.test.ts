import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserCommand, getGmailClient } from "../../src/auth/gmail-oauth.js";

const url = "https://accounts.google.com/o/oauth2/v2/auth?access_type=offline&scope=a%20b&prompt=consent&state=abc&response_type=code&client_id=id&redirect_uri=http%3A%2F%2Flocalhost%3A4895%2Foauth2callback";

describe("browserCommand", () => {
  it.each(["darwin", "win32", "linux"] as const)("hands the whole sign-in URL to the opener as its last argument on %s", (os) => {
    const { args } = browserCommand(url, os);
    expect(args[args.length - 1]).toBe(url);
  });

  // cmd.exe treats each & as a command separator, so `start` only ever saw the
  // URL up to access_type and Google answered "response_type missing".
  it("opens the URL on Windows without a shell", () => {
    const { cmd, args } = browserCommand(url, "win32");
    expect(cmd.toLowerCase()).not.toMatch(/^(cmd|powershell|pwsh)(\.exe)?$/);
    expect(args).toEqual(["url.dll,FileProtocolHandler", url]);
  });
});

describe("token refresh", () => {
  let dir: string;
  let tokenPath: string;
  const save = (token: object) => writeFileSync(tokenPath, JSON.stringify(token));
  const saved = () => JSON.parse(readFileSync(tokenPath, "utf-8"));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mbx-tok-"));
    tokenPath = join(dir, "accounts", "work", "token.json");
    mkdirSync(join(dir, "accounts", "work"), { recursive: true });
    writeFileSync(join(dir, "oauth-keys.json"), JSON.stringify({ installed: { client_id: "fake", client_secret: "fake" } }));
    save({ refresh_token: "fake-old", access_token: "a1" });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // What the auth library emits after refreshing an access token.
  const client = async () => {
    const auth = ((await getGmailClient(dir, "work")) as any).context._options.auth;
    return (tokens: object) => auth.emit("tokens", tokens);
  };

  it("saves refreshed tokens, including after the refresh token rotates", async () => {
    const refresh = await client();
    refresh({ access_token: "a2", refresh_token: "fake-rotated" });
    refresh({ access_token: "a3" });
    expect(saved()).toEqual({ refresh_token: "fake-rotated", access_token: "a3" });
  });

  it("does not undo a reauth made while the client was running", async () => {
    const refresh = await client();
    save({ refresh_token: "fake-new", access_token: "b1" });
    refresh({ access_token: "a2" });
    expect(saved()).toEqual({ refresh_token: "fake-new", access_token: "b1" });
  });
});
