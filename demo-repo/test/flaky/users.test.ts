import { expect, test } from "vitest";
import { saveUser, userStore } from "../../src/users.ts";
import { sleep } from "../../src/sleep.ts";

test("saved user can be read back", async () => {
  saveUser("u1", "Asha");
  await sleep(10);
  expect(userStore.get("u1")?.name).toBe("Asha");
});
