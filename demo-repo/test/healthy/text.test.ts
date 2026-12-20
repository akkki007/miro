import { describe, expect, test } from "vitest";
import { slugify, titleCase, truncate } from "../../src/text.ts";

describe("text", () => {
  test("slugify lowercases and joins with dashes", () => expect(slugify("Tata Salt Case")).toBe("tata-salt-case"));
  test("slugify trims punctuation", () => expect(slugify("  Hello, World!  ")).toBe("hello-world"));
  test("slugify collapses repeated separators", () => expect(slugify("a -- b")).toBe("a-b"));
  test("slugify keeps digits", () => expect(slugify("Route 3")).toBe("route-3"));
  test("title case capitalises words", () => expect(titleCase("fortune oil")).toBe("Fortune Oil"));
  test("title case leaves capitals", () => expect(titleCase("ABC def")).toBe("ABC Def"));
  test("truncate keeps short strings", () => expect(truncate("short", 10)).toBe("short"));
  test("truncate adds ellipsis", () => expect(truncate("night shift agents", 8)).toBe("night s…"));
  test("truncate at exact length", () => expect(truncate("exact", 5)).toBe("exact"));
});
