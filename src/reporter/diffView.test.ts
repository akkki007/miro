import { describe, expect, test } from "vitest";
import { diffHtml, parseDiff } from "./diffView.ts";

const DIFF = [
  "diff --git a/src/cart.ts b/src/cart.ts",
  "index 1111111..2222222 100644",
  "--- a/src/cart.ts",
  "+++ b/src/cart.ts",
  "@@ -3,4 +3,4 @@ export function createCart() {",
  "   items: [],",
  "-  add(x) { items.push(x) }",
  "+  add(x) { this.items.push(x) }",
  "--- a line that starts like a header",
  "+++ and one that adds a header look-alike",
  " }",
  "diff --git a/test/cart.test.ts b/test/cart.test.ts",
  "--- a/test/cart.test.ts",
  "+++ b/test/cart.test.ts",
  "@@ -10 +10,2 @@",
  " test('book', async () => {",
  "+  const cart = createCart();",
].join("\n");

describe("parseDiff", () => {
  test("splits files, numbers lines and counts changes", () => {
    const [cart, spec] = parseDiff(DIFF);
    expect(cart?.path).toBe("src/cart.ts");
    expect(cart?.lines.map((l) => [l.kind, l.no])).toEqual([
      ["hunk", undefined],
      ["ctx", 3],
      ["del", 4],
      ["add", 4],
      ["del", 5],
      ["add", 5],
      ["ctx", 6],
    ]);
    expect(cart?.lines[0]?.text).toBe("export function createCart() {");
    // Inside a hunk, "---" and "+++" lines are content, not file headers.
    expect(cart?.lines[4]?.text).toBe("-- a line that starts like a header");
    expect([cart?.added, cart?.removed]).toEqual([2, 2]);
    expect(spec?.path).toBe("test/cart.test.ts");
    expect(spec?.lines.at(-1)).toEqual({ kind: "add", text: "  const cart = createCart();", no: 11 });
  });

  test("reads a diff without a git header, and ignores text that is not a diff", () => {
    expect(parseDiff("--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b")[0]).toMatchObject({ path: "x.ts", added: 1, removed: 1 });
    expect(parseDiff("no diff here")).toEqual([]);
  });
});

describe("diffHtml", () => {
  test("escapes code and cuts long diffs with a note", () => {
    const html = diffHtml("--- a/x.ts\n+++ b/x.ts\n@@ -1,3 +1,3 @@\n-<script>a()</script>\n+b\n c\n d", 3);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;a()&lt;/script&gt;");
    expect(html).toContain('<span class="a">+1</span> <span class="d">−1</span>');
    expect(html).toContain("2 more lines on the branch");
  });

  test("says so when no diff was recorded", () => {
    expect(diffHtml(undefined)).toContain("No diff was recorded for this fix.");
  });
});
