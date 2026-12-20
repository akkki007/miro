import { expect, test } from "vitest";
import { applyDiscount, lineTotal } from "../../src/pricing.ts";

test("discounted order total is always positive", () => {
  const quantity = Math.floor(Math.random() * 10);
  const total = applyDiscount(lineTotal(640, quantity), 5);
  expect(total).toBeGreaterThan(0);
});
