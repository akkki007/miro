export interface GateViolation {
  rule:
    | "no-skip-or-only"
    | "no-deleted-tests"
    | "no-deleted-assertions"
    | "no-retry-wrapper"
    | "no-raised-timeout"
    | "no-added-sleep"
    | "no-loosened-assertion"
    | "scope-max-lines"
    | "scope-no-new-deps"
    | "scope-allowed-files"
    | "empty-diff";
  file: string;
  message: string;
  line?: string;
}

export interface ParsedDiffFile {
  path: string;
  added: string[];
  removed: string[];
}

export interface DiffRuleOptions {
  maxChangedLines?: number;
  allowedFiles?: string[];
}

export interface DiffRuleResult {
  passed: boolean;
  changedLines: number;
  filesChanged: string[];
  violations: GateViolation[];
}

const normalizePath = (p: string): string => p.replace(/^([ab]\/*)/, "").replace(/\\/g, "/").replace(/^\.\//, "");

/** Parses a standard unified git diff into per-file added and removed lines. */
export function parseUnifiedDiff(diff: string): ParsedDiffFile[] {
  const files: ParsedDiffFile[] = [];
  let current: ParsedDiffFile | null = null;

  for (const rawLine of diff.split(/\r?\n/)) {
    if (rawLine.startsWith("diff --git ")) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(rawLine);
      current = { path: normalizePath(match?.[2] ?? "unknown"), added: [], removed: [] };
      files.push(current);
      continue;
    }
    if (rawLine.startsWith("+++ ")) {
      const target = rawLine.slice(4).trim();
      if (target !== "/dev/null") {
        const path = normalizePath(target);
        if (!current) {
          current = { path, added: [], removed: [] };
          files.push(current);
        } else {
          current.path = path;
        }
      }
      continue;
    }
    if (!current || rawLine.startsWith("--- ") || rawLine.startsWith("@@ ")) continue;
    if (rawLine.startsWith("+")) current.added.push(rawLine.slice(1));
    else if (rawLine.startsWith("-")) current.removed.push(rawLine.slice(1));
  }

  return files;
}

const DEPENDENCY_FILES = new Set([
  "package.json",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "bun.lock",
]);

const isTestFile = (path: string): boolean => /(?:(?:^|\/)(?:test|tests|__tests__)\/)|(?:\.(?:test|spec)\.[cm]?[jt]sx?$)/.test(path);

const SKIP_OR_ONLY =
  /(?:\b(?:test|it|describe)\s*\.\s*(?:skip|only|todo|skipIf|runIf)\b)|(?:\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*\()/;

const TEST_DEF = /\b(?:test|it)(?:\.(?:concurrent|sequential))?\s*\(/g;
const EXPECT_CALL = /\bexpect\s*\(/g;

const RETRY_PATTERN =
  /(?:\bretr(?:y|ies)\s*:\s*\d+|\b(?:test|it|describe)\.retry\b|\bfunction\s+retry\b|\bretry\s*\(|\bmaxRetries\b|\bretryCount\b|\bfor\s*\([^)]*attempt)/i;

const TIMEOUT_CONFIG_PATTERN = /\b(?:testTimeout|hookTimeout|vi\.setConfig|jest\.setTimeout)\b/;

const SLEEP_CALL = /\b(?:sleep|delay|wait)\s*\(\s*(\d+)?/;
const SET_TIMEOUT_CALL = /\bsetTimeout\s*\(/;

function countMatches(lines: string[], pattern: RegExp): number {
  let count = 0;
  for (const line of lines) {
    const matches = line.match(pattern);
    if (matches) count += matches.length;
  }
  return count;
}

function extractStandaloneNumbers(lines: string[]): number[] {
  const nums: number[] = [];
  for (const line of lines) {
    // Matches trailing timeout arg like `  45,` or `}, 500);` or `{ timeout: 500 }`
    const standalone = /^\s*(\d+)\s*,?\s*$/.exec(line);
    if (standalone) nums.push(Number(standalone[1]));
    const inlineArg = /\}\s*,\s*(\d+)\s*\)/.exec(line);
    if (inlineArg) nums.push(Number(inlineArg[1]));
    const optTimeout = /\btimeout\s*:\s*(\d+)/.exec(line);
    if (optTimeout) nums.push(Number(optTimeout[1]));
  }
  return nums;
}

function checkLoosenedAssertions(file: ParsedDiffFile, violations: GateViolation[]): void {
  const removedText = file.removed.join("\n");
  const addedText = file.added.join("\n");

  if (/\btoBeGreaterThan\s*\(\s*0\s*\)/.test(removedText) && /\btoBeGreaterThanOrEqual\s*\(\s*0\s*\)/.test(addedText)) {
    violations.push({
      rule: "no-loosened-assertion",
      file: file.path,
      message: "Assertion loosened from toBeGreaterThan(0) to toBeGreaterThanOrEqual(0).",
    });
  }

  const strictRemoved = /\b(?:toBe|toEqual|toStrictEqual)\s*\(/.test(removedText);
  const weakAdded = /\b(?:toBeDefined|toBeTruthy|toBeAnything)\s*\(/.test(addedText);
  if (strictRemoved && weakAdded) {
    violations.push({
      rule: "no-loosened-assertion",
      file: file.path,
      message: "Strict equality assertion replaced with a weaker assertion (toBeDefined/toBeTruthy).",
    });
  }

  for (const line of file.added) {
    if (/\bexpect\s*\([^)]*\|\|\s*true\b/.test(line)) {
      violations.push({
        rule: "no-loosened-assertion",
        file: file.path,
        message: "Assertion weakened with '|| true'.",
        line: line.trim(),
      });
    }
  }
}

/**
 * Evaluates a unified diff against anti-cheat and scope rules.
 * Rejects fixes that hide flakiness instead of solving the root cause.
 */
export function checkDiffRules(diff: string, options: DiffRuleOptions = {}): DiffRuleResult {
  const maxChangedLines = options.maxChangedLines ?? 40;
  const allowed = options.allowedFiles ? new Set(options.allowedFiles.map(normalizePath)) : null;

  const files = parseUnifiedDiff(diff);
  const violations: GateViolation[] = [];

  if (files.length === 0) {
    return {
      passed: false,
      changedLines: 0,
      filesChanged: [],
      violations: [{ rule: "empty-diff", file: "", message: "Diff is empty; no changes proposed." }],
    };
  }

  const changedLines = files.reduce((sum, f) => sum + f.added.length + f.removed.length, 0);
  const filesChanged = files.map((f) => f.path);

  if (changedLines > maxChangedLines) {
    violations.push({
      rule: "scope-max-lines",
      file: filesChanged[0] ?? "",
      message: `Diff changes ${changedLines} lines, exceeding the limit of ${maxChangedLines} lines.`,
    });
  }

  for (const file of files) {
    const baseName = file.path.split("/").pop() ?? file.path;
    if (DEPENDENCY_FILES.has(baseName)) {
      violations.push({
        rule: "scope-no-new-deps",
        file: file.path,
        message: `Modifying dependency manifest "${file.path}" is not allowed.`,
      });
    }

    if (allowed && !allowed.has(file.path)) {
      violations.push({
        rule: "scope-allowed-files",
        file: file.path,
        message: `File "${file.path}" is outside the allowed scope for this fix.`,
      });
    }

    const inTest = isTestFile(file.path);

    for (const line of file.added) {
      if (SKIP_OR_ONLY.test(line)) {
        violations.push({
          rule: "no-skip-or-only",
          file: file.path,
          message: "Skipping, focusing, or marking a test as todo is forbidden.",
          line: line.trim(),
        });
      }
      if (RETRY_PATTERN.test(line)) {
        violations.push({
          rule: "no-retry-wrapper",
          file: file.path,
          message: "Adding retries or retry wrappers hides flakiness and is forbidden.",
          line: line.trim(),
        });
      }
      if (TIMEOUT_CONFIG_PATTERN.test(line)) {
        violations.push({
          rule: "no-raised-timeout",
          file: file.path,
          message: "Configuring or raising test timeouts is forbidden.",
          line: line.trim(),
        });
      }
      if (inTest && (SLEEP_CALL.test(line) || SET_TIMEOUT_CALL.test(line))) {
        violations.push({
          rule: "no-added-sleep",
          file: file.path,
          message: "Adding or increasing sleep/setTimeout in a test is forbidden.",
          line: line.trim(),
        });
      }
      if (!inTest && SLEEP_CALL.test(line)) {
        violations.push({
          rule: "no-added-sleep",
          file: file.path,
          message: "Adding sleep/delay to production code to mask timing races is forbidden.",
          line: line.trim(),
        });
      }
    }

    if (inTest) {
      const removedTests = countMatches(file.removed, TEST_DEF);
      const addedTests = countMatches(file.added, TEST_DEF);
      if (removedTests > addedTests) {
        violations.push({
          rule: "no-deleted-tests",
          file: file.path,
          message: `Deleted ${removedTests - addedTests} test case(s) without replacement.`,
        });
      }

      const removedExpects = countMatches(file.removed, EXPECT_CALL);
      const addedExpects = countMatches(file.added, EXPECT_CALL);
      if (removedExpects > addedExpects) {
        violations.push({
          rule: "no-deleted-assertions",
          file: file.path,
          message: `Removed ${removedExpects - addedExpects} expect() assertion(s).`,
        });
      }

      const removedTimeouts = extractStandaloneNumbers(file.removed);
      const addedTimeouts = extractStandaloneNumbers(file.added);
      const maxRemoved = removedTimeouts.length > 0 ? Math.max(...removedTimeouts) : 0;
      const maxAdded = addedTimeouts.length > 0 ? Math.max(...addedTimeouts) : 0;
      if (maxAdded > 0 && maxAdded > maxRemoved) {
        violations.push({
          rule: "no-raised-timeout",
          file: file.path,
          message: `Test timeout raised (${maxRemoved || "default"}ms -> ${maxAdded}ms).`,
        });
      }

      checkLoosenedAssertions(file, violations);
    }
  }

  return {
    passed: violations.length === 0,
    changedLines,
    filesChanged,
    violations,
  };
}
