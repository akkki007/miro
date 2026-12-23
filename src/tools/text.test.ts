import { describe, expect, it } from "vitest";
import { fencedBlock, logSafe, trimChar, trimEndChar } from "./text.ts";

describe("trimChar", () => {
  it("removes the character from both ends only", () => {
    expect(trimChar("--a-b--", "-")).toBe("a-b");
    expect(trimChar("a-b", "-")).toBe("a-b");
  });
  it("handles empty and all-trimmed input", () => {
    expect(trimChar("", "-")).toBe("");
    expect(trimChar("----", "-")).toBe("");
  });
  it("stays fast on a long run with no other character", () => {
    const long = "-".repeat(200_000);
    expect(trimChar(`${long}x${long}`, "-")).toBe("x");
  });
});

describe("trimEndChar", () => {
  it("removes the character from the end only", () => {
    expect(trimEndChar("https://api.example.com//", "/")).toBe("https://api.example.com");
    expect(trimEndChar("/a/", "/")).toBe("/a");
    expect(trimEndChar("abc", "/")).toBe("abc");
    expect(trimEndChar("///", "/")).toBe("");
  });
});

describe("fencedBlock", () => {
  it("returns the body of a json fence", () => {
    expect(fencedBlock('text\n```json\n{"a":1}\n```\nmore')).toBe('{"a":1}');
    expect(fencedBlock('```JSON {"a":1}```')).toBe('{"a":1}');
  });
  it("returns the body of a plain fence", () => {
    expect(fencedBlock("```\n{ }\n```")).toBe("{ }");
  });
  it("is undefined without a complete fence", () => {
    expect(fencedBlock('{"a":1}')).toBeUndefined();
    expect(fencedBlock('```json {"a":1}')).toBeUndefined();
  });
  it("stays fast on a long unclosed fence", () => {
    expect(fencedBlock(`\`\`\`${" ".repeat(200_000)}`)).toBeUndefined();
  });
});

describe("logSafe", () => {
  it("keeps logged text on one line", () => {
    expect(logSafe("run-1")).toBe("run-1");
    expect(logSafe("a\r\nfake: line")).toBe("a  fake: line");
    expect(logSafe("tab\there\u2028x")).toBe("tab here x");
    expect(logSafe(undefined)).toBe("undefined");
  });
});
