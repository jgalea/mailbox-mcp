import { describe, it, expect, beforeEach, vi } from "vitest";

const fs = vi.hoisted(() => ({
  openSync: vi.fn(),
  readSync: vi.fn(),
  writeSync: vi.fn(),
  closeSync: vi.fn(),
}));

vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()), ...fs }));

import { openTty } from "../src/cli.js";

const CONIN = "\\\\.\\CONIN$";
const CONOUT = "\\\\.\\CONOUT$";

function typed(line: string): void {
  const bytes = [...Buffer.from(line)];
  fs.readSync.mockImplementation((_fd: number, buffer: Buffer) => {
    if (bytes.length === 0) return 0;
    buffer[0] = bytes.shift()!;
    return 1;
  });
}

beforeEach(() => {
  for (const fn of Object.values(fs)) fn.mockReset();
  fs.openSync.mockImplementation((path: string) => (path === CONIN ? 11 : path === CONOUT ? 12 : 7));
});

describe("openTty", () => {
  it("uses /dev/tty for both directions on macOS and Linux", () => {
    typed("yes\n");
    const tty = openTty("darwin");
    tty.write("Type yes: ");
    expect(tty.readLine()).toBe("yes");
    tty.close();

    expect(fs.openSync.mock.calls.map((c) => c[0])).toEqual(["/dev/tty"]);
    expect(fs.writeSync).toHaveBeenCalledWith(7, "Type yes: ");
    expect(fs.readSync.mock.calls.every((c) => c[0] === 7)).toBe(true);
    expect(fs.closeSync.mock.calls).toEqual([[7]]);
  });

  it("reads from the console input and writes to the console output on Windows", () => {
    typed("yes\r\n");
    const tty = openTty("win32");
    tty.write("Type yes: ");
    expect(tty.readLine()).toBe("yes");
    tty.close();

    expect(fs.openSync.mock.calls.map((c) => c[0])).toEqual([CONIN, CONOUT]);
    expect(fs.writeSync).toHaveBeenCalledWith(12, "Type yes: ");
    expect(fs.readSync.mock.calls.length).toBeGreaterThan(0);
    expect(fs.readSync.mock.calls.every((c) => c[0] === 11)).toBe(true);
    expect(fs.closeSync.mock.calls.map((c) => c[0]).sort()).toEqual([11, 12]);
  });

  it("refuses on Windows when the process has no console, and leaves nothing open", () => {
    fs.openSync.mockImplementation((path: string) => {
      if (path === CONIN) return 11;
      throw Object.assign(new Error("no console"), { code: "ENOENT" });
    });
    expect(() => openTty("win32")).toThrow(/interactive terminal.*console could not be opened \(ENOENT\)/);
    expect(fs.closeSync.mock.calls).toEqual([[11]]);
  });

  it("refuses when /dev/tty cannot be opened", () => {
    fs.openSync.mockImplementation(() => { throw Object.assign(new Error("no tty"), { code: "ENXIO" }); });
    expect(() => openTty("linux")).toThrow(/interactive terminal.*\/dev\/tty could not be opened \(ENXIO\)/);
    expect(fs.closeSync).not.toHaveBeenCalled();
  });
});
