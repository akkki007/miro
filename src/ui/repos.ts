import { execFile } from "node:child_process";
import { trimChar } from "../tools/text.ts";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { readJson, writeJsonAtomic } from "../runner/runState.ts";
import { GIT } from "../tools/binaries.ts";
import { detectRunner, findGo, findMavenHome, findPython, RUNNER_LABELS, SUPPORTED_RUNNERS_TEXT, type RunnerName } from "../tools/runners.ts";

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
  /** Warnings found while inspecting the repo (e.g. dependencies not installed). */
  notes: string[];
  testFiles: number;
  /** The detected test framework. Absent in records saved before other frameworks were supported. */
  runner?: RunnerName;
}

const GIT_URL = /^https:\/\/[a-z0-9.-]+\/[\w.~-]+\/[\w.~-]+?(\.git)?\/?$/i;

export const slugify = (s: string): string =>
  trimChar(s.toLowerCase().replace(/\.git$/, "").replace(/[^a-z0-9]+/g, "-"), "-").slice(0, 40) || "repo";

const TEST_FILE_NAMES: Record<RunnerName, RegExp> = {
  vitest: /\.(?:test|spec)\.[cm]?[jt]sx?$/,
  jest: /\.(?:test|spec)\.[cm]?[jt]sx?$/,
  pytest: /(?:^test_.*\.py$)|(?:_test\.py$)/,
  go: /_test\.go$/,
  maven: /(?:Test|Tests|IT)\.java$/,
};
const NOT_SOURCE = new Set(["node_modules", "target", "venv", "__pycache__", "vendor", "build", "dist"]);

function countTestFiles(dir: string, pattern: RegExp, depth = 0): number {
  if (depth > 8) return 0;
  let n = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (NOT_SOURCE.has(entry.name) || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) n += countTestFiles(full, pattern, depth + 1);
    else if (pattern.test(entry.name)) n += 1;
  }
  return n;
}

/** What a user should fix before a run, per framework: a missing tool or uninstalled dependencies. */
function toolNotes(runner: RunnerName, dir: string): string[] {
  switch (runner) {
    case "vitest":
    case "jest": {
      const installed = existsSync(join(dir, "node_modules")) || existsSync(join(resolve(dir, ".."), "node_modules"));
      return installed ? [] : ["Dependencies are not installed. Run npm install in the repo before starting a run."];
    }
    case "pytest": {
      const python = findPython(dir);
      return python === "python" || python === "python3" ? ["Python was not found on PATH. Install Python 3 and pytest, or set NIGHTSHIFT_PYTHON."] : [];
    }
    case "go":
      return findGo() === "go" ? ["Go was not found on PATH. Install Go before starting a run."] : [];
    case "maven":
      return findMavenHome() ? [] : ["Maven was not found. Install it and put mvn on PATH, or set MAVEN_HOME."];
  }
}

/** Looks at a directory and returns the framework it uses and notes a user should see before running the night shift. */
export function inspectRepo(dir: string): { notes: string[]; testFiles: number; runner: RunnerName } {
  const runner = detectRunner(dir);
  if (!runner) {
    throw new Error(
      `Could not find a supported test setup at the top of this repository. Night Shift supports ${SUPPORTED_RUNNERS_TEXT}: it looks for package.json (Vitest or Jest), pyproject.toml, pytest.ini or requirements.txt (pytest), go.mod (Go) or pom.xml (Maven).`,
    );
  }
  const notes = toolNotes(runner, dir);
  const testFiles = countTestFiles(dir, TEST_FILE_NAMES[runner]);
  if (testFiles === 0) notes.push(`No ${RUNNER_LABELS[runner]} test files found.`);
  return { notes, testFiles, runner };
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

    const { notes, testFiles, runner } = inspectRepo(dir);
    const all = this.list();
    const existing = all.find((r) => r.dir === dir);
    if (existing) throw new Error(`"${existing.name}" is already added.`);

    let id = slugify(name);
    for (let i = 2; all.some((r) => r.id === id); i++) id = `${slugify(name)}-${i}`;

    const record: RepoRecord = { id, name, source: input, dir, kind, addedAt: new Date().toISOString(), notes, testFiles, runner };
    writeJsonAtomic(this.file, [...all, record]);
    return record;
  }
}
