import { createHash } from "node:crypto";
import type { FlakinessStat } from "./flakiness.ts";

export interface FlakyGroup {
  /** Stable id derived from the fingerprint key: `g-<8 hex>`. */
  groupId: string;
  key: string;
  /** The member with the highest failure rate: the Detective diagnoses it, with the others as evidence. */
  lead: string;
  /** Test ids, lead first. */
  members: string[];
}

// A plain or fully qualified type: "TypeError", "org.opentest4j.AssertionFailedError".
const ERROR_TYPE = /^\s*([\w$.]*(?:Error|Exception))\b/;

/** Message with the values that differ from run to run taken out. */
function normalizeMessage(line: string): string {
  return line
    .replace(/^\s*[\w$.]*(?:Error|Exception)\s*:\s*/, "")
    .replace(/(?:file:\/\/\/?)?(?:[A-Za-z]:)?(?:[\\/][\w.%@~-]+){2,}/g, "<path>")
    .replace(/:\d+:\d+/g, "")
    .replace(/'[^']*'|"[^"]*"|`[^`]*`/g, "<str>")
    .replace(/\b\d+(?:\.\d+)?/g, "<n>")
    .replace(/\[[^[\]]*\]/g, "[…]")
    .replace(/\{[^{}]*\}/g, "{…}")
    .replace(/\s+/g, " ")
    .trim();
}

// Java frame: "at com.example.Cart.add(Cart.java:12)". Frames of the JDK and test libraries are skipped.
const JAVA_FRAME = /^at\s+([\w$.]+)\.[\w$<>]+\(([\w$]+\.(?:java|kt)):\d+\)$/;
const JAVA_LIBRARY = /^(?:java|javax|jdk|sun|org\.junit|org\.opentest4j|org\.apache\.maven|org\.assertj|org\.hamcrest)\./;

/** The first stack frame outside node_modules, Node internals and Java libraries, as a repo-relative file without line:col. */
function firstOwnFrame(lines: string[], testFile: string): string {
  for (const raw of lines) {
    const line = raw.trim();
    if (!line.startsWith("at ")) continue;
    const java = JAVA_FRAME.exec(line);
    if (java) {
      if (JAVA_LIBRARY.test(java[1]!)) continue;
      return testFile.endsWith(`/${java[2]}`) ? testFile : java[2]!;
    }
    // "at fn (file:line:col)" or "at file:line:col"
    const open = line.lastIndexOf("(");
    const location = open === -1 ? line.slice(3) : line.slice(open + 1).replace(/\)$/, "");
    const parts = location.split(":");
    if (parts.length < 3) continue;
    const path = parts.slice(0, -2).join(":");
    let file = path.replace(/^file:\/\/\/?/, "");
    try {
      file = decodeURIComponent(file);
    } catch {
      // keep it as written
    }
    file = file.split("\\").join("/");
    if (file.includes("/node_modules/") || file.startsWith("node:")) continue;
    if (testFile && file.endsWith(`/${testFile}`)) return testFile;
    return file.split("/").slice(-2).join("/");
  }
  return testFile;
}

/**
 * Failure fingerprint: the error type, the message with quoted values, numbers, paths and
 * line:col stripped, and the first stack frame outside library code (else the test file).
 * Two tests with the same fingerprint very likely fail for the same reason.
 */
export function fingerprint(sampleFailure: string | undefined, testFile: string): string {
  const lines = (sampleFailure ?? "").split("\n");
  const first = lines[0] ?? "";
  const type = ERROR_TYPE.exec(first)?.[1] ?? "Error";
  return `${type} | ${normalizeMessage(first)} | ${firstOwnFrame(lines.slice(1), testFile)}`;
}

const groupIdFor = (key: string) => `g-${createHash("sha1").update(key).digest("hex").slice(0, 8)}`;

/**
 * Groups flaky tests that share a fingerprint. Keeps the input order (flakiest first), so each
 * group's lead is its flakiest member. A test with no recorded failure message stays alone.
 */
export function groupFlaky(flaky: FlakinessStat[]): FlakyGroup[] {
  const groups = new Map<string, FlakyGroup>();
  for (const stat of flaky) {
    const testFile = stat.id.split("::")[0] ?? "";
    const key = stat.sampleFailure ? fingerprint(stat.sampleFailure, testFile) : `no-failure | ${stat.id}`;
    const group = groups.get(key);
    if (group) group.members.push(stat.id);
    else groups.set(key, { groupId: groupIdFor(key), key, lead: stat.id, members: [stat.id] });
  }
  return [...groups.values()];
}
