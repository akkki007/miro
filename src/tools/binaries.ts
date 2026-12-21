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

export const GIT = process.env.NIGHTSHIFT_GIT_BIN ?? findExecutable("git");
export const GH = process.env.NIGHTSHIFT_GH_BIN ?? findExecutable("gh");
