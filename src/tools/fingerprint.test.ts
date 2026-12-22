import { describe, expect, test } from "vitest";
import type { FlakinessStat } from "./flakiness.ts";
import { fingerprint, groupFlaky } from "./fingerprint.ts";

// Real failure messages from 25 shuffled runs of demo-repo (first 3 lines, as runTests stores them).
const ROOT = "C:/Extra Pro/miro/demo-repo";
const VITEST = "file:///C:/Extra%20Pro/miro/node_modules/vitest/dist/chunks/run.zBhXlcZQ.js";
const DEMO: [string, string][] = [
  ["test/flaky/jobs.test.ts::background job completes", `TestTimeoutError: Test timed out in 45ms.\nIf this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".\n    at task (${VITEST}:2763:43)`],
  ["test/flaky/settings.test.ts::default theme is light", `AssertionError: expected 'dark' to be 'light' // Object.is equality\n    at ${ROOT}/test/flaky/settings.test.ts:10:31\n    at ${VITEST}:1695:35`],
  ["test/flaky/cart.test.ts::cart holds a single book", `AssertionError: expected [ 'pen' ] to deeply equal [ 'book' ]\n    at ${ROOT}/test/flaky/cart.test.ts:10:22\n    at runNextTicks (node:internal/process/task_queues:60:5)`],
  ["test/flaky/cart.test.ts::cart holds a single pen", `AssertionError: expected [ 'book' ] to deeply equal [ 'pen' ]\n    at ${ROOT}/test/flaky/cart.test.ts:18:22\n    at async ${VITEST}:2864:20`],
  ["test/flaky/status.test.ts::status service becomes ready after connecting", `AssertionError: expected 'pending' to be 'ready' // Object.is equality\n    at ${ROOT}/test/flaky/status.test.ts:9:26\n    at runNextTicks (node:internal/process/task_queues:60:5)`],
  ["test/flaky/users.test.ts::saved user can be read back", `AssertionError: expected undefined to be 'Asha' // Object.is equality\n    at ${ROOT}/test/flaky/users.test.ts:8:37\n    at runNextTicks (node:internal/process/task_queues:60:5)`],
  ["test/flaky/pricing-random.test.ts::discounted order total is always positive", `AssertionError: expected 0 to be greater than 0\n    at ${ROOT}/test/flaky/pricing-random.test.ts:7:17\n    at ${VITEST}:1695:35`],
];

const stat = (id: string, sampleFailure?: string, failureRate = 0.2): FlakinessStat => ({
  id,
  runs: 100,
  failures: Math.round(failureRate * 100),
  failureRate,
  flaky: true,
  ...(sampleFailure ? { sampleFailure } : {}),
});

describe("fingerprint", () => {
  test("keeps the error type and strips values, numbers, paths and line:col", () => {
    expect(fingerprint(DEMO[2]![1], "test/flaky/cart.test.ts")).toBe(
      "AssertionError | expected […] to deeply equal […] | test/flaky/cart.test.ts",
    );
    expect(fingerprint(DEMO[0]![1], "test/flaky/jobs.test.ts")).toBe(
      "TestTimeoutError | Test timed out in <n>ms. | test/flaky/jobs.test.ts",
    );
    expect(fingerprint("Error: ENOENT: no such file, open '/tmp/x/a.json' at /home/ci/repo/src/a.ts:3:9", "t.ts")).toBe(
      "Error | ENOENT: no such file, open <str> at <path> | t.ts",
    );
  });

  test("uses the first frame outside node_modules and Node internals", () => {
    const msg = `Error: boom\n    at run (${VITEST}:1:2)\n    at helper (C:\\repo\\src\\db.ts:40:7)`;
    expect(fingerprint(msg, "test/a.test.ts")).toBe("Error | boom | src/db.ts");
    expect(fingerprint("Error: boom\n    at node:internal/x:1:1", "test/a.test.ts")).toBe("Error | boom | test/a.test.ts");
    expect(fingerprint(undefined, "test/a.test.ts")).toBe("Error |  | test/a.test.ts");
  });

  test("Java: keeps the fully qualified type and skips JDK and JUnit frames", () => {
    const failure = [
      "org.opentest4j.AssertionFailedError: expected: <light> but was: <dark>",
      "\tat org.junit.jupiter.api.AssertEquals.failNotEqual(AssertEquals.java:197)",
      "\tat example.Settings.get(Settings.java:14)",
    ].join("\n");
    expect(fingerprint(failure, "src/test/java/example/SettingsTest.java")).toBe(
      "org.opentest4j.AssertionFailedError | expected: <light> but was: <dark> | Settings.java",
    );
  });

  test("the same failure at a different line of the same file matches; another file does not", () => {
    const at = (file: string, line: number) => `AssertionError: expected 1 to be 2\n    at ${ROOT}/${file}:${line}:5`;
    expect(fingerprint(at("test/a.test.ts", 3), "test/a.test.ts")).toBe(fingerprint(at("test/a.test.ts", 30), "test/a.test.ts"));
    expect(fingerprint(at("test/a.test.ts", 3), "test/a.test.ts")).not.toBe(fingerprint(at("test/b.test.ts", 3), "test/b.test.ts"));
  });
});

describe("groupFlaky", () => {
  test("on demo-repo the two cart tests form one group and every other test stays alone", () => {
    const groups = groupFlaky(DEMO.map(([id, msg]) => stat(id, msg)));
    expect(groups).toHaveLength(6);
    const cart = groups.find((g) => g.members.length > 1);
    expect(cart?.members).toEqual(["test/flaky/cart.test.ts::cart holds a single book", "test/flaky/cart.test.ts::cart holds a single pen"]);
    expect(cart?.lead).toBe("test/flaky/cart.test.ts::cart holds a single book");
    expect(cart?.groupId).toMatch(/^g-[0-9a-f]{8}$/);
    expect(groups.filter((g) => g.members.length === 1)).toHaveLength(5);
  });

  test("group ids are stable, and tests without a failure message are never grouped", () => {
    const flaky = [stat("a::x"), stat("a::y"), stat("b::z", "Error: boom")];
    const groups = groupFlaky(flaky);
    expect(groups.map((g) => g.members)).toEqual([["a::x"], ["a::y"], ["b::z"]]);
    expect(groupFlaky(flaky).map((g) => g.groupId)).toEqual(groups.map((g) => g.groupId));
  });
});
