/**
 * The two-way Morning Call: a small HTTP server that Twilio calls back while the owner is on the
 * phone. It serves only /voice/* routes, answers only requests Twilio signed with the account's
 * auth token, and only for calls Miro itself placed (the CallSid must be in a run's call.json, and
 * the run is found from there, never from the request). The web app is a separate server and is
 * never exposed.
 *
 *   /voice/answer   the briefing, then the keypad menu
 *   /voice/menu     1 repeat · 2 text me the report link · 3 ask a question · 9 approve the fixes
 *   /voice/ask      a spoken question, answered from this run's files only
 *   /voice/pin      the approval PIN (3 wrong tries lock approval for the call)
 *   /voice/confirm  1 approve · 2 cancel
 *   /voice/health   GET, unsigned: "ok", so a tunnel can be checked
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { DEFAULT_VOICE, type CallConfig } from "../reporter/phoneCall.ts";
import { approvalSentence, type ApprovalRecord } from "../reporter/morningReport.ts";
import { readJson, writeJsonAtomic } from "../runner/runState.ts";
import { createLogger, type Logger } from "../tools/log.ts";
import { briefingFor } from "../workflow/callNow.ts";
import { approveNightShift, loadRunOutcomes, pipelinePaths, type ApproveOutcome } from "../workflow/nightshift.ts";
import { isShift } from "../workflow/shift.ts";
import { answerQuestion, runContext, type AnswerFn } from "./answer.ts";
import { sendReportLinkOnce } from "./sms.ts";
import { validTwilioSignature } from "./twilioSignature.ts";
import type { VoiceConfig } from "./config.ts";

export interface VoiceServerOptions {
  stateDir: string;
  logDir: string;
  reportsDir: string;
  /** Twilio settings: the auth token checks signatures; the numbers send the SMS. */
  call: CallConfig;
  voice: VoiceConfig & { publicUrl: string };
  /** Answers spoken questions (key 3). Without it, key 3 says questions are off. */
  answer?: AnswerFn;
  /** Where the report can be opened from a phone (NIGHTSHIFT_REPORT_BASE_URL). */
  reportLink?: (runId: string, localPath: string) => string;
  /** Answers the approval gate; default `approveNightShift` on this machine's state. */
  approve?: (runId: string, decision: { approved: boolean; by: string; via: "phone" }) => Promise<ApproveOutcome>;
  maxQuestions?: number;
  answerTimeoutMs?: number;
  /** How long a call waits for an approval before saying it continues in the background. */
  approveWaitMs?: number;
  now?: () => Date;
}

/** Per-call progress, kept on disk next to the run so a server restart mid-call loses nothing. */
interface CallSession {
  questions: number;
  pinTries: number;
  locked: boolean;
  pinOk: boolean;
}

const MAX_BODY = 16 * 1024;
const SPEECH_LANGUAGE = "en-IN";
const CALL_SID = /^CA[0-9a-fA-F]{32}$/;

const xml = (s: string): string =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");

class Refused extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readForm(req: IncomingMessage): Promise<Record<string, string>> {
  const type = req.headers["content-type"] ?? "";
  if (!type.includes("application/x-www-form-urlencoded")) throw new Refused(415, "Expected a Twilio form post");
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Refused(413, "Request too large");
    chunks.push(chunk as Buffer);
  }
  return Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
}

const samePin = (given: string, pin: string): boolean => {
  const a = Buffer.from(given.padEnd(16, "#"));
  const b = Buffer.from(pin.padEnd(16, "#"));
  return a.length === b.length && timingSafeEqual(a, b) && given.length === pin.length;
};

export function createVoiceServer(opts: VoiceServerOptions): Server {
  const { publicUrl, pin } = opts.voice;
  const authToken = opts.call.authToken ?? "";
  const voice = opts.call.voice ?? DEFAULT_VOICE;
  const maxQuestions = opts.maxQuestions ?? 8;
  const now = opts.now ?? (() => new Date());
  const approve =
    opts.approve ?? ((runId, decision) => approveNightShift(runId, { stateDir: opts.stateDir, logDir: opts.logDir, reportsDir: opts.reportsDir, now }, decision));
  const runsDir = join(opts.stateDir, "runs");
  const callRuns = new Map<string, string>();

  /** The run a call belongs to, from the call.json files Miro wrote when it placed the call. */
  const runForCall = (callSid: string): string | undefined => {
    if (!CALL_SID.test(callSid)) return undefined;
    const known = callRuns.get(callSid);
    if (known) return known;
    if (!existsSync(runsDir)) return undefined;
    for (const runId of readdirSync(runsDir)) {
      const dir = join(runsDir, runId);
      let files: string[];
      try {
        files = readdirSync(dir).filter((f) => /^call(-[\w-]+)?\.json$/.test(f));
      } catch {
        continue;
      }
      for (const f of files) {
        try {
          if (readJson<{ callSid?: string }>(join(dir, f)).callSid === callSid) {
            callRuns.set(callSid, runId);
            return runId;
          }
        } catch {
          // A half-written file is not a match.
        }
      }
    }
    return undefined;
  };

  const sessionFile = (runId: string, callSid: string) => join(pipelinePaths(opts.stateDir, runId).dir, "voice", `${callSid}.json`);
  const loadSession = (runId: string, callSid: string): CallSession => {
    const file = sessionFile(runId, callSid);
    return existsSync(file) ? readJson<CallSession>(file) : { questions: 0, pinTries: 0, locked: false, pinOk: false };
  };
  const saveSession = (runId: string, callSid: string, s: CallSession) => {
    const file = sessionFile(runId, callSid);
    mkdirSync(join(file, ".."), { recursive: true });
    writeJsonAtomic(file, s);
  };

  // ---------- TwiML ----------
  const say = (text: string) => `<Say voice="${xml(voice)}">${xml(text)}</Say>`;
  const action = (path: string) => xml(`${publicUrl}${path}`);
  const respond = (...verbs: string[]) => `<?xml version="1.0" encoding="UTF-8"?><Response>${verbs.join("")}</Response>`;
  const goodbye = () => `${say("Goodbye.")}<Hangup/>`;
  const keys = (path: string, digits: number, prompt: string) =>
    `<Gather input="dtmf" numDigits="${digits}" timeout="7" action="${action(path)}" method="POST">${say(prompt)}</Gather>`;
  const listen = (prompt: string) =>
    `<Gather input="speech" language="${SPEECH_LANGUAGE}" speechTimeout="auto" timeout="6" action="${action("/voice/ask")}" method="POST">${say(prompt)}</Gather>`;
  const toMenu = () => `<Redirect method="POST">${action("/voice/menu")}</Redirect>`;

  /** What key 9 would approve, or why it cannot. */
  const approvalState = (runId: string): { ok: true; fixes: number } | { ok: false; why: string } => {
    if (!pin) return { ok: false, why: "Approving by phone is turned off. Approve in the Miro app instead." };
    if (isShift(opts.stateDir, runId)) return { ok: false, why: "This was an overnight shift. Approve each of its hunts in the Miro app." };
    const dir = pipelinePaths(opts.stateDir, runId).dir;
    const decided = join(dir, "approval.json");
    if (existsSync(decided)) return { ok: false, why: `This run was already decided. ${approvalSentence(readJson<ApprovalRecord>(decided))}` };
    const checkpoint = pipelinePaths(opts.stateDir, runId).pipelineCheckpoint;
    const waiting = existsSync(checkpoint) && (JSON.parse(readFileSync(checkpoint, "utf8")) as { checkpoint?: { phase?: string } }).checkpoint?.phase === "waiting";
    if (!waiting) return { ok: false, why: "This run is not waiting for approval." };
    return { ok: true, fixes: loadRunOutcomes(opts.stateDir, runId).outcomes.filter((o) => o.status === "fixed").length };
  };

  const menu = (runId: string) => {
    const a = approvalState(runId);
    const nine = a.ok ? ` Press 9 to approve ${approvable(a.fixes)}.` : "";
    return `${keys("/voice/menu", 1, `Press 1 to hear the briefing again. Press 2 to get the report link by text. Press 3 to ask me a question.${nine} Or just hang up.`)}${goodbye()}`;
  };

  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  /** What key 9 approves: the fixes, or the run when nothing needed fixing. */
  function approvable(fixes: number): string {
    if (fixes === 0) return "the run";
    return fixes === 1 ? "the verified fix" : `the ${fixes} verified fixes`;
  }

  // ---------- Routes ----------
  async function handle(path: string, form: Record<string, string>, runId: string, callSid: string, log: Logger): Promise<string> {
    const session = loadSession(runId, callSid);
    switch (path) {
      case "/voice/answer": {
        log.append({ type: "voice.answered", runId, callSid });
        let briefing: string;
        try {
          briefing = briefingFor(opts.stateDir, opts.logDir, runId);
        } catch {
          briefing = "Good morning. This is Miro. The night's report is not ready yet.";
        }
        return respond(`<Pause length="1"/>`, say(briefing), menu(runId));
      }
      case "/voice/menu": {
        const digit = form.Digits ?? "";
        if (digit) log.append({ type: "voice.key", runId, callSid, key: digit === "9" ? "9 (approve)" : digit });
        if (!digit) return respond(menu(runId));
        if (digit === "1") return respond(`<Redirect method="POST">${action("/voice/answer")}</Redirect>`);
        if (digit === "2") return respond(say(await textLink(runId, log)), menu(runId));
        if (digit === "3") {
          if (!opts.answer) return respond(say("Questions are turned off on this call."), menu(runId));
          return respond(listen("Ask me anything about last night."), toMenu());
        }
        if (digit === "9") {
          const a = approvalState(runId);
          if (!a.ok) return respond(say(a.why), menu(runId));
          if (session.locked) return respond(say("Approval is locked for this call after three wrong PINs."), menu(runId));
          return respond(keys("/voice/pin", pin!.length, `To approve, enter your ${pin!.length} digit PIN.`), toMenu());
        }
        return respond(say("Sorry, I didn't get that."), menu(runId));
      }
      case "/voice/ask": {
        if (!opts.answer) return respond(toMenu());
        const question = (form.SpeechResult ?? "").trim().slice(0, 500);
        if (!question) return respond(listen("I didn't catch that. Ask again, or stay quiet to go back to the menu."), toMenu());
        if (session.questions >= maxQuestions) {
          log.append({ type: "voice.question_limit", runId, callSid, limit: maxQuestions });
          return respond(say("That's all the questions I can take on one call. The full report has the rest."), goodbye());
        }
        saveSession(runId, callSid, { ...session, questions: session.questions + 1 });
        log.append({ type: "voice.question", runId, callSid, question });
        const result = await answerQuestion(opts.answer, question, runContext(opts.stateDir, opts.logDir, runId), opts.answerTimeoutMs);
        log.append({ type: "voice.answer", runId, callSid, outcome: result.outcome, answer: result.text, ...(result.error ? { error: result.error } : {}) });
        return respond(say(result.text), listen("Anything else? Ask, or stay quiet to go back to the menu."), toMenu());
      }
      case "/voice/pin": {
        if (!pin || session.locked) return respond(menu(runId));
        const digits = form.Digits ?? "";
        if (!digits) return respond(menu(runId));
        if (!samePin(digits, pin)) {
          const tries = session.pinTries + 1;
          const locked = tries >= 3;
          saveSession(runId, callSid, { ...session, pinTries: tries, locked });
          log.append({ type: locked ? "voice.pin_locked" : "voice.pin_wrong", runId, callSid, tries });
          if (locked) return respond(say("Wrong PIN. Approval is now locked for this call."), menu(runId));
          return respond(keys("/voice/pin", pin.length, "Wrong PIN. Try again."), toMenu());
        }
        saveSession(runId, callSid, { ...session, pinOk: true });
        log.append({ type: "voice.pin_ok", runId, callSid });
        const a = approvalState(runId);
        if (!a.ok) return respond(say(a.why), menu(runId));
        return respond(keys("/voice/confirm", 1, `Press 1 to approve ${approvable(a.fixes)}. Press 2 to cancel.`), toMenu());
      }
      case "/voice/confirm": {
        if (!session.pinOk) return respond(menu(runId));
        const digit = form.Digits ?? "";
        if (digit !== "1") {
          log.append({ type: "voice.approve_cancelled", runId, callSid });
          return respond(say("Cancelled. Nothing was approved."), menu(runId));
        }
        return respond(...(await approveByPhone(runId, callSid, log)));
      }
      default:
        throw new Refused(404, "Not found");
    }
  }

  async function textLink(runId: string, log: Logger): Promise<string> {
    const local = join(opts.reportsDir, `${runId}.html`);
    const link = opts.reportLink?.(runId, local) ?? local;
    if (!/^https:\/\//.test(link)) return "There's no public link to the report yet. It's in the Miro app.";
    const result = await sendReportLinkOnce({ statePath: join(pipelinePaths(opts.stateDir, runId).dir, "sms.json"), config: opts.call, link, log, runId, now });
    if (result.state === "sent") return "I've texted you the link to the report.";
    if (result.state === "skipped" && result.reason.startsWith("already")) return "I already texted you the link.";
    return "Sorry, I couldn't send the text. The report is in the Miro app.";
  }

  async function approveByPhone(runId: string, callSid: string, log: Logger): Promise<string[]> {
    log.append({ type: "voice.approve", runId, callSid });
    const pending = approve(runId, { approved: true, by: "the owner", via: "phone" }).then(
      (r) => ({ r }),
      (err: unknown) => ({ err: err instanceof Error ? err.message : String(err) }),
    );
    let timer: NodeJS.Timeout | undefined;
    const waited = await Promise.race([
      pending,
      new Promise<"slow">((resolve) => {
        timer = setTimeout(() => resolve("slow"), opts.approveWaitMs ?? 8_000);
      }),
    ]);
    clearTimeout(timer);
    if (waited === "slow") {
      void pending.then((p) => log.append({ type: "voice.approve_finished", runId, callSid, ...("err" in p ? { error: p.err } : { status: p.r.status }) }));
      return [say("I'm approving the fixes now. It will show in the report in a minute. Merging is up to you in GitHub."), goodbye()];
    }
    if ("err" in waited) {
      log.append({ type: "voice.approve_failed", runId, callSid, error: waited.err });
      return [say("Sorry, I couldn't approve the fixes. Please approve them in the Miro app."), goodbye()];
    }
    const r = waited.r;
    if (r.status === "already_decided") return [say(`This run was already decided. ${approvalSentence(r.approval)}`), goodbye()];
    if (r.status === "succeeded") {
      const what = r.fixed === 0 ? "The run is approved." : `${plural(r.fixed, "fix is", "fixes are")} approved, and each pull request has a note.`;
      return [say(`Done. ${what} Nothing was merged; that's up to you in GitHub.`), goodbye()];
    }
    log.append({ type: "voice.approve_failed", runId, callSid, error: r.status });
    return [say("Sorry, the approval did not go through. Please check the Miro app."), goodbye()];
  }

  return createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://voice.local");
    const reply = (status: number, type: string, body: string) => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      res.end(body);
    };
    if (req.method === "GET" && url.pathname === "/voice/health") return reply(200, "text/plain", "ok");
    if (req.method !== "POST" || !url.pathname.startsWith("/voice/")) return reply(404, "text/plain", "Not found");
    void (async () => {
      const form = await readForm(req);
      // Twilio signs the exact URL it called: the public tunnel address plus this path.
      if (!validTwilioSignature(authToken, `${publicUrl}${url.pathname}${url.search}`, form, req.headers["x-twilio-signature"] as string | undefined)) {
        throw new Refused(403, "Bad signature");
      }
      const callSid = form.CallSid ?? "";
      const runId = runForCall(callSid);
      if (!runId) throw new Refused(403, "Unknown call");
      const log = createLogger(join(opts.logDir, `${runId}.jsonl`), now);
      reply(200, "text/xml", await handle(url.pathname, form, runId, callSid, log));
    })().catch((err: unknown) => {
      if (err instanceof Refused) return reply(err.status, "text/plain", err.message);
      // Something broke mid-call: say so instead of Twilio's "application error".
      reply(200, "text/xml", `<?xml version="1.0" encoding="UTF-8"?><Response>${say("Sorry, something went wrong. The report is in the Miro app.")}<Hangup/></Response>`);
    });
  });
}
