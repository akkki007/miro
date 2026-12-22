import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { tool, type ToolDefinition } from "@future-agi/omega-core";
import { DEPENDENCY_FILES } from "../gatekeeper/diffRules.ts";

const MAX_READ_BYTES = 16_384;
// Installed dependencies and build output of every supported stack, never worth reading.
const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "coverage", ".nightshift",
  ".venv", "venv", "__pycache__", ".pytest_cache", "target", ".gradle", "vendor",
]);
const FORBIDDEN_WRITE_BASENAMES = DEPENDENCY_FILES;

/**
 * Resolves a relative path strictly inside `repoDir`. Rejects absolute paths,
 * `..` escapes, and anything outside the repo root.
 */
export function safeRepoPath(repoDir: string, relPath: string): { abs: string; rel: string } {
  if (!relPath || relPath.startsWith("/") || relPath.includes("\0")) {
    throw new Error(`Invalid relative repo path: "${relPath}"`);
  }
  const root = resolve(repoDir);
  const abs = resolve(root, relPath);
  if (abs !== root && !abs.startsWith(root + sep)) {
    throw new Error(`Path "${relPath}" escapes repository root.`);
  }
  const rel = relative(root, abs).split("\\").join("/");
  return { abs, rel };
}

function walkRepo(root: string, current: string, out: string[], limit: number): void {
  if (out.length >= limit) return;
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    if (out.length >= limit) return;
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(current, entry.name);
    if (entry.isDirectory()) {
      walkRepo(root, full, out, limit);
    } else if (entry.isFile()) {
      out.push(relative(root, full).split("\\").join("/"));
    }
  }
}

/** Read-only Omega tools scoped strictly to `repoDir` (for the Detective agent). */
export function createReadOnlyRepoTools(repoDir: string): ToolDefinition[] {
  const root = resolve(repoDir);

  const listFiles = tool({
    name: "list_files",
    description: "List files in the repository under test (up to 200 files).",
    // Full JSON Schema: Omega's shorthand makes every key required and has no optional form.
    // A nullable required field is valid for OpenAI in both strict and non-strict tool calling.
    inputSchema: {
      type: "object",
      properties: { subdir: { type: ["string", "null"], description: "Directory to list, relative to the repo root; null for the root." } },
      required: ["subdir"],
      additionalProperties: false,
    },
    annotations: { readOnly: true, idempotent: true },
    execute: ({ subdir }: { subdir?: string | null }) => {
      const target = subdir ? safeRepoPath(root, subdir).abs : root;
      if (!existsSync(target) || !statSync(target).isDirectory()) {
        return { error: `Directory not found: ${subdir ?? "."}`, files: [] as string[] };
      }
      const files: string[] = [];
      walkRepo(root, target, files, 200);
      return { error: null, files: files.sort((a, b) => a.localeCompare(b)) };
    },
  });

  const readFile = tool({
    name: "read_file",
    description: "Read a UTF-8 text file inside the repository under test.",
    inputSchema: { path: "string" },
    annotations: { readOnly: true, idempotent: true },
    execute: ({ path }: { path: string }) => {
      const { abs, rel } = safeRepoPath(root, path);
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        return { error: `File not found: ${rel}`, path: rel, content: "", truncated: false };
      }
      const raw = readFileSync(abs, "utf8");
      const truncated = raw.length > MAX_READ_BYTES;
      return {
        error: null,
        path: rel,
        content: truncated ? raw.slice(0, MAX_READ_BYTES) : raw,
        truncated,
      };
    },
  });

  return [listFiles, readFile];
}

/**
 * Write tool for the Fixer agent, strictly scoped to `allowedFiles` inside
 * `repoDir` and blocking any dependency manifest edits.
 */
export function createScopedWriteTool(
  repoDir: string,
  allowedFiles: string[],
  onWrite?: (relPath: string) => void,
): ToolDefinition {
  const root = resolve(repoDir);
  const allowed = new Set(allowedFiles.map((f) => safeRepoPath(root, f).rel));

  return tool({
    name: "write_file",
    description: "Overwrite an allowed file in the repository under test with a minimal fix.",
    inputSchema: { path: "string", content: "string" },
    execute: ({ path, content }: { path: string; content: string }) => {
      const { abs, rel } = safeRepoPath(root, path);
      const base = rel.split("/").pop() ?? rel;
      if (FORBIDDEN_WRITE_BASENAMES.has(base)) {
        throw new Error(`Editing dependency manifest "${rel}" is forbidden.`);
      }
      if (!allowed.has(rel)) {
        throw new Error(`File "${rel}" is not in allowedFiles: ${[...allowed].join(", ")}`);
      }
      if (typeof content !== "string" || content.length === 0) {
        throw new Error("File content must be a non-empty string.");
      }
      writeFileSync(abs, content, "utf8");
      onWrite?.(rel);
      return { written: rel, bytes: Buffer.byteLength(content, "utf8") };
    },
  });
}
