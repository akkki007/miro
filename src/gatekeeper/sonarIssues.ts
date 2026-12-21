import type { SonarGateOptions } from "./sonarGate.ts";

export interface SonarIssue {
  rule: string;
  severity: string;
  type: string;
  message: string;
  file: string;
  line?: number;
}

export interface SonarIssuesOptions extends SonarGateOptions {
  /** Where the repo under test sits inside the Sonar project (e.g. "packages/api/"). Default: env SONAR_PATH_PREFIX or "". */
  pathPrefix?: string;
  /** Max issues returned (default 20). */
  limit?: number;
}

interface IssuesResponse {
  issues?: { rule: string; severity: string; type: string; message: string; component: string; line?: number }[];
}

/**
 * Fetches open SonarQube Cloud issues for specific files, so the Detective and Fixer know about
 * known problems in the code they are about to read or edit. Never throws: with no token, no files,
 * or any API failure it returns [] so the night shift keeps going.
 */
export async function fetchSonarIssues(files: string[], options: SonarIssuesOptions = {}): Promise<SonarIssue[]> {
  const token = options.token ?? process.env.SONAR_TOKEN;
  const projectKey = options.projectKey ?? process.env.SONAR_PROJECT_KEY;
  const unique = [...new Set(files.filter(Boolean))];
  if (!token || !projectKey || unique.length === 0) return [];

  const prefix = options.pathPrefix ?? process.env.SONAR_PATH_PREFIX ?? "";
  const baseUrl = (options.baseUrl ?? process.env.SONAR_HOST_URL ?? "https://sonarcloud.io").replace(/\/$/, "");
  const limit = options.limit ?? 20;
  const params = new URLSearchParams({
    componentKeys: unique.map((f) => `${projectKey}:${prefix}${f}`).join(","),
    resolved: "false",
    ps: String(limit),
    s: "SEVERITY",
    asc: "false",
  });
  if (options.pullRequest) params.set("pullRequest", options.pullRequest);
  else if (options.branch) params.set("branch", options.branch);

  try {
    const auth = Buffer.from(`${token}:`).toString("base64");
    const res = await (options.fetchFn ?? fetch)(`${baseUrl}/api/issues/search?${params}`, {
      headers: { Authorization: `Basic ${auth}`, Accept: "application/json" },
    });
    if (!res.ok) return [];
    const body = (await res.json()) as IssuesResponse;
    return (body.issues ?? []).slice(0, limit).map((i) => ({
      rule: i.rule,
      severity: i.severity,
      type: i.type,
      message: i.message,
      file: i.component.slice(i.component.indexOf(":") + 1 + prefix.length),
      line: i.line,
    }));
  } catch {
    return [];
  }
}

/** Compact text block for agent prompts. Empty string when there is nothing to say. */
export function formatSonarIssues(issues: SonarIssue[]): string {
  if (issues.length === 0) return "";
  const rows = issues.map((i) => `- [${i.severity}] ${i.file}${i.line ? `:${i.line}` : ""} ${i.rule}: ${i.message}`);
  return [
    "Open SonarQube issues in these files (fix the flaky test without introducing new ones, and prefer a fix that also resolves a related issue):",
    ...rows,
  ].join("\n");
}
