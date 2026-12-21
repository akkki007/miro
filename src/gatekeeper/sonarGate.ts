export type SonarStatus = "OK" | "WARN" | "ERROR" | "NONE" | "SKIPPED";

export interface SonarCondition {
  status: string;
  metricKey: string;
  actualValue?: string;
  errorThreshold?: string;
}

export interface SonarGateResult {
  passed: boolean;
  status: SonarStatus;
  projectKey: string;
  conditions: SonarCondition[];
  reason: string;
}

export interface SonarGateOptions {
  projectKey?: string;
  token?: string;
  branch?: string;
  pullRequest?: string;
  baseUrl?: string;
  /** When true, missing token or non-OK status fails the gate. Default: false when token is absent. */
  requireSonar?: boolean;
  fetchFn?: typeof fetch;
}

interface SonarApiResponse {
  projectStatus?: {
    status?: string;
    conditions?: SonarCondition[];
  };
}

/**
 * Checks the SonarQube Cloud (or SonarQube Server) quality gate status for the
 * project/branch/PR. Gracefully reports SKIPPED if no token is configured and
 * `requireSonar` is not forced.
 */
export async function checkSonarGate(options: SonarGateOptions = {}): Promise<SonarGateResult> {
  const projectKey = options.projectKey ?? process.env.SONAR_PROJECT_KEY ?? "akkki007_miro";
  const token = options.token ?? process.env.SONAR_TOKEN;
  const baseUrl = (options.baseUrl ?? process.env.SONAR_HOST_URL ?? "https://sonarcloud.io").replace(/\/$/, "");
  const requireSonar = options.requireSonar ?? Boolean(token);

  if (!token) {
    return {
      passed: !requireSonar,
      status: "SKIPPED",
      projectKey,
      conditions: [],
      reason: requireSonar
        ? "SONAR_TOKEN is required but not set."
        : "SONAR_TOKEN not set; SonarQube quality gate check skipped.",
    };
  }

  const params = new URLSearchParams({ projectKey });
  if (options.pullRequest) params.set("pullRequest", options.pullRequest);
  else if (options.branch) params.set("branch", options.branch);

  const url = `${baseUrl}/api/qualitygates/project_status?${params.toString()}`;
  const fetchFn = options.fetchFn ?? fetch;

  try {
    const auth = Buffer.from(`${token}:`).toString("base64");
    const response = await fetchFn(url, {
      headers: {
        Authorization: `Basic ${auth}`,
        Accept: "application/json",
      },
    });
    if (!response.ok) {
      return {
        passed: false,
        status: "ERROR",
        projectKey,
        conditions: [],
        reason: `SonarQube API returned HTTP ${response.status}.`,
      };
    }
    const body = (await response.json()) as SonarApiResponse;
    const rawStatus = body.projectStatus?.status ?? "NONE";
    const status: SonarStatus =
      rawStatus === "OK" || rawStatus === "WARN" || rawStatus === "ERROR" || rawStatus === "NONE"
        ? rawStatus
        : "ERROR";
    const conditions = body.projectStatus?.conditions ?? [];
    const passed = status === "OK";
    return {
      passed,
      status,
      projectKey,
      conditions,
      reason: passed
        ? `SonarQube quality gate passed (OK) for ${projectKey}.`
        : `SonarQube quality gate status is ${status} for ${projectKey}.`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      passed: false,
      status: "ERROR",
      projectKey,
      conditions: [],
      reason: `SonarQube quality gate request failed: ${message}`,
    };
  }
}
