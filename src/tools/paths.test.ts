import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { workFolder } from "./paths.ts";

describe("workFolder", () => {
  const project = resolve("/work/miro");
  it("accepts folders inside the project and the temp folder", () => {
    expect(workFolder(".nightshift", "state-dir", project)).toBe(".nightshift");
    expect(workFolder(join(project, "a", "b"), "state-dir", project)).toBe(join("a", "b"));
    expect(workFolder(join(tmpdir(), "run"), "log-dir", project)).toBe(join(resolve(tmpdir()), "run"));
  });
  it("refuses anything else", () => {
    for (const value of ["..", ".", "../miro-other", "runs/../../x", "/etc", "/work/miro-other"]) {
      expect(() => workFolder(value, "log-dir", project)).toThrow("--log-dir must be a folder inside");
    }
  });
});
