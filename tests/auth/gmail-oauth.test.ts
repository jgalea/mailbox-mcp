import { describe, it, expect } from "vitest";
import { browserCommand } from "../../src/auth/gmail-oauth.js";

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
