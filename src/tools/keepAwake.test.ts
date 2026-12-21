import { spawn, type ChildProcess } from "node:child_process";
import { describe, expect, test } from "vitest";
import { keepAwake, keepAwakeCommand, type SpawnFn } from "./keepAwake.ts";

const find = (name: string) => `/bin/${name}`;

function fakeSpawn() {
  const calls: { bin: string; args: string[] }[] = [];
  const handlers: Record<string, (err?: Error) => void> = {};
  let killed = 0;
  const spawnFn: SpawnFn = (bin, args) => {
    calls.push({ bin, args });
    return {
      kill: () => {
        killed += 1;
        return true;
      },
      on: ((event: string, fn: (err?: Error) => void) => {
        handlers[event] = fn;
      }) as never,
      unref: (() => undefined) as never,
    };
  };
  return { calls, handlers, spawnFn, killed: () => killed };
}

describe("keep the machine awake during a shift", () => {
  test("uses each platform's own tool, watching the shift's process", () => {
    const win = keepAwakeCommand("win32", 4242, find)!;
    expect(win.bin).toBe("/bin/powershell");
    expect(win.args.at(-1)).toContain("SetThreadExecutionState([uint32]'0x80000001')");
    expect(win.args.at(-1)).toContain("Get-Process -Id 4242");
    expect(keepAwakeCommand("darwin", 4242, find)).toEqual({ bin: "/bin/caffeinate", args: ["-i", "-w", "4242"], method: "caffeinate" });
    const linux = keepAwakeCommand("linux", 4242, find)!;
    expect(linux.bin).toBe("/bin/systemd-inhibit");
    expect(linux.args).toEqual(expect.arrayContaining(["--what=sleep:idle", "/bin/tail", "--pid=4242"]));
    expect(keepAwakeCommand("aix", 4242, find)).toBeUndefined();
    expect(keepAwakeCommand("linux", 0, find)).toBeUndefined();
  });

  test("starts once, stops once, and never throws when the tool is missing", () => {
    const fake = fakeSpawn();
    const awake = keepAwake({ platform: "darwin", pid: 7, spawnFn: fake.spawnFn, find });
    expect(awake).toMatchObject({ active: true, method: "caffeinate" });
    awake.stop();
    awake.stop();
    expect(fake.killed()).toBe(1);
    expect(awake.active).toBe(false);

    const missing = fakeSpawn();
    const noTool = keepAwake({ platform: "linux", pid: 7, spawnFn: missing.spawnFn, find });
    missing.handlers.error?.(new Error("spawn ENOENT"));
    expect(noTool.active).toBe(false);

    const throwing = keepAwake({ platform: "linux", pid: 7, spawnFn: () => { throw new Error("EACCES"); }, find });
    expect(throwing).toMatchObject({ active: false, method: "systemd-inhibit unavailable: EACCES" });
    expect(keepAwake({ platform: "aix", pid: 7 }).active).toBe(false);
  });

  test.runIf(process.platform === "win32")("on Windows, the helper holds the power request and exits once the shift's process is gone", { timeout: 60_000 }, async () => {
    const shift = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    let helper: ChildProcess | undefined;
    const awake = keepAwake({
      pid: shift.pid!,
      spawnFn: (bin, args) => {
        helper = spawn(bin, args, { stdio: "ignore", windowsHide: true });
        return helper;
      },
    });
    expect(awake.active).toBe(true);
    const helperExit = new Promise<number | null>((resolve) => helper!.once("exit", (code) => resolve(code)));

    // A broken script would make PowerShell exit at once.
    await new Promise((r) => setTimeout(r, 5_000));
    expect(helper!.exitCode).toBeNull();

    shift.kill();
    expect(await helperExit).toBe(0);
  });
});
