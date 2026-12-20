import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createLogger } from "./log.ts";

test("appends one JSON line per event with a timestamp", () => {
  const path = join(mkdtempSync(join(tmpdir(), "ns-log-")), "nested", "run.jsonl");
  const log = createLogger(path, () => new Date("2026-12-20T03:12:00.000Z"));

  log.append({ type: "batch.done", runId: "r1", batch: 1 });
  log.append({ type: "resume", runId: "r1", fromBatch: 2 });

  const lines = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(lines).toEqual([
    { ts: "2026-12-20T03:12:00.000Z", type: "batch.done", runId: "r1", batch: 1 },
    { ts: "2026-12-20T03:12:00.000Z", type: "resume", runId: "r1", fromBatch: 2 },
  ]);
});
