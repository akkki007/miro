import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { parseJUnitXml } from "./junitXml.ts";
import {
  detectRunner,
  findGo,
  findJava,
  findMavenHome,
  findPython,
  parseGoTestJson,
  pytestResult,
  resolveRunner,
  sourceDirOf,
  SOURCE_MARKER,
  surefireResult,
} from "./runners.ts";
import { runTests, type TestResult } from "./runTests.ts";

const tempRepo = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), "ns-detect-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
};

describe("detectRunner", () => {
  test.each([
    [{ "package.json": JSON.stringify({ devDependencies: { vitest: "^5" } }) }, "vitest"],
    [{ "vitest.config.ts": "" }, "vitest"],
    [{ "package.json": JSON.stringify({ devDependencies: { jest: "^30" } }) }, "jest"],
    [{ "package.json": JSON.stringify({ jest: { testEnvironment: "node" } }) }, "jest"],
    [{ "package.json": "{}", "jest.config.js": "" }, "jest"],
    [{ "go.mod": "module x\n" }, "go"],
    [{ "pom.xml": "<project/>" }, "maven"],
    [{ "pyproject.toml": "" }, "pytest"],
    [{ "requirements.txt": "pytest\n" }, "pytest"],
    [{ "test_math.py": "" }, "pytest"],
    // Older behaviour: a JavaScript repo that names no framework is run with Vitest.
    [{ "package.json": "{}" }, "vitest"],
  ] as const)("%j is %s", (files, runner) => {
    expect(detectRunner(tempRepo(files))).toBe(runner);
  });

  test("an explicit JavaScript framework wins over Python tooling files in the same repo", () => {
    expect(detectRunner(tempRepo({ "package.json": JSON.stringify({ devDependencies: { jest: "^30" } }), "requirements.txt": "" }))).toBe("jest");
  });

  test("a repo with no known setup is refused with the supported list", () => {
    const dir = tempRepo({ "Cargo.toml": "" });
    expect(detectRunner(dir)).toBeNull();
    expect(() => resolveRunner(dir, {})).toThrow(/Vitest, Jest, pytest, Go test, JUnit 5 \(Maven\)/);
  });

  test("NIGHTSHIFT_RUNNER overrides detection and must name a known runner", () => {
    const dir = tempRepo({ "go.mod": "module x\n" });
    expect(resolveRunner(dir, { NIGHTSHIFT_RUNNER: "pytest" }).name).toBe("pytest");
    expect(resolveRunner(dir, { NIGHTSHIFT_RUNNER: "auto" }).name).toBe("go");
    expect(() => resolveRunner(dir, { NIGHTSHIFT_RUNNER: "mocha" })).toThrow("NIGHTSHIFT_RUNNER must be one of");
  });
});

describe("fix workspaces", () => {
  test("the source marker points tools back at the original repo", () => {
    const original = tempRepo({ "go.mod": "" });
    const copy = tempRepo({ [SOURCE_MARKER]: original });
    expect(sourceDirOf(copy)).toBe(original);
    expect(sourceDirOf(original)).toBeUndefined();
  });

  test("pytest uses the original repo's .venv from a workspace copy", () => {
    const venvPython = process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python";
    const original = tempRepo({ [venvPython]: "" });
    const copy = tempRepo({ [SOURCE_MARKER]: original });
    expect(findPython(copy, {})).toBe(join(original, venvPython));
    expect(findPython(copy, { NIGHTSHIFT_PYTHON: "/opt/py" })).toBe("/opt/py");
  });
});

test("a missing toolchain fails the run with install advice instead of starting a bare program name", async () => {
  const repo = tempRepo({ "go.mod": "module x\n" });
  const saved = { PATH: process.env.PATH, GOROOT: process.env.GOROOT };
  process.env.PATH = "";
  delete process.env.GOROOT;
  try {
    await expect(runTests({ repoDir: repo, runId: "t", batchId: "nogo", shuffleSeed: 1, outputDir: outputDir(), timeoutMs: 5_000 })).rejects.toThrow(
      "Go was not found",
    );
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.GOROOT !== undefined) process.env.GOROOT = saved.GOROOT;
  }
});

describe("result parsers", () => {
  test("pytest JUnit cases become pytest node ids", () => {
    const [plain, inClass, failed] = parseJUnitXml(`<?xml version="1.0"?><testsuites><testsuite name="pytest">
      <testcase classname="tests.test_cart" name="test_add[2]" file="tests/test_cart.py" line="3" time="0.010"/>
      <testcase classname="tests.test_cart.TestCart" name="test_clear" file="tests/test_cart.py" time="0.002"></testcase>
      <testcase classname="tests.test_jobs" name="test_done" file="tests/test_jobs.py" time="0.021">
        <failure message="assert False&#10;+  where False = job.done">def test_done():
&gt;       assert job.done
E       assert False</failure>
      </testcase></testsuite></testsuites>`).map(pytestResult);
    expect(plain).toEqual({ id: "tests/test_cart.py::test_add[2]", file: "tests/test_cart.py", name: "test_add[2]", status: "passed", durationMs: 10 });
    expect(inClass!.id).toBe("tests/test_cart.py::TestCart::test_clear");
    expect(failed!.status).toBe("failed");
    expect(failed!.failureMessage).toBe("assert False\n+  where False = job.done\ndef test_done():");
  });

  test("Surefire cases are keyed by their source file and lead with the exception type", () => {
    const [c] = parseJUnitXml(`<testsuite name="example.JobTest"><testcase name="backgroundJobCompletes" classname="example.JobTest" time="0.03">
      <failure message="job not done ==&gt; expected: &lt;true&gt; but was: &lt;false&gt;" type="org.opentest4j.AssertionFailedError"><![CDATA[org.opentest4j.AssertionFailedError: job not done ==> expected: <true> but was: <false>
	at org.junit.jupiter.api.AssertTrue.failNotTrue(AssertTrue.java:63)
	at example.JobTest.backgroundJobCompletes(JobTest.java:12)
]]></failure></testcase>
      <testcase name="skipped()" classname="example.JobTest" time="0"><skipped/></testcase></testsuite>`);
    const result = surefireResult(c!, "/repo", "/repo");
    expect(result.id).toBe("src/test/java/example/JobTest.java::JobTest::backgroundJobCompletes");
    expect(result.failureMessage!.split("\n")[0]).toBe("org.opentest4j.AssertionFailedError: job not done ==> expected: <true> but was: <false>");
  });

  test("go test -json events become per-test results; parents of subtests are left out", () => {
    const repo = tempRepo({
      "go.mod": "module example.com/demo\n",
      "cart/cart_test.go": "package cart\nfunc TestAdd(t *testing.T) {}\nfunc TestTable(t *testing.T) {}\n",
    });
    const ev = (o: object) => JSON.stringify({ Package: "example.com/demo/cart", ...o });
    const out = [
      ev({ Action: "run", Test: "TestAdd" }),
      ev({ Action: "output", Test: "TestAdd", Output: "=== RUN   TestAdd\n" }),
      ev({ Action: "output", Test: "TestAdd", Output: "    cart_test.go:9: got 2, want 3\n" }),
      ev({ Action: "fail", Test: "TestAdd", Elapsed: 0.01 }),
      ev({ Action: "pass", Test: "TestTable/empty", Elapsed: 0 }),
      ev({ Action: "pass", Test: "TestTable", Elapsed: 0 }),
      ev({ Action: "fail", Elapsed: 0.2 }),
      JSON.stringify({ Action: "output", Package: "example.com/demo/broken", Output: "FAIL\texample.com/demo/broken [build failed]\n" }),
      JSON.stringify({ Action: "fail", Package: "example.com/demo/broken" }),
    ].join("\n");
    const results = parseGoTestJson(out, repo);
    expect(results.map((r) => [r.id, r.status])).toEqual([
      ["cart/cart_test.go::TestAdd", "failed"],
      ["cart/cart_test.go::TestTable/empty", "passed"],
      ["broken::(build)", "failed"],
    ]);
    expect(results[0]!.failureMessage).toBe("cart_test.go:9: got 2, want 3");
  });
});

// ---------- Real runs of the examples/ repos, when the toolchain is installed ----------

const examples = resolve(import.meta.dirname, "../../examples");
const outputDir = () => mkdtempSync(join(tmpdir(), "ns-fw-"));

const pythonHasPytest = (): boolean => spawnSync(findPython(examples), ["-c", "import pytest"], { stdio: "ignore" }).status === 0;
const available = {
  jest: existsSync(join(examples, "jest-demo", "node_modules", "jest")),
  pytest: pythonHasPytest(),
  go: findGo() !== "go",
  maven: Boolean(findMavenHome()) && findJava() !== "java",
};

/**
 * Each example has a settings test that passes only if no other test changed the theme before it.
 * With the order fixed by the seed, whether it fails follows from the order, run after run.
 */
const examplesUnderTest = [
  { runner: "jest", dir: "jest-demo", file: "settings.test.js", names: ["user can switch to dark theme", "default theme is light", "reset restores currency"] },
  { runner: "pytest", dir: "pytest-demo", file: "test_settings.py", names: ["test_user_can_switch_to_dark_theme", "test_default_theme_is_light", "test_reset_restores_currency"] },
  { runner: "go", dir: "go-demo", file: "settings_test.go", names: ["TestUserCanSwitchToDarkTheme", "TestDefaultThemeIsLight", "TestResetRestoresCurrency"] },
  { runner: "maven", dir: "maven-demo", file: "SettingsTest.java", names: ["SettingsTest::userCanSwitchToDarkTheme", "SettingsTest::defaultThemeIsLight", "SettingsTest::resetRestoresCurrency"] },
] as const;

describe.each(examplesUnderTest)("$runner on examples/$dir", ({ runner, dir, file, names }) => {
  const [toDark, defaultLight, reset] = names;
  const settingsOrder = (results: TestResult[]) => results.filter((r) => r.file.endsWith(file)).map((r) => r.name);
  const run = (seed: number) =>
    runTests({ repoDir: join(examples, dir), runId: "fw", batchId: `s${seed}`, shuffleSeed: seed, outputDir: outputDir(), timeoutMs: 240_000 });

  test.skipIf(!available[runner])("the seed fixes the order, and the order explains the planted flaky failure", { timeout: 600_000 }, async () => {
    const seeds = [1, 2, 3];
    const runs = [];
    for (const seed of seeds) runs.push((await run(seed)).results);

    const orders = runs.map(settingsOrder);
    for (const order of orders) expect([...order].sort()).toEqual([...names].sort());
    expect(new Set(orders.map((o) => o.join())).size).toBeGreaterThan(1);

    for (const [i, results] of runs.entries()) {
      const order = orders[i]!;
      const darkBeforeDefault = order.indexOf(toDark) < order.indexOf(defaultLight);
      const resetBetween = order.indexOf(toDark) < order.indexOf(reset) && order.indexOf(reset) < order.indexOf(defaultLight);
      const failed = results.find((r) => r.name === defaultLight)!.status === "failed";
      expect(failed, `seed ${seeds[i]}: ${order.join(" > ")}`).toBe(darkBeforeDefault && !resetBetween);
    }

    expect(settingsOrder((await run(seeds[0]!)).results)).toEqual(orders[0]);
  });
});

test.skipIf(!available.maven)("the Maven adapter writes a combined JSON report", { timeout: 300_000 }, async () => {
  const { reportPath, results } = await runTests({
    repoDir: join(examples, "maven-demo"),
    runId: "fw",
    batchId: "json",
    shuffleSeed: 5,
    outputDir: outputDir(),
    timeoutMs: 240_000,
  });
  expect(JSON.parse(readFileSync(reportPath, "utf8"))).toEqual(results);
});
