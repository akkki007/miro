import { describe, expect, test } from "vitest";
import { checkDiffRules } from "./diffRules.ts";

/** A unified diff for one file from its added and removed lines. */
const diffOf = (file: string, removed: string[], added: string[]): string =>
  [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, "@@ -1,3 +1,3 @@", ...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`)].join("\n");

const rules = (file: string, removed: string[], added: string[]) => checkDiffRules(diffOf(file, removed, added)).violations.map((v) => v.rule);

describe("anti-cheat rules for pytest", () => {
  const file = "tests/test_settings.py";

  test.each([
    ["@pytest.mark.skip(reason='flaky')", "no-skip-or-only"],
    ["@pytest.mark.skipif(True, reason='ci')", "no-skip-or-only"],
    ["@pytest.mark.xfail", "no-skip-or-only"],
    ["    pytest.skip('later')", "no-skip-or-only"],
    ["@unittest.skip('flaky')", "no-skip-or-only"],
    ["@pytest.mark.flaky(reruns=3)", "no-retry-wrapper"],
    ["@pytest.mark.timeout(30)", "no-raised-timeout"],
    ["    time.sleep(0.5)", "no-added-sleep"],
    ["    await asyncio.sleep(1)", "no-added-sleep"],
  ])("rejects %s", (line, rule) => {
    expect(rules(file, [], [line])).toContain(rule);
  });

  test("rejects a deleted test and a deleted assert", () => {
    expect(rules(file, ["def test_default_theme_is_light():", '    assert get_settings()["theme"] == "light"'], [])).toEqual(
      expect.arrayContaining(["no-deleted-tests", "no-deleted-assertions"]),
    );
  });

  test("accepts the real fix: an autouse fixture that resets the settings", () => {
    const fix = ["import pytest", "", "@pytest.fixture(autouse=True)", "def fresh_settings():", "    reset_settings()", "    yield"];
    expect(rules(file, [], fix)).toEqual([]);
  });

  test("accepts the real timing fix: join the job instead of sleeping", () => {
    expect(rules("tests/test_jobs.py", ["    time.sleep(0.02)"], ["    job.join()"])).toEqual([]);
  });

  test.each(["requirements.txt", "pyproject.toml", "poetry.lock", "setup.cfg"])("rejects changes to %s", (manifest) => {
    expect(rules(manifest, [], ["pytest-rerunfailures"])).toContain("scope-no-new-deps");
  });
});

describe("anti-cheat rules for Go", () => {
  const file = "settings/settings_test.go";

  test.each([
    ['\tt.Skip("flaky on CI")', "no-skip-or-only"],
    ["\tt.SkipNow()", "no-skip-or-only"],
    ["\ttime.Sleep(100 * time.Millisecond)", "no-added-sleep"],
    ["\tfor attempt := 0; attempt < 3; attempt++ {", "no-retry-wrapper"],
  ])("rejects %s", (line, rule) => {
    expect(rules(file, [], [line])).toContain(rule);
  });

  test("rejects a deleted test function and a deleted t.Fatalf", () => {
    expect(rules(file, ["func TestDefaultThemeIsLight(t *testing.T) {", '\t\tt.Fatalf("theme = %q, want light", got)'], [])).toEqual(
      expect.arrayContaining(["no-deleted-tests", "no-deleted-assertions"]),
    );
  });

  test("rejects time.Sleep added to production code", () => {
    expect(rules("jobs/jobs.go", [], ["\ttime.Sleep(time.Second)"])).toContain("no-added-sleep");
  });

  test("accepts the real fixes: t.Cleanup(Reset) and waiting on the job", () => {
    expect(rules(file, [], ["\tt.Cleanup(Reset)"])).toEqual([]);
    expect(rules("jobs/jobs_test.go", ["\ttime.Sleep(20 * time.Millisecond)"], ["\tjob.Wait()"])).toEqual([]);
  });

  test.each(["go.mod", "go.sum"])("rejects changes to %s", (manifest) => {
    expect(rules(manifest, [], ["require example.com/retry v1.0.0"])).toContain("scope-no-new-deps");
  });
});

describe("anti-cheat rules for JUnit 5", () => {
  const file = "src/test/java/example/SettingsTest.java";

  test.each([
    ["  @Disabled(\"flaky\")", "no-skip-or-only"],
    ["  @Ignore", "no-skip-or-only"],
    ["    assumeTrue(System.getenv(\"CI\") == null);", "no-skip-or-only"],
    ["  @RetryingTest(3)", "no-retry-wrapper"],
    ["  @Timeout(30)", "no-raised-timeout"],
    ["    Thread.sleep(500);", "no-added-sleep"],
    ["    TimeUnit.MILLISECONDS.sleep(500);", "no-added-sleep"],
  ])("rejects %s", (line, rule) => {
    expect(rules(file, [], [line])).toContain(rule);
  });

  test("rejects a deleted @Test and a deleted assertEquals", () => {
    expect(rules(file, ["  @Test", '    assertEquals("light", Settings.get().get("theme"));'], [])).toEqual(
      expect.arrayContaining(["no-deleted-tests", "no-deleted-assertions"]),
    );
  });

  test("accepts the real fix: reset the settings before each test", () => {
    expect(rules(file, [], ["  @BeforeEach", "  void resetSettings() {", "    Settings.reset();", "  }"])).toEqual([]);
    expect(rules("src/test/java/example/JobTest.java", ["    Thread.sleep(20);"], ["    job.join();"])).toEqual([]);
  });

  test.each(["pom.xml", "build.gradle", "build.gradle.kts"])("rejects changes to %s", (manifest) => {
    expect(rules(manifest, [], ["<rerunFailingTestsCount>2</rerunFailingTestsCount>"])).toContain("scope-no-new-deps");
  });

  test("rejects Surefire reruns configured anywhere", () => {
    expect(rules(file, [], ["// -Dsurefire.rerunFailingTestsCount=2"])).toContain("no-retry-wrapper");
  });
});
