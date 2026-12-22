const { Job, sleep } = require("../src/jobs");

test("background job completes", async () => {
  const job = new Job();
  job.start();
  await sleep(20);
  expect(job.done).toBe(true);
});
