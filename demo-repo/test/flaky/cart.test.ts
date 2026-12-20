import { expect, test } from "vitest";
import { cart } from "../../src/cart.ts";
import { randomBetween, sleep } from "../../src/sleep.ts";

test.concurrent("cart holds a single book", async () => {
  await sleep(randomBetween(0, 40));
  cart.clear();
  cart.add("book");
  await sleep(5);
  expect(cart.items).toEqual(["book"]);
});

test.concurrent("cart holds a single pen", async () => {
  await sleep(randomBetween(0, 40));
  cart.clear();
  cart.add("pen");
  await sleep(5);
  expect(cart.items).toEqual(["pen"]);
});
