import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { readJson, writeJsonAtomic } from "../runner/runState.ts";
import { GIT } from "../tools/binaries.ts";

const execFileAsync = promisify(execFile);

export interface RepoRecord {
  id: string;
  name: string;
  /** What the user typed: a local path or an https git URL. */
  source: string;
  /** Absolute directory the Night Shift runs against. */
  dir: string;
  kind: "local" | "git";
  addedAt: string;
  /** Warnings found while inspecting the repo (e.g. no Vitest). */
  notes: string[];
  testFiles: number;
}

const GIT_URL = /^https:\/\/[a-z0-9.-]+\/[\w.~-]+\/[\w.~-]+?(\.git)?\/?$/i;

export const slugify = (s: string): string =>
  s
    .toLowerCase()
    .replace(/\.git$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "repo";

function countTestFiles(dir: string, depth = 0): number {
  if (depth > 6) return 0;
  let n = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) n += countTestFiles(full, depth + 1);
    else if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) n += 1;
  }
  return n;
}

/** Looks at a directory and returns notes a user should see before running the night shift. */
export function inspectRepo(dir: string): { notes: string[]; testFiles: number } {
  const notes: string[] = [];
  const pkgPath = join(dir, "package.json");
  if (!existsSync(pkgPath)) {
    throw new Error(
      "No package.json found at the top of this repository. Night Shift currently supports Node.js projects whose tests run with Vitest (Python, Java and other stacks are not supported yet). Try the built-in demo-repo, or a Node project that has Vitest installed.",
    );
  }
  const pkg = readJson<{ dependencies?: Record<string, string>; devDependencies?: Record<string, string> }>(pkgPath);
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const hasVitestConfig = readdirSync(dir).some((f) => /^vitest\.(config|workspace)\./.test(f));
  if (!deps.vitest && !hasVitestConfig) notes.push("Vitest is not listed in package.json. Only Vitest is supported today.");
  if (!existsSync(join(dir, "node_modules")) && !existsSync(join(resolve(dir, ".."), "node_modules"))) {
    notes.push("Dependencies are not installed. Run npm install in the repo before starting a run.");
  }
  const testFiles = countTestFiles(dir);
  if (testFiles === 0) notes.push("No *.test.* files found.");
  return { notes, testFiles };
}

export class RepoRegistry {
  private readonly file: string;
  private readonly cloneDir: string;

  constructor(stateDir: string) {
    this.file = join(stateDir, "repos.json");
    this.cloneDir = join(stateDir, "repos");
  }

  list(): RepoRecord[] {
    return existsSync(this.file) ? readJson<RepoRecord[]>(this.file) : [];
  }

  get(id: string): RepoRecord | undefined {
    return this.list().find((r) => r.id === id);
  }

  remove(id: string): boolean {
    const all = this.list();
    const next = all.filter((r) => r.id !== id);
    if (next.length === all.length) return false;
    writeJsonAtomic(this.file, next);
    return true;
  }

  /** Registers a local directory or clones an https git URL. */
  async add(source: string): Promise<RepoRecord> {
    const input = source.trim();
    if (!input) throw new Error("Enter a local path or an https git URL.");

    let dir: string;
    let kind: RepoRecord["kind"];
    let name: string;

    if (GIT_URL.test(input)) {
      kind = "git";
      name = basename(input.replace(/\/$/, "")).replace(/\.git$/, "");
      dir = join(this.cloneDir, slugify(input.replace(/^https:\/\//, "")));
      if (!existsSync(dir)) {
        mkdirSync(this.cloneDir, { recursive: true });
        try {
          await execFileAsync(GIT, ["clone", "--depth", "1", "--", input, dir], {
            timeout: 120_000,
            env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
          });
        } catch {
          throw new Error("Could not clone that URL. Check that the repository is public and the address is right.");
        }
      }
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(input) && !/^[a-z]:[\\/]/i.test(input)) {
      throw new Error("Only https:// git URLs and local paths are supported.");
    } else {
      kind = "local";
      dir = resolve(input.startsWith("~") ? input.replace("~", process.env.HOME ?? "~") : input);
      if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`Directory not found: ${dir}`);
      name = basename(dir);
    }

    const { notes, testFiles } = inspectRepo(dir);
    const all = this.list();
    const existing = all.find((r) => r.dir === dir);
    if (existing) throw new Error(`"${existing.name}" is already added.`);

    let id = slugify(name);
    for (let i = 2; all.some((r) => r.id === id); i++) id = `${slugify(name)}-${i}`;

    const record: RepoRecord = { id, name, source: input, dir, kind, addedAt: new Date().toISOString(), notes, testFiles };
    writeJsonAtomic(this.file, [...all, record]);
    return record;
  }
}
