import { expect, test } from "vitest";
import { Job } from "../../src/jobs.ts";

test(
  "background job completes",
  async () => {
    const job = new Job();
    job.start();
    await job.waitUntilDone();
    expect(job.done).toBe(true);
  },
  45,
);
