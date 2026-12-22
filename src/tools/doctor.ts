import { callConfigFromEnv, callEnabled, checkAccountSid, checkPhoneNumber, twilioAuth, type CallConfig } from "../reporter/phoneCall.ts";
import { GIT, GH, findExecutable } from "./binaries.ts";

export type DoctorCheck = { name: string; status: "ok" | "warn" | "fail"; detail: string };

export interface DoctorOptions {
  online?: boolean;
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
  findExecutableFn?: typeof findExecutable;
  fetchFn?: typeof fetch;
}

const OPENAI_URL = "https://api.openai.com/v1";
const OPENROUTER_URL = "https://openrouter.ai/api/v1";

/** Placeholders from .env.example or a truncated copy ("sk-...here", "your-openai-key"). */
const isPlaceholder = (key: string) => /here$|^your-/i.test(key.trim());

function versionAtLeast(version: string, major: number, minor: number, patch: number): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  const actual = match.slice(1).map(Number);
  return actual[0]! > major || (actual[0] === major && (actual[1]! > minor || (actual[1] === minor && actual[2]! >= patch)));
}

/**
 * Which repos this machine can test besides Vitest and Jest (which run on this Node). Each toolchain
 * is needed only for repos of its own language, so a missing one is reported, not failed.
 */
function toolchainCheck(env: NodeJS.ProcessEnv, find: typeof findExecutable): DoctorCheck {
  const python = env.NIGHTSHIFT_PYTHON ?? find(process.platform === "win32" ? "python" : "python3", env);
  const tools: [string, boolean][] = [
    ["pytest (Python)", Boolean(env.NIGHTSHIFT_PYTHON) || (python !== "python" && python !== "python3")],
    ["Go", find("go", env) !== "go"],
    ["JUnit 5 (Java + Maven)", find("java", env) !== "java" && (Boolean(env.MAVEN_HOME) || find("mvn", env) !== "mvn")],
  ];
  const missing = tools.filter(([, ok]) => !ok).map(([name]) => name);
  const detail = `Vitest, Jest${tools.filter(([, ok]) => ok).map(([name]) => `, ${name}`).join("")}`;
  return { name: "Test frameworks", status: "ok", detail: missing.length ? `${detail}; not installed: ${missing.join(", ")}` : detail };
}

const CALL_SETTINGS = ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM", "NIGHTSHIFT_CALL_TO"] as const;
/** "+919876543210" → "+91…3210": enough to recognise, not enough to dial. */
const maskPhone = (n: string) => `${n.slice(0, 3)}…${n.slice(-4)}`;

/** The Morning Call is optional: off is fine, half set up is a warning. */
function morningCallCheck(env: NodeJS.ProcessEnv): DoctorCheck {
  const name = "Morning Call";
  const missing = CALL_SETTINGS.filter((k) => !env[k]?.trim());
  if (missing.length === CALL_SETTINGS.length) return { name, status: "ok", detail: "off (optional; set TWILIO_* and NIGHTSHIFT_CALL_TO to phone the owner after a run)" };
  if (missing.length) return { name, status: "warn", detail: `incomplete, no call will be placed; missing ${missing.join(", ")}` };
  const call = callConfigFromEnv(env) as Required<CallConfig>;
  try {
    checkAccountSid(call.accountSid);
    checkPhoneNumber(call.from, "TWILIO_FROM");
    checkPhoneNumber(call.to, "NIGHTSHIFT_CALL_TO");
  } catch (err) {
    return { name, status: "warn", detail: (err as Error).message };
  }
  return { name, status: "ok", detail: `on: calls ${maskPhone(call.to)} from ${maskPhone(call.from)}, voice ${call.voice}` };
}

/** Asks Twilio (read-only, no call placed) whether the credentials work, the number is ours, and a trial may call the owner. */
async function twilioAccessCheck(call: Required<Pick<CallConfig, "accountSid" | "authToken" | "from" | "to">>, fetchFn: typeof fetch): Promise<DoctorCheck> {
  const name = "Twilio access";
  const base = `https://api.twilio.com/2010-04-01/Accounts/${call.accountSid}`;
  const get = async (path: string) => {
    const res = await fetchFn(`${base}${path}`, { method: "GET", headers: { Authorization: twilioAuth(call) } });
    return { status: res.status, ok: res.ok, json: res.ok ? ((await res.json()) as Record<string, unknown>) : {} };
  };
  try {
    const account = await get(".json");
    if (account.status === 401) return { name, status: "fail", detail: "Twilio rejected TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN (HTTP 401)" };
    if (!account.ok) return { name, status: "warn", detail: `could not verify the Twilio credentials (HTTP ${account.status})` };
    const numbers = await get(`/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(call.from)}`);
    if (!(numbers.json.incoming_phone_numbers as unknown[] | undefined)?.length) {
      return { name, status: "fail", detail: "TWILIO_FROM is not a phone number on this Twilio account" };
    }
    if (account.json.type === "Trial") {
      const verified = await get(`/OutgoingCallerIds.json?PhoneNumber=${encodeURIComponent(call.to)}`);
      if (!(verified.json.outgoing_caller_ids as unknown[] | undefined)?.length) {
        return { name, status: "fail", detail: "a trial account can only call verified numbers; verify NIGHTSHIFT_CALL_TO in the Twilio console" };
      }
    }
    return { name, status: "ok", detail: `Twilio accepted the credentials (${account.json.type === "Trial" ? "trial" : "paid"} account); no call was placed` };
  } catch {
    return { name, status: "warn", detail: "could not reach Twilio to verify the credentials" };
  }
}

export async function runDoctor(opts: DoctorOptions = {}): Promise<DoctorCheck[]> {
  const env = opts.env ?? process.env;
  const find = opts.findExecutableFn ?? findExecutable;
  const nodeVersion = opts.nodeVersion ?? process.versions.node;
  const git = env.NIGHTSHIFT_GIT_BIN ?? (opts.env === undefined && opts.findExecutableFn === undefined ? GIT : find("git", env));
  const gh = env.NIGHTSHIFT_GH_BIN ?? (opts.env === undefined && opts.findExecutableFn === undefined ? GH : find("gh", env));
  const tirion = find("tirion", env);
  // Same key, URL and model choice as createEnvModelProvider in src/agents/provider.ts.
  const hasOpenRouter = Boolean(env.OPENROUTER_API_KEY);
  const hasOpenAI = Boolean(env.OPENAI_API_KEY);
  const key = env.OPENROUTER_API_KEY ?? env.OPENAI_API_KEY ?? env.OMEGA_MODEL_API_KEY;
  const usableKey = Boolean(key && key.trim() && !isPlaceholder(key));
  const checks: DoctorCheck[] = [
    { name: "Node", status: versionAtLeast(nodeVersion, 22, 18, 0) ? "ok" : "fail", detail: versionAtLeast(nodeVersion, 22, 18, 0) ? nodeVersion : `${nodeVersion} (requires 22.18.0 or newer)` },
    { name: "git", status: git === "git" ? "fail" : "ok", detail: git === "git" ? "not found" : "found" },
    { name: "gh", status: gh === "gh" ? "warn" : "ok", detail: gh === "gh" ? "not found (only required with --publish-prs)" : "found" },
    { name: "Tirion CLI", status: tirion === "tirion" ? "warn" : "ok", detail: tirion === "tirion" ? "not found; Fixer falls back to the Omega model agent" : "found" },
    { name: "Model API key", status: usableKey ? "ok" : "fail", detail: usableKey ? "set" : "missing, empty, or still the .env.example placeholder" },
    { name: "SONAR_TOKEN", status: env.SONAR_TOKEN?.trim() ? "ok" : "warn", detail: env.SONAR_TOKEN?.trim() ? "set" : "not set; Sonar issues are not sent to agents and the Sonar gate is skipped" },
    toolchainCheck(env, find),
    morningCallCheck(env),
  ];

  if (opts.online) {
    const call = callConfigFromEnv(env);
    if (callEnabled(call) && checks.at(-1)?.status === "ok") checks.push(await twilioAccessCheck(call, opts.fetchFn ?? fetch));
    if (!usableKey) {
      checks.push({ name: "Model API access", status: "warn", detail: "not checked because no usable model API key is set" });
    } else {
      const defaultUrl = hasOpenRouter ? OPENROUTER_URL : hasOpenAI ? OPENAI_URL : OPENROUTER_URL;
      const baseUrl = (env.OPENROUTER_BASE_URL ?? env.OPENAI_BASE_URL ?? env.OMEGA_MODEL_BASE_URL ?? defaultUrl).replace(/\/+$/, "");
      const model = env.NIGHTSHIFT_FIXER_MODEL ?? env.OMEGA_MODEL ?? (hasOpenRouter ? "anthropic/claude-sonnet-4" : "gpt-6-luna");
      try {
        const response = await (opts.fetchFn ?? fetch)(`${baseUrl}/models/${encodeURIComponent(model)}`, {
          method: "GET",
          headers: { Authorization: `Bearer ${key}` },
        });
        checks.push(response.status === 401
          ? { name: "Model API access", status: "fail", detail: "API rejected the model API key (HTTP 401)" }
          : response.ok
            ? { name: "Model API access", status: "ok", detail: "API accepted the model API key" }
            : { name: "Model API access", status: "warn", detail: `could not verify the key (HTTP ${response.status})` });
      } catch {
        checks.push({ name: "Model API access", status: "warn", detail: "could not reach the model API to verify the key" });
      }
    }
  }
  return checks;
}

export function formatDoctor(checks: DoctorCheck[]): string {
  const lines = checks.map(({ name, status, detail }) => `${status.padEnd(6)}${name}${detail ? ` ${detail}` : ""}`);
  const counts = { ok: 0, warn: 0, fail: 0 };
  for (const check of checks) counts[check.status]++;
  lines.push(`Summary: ${counts.ok} ok, ${counts.warn} warn, ${counts.fail} fail`);
  return lines.join("\n");
}
