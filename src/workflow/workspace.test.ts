import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { tempDir } from "../runner/testHelpers.ts";
import { GIT } from "../tools/binaries.ts";
import { SOURCE_MARKER, sourceDirOf } from "../tools/runners.ts";
import { prepareIsolatedWorkspace } from "./nightshift.ts";

test("a fix workspace copies the sources but not installed dependencies, build output or git history", () => {
  const repo = tempDir("ns-ws-src-");
  const files = ["tests/test_cart.py", "src/main/java/A.java", "go.mod"];
  const skipped = ["node_modules/x/index.js", ".venv/lib/site.py", "target/classes/A.class", "tests/__pycache__/t.pyc", ".git/HEAD"];
  for (const f of [...files, ...skipped]) {
    mkdirSync(join(repo, f, ".."), { recursive: true });
    writeFileSync(join(repo, f), "x");
  }

  const ws = prepareIsolatedWorkspace(repo, join(tempDir("ns-ws-"), "a1"));
  for (const f of files) expect(existsSync(join(ws, f)), f).toBe(true);
  for (const f of skipped.slice(0, -1)) expect(existsSync(join(ws, f)), f).toBe(false);

  // The workspace has its own one-commit history, and the marker leads back to the original repo.
  expect(execFileSync(GIT, ["rev-list", "--count", "HEAD"], { cwd: ws, encoding: "utf8" }).trim()).toBe("1");
  expect(readFileSync(join(ws, SOURCE_MARKER), "utf8")).toBe(resolve(repo));
  expect(sourceDirOf(ws)).toBe(resolve(repo));
  expect(execFileSync(GIT, ["status", "--porcelain"], { cwd: ws, encoding: "utf8" })).toBe("");
});
