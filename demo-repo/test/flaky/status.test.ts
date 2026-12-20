import { expect, test } from "vitest";
import { StatusService } from "../../src/status.ts";
import { sleep } from "../../src/sleep.ts";

test("status service becomes ready after connecting", async () => {
  const service = new StatusService();
  void service.connect();
  await sleep(25);
  expect(service.status).toBe("ready");
});
