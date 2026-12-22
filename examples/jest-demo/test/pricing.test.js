const { applyDiscount, lineTotal } = require("../src/pricing");

test("discounted total is positive", () => {
  const quantity = Math.floor(Math.random() * 10);
  expect(applyDiscount(lineTotal(640, quantity), 5)).toBeGreaterThan(0);
});

test("line total multiplies", () => {
  expect(lineTotal(250, 4)).toBe(1000);
});
