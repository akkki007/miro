import { expect, test } from "vitest";

test("always passes", () => expect(1 + 1).toBe(2));
test("always fails", () => expect(1 + 1).toBe(3));
