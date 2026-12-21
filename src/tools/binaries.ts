import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

/**
 * Resolves a program to an absolute path once, so child processes never re-search a PATH that
 * could contain writable directories. Falls back to the bare name if it is not found.
 */
export function findExecutable(name: string, env: NodeJS.ProcessEnv = process.env): string {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const file of [name, `${name}.exe`]) {
      const full = join(dir, file);
      if (existsSync(full)) return full;
    }
  }
  return name;
}

/** The Tirion CLI: NIGHTSHIFT_TIRION_BIN, else `tirion` on PATH. Undefined when it is not installed. */
export function findTirion(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.NIGHTSHIFT_TIRION_BIN) return env.NIGHTSHIFT_TIRION_BIN;
  const found = findExecutable("tirion", env);
  return found === "tirion" ? undefined : found;
}

export const GIT = process.env.NIGHTSHIFT_GIT_BIN ?? findExecutable("git");
export const GH = process.env.NIGHTSHIFT_GH_BIN ?? findExecutable("gh");
/** Windows only: stops a process and every process it started. */
export const TASKKILL = findExecutable("taskkill");
