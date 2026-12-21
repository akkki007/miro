import { describe, expect, test } from "vitest";
import { fetchSonarIssues, formatSonarIssues } from "./sonarIssues.ts";


describe("SonarQube issues for agent prompts", () => {
  test("queries file component keys and maps the response", async () => {
    let url = "";
    const fetchFn = (async (u: string) => {
      url = u;
      return new Response(JSON.stringify({ issues: [{ rule: "ts:S1", severity: "MAJOR", type: "BUG", message: "Bad timer", component: "proj:pkg/src/a.ts", line: 4 }] }));
    }) as unknown as typeof fetch;
    const issues = await fetchSonarIssues(["src/a.ts", "src/a.ts"], { token: "t", projectKey: "proj", pathPrefix: "pkg/", fetchFn });
    expect(decodeURIComponent(url)).toContain("componentKeys=proj:pkg/src/a.ts&");
    expect(issues).toEqual([{ rule: "ts:S1", severity: "MAJOR", type: "BUG", message: "Bad timer", file: "src/a.ts", line: 4 }]);
    expect(formatSonarIssues(issues)).toContain("[MAJOR] src/a.ts:4 ts:S1: Bad timer");
  });

  test("never throws: no token, HTTP errors and network errors all return []", async () => {
    expect(await fetchSonarIssues(["a.ts"], { token: "", projectKey: "p" })).toEqual([]);
    expect(await fetchSonarIssues([], { token: "t", projectKey: "p" })).toEqual([]);
    const bad = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    expect(await fetchSonarIssues(["a.ts"], { token: "t", projectKey: "p", fetchFn: bad })).toEqual([]);
    const boom = (async () => { throw new Error("net"); }) as unknown as typeof fetch;
    expect(await fetchSonarIssues(["a.ts"], { token: "t", projectKey: "p", fetchFn: boom })).toEqual([]);
    expect(formatSonarIssues([])).toBe("");
  });
});
