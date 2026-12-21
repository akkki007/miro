/**
 * Keeps the machine from sleeping while a long shift runs. A laptop that sleeps mid-shift loses
 * those hours: the shift's clock keeps running, and a test run caught by the sleep times out.
 *
 * Each platform's own tool does it, in a helper process that also exits when the shift's process
 * dies (even by SIGKILL), so a crash never leaves the machine unable to sleep.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { findExecutable } from "./binaries.ts";

export interface KeepAwakeCommand {
  bin: string;
  args: string[];
  method: string;
}

/**
 * The helper command for a platform, watching `pid`. Undefined when the platform has no tool for it
 * (the shift then runs as before, and the log says so).
 */
export function keepAwakeCommand(platform: NodeJS.Platform, pid: number, find: (name: string) => string = findExecutable): KeepAwakeCommand | undefined {
  const id = Math.trunc(pid);
  if (!Number.isInteger(id) || id <= 0) return undefined;
  if (platform === "win32") {
    // ES_CONTINUOUS | ES_SYSTEM_REQUIRED for as long as this PowerShell process runs.
    const script = [
      "$sig = '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);'",
      "$k = Add-Type -MemberDefinition $sig -Name Power -Namespace NightShift -PassThru",
      "[void]$k::SetThreadExecutionState([uint32]'0x80000001')",
      `while (Get-Process -Id ${id} -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 15 }`,
    ].join("; ");
    return { bin: find("powershell"), args: ["-NoProfile", "-NonInteractive", "-Command", script], method: "Windows power request" };
  }
  if (platform === "darwin") return { bin: find("caffeinate"), args: ["-i", "-w", String(id)], method: "caffeinate" };
  if (platform === "linux") {
    return {
      bin: find("systemd-inhibit"),
      args: ["--what=sleep:idle", "--who=nightshift", "--why=Night Shift overnight shift", "--mode=block", find("tail"), `--pid=${id}`, "-f", "/dev/null"],
      method: "systemd-inhibit",
    };
  }
  return undefined;
}

export interface KeepAwakeHandle {
  /** How the machine is kept awake, or why it is not. */
  method: string;
  active: boolean;
  stop(): void;
}

export type SpawnFn = (bin: string, args: string[]) => Pick<ChildProcess, "kill" | "on" | "unref">;

const defaultSpawn: SpawnFn = (bin, args) => spawn(bin, args, { stdio: "ignore", windowsHide: true });

/** Starts keeping the machine awake for this process. Never throws: a shift runs either way. */
export function keepAwake(opts: { platform?: NodeJS.Platform; pid?: number; spawnFn?: SpawnFn; find?: (name: string) => string } = {}): KeepAwakeHandle {
  const cmd = keepAwakeCommand(opts.platform ?? process.platform, opts.pid ?? process.pid, opts.find);
  if (!cmd) return { method: "not supported on this platform", active: false, stop: () => undefined };
  let child: ReturnType<SpawnFn>;
  try {
    child = (opts.spawnFn ?? defaultSpawn)(cmd.bin, cmd.args);
  } catch (err) {
    return { method: `${cmd.method} unavailable: ${(err as Error).message}`, active: false, stop: () => undefined };
  }
  const handle: KeepAwakeHandle = {
    method: cmd.method,
    active: true,
    stop: () => {
      if (!handle.active) return;
      handle.active = false;
      child.kill();
    },
  };
  // A missing tool (e.g. no systemd) reports here, after spawn returns.
  child.on("error", () => {
    handle.active = false;
  });
  // The helper must never keep the shift's process alive.
  child.unref();
  return handle;
}
