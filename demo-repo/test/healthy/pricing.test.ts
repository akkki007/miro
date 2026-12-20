import { describe, expect, test } from "vitest";
import { applyDiscount, formatInr, lineTotal } from "../../src/pricing.ts";

describe("pricing", () => {
  test("line total multiplies price by quantity", () => expect(lineTotal(675, 4)).toBe(2700));
  test("line total of zero quantity is zero", () => expect(lineTotal(675, 0)).toBe(0));
  test("10% discount", () => expect(applyDiscount(1000, 10)).toBe(900));
  test("0% discount keeps total", () => expect(applyDiscount(640, 0)).toBe(640));
  test("100% discount is zero", () => expect(applyDiscount(640, 100)).toBe(0));
  test("discount rounds to nearest rupee", () => expect(applyDiscount(999, 5)).toBe(949));
  test("formats small amounts", () => expect(formatInr(638)).toBe("₹638"));
  test("formats lakhs with Indian grouping", () => expect(formatInr(125000)).toBe("₹1,25,000"));
});
