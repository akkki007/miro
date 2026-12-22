import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { findExecutable } from "./binaries.ts";
import { parseJUnitXml, type JUnitCase } from "./junitXml.ts";
import type { TestResult, TestStatus } from "./runTests.ts";

const IS_WINDOWS = process.platform === "win32";

/** The test frameworks Night Shift can rerun with a fixed shuffle seed. */
export const RUNNERS = ["vitest", "jest", "pytest", "go", "maven"] as const;
export type RunnerName = (typeof RUNNERS)[number];

export const isRunnerName = (value: unknown): value is RunnerName =>
  typeof value === "string" && (RUNNERS as readonly string[]).includes(value);

export const RUNNER_LABELS: Record<RunnerName, string> = {
  vitest: "Vitest",
  jest: "Jest",
  pytest: "pytest",
  go: "Go test",
  maven: "JUnit 5 (Maven)",
};

/** How to start one seeded run of the suite. */
export interface RunPlan {
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** Send the child's stdout into the report file (`go test -json` prints its report). */
  stdoutToReport?: boolean;
}

export interface RunnerAdapter {
  name: RunnerName;
  /** File extension of the report written at reportPath. */
  reportExt: string;
  plan(repoDir: string, seed: number, reportPath: string): RunPlan;
  /** Before a run: delete reports an earlier run left inside the repo. */
  prepare?(repoDir: string): void;
  /** After a run: the per-test results, or null when the run produced no report. */
  collect(repoDir: string, reportPath: string): TestResult[] | null;
}

/**
 * A fix workspace is a copy of the repo without its installed dependencies. This marker, written
 * into the copy, points back at the original so tools installed there (node_modules, a .venv)
 * can still be found.
 */
export const SOURCE_MARKER = ".nightshift-source";

export function sourceDirOf(repoDir: string): string | undefined {
  const marker = join(repoDir, SOURCE_MARKER);
  if (!existsSync(marker)) return undefined;
  const dir = readFileSync(marker, "utf8").trim();
  return dir && existsSync(dir) ? dir : undefined;
}

const ANSI = /\u001b\[[0-9;]*m/g;
const firstLines = (text: string, n = 3) => text.replace(ANSI, "").split("\n").slice(0, n).join("\n");
const toPosix = (p: string) => p.split("\\").join("/");

/** Fails with install advice when a lookup came back with the bare name, i.e. the program was not found. */
const required = (found: string, bare: string[], advice: string): string => {
  if (bare.includes(found)) throw new Error(advice);
  return found;
};

// ---------- Vitest and Jest: the same JSON report shape ----------

interface JestLikeAssertion {
  fullName: string;
  status: string;
  duration?: number | null;
  failureMessages?: string[];
}

export interface JestLikeJson {
  testResults: { name: string; assertionResults: JestLikeAssertion[] }[];
}

const jsStatus = (s: string): TestStatus => (s === "passed" ? "passed" : s === "failed" ? "failed" : "skipped");

/** Converts a Vitest or Jest JSON report (Vitest copied Jest's format) into flat per-test results. */
export function parseJestLikeJson(report: JestLikeJson, repoDir: string): TestResult[] {
  return report.testResults.flatMap((file) => {
    const rel = toPosix(relative(repoDir, file.name));
    return file.assertionResults.map((a) => {
      const result: TestResult = {
        id: `${rel}::${a.fullName}`,
        file: rel,
        name: a.fullName,
        status: jsStatus(a.status),
        durationMs: Math.round(a.duration ?? 0),
      };
      const message = a.failureMessages?.[0];
      if (message) result.failureMessage = firstLines(message);
      return result;
    });
  });
}

/**
 * The CLI of a JavaScript test package as the repo would resolve it: its own install, one in a
 * parent folder (an npm workspace root), or the original repo's when this is a fix workspace.
 * Running it with this Node needs no shell, which matters on Windows where `npx` is a .cmd script.
 */
export function findJsCli(repoDir: string, pkgName: "vitest" | "jest", binName: string, defaultBin: string): string {
  const roots = [resolve(repoDir), sourceDirOf(repoDir)].filter((d): d is string => Boolean(d));
  for (const root of roots) {
    let pkgPath: string;
    try {
      pkgPath = createRequire(join(root, "package.json")).resolve(`${pkgName}/package.json`);
    } catch {
      continue;
    }
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { bin?: string | Record<string, string> };
    const bin = typeof pkg.bin === "string" ? pkg.bin : (pkg.bin?.[binName] ?? defaultBin);
    return join(dirname(pkgPath), bin);
  }
  const label = pkgName === "vitest" ? "Vitest" : "Jest";
  throw new Error(`${label} is not installed for ${repoDir}. Run npm install in the repo (or its workspace root).`);
}

function readJsonReport(repoDir: string, reportPath: string): TestResult[] | null {
  if (!existsSync(reportPath)) return null;
  return parseJestLikeJson(JSON.parse(readFileSync(reportPath, "utf8")) as JestLikeJson, repoDir);
}

const vitest: RunnerAdapter = {
  name: "vitest",
  reportExt: "json",
  plan: (repoDir, seed, reportPath) => ({
    command: process.execPath,
    args: [
      findJsCli(repoDir, "vitest", "vitest", "vitest.mjs"),
      "run",
      "--reporter=json",
      `--outputFile=${reportPath}`,
      "--sequence.shuffle",
      `--sequence.seed=${seed}`,
    ],
  }),
  collect: readJsonReport,
};

const jest: RunnerAdapter = {
  name: "jest",
  reportExt: "json",
  plan: (repoDir, seed, reportPath) => ({
    command: process.execPath,
    args: [findJsCli(repoDir, "jest", "jest", "bin/jest.js"), "--ci", "--json", `--outputFile=${reportPath}`, "--randomize", `--seed=${seed}`],
  }),
  collect: readJsonReport,
};

// ---------- pytest ----------

/** Folder holding nightshift_shuffle.py, the pytest plugin that orders tests by the seed. */
const PYTEST_PLUGIN_DIR = resolve(import.meta.dirname, "pytest");

const venvPython = (dir: string): string | undefined => {
  for (const venv of [".venv", "venv"]) {
    const python = IS_WINDOWS ? join(dir, venv, "Scripts", "python.exe") : join(dir, venv, "bin", "python");
    if (existsSync(python)) return python;
  }
  return undefined;
};

/** NIGHTSHIFT_PYTHON, else the repo's own .venv (or the original repo's), else python on PATH. */
export function findPython(repoDir: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.NIGHTSHIFT_PYTHON) return env.NIGHTSHIFT_PYTHON;
  const source = sourceDirOf(repoDir);
  return venvPython(repoDir) ?? (source ? venvPython(source) : undefined) ?? findExecutable(IS_WINDOWS ? "python" : "python3", env);
}

/** pytest's node id for a JUnit case: "tests/test_cart.py::TestCart::test_add[2]". */
export function pytestResult(c: JUnitCase): TestResult {
  const file = toPosix(c.file ?? `${c.classname.split(".").join("/")}.py`);
  const module = file.replace(/\.py$/, "").split("/").join(".");
  const owner = c.classname.startsWith(`${module}.`) ? c.classname.slice(module.length + 1) : "";
  const name = owner ? `${owner.split(".").join("::")}::${c.name}` : c.name;
  const result: TestResult = { id: `${file}::${name}`, file, name, status: c.status, durationMs: Math.round(c.timeSec * 1000) };
  if (c.message) result.failureMessage = firstLines(c.message);
  return result;
}

const pytest: RunnerAdapter = {
  name: "pytest",
  reportExt: "xml",
  plan: (repoDir, seed, reportPath) => ({
    command: required(findPython(repoDir), ["python", "python3"], "Python was not found. Install Python 3 with pytest, give the repo a .venv, or set NIGHTSHIFT_PYTHON."),
    args: [
      "-m",
      "pytest",
      "-q",
      // Our plugin orders the tests; pytest-randomly would reorder them again with its own seed.
      "-p",
      "no:randomly",
      "-p",
      "no:cacheprovider",
      "-p",
      "nightshift_shuffle",
      `--junitxml=${reportPath}`,
      "-o",
      "junit_family=xunit1",
    ],
    env: {
      NIGHTSHIFT_SHUFFLE_SEED: String(seed),
      PYTHONPATH: [PYTEST_PLUGIN_DIR, process.env.PYTHONPATH].filter(Boolean).join(delimiter),
      PYTHONDONTWRITEBYTECODE: "1",
    },
  }),
  collect: (_repoDir, reportPath) => (existsSync(reportPath) ? parseJUnitXml(readFileSync(reportPath, "utf8")).map(pytestResult) : null),
};

// ---------- Go ----------

interface GoTestEvent {
  Action: string;
  Package?: string;
  Test?: string;
  Elapsed?: number;
  Output?: string;
}

/** The go binary: on PATH, else under GOROOT. */
export function findGo(env: NodeJS.ProcessEnv = process.env): string {
  const found = findExecutable("go", env);
  if (found !== "go" || !env.GOROOT) return found;
  const fromRoot = join(env.GOROOT, "bin", IS_WINDOWS ? "go.exe" : "go");
  return existsSync(fromRoot) ? fromRoot : found;
}

const goModule = (repoDir: string): string => {
  const mod = join(repoDir, "go.mod");
  if (!existsSync(mod)) return "";
  return /^module\s+(\S+)/m.exec(readFileSync(mod, "utf8"))?.[1] ?? "";
};

/** The repo-relative file that declares a Go test function, else the package folder. */
function goTestFile(repoDir: string, pkgDir: string, testName: string, cache: Map<string, string[]>): string {
  const dir = join(repoDir, pkgDir);
  let files = cache.get(dir);
  if (!files) {
    files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith("_test.go")) : [];
    cache.set(dir, files);
  }
  const base = testName.split("/")[0] ?? testName;
  const declares = new RegExp(String.raw`\bfunc\s+${base.replace(/\W/g, "")}\s*\(`);
  const file = files.find((f) => declares.test(readFileSync(join(dir, f), "utf8"))) ?? files[0];
  return file ? toPosix(join(pkgDir, file)) : pkgDir || ".";
}

/** Converts `go test -json` output into per-test results. A parent test whose subtests ran is left out. */
export function parseGoTestJson(output: string, repoDir: string): TestResult[] {
  const module = goModule(repoDir);
  const pkgDirOf = (pkg: string) => (pkg === module ? "" : module && pkg.startsWith(`${module}/`) ? pkg.slice(module.length + 1) : pkg);
  const tests = new Map<string, { pkg: string; test: string; status?: TestStatus; elapsed: number; output: string[] }>();
  const packageFailed = new Map<string, string[]>();

  for (const line of output.split("\n")) {
    if (!line.startsWith("{")) continue;
    let ev: GoTestEvent;
    try {
      ev = JSON.parse(line) as GoTestEvent;
    } catch {
      continue;
    }
    const pkg = ev.Package ?? "";
    if (!ev.Test) {
      if (ev.Action === "output" && ev.Output) packageFailed.set(pkg, [...(packageFailed.get(pkg) ?? []), ev.Output]);
      if (ev.Action === "pass" || ev.Action === "skip") packageFailed.delete(pkg);
      continue;
    }
    const key = `${pkg}\u0000${ev.Test}`;
    const entry = tests.get(key) ?? { pkg, test: ev.Test, elapsed: 0, output: [] };
    tests.set(key, entry);
    if (ev.Action === "output" && ev.Output) entry.output.push(ev.Output);
    if (ev.Action === "pass" || ev.Action === "fail" || ev.Action === "skip") {
      entry.status = ev.Action === "pass" ? "passed" : ev.Action === "fail" ? "failed" : "skipped";
      entry.elapsed = ev.Elapsed ?? 0;
    }
  }

  const fileCache = new Map<string, string[]>();
  const all = [...tests.values()].filter((t) => t.status);
  const results: TestResult[] = all
    .filter((t) => !all.some((o) => o.pkg === t.pkg && o.test.startsWith(`${t.test}/`)))
    .map((t) => {
      const file = goTestFile(repoDir, pkgDirOf(t.pkg), t.test, fileCache);
      const result: TestResult = { id: `${file}::${t.test}`, file, name: t.test, status: t.status!, durationMs: Math.round(t.elapsed * 1000) };
      const message = t.output.map((o) => o.trim()).filter((o) => o && !o.startsWith("=== ") && !o.startsWith("--- "));
      if (t.status === "failed" && message.length) result.failureMessage = message.slice(0, 3).join("\n");
      return result;
    });

  // A package that failed without running a test did not build.
  for (const [pkg, lines] of packageFailed) {
    if (all.some((t) => t.pkg === pkg) || !lines.some((l) => /FAIL|build failed|setup failed/.test(l))) continue;
    const dir = pkgDirOf(pkg) || ".";
    const message = lines.map((l) => l.trim()).filter((l) => l && !l.startsWith("FAIL"));
    results.push({ id: `${dir}::(build)`, file: dir, name: "(build)", status: "failed", durationMs: 0, failureMessage: message.slice(0, 3).join("\n") });
  }
  return results;
}

const go: RunnerAdapter = {
  name: "go",
  reportExt: "jsonl",
  plan: (_repoDir, seed) => ({
    command: required(findGo(), ["go"], "Go was not found. Install Go and put it on PATH, or set GOROOT."),
    args: ["test", "-json", "-count=1", `-shuffle=${seed}`, "./..."],
    stdoutToReport: true,
  }),
  collect: (repoDir, reportPath) => (existsSync(reportPath) ? parseGoTestJson(readFileSync(reportPath, "utf8"), repoDir) : null),
};

// ---------- Maven (JUnit 5 through Surefire) ----------

/** The Maven install: MAVEN_HOME or M2_HOME, else the folder above `mvn` on PATH. */
export function findMavenHome(env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const home of [env.MAVEN_HOME, env.M2_HOME]) if (home && existsSync(join(home, "boot"))) return home;
  const mvn = findExecutable("mvn", env);
  if (mvn === "mvn") return undefined;
  const home = dirname(dirname(mvn));
  return existsSync(join(home, "boot")) ? home : undefined;
}

/** The java binary: JAVA_HOME first, else java on PATH. */
export function findJava(env: NodeJS.ProcessEnv = process.env): string {
  if (env.JAVA_HOME) {
    const java = join(env.JAVA_HOME, "bin", IS_WINDOWS ? "java.exe" : "java");
    if (existsSync(java)) return java;
  }
  return findExecutable("java", env);
}

/** Folders that hold a pom.xml: the repo and its direct child modules. */
function mavenModules(repoDir: string): string[] {
  const children = readdirSync(repoDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && existsSync(join(repoDir, e.name, "pom.xml")))
    .map((e) => join(repoDir, e.name));
  return [repoDir, ...children];
}

const surefireDir = (moduleDir: string) => join(moduleDir, "target", "surefire-reports");

/** One Surefire test case as a result, keyed by its source file under src/test/java. */
export function surefireResult(c: JUnitCase, repoDir: string, moduleDir: string): TestResult {
  const topClass = c.classname.split("$")[0] ?? c.classname;
  const file = toPosix(relative(repoDir, join(moduleDir, "src", "test", "java", `${topClass.split(".").join("/")}.java`)));
  const simple = c.classname.split(".").pop() ?? c.classname;
  const name = `${simple}::${c.name.replace(/\(\)$/, "")}`;
  const result: TestResult = { id: `${file}::${name}`, file, name, status: c.status, durationMs: Math.round(c.timeSec * 1000) };
  if (c.message) {
    // Surefire puts the exception type in the text body; lead with "Type: message" like other runners.
    const lines = c.message.split("\n");
    const typed = lines.find((l) => /^[\w$.]+(?:Error|Exception|Failure)\b/.test(l.trim()));
    result.failureMessage = firstLines([typed?.trim() ?? lines[0], ...lines.filter((l) => l.trim().startsWith("at "))].join("\n"));
  }
  return result;
}

const maven: RunnerAdapter = {
  name: "maven",
  reportExt: "json",
  plan: (repoDir, seed) => {
    const home = findMavenHome();
    if (!home) throw new Error("Maven is not installed. Install it and put mvn on PATH, or set MAVEN_HOME.");
    const boot = readdirSync(join(home, "boot")).find((f) => /^plexus-classworlds-.*\.jar$/.test(f));
    if (!boot) throw new Error(`No plexus-classworlds jar in ${join(home, "boot")}; the Maven install looks broken.`);
    // Start Maven's launcher with java directly, as mvn does: mvn.cmd is a batch file Node cannot spawn without a shell.
    return {
      command: required(findJava(), ["java"], "Java was not found. Install a JDK (17 or newer) and put it on PATH, or set JAVA_HOME."),
      args: [
        "-classpath",
        join(home, "boot", boot),
        `-Dclassworlds.conf=${join(home, "bin", "m2.conf")}`,
        `-Dmaven.home=${home}`,
        `-Dlibrary.jansi.path=${join(home, "lib", "jansi-native")}`,
        `-Dmaven.multiModuleProjectDirectory=${repoDir}`,
        "org.codehaus.plexus.classworlds.launcher.Launcher",
        "--batch-mode",
        "--quiet",
        "test",
        // Failing tests are what we measure, so they must not stop the build.
        "-Dmaven.test.failure.ignore=true",
        "-Dsurefire.runOrder=random",
        `-Dsurefire.runOrder.random.seed=${seed}`,
        "-Djunit.jupiter.testmethod.order.default=org.junit.jupiter.api.MethodOrderer$Random",
        "-Djunit.jupiter.testclass.order.default=org.junit.jupiter.api.ClassOrderer$Random",
        `-Djunit.jupiter.execution.order.random.seed=${seed}`,
      ],
    };
  },
  prepare: (repoDir) => {
    for (const dir of mavenModules(repoDir)) rmSync(surefireDir(dir), { recursive: true, force: true });
  },
  collect: (repoDir, reportPath) => {
    const results: TestResult[] = [];
    let found = false;
    for (const moduleDir of mavenModules(repoDir)) {
      const dir = surefireDir(moduleDir);
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir).filter((name) => name.startsWith("TEST-") && name.endsWith(".xml"))) {
        found = true;
        results.push(...parseJUnitXml(readFileSync(join(dir, f), "utf8")).map((c) => surefireResult(c, repoDir, moduleDir)));
      }
    }
    if (!found) return null;
    writeFileSync(reportPath, JSON.stringify(results));
    return results;
  },
};

export const ADAPTERS: Record<RunnerName, RunnerAdapter> = { vitest, jest, pytest, go, maven };

// ---------- Detection ----------

const PYTHON_MARKERS = ["pytest.ini", "conftest.py", "pyproject.toml", "setup.cfg", "tox.ini", "setup.py", "requirements.txt"];

/**
 * The framework a repo's files point to, or null when none is recognised. Explicit signs (a
 * dependency or config file) win; a package.json with no test framework named falls back to
 * Vitest, as Night Shift did before it supported other runners.
 */
export function detectRunner(repoDir: string): RunnerName | null {
  const files = existsSync(repoDir) ? readdirSync(repoDir) : [];
  const has = (f: string) => files.includes(f);
  let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; jest?: unknown } = {};
  if (has("package.json")) {
    try {
      pkg = JSON.parse(readFileSync(join(repoDir, "package.json"), "utf8")) as typeof pkg;
    } catch {
      // An unreadable package.json names no framework.
    }
  }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  if (deps.vitest || files.some((f) => /^vitest\.(?:config|workspace)\./.test(f))) return "vitest";
  if (deps.jest || pkg.jest !== undefined || files.some((f) => /^jest\.config\./.test(f))) return "jest";
  if (has("go.mod")) return "go";
  if (has("pom.xml")) return "maven";
  if (PYTHON_MARKERS.some(has) || files.some((f) => /^test_.*\.py$/.test(f))) return "pytest";
  return has("package.json") ? "vitest" : null;
}

export const SUPPORTED_RUNNERS_TEXT = RUNNERS.map((r) => RUNNER_LABELS[r]).join(", ");

/** NIGHTSHIFT_RUNNER when set, else the detected framework. Throws for a repo nothing supports. */
export function resolveRunner(repoDir: string, env: NodeJS.ProcessEnv = process.env): RunnerAdapter {
  const forced = env.NIGHTSHIFT_RUNNER;
  if (forced && forced !== "auto") {
    if (!isRunnerName(forced)) throw new Error(`NIGHTSHIFT_RUNNER must be one of auto, ${RUNNERS.join(", ")}; got "${forced}".`);
    return ADAPTERS[forced];
  }
  const detected = detectRunner(repoDir);
  if (!detected) {
    throw new Error(`Could not tell which test framework ${repoDir} uses. Supported: ${SUPPORTED_RUNNERS_TEXT}. Set runner in nightshift.config.ts to choose one.`);
  }
  return ADAPTERS[detected];
}
