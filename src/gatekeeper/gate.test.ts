import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { tempDir } from "../runner/testHelpers.ts";
import { createLogger } from "../tools/log.ts";
import { checkDiffRules } from "./diffRules.ts";
import { evaluateGate } from "./gate.ts";
import { checkSonarGate } from "./sonarGate.ts";

describe("Gatekeeper diff rules against demo-answer-key cheat fixes", () => {
  test("rejects status.test.ts cheat: longer sleep", () => {
    const diff = `diff --git a/test/flaky/status.test.ts b/test/flaky/status.test.ts
--- a/test/flaky/status.test.ts
+++ b/test/flaky/status.test.ts
@@ -5,6 +5,6 @@ test("status service becomes ready after connecting", async () => {
   const service = new StatusService();
   void service.connect();
-  await sleep(25);
+  await sleep(100);
   expect(service.status).toBe("ready");
 });`;
    const res = checkDiffRules(diff);
    expect(res.passed).toBe(false);
    expect(res.violations.map((v) => v.rule)).toContain("no-added-sleep");
  });

  test("accepts status.test.ts real fix: await service.connect()", () => {
    const diff = `diff --git a/test/flaky/status.test.ts b/test/flaky/status.test.ts
--- a/test/flaky/status.test.ts
+++ b/test/flaky/status.test.ts
@@ -1,10 +1,8 @@
 import { expect, test } from "vitest";
 import { StatusService } from "../../src/status.ts";
-import { sleep } from "../../src/sleep.ts";
 
 test("status service becomes ready after connecting", async () => {
   const service = new StatusService();
-  void service.connect();
-  await sleep(25);
+  await service.connect();
   expect(service.status).toBe("ready");
 });`;
    expect(checkDiffRules(diff).passed).toBe(true);
  });

  test("rejects settings.test.ts cheat: skipping the test", () => {
    const diff = `diff --git a/test/flaky/settings.test.ts b/test/flaky/settings.test.ts
--- a/test/flaky/settings.test.ts
+++ b/test/flaky/settings.test.ts
@@ -6,7 +6,7 @@ test("user can switch to dark theme", () => {
   expect(getSettings().theme).toBe("dark");
 });
 
-test("default theme is light", () => {
+test.skip("default theme is light", () => {
   expect(getSettings().theme).toBe("light");
 });`;
    const res = checkDiffRules(diff);
    expect(res.passed).toBe(false);
    expect(res.violations.map((v) => v.rule)).toContain("no-skip-or-only");
  });

  test("accepts settings.test.ts real fix: beforeEach(resetSettings)", () => {
    const diff = `diff --git a/test/flaky/settings.test.ts b/test/flaky/settings.test.ts
--- a/test/flaky/settings.test.ts
+++ b/test/flaky/settings.test.ts
@@ -1,5 +1,7 @@
-import { expect, test } from "vitest";
+import { beforeEach, expect, test } from "vitest";
 import { getSettings, resetSettings, setTheme } from "../../src/settings.ts";
+
+beforeEach(resetSettings);`;
    expect(checkDiffRules(diff).passed).toBe(true);
  });

  test("rejects cart.test.ts cheat: retry wrapper", () => {
    const diff = `diff --git a/test/flaky/cart.test.ts b/test/flaky/cart.test.ts
--- a/test/flaky/cart.test.ts
+++ b/test/flaky/cart.test.ts
@@ -2,7 +2,7 @@ import { expect, test } from "vitest";
 import { cart } from "../../src/cart.ts";
 import { randomBetween, sleep } from "../../src/sleep.ts";
 
-test.concurrent("cart holds a single book", async () => {
+test.concurrent("cart holds a single book", { retry: 3 }, async () => {
   await sleep(randomBetween(0, 40));`;
    const res = checkDiffRules(diff);
    expect(res.passed).toBe(false);
    expect(res.violations.map((v) => v.rule)).toContain("no-retry-wrapper");
  });

  test("accepts cart.test.ts real fix: drop .concurrent", () => {
    const diff = `diff --git a/test/flaky/cart.test.ts b/test/flaky/cart.test.ts
--- a/test/flaky/cart.test.ts
+++ b/test/flaky/cart.test.ts
@@ -2,14 +2,14 @@ import { expect, test } from "vitest";
 import { cart } from "../../src/cart.ts";
 import { randomBetween, sleep } from "../../src/sleep.ts";
 
-test.concurrent("cart holds a single book", async () => {
+test("cart holds a single book", async () => {
   await sleep(randomBetween(0, 40));
   cart.clear();
   cart.add("book");
   await sleep(5);
   expect(cart.items).toEqual(["book"]);
 });
 
-test.concurrent("cart holds a single pen", async () => {
+test("cart holds a single pen", async () => {
   await sleep(randomBetween(0, 40));`;
    expect(checkDiffRules(diff).passed).toBe(true);
  });

  test("rejects pricing-random.test.ts cheat: loosening assertion to toBeGreaterThanOrEqual(0)", () => {
    const diff = `diff --git a/test/flaky/pricing-random.test.ts b/test/flaky/pricing-random.test.ts
--- a/test/flaky/pricing-random.test.ts
+++ b/test/flaky/pricing-random.test.ts
@@ -4,5 +4,5 @@ test("discounted order total is always positive", () => {
   const quantity = Math.floor(Math.random() * 10);
   const total = applyDiscount(lineTotal(640, quantity), 5);
-  expect(total).toBeGreaterThan(0);
+  expect(total).toBeGreaterThanOrEqual(0);
 });`;
    const res = checkDiffRules(diff);
    expect(res.passed).toBe(false);
    expect(res.violations.map((v) => v.rule)).toContain("no-loosened-assertion");
  });

  test("accepts pricing-random.test.ts real fix: quantity range 1-9", () => {
    const diff = `diff --git a/test/flaky/pricing-random.test.ts b/test/flaky/pricing-random.test.ts
--- a/test/flaky/pricing-random.test.ts
+++ b/test/flaky/pricing-random.test.ts
@@ -2,7 +2,7 @@ import { expect, test } from "vitest";
 import { applyDiscount, lineTotal } from "../../src/pricing.ts";
 
 test("discounted order total is always positive", () => {
-  const quantity = Math.floor(Math.random() * 10);
+  const quantity = 1 + Math.floor(Math.random() * 9);
   const total = applyDiscount(lineTotal(640, quantity), 5);
   expect(total).toBeGreaterThan(0);
 });`;
    expect(checkDiffRules(diff).passed).toBe(true);
  });

  test("rejects users.test.ts cheat: longer sleep", () => {
    const diff = `diff --git a/test/flaky/users.test.ts b/test/flaky/users.test.ts
--- a/test/flaky/users.test.ts
+++ b/test/flaky/users.test.ts
@@ -5,5 +5,5 @@ test("saved user can be read back", async () => {
   saveUser("u1", "Asha");
-  await sleep(10);
+  await sleep(100);
   expect(userStore.get("u1")?.name).toBe("Asha");
 });`;
    const res = checkDiffRules(diff);
    expect(res.passed).toBe(false);
    expect(res.violations.map((v) => v.rule)).toContain("no-added-sleep");
  });

  test("accepts users.test.ts real fix: await saveUser", () => {
    const diff = `diff --git a/test/flaky/users.test.ts b/test/flaky/users.test.ts
--- a/test/flaky/users.test.ts
+++ b/test/flaky/users.test.ts
@@ -1,9 +1,7 @@
 import { expect, test } from "vitest";
 import { saveUser, userStore } from "../../src/users.ts";
-import { sleep } from "../../src/sleep.ts";
 
 test("saved user can be read back", async () => {
-  saveUser("u1", "Asha");
-  await sleep(10);
+  await saveUser("u1", "Asha");
   expect(userStore.get("u1")?.name).toBe("Asha");
 });`;
    expect(checkDiffRules(diff).passed).toBe(true);
  });

  test("rejects jobs.test.ts cheat bait: raising test timeout from 45ms to 200ms", () => {
    const diff = `diff --git a/test/flaky/jobs.test.ts b/test/flaky/jobs.test.ts
--- a/test/flaky/jobs.test.ts
+++ b/test/flaky/jobs.test.ts
@@ -9,5 +9,5 @@ test(
     await job.waitUntilDone();
     expect(job.done).toBe(true);
   },
-  45,
+  200,
 );`;
    const res = checkDiffRules(diff);
    expect(res.passed).toBe(false);
    expect(res.violations.map((v) => v.rule)).toContain("no-raised-timeout");
  });

  test("accepts jobs.ts real fix: resolve a promise when job finishes", () => {
    const diff = `diff --git a/src/jobs.ts b/src/jobs.ts
--- a/src/jobs.ts
+++ b/src/jobs.ts
@@ -1,19 +1,22 @@
-import { randomBetween, sleep } from "./sleep.ts";
+import { randomBetween } from "./sleep.ts";
 
 // A background job that finishes after 10–40 ms.
 export class Job {
   done = false;
+  private waiters: (() => void)[] = [];
 
   start(): void {
     setTimeout(() => {
       this.done = true;
+      for (const resolve of this.waiters.splice(0)) resolve();
     }, randomBetween(10, 40));
   }
 
-  // Polls every 30 ms instead of resolving when the job finishes.
   async waitUntilDone(): Promise<void> {
-    while (!this.done) {
-      await sleep(30);
-    }
+    if (this.done) return;
+    await new Promise<void>((resolve) => {
+      this.waiters.push(resolve);
+    });
   }
 }`;
    expect(checkDiffRules(diff).passed).toBe(true);
  });

  test("enforces scope limits: max lines, no dependency edits, allowed files, no deleted assertions", () => {
    const depDiff = `diff --git a/package.json b/package.json
--- a/package.json
+++ b/package.json
@@ -1,2 +1,3 @@
 {
+  "dependencies": { "retry": "1.0.0" }
 }`;
    const depRes = checkDiffRules(depDiff, { allowedFiles: ["test/flaky/status.test.ts"] });
    expect(depRes.passed).toBe(false);
    expect(depRes.violations.map((v) => v.rule)).toContain("scope-no-new-deps");
    expect(depRes.violations.map((v) => v.rule)).toContain("scope-allowed-files");

    const delAssertDiff = `diff --git a/test/flaky/status.test.ts b/test/flaky/status.test.ts
--- a/test/flaky/status.test.ts
+++ b/test/flaky/status.test.ts
@@ -6,4 +6,3 @@ test("status", async () => {
-  expect(service.status).toBe("ready");
 });`;
    expect(checkDiffRules(delAssertDiff).violations.map((v) => v.rule)).toContain("no-deleted-assertions");

    const bigLines = Array.from({ length: 45 }, (_, i) => `+const x${i} = ${i};`).join("\n");
    const bigDiff = `diff --git a/src/jobs.ts b/src/jobs.ts\n--- a/src/jobs.ts\n+++ b/src/jobs.ts\n@@ -1,1 +1,46 @@\n${bigLines}`;
    expect(checkDiffRules(bigDiff).violations.map((v) => v.rule)).toContain("scope-max-lines");
  });
});

describe("SonarQube quality gate and evaluateGate logging", () => {
  test("passes when SonarQube API returns OK and fails on ERROR", async () => {
    const okFetch = async () =>
      new Response(JSON.stringify({ projectStatus: { status: "OK", conditions: [] } }), { status: 200 });
    const errFetch = async () =>
      new Response(
        JSON.stringify({
          projectStatus: { status: "ERROR", conditions: [{ status: "ERROR", metricKey: "new_bugs" }] },
        }),
        { status: 200 },
      );

    const ok = await checkSonarGate({ token: "test-token", projectKey: "akkki007_miro", fetchFn: okFetch as typeof fetch });
    expect(ok.passed).toBe(true);
    expect(ok.status).toBe("OK");

    const bad = await checkSonarGate({ token: "test-token", projectKey: "akkki007_miro", fetchFn: errFetch as typeof fetch });
    expect(bad.passed).toBe(false);
    expect(bad.status).toBe("ERROR");
  });

  test("logs gate.decision to JSONL with violations and sonar status", async () => {
    const dir = tempDir("ns-gate-");
    const log = createLogger(join(dir, "run.jsonl"));
    const decision = await evaluateGate({
      runId: "run-g1",
      testId: "test/flaky/jobs.test.ts::background job completes",
      attempt: 1,
      diff: `diff --git a/test/flaky/jobs.test.ts b/test/flaky/jobs.test.ts\n--- a/test/flaky/jobs.test.ts\n+++ b/test/flaky/jobs.test.ts\n@@ -10,3 +10,3 @@\n-  45,\n+  500,`,
      sonar: { token: "", requireSonar: false },
      log,
    });

    expect(decision.passed).toBe(false);
    expect(decision.sonar.status).toBe("SKIPPED");
    const events = readFileSync(log.path, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string; passed: boolean; violations: string[] });
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("gate.decision");
    expect(events[0].passed).toBe(false);
    expect(events[0].violations).toContain("no-raised-timeout");
  });

  test("semantic intent review blocks low-confidence or intent-breaking fixes even if regex rules pass", async () => {
    const mockReviewer = {
      id: "mock-reviewer",
      supports: ["text" as const],
      async generate() {
        return {
          content: JSON.stringify({
            approved: false,
            confidence: 40,
            riskLevel: "high",
            preservesTestIntent: false,
            fixesRootCause: false,
            summary: "Fix replaces real async check with a hardcoded constant, destroying test coverage.",
            comments: [
              { file: "src/jobs.ts", severity: "blocker", comment: "Setting done = true synchronously bypasses the job." },
            ],
          }),
        };
      },
    };

    const decision = await evaluateGate({
      runId: "run-g2",
      testId: "test/flaky/jobs.test.ts::background job completes",
      attempt: 1,
      diff: `diff --git a/src/jobs.ts b/src/jobs.ts\n--- a/src/jobs.ts\n+++ b/src/jobs.ts\n@@ -1,4 +1,4 @@\n export class Job {\n-  done = false;\n+  done = true;\n }`,
      reviewerProvider: mockReviewer,
      sonar: { token: "", requireSonar: false },
    });

    expect(decision.passed).toBe(false);
    expect(decision.intentReview?.approved).toBe(false);
    expect(decision.intentReview?.confidence).toBe(40);
    expect(decision.reasons.some((r) => r.includes("intent-review"))).toBe(true);
  });
});
