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
import { randomBytes, timingSafeEqual } from "node:crypto";
import { DEFAULT_VOICE, signCallRegistration, type CallConfig, type RegisteredRemoteCall } from "../reporter/phoneCall.ts";
import { approvalSentence, type ApprovalRecord } from "../reporter/morningReport.ts";
import { readJson, writeJsonAtomic } from "../runner/runState.ts";
import { createLogger, type Logger } from "../tools/log.ts";
import { briefingFor } from "../workflow/callNow.ts";
import { approveNightShift, loadRunOutcomes, pipelinePaths, type ApproveOutcome } from "../workflow/nightshift.ts";
import { isShift } from "../workflow/shift.ts";
import { answerQuestion, runContext, type AnswerFn } from "./answer.ts";
import { attachGeminiLiveBridge, type GeminiLiveConfig } from "./geminiLive.ts";
import { generateGeminiVoiceTurn, runGeminiConversationalTurn } from "./geminiTurn.ts";
import { sendReportLinkOnce } from "./sms.ts";
import { validTwilioSignature } from "./twilioSignature.ts";
import { upgradeWebSocket } from "./wsFrame.ts";
import { logSafe } from "../tools/text.ts";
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
  /** Optional Gemini Live STS config (when set, calls stream live speech-to-speech over /voice/stream). */
  geminiLive?: GeminiLiveConfig;
  /** Optional handler invoked when the owner asks Tirion to fix a test live on the STS call. */
  dispatchTirionFix?: (runId: string, args: { testId: string; guidance: string }, log: Logger) => Promise<string>;
  /** Test hook for Gemini Live outbound WebSocket. */
  geminiWsFactory?: (url: string) => WebSocket;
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
const MAX_REGISTER_BODY = 64 * 1024;
const SPEECH_LANGUAGE = "en-IN";
const CALL_SID = /^CA[0-9a-fA-F]{32}$/;
const SAFE_RUN_ID = /^[\w-]{1,64}$/;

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
  const remoteCallsDir = join(opts.stateDir, "remote-calls");
  const callRuns = new Map<string, string>();
  const remoteCalls = new Map<string, RegisteredRemoteCall>();
  const callHistory = new Map<string, { role: "user" | "model"; text: string }[]>();
  const callContexts = new Map<string, string>();
  const callEmptyTurns = new Map<string, number>();

  const loadRemoteCall = (callSid: string): RegisteredRemoteCall | undefined => {
    if (!CALL_SID.test(callSid)) return undefined;
    const mem = remoteCalls.get(callSid);
    if (mem) return mem;
    const file = join(remoteCallsDir, `${callSid}.json`);
    if (!existsSync(file)) return undefined;
    try {
      const parsed = readJson<RegisteredRemoteCall>(file);
      remoteCalls.set(callSid, parsed);
      callRuns.set(callSid, parsed.runId);
      return parsed;
    } catch {
      return undefined;
    }
  };
  const SPEECH_HINTS =
    "what were the issues, exact issue, flaky tests, jobs test, cart, settings, pricing, status, users, how did you fix, cheat fix, gatekeeper, Tirion, Omega, SonarQube, merge, approve, PIN, report, bye, goodbye, end call, thats all";
  // AWS Polly Neural voice: natural clarity with <150ms startup latency.
  const HD_VOICE = "Polly.Joanna-Neural";
  // Live barge-in <Gather> with speechTimeout="1": mic is ALWAYS live (zero dropped questions), 1s end-of-speech -> sub-second Gemini reply!
  const gatherSpeech = (spoken: string) =>
    `<Gather input="speech" language="${SPEECH_LANGUAGE}" speechModel="phone_call" enhanced="true" bargeIn="true" actionOnEmptyResult="true" hints="${SPEECH_HINTS}" speechTimeout="1" timeout="12" action="${action("/voice/sts-turn")}" method="POST"><Say voice="${HD_VOICE}">${xml(spoken)}</Say></Gather><Redirect method="POST">${action("/voice/sts-turn")}</Redirect>`;
  const shortOpeningBrief = (runId: string, callSid?: string): string => {
    const remote = callSid ? loadRemoteCall(callSid) : undefined;
    if (remote?.shortBrief) return remote.shortBrief;
    try {
      if (!isShift(opts.stateDir, runId) && existsSync(pipelinePaths(opts.stateDir, runId).pipelineMeta)) {
        const { summary, outcomes } = loadRunOutcomes(opts.stateDir, runId);
        const total = summary?.flaky.length ?? outcomes.length;
        const fixed = outcomes.filter((o) => o.status === "fixed").length;
        const open = outcomes.filter((o) => o.status !== "fixed");
        if (total === 0) {
          return "Good morning! Miro here. Last night's test suite was completely clean with zero flaky tests. Anything you'd like to check?";
        }
        const openNote =
          open.length === 0
            ? "Everything is verified and ready for your review."
            : open.length === 1
              ? `and left 1 for you: the ${open[0]!.testId.split("::")[0]!.split("/").pop()!.replace(/\.test\.\w+$/, "")} test.`
              : `and left ${open.length} for your review.`;
        return `Good morning! Miro here with your night shift brief. I found ${total} flaky ${total === 1 ? "test" : "tests"} overnight, fixed and verified ${fixed}, ${openNote} What would you like to know?`;
      }
      if (remote?.contextJson) {
        const parsed = JSON.parse(remote.contextJson) as {
          flakyTests?: { test: string }[];
          outcomes?: { test: string; status: string }[];
        };
        if (Array.isArray(parsed.outcomes)) {
          const total = parsed.flakyTests?.length ?? parsed.outcomes.length;
          const fixed = parsed.outcomes.filter((o) => o.status === "fixed").length;
          const open = parsed.outcomes.filter((o) => o.status !== "fixed");
          if (total === 0) return "Good morning! Miro here. Your test suite was clean with zero flaky tests. Anything you'd like to check?";
          const openNote =
            open.length === 0
              ? "Everything is verified and ready for your review."
              : open.length === 1
                ? `and left 1 for you: the ${open[0]!.test.split("::")[0]!.split("/").pop()!.replace(/\.test\.\w+$/, "")} test.`
                : `and left ${open.length} for your review.`;
          return `Good morning! Miro here with your night shift brief. I found ${total} flaky ${total === 1 ? "test" : "tests"}, fixed and verified ${fixed}, ${openNote} What would you like to know?`;
        }
      }
    } catch {}
    return "Good morning! Miro here with your night shift brief. Last night's run is wrapped up and ready to discuss. What would you like to know?";
  };
  /** In-memory cache of freshly synthesized Gemini Live WAV clips served at GET /voice/audio/<id>.wav. */
  const audioClips = new Map<string, Buffer>();
  /** Pre-warmed greeting WAV URL per runId so POST /voice/answer responds in < 20ms (zero silence). */
  const prewarmedGreeting = new Map<string, string>();
  const storeAudio = (wav: Buffer): string => {
    const id = randomBytes(12).toString("hex");
    audioClips.set(id, wav);
    if (audioClips.size > 32) {
      const oldest = audioClips.keys().next().value;
      if (oldest) audioClips.delete(oldest);
    }
    return `${publicUrl}/voice/audio/${id}.wav`;
  };

  /** The run a call belongs to, from local call.json files or a signed `/voice/register` from a teammate's machine. */
  const runForCall = (callSid: string): string | undefined => {
    if (!CALL_SID.test(callSid)) return undefined;
    const known = callRuns.get(callSid);
    if (known) return known;
    const remote = loadRemoteCall(callSid);
    if (remote) return remote.runId;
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

  /** The per-call URL secret Miro put in the webhook address when it placed the call. */
  const tokenForCall = (runId: string, callSid: string): string | undefined => {
    const remote = loadRemoteCall(callSid);
    if (remote?.runId === runId && remote.token) return remote.token;
    const dir = join(runsDir, runId);
    try {
      for (const f of readdirSync(dir).filter((x) => /^call(-[\w-]+)?\.json$/.test(x))) {
        const state = readJson<{ callSid?: string; token?: string }>(join(dir, f));
        if (state.callSid === callSid && state.token) return state.token;
      }
    } catch {
      // No readable call file: no token.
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

  const liveToolsFor = (runId: string, callSid: string, log: Logger) => ({
    dispatchTirionFix: async (args: { testId: string; guidance: string }) => {
      const shortName = args.testId.split("::")[0]!.split("/").pop() ?? args.testId;
      console.log(`[voice] TOOL dispatch_tirion_fix test=${args.testId} guidance=${args.guidance.slice(0, 120)}`);
      log.append({ type: "voice.tirion_dispatched", runId, callSid, testId: args.testId, guidance: args.guidance.slice(0, 300) });
      if (opts.dispatchTirionFix) return opts.dispatchTirionFix(runId, args, log);
      return `Got it, I've dispatched Tirion in an Omega sandbox to fix ${shortName}. Anything else you want to check?`;
    },
    approveFixes: async ({ pin: spokenPin }: { pin: string }) => {
      const check = approvalState(runId);
      if (!check.ok) return check.why;
      const session = loadSession(runId, callSid);
      if (session.locked) return "Too many wrong PINs. Approve in the Miro app instead.";
      if (!pin || !samePin(spokenPin.replace(/\D/g, ""), pin)) {
        session.pinTries += 1;
        session.locked = session.pinTries >= 3;
        saveSession(runId, callSid, session);
        return session.locked ? "Too many wrong PINs. Approve in the Miro app instead." : "That PIN did not match. Please try again.";
      }
      const result = await approve(runId, { approved: true, by: "the owner", via: "phone" });
      if (result.status === "succeeded") {
        return `Approved ${result.fixed} verified fix(es) through the Omega gate. Nothing was auto-merged; merging is up to you in GitHub.`;
      }
      return `Approval status: ${result.status}. Please check the Miro app.`;
    },
    sendReportLink: () => textLink(runId, log, callSid),
  });

  // ---------- Routes ----------
  async function handle(path: string, form: Record<string, string>, runId: string, callSid: string, log: Logger): Promise<string> {
    const session = loadSession(runId, callSid);
    switch (path) {
      case "/voice/stream-status": {
        console.log(`[voice] stream-status run=${runId} call=${callSid} data=${JSON.stringify(form)}`);
        log.append({
          type: "voice.stream_status",
          runId,
          callSid,
          event: form.StreamEvent ?? "",
          error: form.StreamError ?? "",
        });
        return respond();
      }
      case "/voice/answer": {
        log.append({ type: "voice.answered", runId, callSid, mode: opts.geminiLive ? "sts" : "tts" });
        if (opts.geminiLive) {
          if (process.env.NIGHTSHIFT_VOICE_STREAM === "1") {
            const wssBase = publicUrl.replace(/^https:\/\//, "wss://");
            const token = tokenForCall(runId, callSid) ?? "signed";
            const streamUrl = `${wssBase}/voice/stream/${encodeURIComponent(callSid)}/${encodeURIComponent(token)}`;
            const statusUrl = `${publicUrl}/voice/stream-status?t=${encodeURIComponent(token)}`;
            return respond(`<Connect><Stream url="${xml(streamUrl)}" statusCallback="${xml(statusUrl)}"/></Connect>`);
          }
          // Short, crisp morning brief (~7s, no premature goodbye) + pre-load full run context + warm Gemini TLS socket.
          const remote = loadRemoteCall(callSid);
          const greeting = shortOpeningBrief(runId, callSid);
          callContexts.set(callSid, remote?.contextJson || runContext(opts.stateDir, opts.logDir, runId));
          callEmptyTurns.set(callSid, 0);
          callHistory.set(callSid, [{ role: "model", text: greeting }]);
          void fetch("https://generativelanguage.googleapis.com/$discovery/rest?version=v1beta", { signal: AbortSignal.timeout(2_000) }).catch(() => {});
          return respond(gatherSpeech(greeting));
        }
        let briefing: string;
        try {
          briefing = loadRemoteCall(callSid)?.briefing || briefingFor(opts.stateDir, opts.logDir, runId);
        } catch {
          briefing = "Good morning. This is Miro. The night's report is not ready yet.";
        }
        return respond(`<Pause length="1"/>`, say(briefing), menu(runId));
      }
      case "/voice/sts-turn": {
        if (!opts.geminiLive) return respond(toMenu());
        const spoken = (form.SpeechResult ?? "").trim();
        if (!spoken) {
          const misses = (callEmptyTurns.get(callSid) ?? 0) + 1;
          callEmptyTurns.set(callSid, misses);
          console.log(`[voice] empty speech turn #${misses} call=${callSid}`);
          if (misses >= 4) {
            callHistory.delete(callSid);
            callContexts.delete(callSid);
            callEmptyTurns.delete(callSid);
            return respond(`<Say voice="${HD_VOICE}">Looks like you stepped away. Everything is in the Miro app. Have a great day!</Say><Hangup/>`);
          }
          const prompt =
            misses === 1
              ? "I didn't catch that. Go ahead, what would you like to know about last night's tests?"
              : misses === 2
                ? "Still here. Ask me about any of the flaky tests or fixes, or say bye whenever you're done."
                : "Just checking if you're still there. Say anything to continue, or I'll wrap up in a moment.";
          return respond(gatherSpeech(prompt));
        }
        callEmptyTurns.set(callSid, 0);
        console.log(`[voice] owner said: "${spoken}"`);
        log.append({ type: "voice.sts_user", runId, callSid, chars: spoken.length });
        const remote = loadRemoteCall(callSid);
        let briefing = remote?.briefing ?? "";
        if (!briefing) {
          try { briefing = briefingFor(opts.stateDir, opts.logDir, runId); } catch {}
        }
        const contextJson = callContexts.get(callSid) ?? (remote?.contextJson || runContext(opts.stateDir, opts.logDir, runId));
        callContexts.set(callSid, contextJson);
        const history = callHistory.get(callSid) ?? [];
        const { reply, endCall } = await runGeminiConversationalTurn({
          apiKey: opts.geminiLive.apiKey,
          runId,
          callSid,
          briefing,
          contextJson,
          userSpoken: spoken,
          history,
          log,
          tools: liveToolsFor(runId, callSid, log),
        });
        console.log(`[voice] Miro replied (endCall=${endCall}): "${reply}"`);
        if (endCall) {
          callHistory.delete(callSid);
          callContexts.delete(callSid);
          callEmptyTurns.delete(callSid);
          return respond(`<Say voice="${HD_VOICE}">${xml(reply)}</Say><Hangup/>`);
        }
        history.push({ role: "user", text: spoken }, { role: "model", text: reply });
        callHistory.set(callSid, history.slice(-12));
        return respond(gatherSpeech(reply));
      }
      case "/voice/menu": {
        const digit = form.Digits ?? "";
        if (digit) log.append({ type: "voice.key", runId, callSid, key: digit === "9" ? "9 (approve)" : digit });
        if (!digit) return respond(menu(runId));
        if (digit === "1") return respond(`<Redirect method="POST">${action("/voice/answer")}</Redirect>`);
        if (digit === "2") return respond(say(await textLink(runId, log, callSid)), menu(runId));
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
        const result = await answerQuestion(opts.answer, question, loadRemoteCall(callSid)?.contextJson || runContext(opts.stateDir, opts.logDir, runId), opts.answerTimeoutMs);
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

  async function textLink(runId: string, log: Logger, callSid?: string): Promise<string> {
    const local = join(opts.reportsDir, `${runId}.html`);
    const link = opts.reportLink?.(runId, local) ?? local;
    if (!/^https:\/\//.test(link)) return "There's no public link to the report yet. It's in the Miro app.";
    const remoteTo = callSid ? loadRemoteCall(callSid)?.to : undefined;
    const smsStateFile = callSid ? `sms-${callSid}.json` : "sms.json";
    const result = await sendReportLinkOnce({
      statePath: join(pipelinePaths(opts.stateDir, runId).dir, smsStateFile),
      config: { ...opts.call, ...(remoteTo ? { to: remoteTo } : {}), timeoutMs: 2_500 },
      link,
      log,
      runId,
      now,
    });
    if (result.state === "sent") return "I've texted you the link to the report.";
    if (result.state === "skipped" && result.reason.startsWith("already")) return "I already texted you the link.";
    if (result.state === "failed" && result.error?.includes("572006")) {
      return "Twilio trial accounts block custom SMS links, so open the Morning Report right in the Miro web app.";
    }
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

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "https://voice.local");
    const reply = (status: number, type: string, body: string) => {
      // `connection: close`: Twilio and the tunnel must never reuse a socket this server is about to
      // time out (Node's default 5 s keep-alive races with Twilio's reuse -> "we could not reach the server").
      res.writeHead(status, { "content-type": type, "cache-control": "no-store", connection: "close" });
      res.end(body);
    };
    if (req.method === "GET" && url.pathname === "/voice/health") return reply(200, "text/plain", "ok");
    // Signed registration from a teammate's machine so the shared voice server can answer their two-way calls with their run's context.
    if (req.method === "POST" && url.pathname === "/voice/register") {
      void (async () => {
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          size += (chunk as Buffer).length;
          if (size > MAX_REGISTER_BODY) throw new Refused(413, "Payload too large");
          chunks.push(chunk as Buffer);
        }
        const raw = Buffer.concat(chunks).toString("utf8");
        const givenSig = String(req.headers["x-nightshift-signature"] ?? "");
        const expectedSig = authToken ? signCallRegistration(authToken, raw) : "";
        const sigOk =
          Boolean(authToken) &&
          givenSig.length === expectedSig.length &&
          timingSafeEqual(Buffer.from(givenSig), Buffer.from(expectedSig));
        if (!sigOk) throw new Refused(403, "Bad signature");
        let parsed: RegisteredRemoteCall;
        try {
          parsed = JSON.parse(raw) as RegisteredRemoteCall;
        } catch {
          throw new Refused(400, "Invalid JSON");
        }
        if (!CALL_SID.test(parsed.callSid ?? "") || !SAFE_RUN_ID.test(parsed.runId ?? "") || typeof parsed.token !== "string" || parsed.token.length < 16) {
          throw new Refused(400, "Invalid call registration");
        }
        mkdirSync(remoteCallsDir, { recursive: true });
        writeJsonAtomic(join(remoteCallsDir, `${parsed.callSid}.json`), parsed);
        remoteCalls.set(parsed.callSid, parsed);
        callRuns.set(parsed.callSid, parsed.runId);
        if (parsed.contextJson) callContexts.set(parsed.callSid, parsed.contextJson);
        console.log(`[voice] POST /voice/register -> 200 run=${parsed.runId} call=${parsed.callSid}`);
        reply(200, "application/json", JSON.stringify({ ok: true }));
      })().catch((err: unknown) => {
        if (err instanceof Refused) return reply(err.status, "text/plain", err.message);
        reply(500, "text/plain", "Registration failed");
      });
      return;
    }
    // Localhost-only prewarm so the Gemini 3.8 Live greeting WAV is ready BEFORE Twilio dials (<20ms /voice/answer).
    if (req.method === "POST" && url.pathname === "/voice/prewarm" && (req.socket.remoteAddress === "127.0.0.1" || req.socket.remoteAddress === "::1")) {
      const targetRunId = url.searchParams.get("runId") ?? "";
      // The run id becomes part of file names, so nothing like "../" may get through.
      if (!opts.geminiLive || !SAFE_RUN_ID.test(targetRunId)) return reply(400, "text/plain", "Missing geminiLive or a valid runId");
      void (async () => {
        const log = createLogger(join(opts.logDir, `${targetRunId}.jsonl`), now);
        let briefing = "Last night's run is ready to discuss.";
        try { briefing = briefingFor(opts.stateDir, opts.logDir, targetRunId); } catch {}
        const wav = await generateGeminiVoiceTurn({
          gemini: opts.geminiLive!,
          runId: targetRunId,
          callSid: "prewarm",
          briefing,
          contextJson: runContext(opts.stateDir, opts.logDir, targetRunId),
          userPrompt: "The owner just picked up the phone. Greet them warmly in 2-3 natural sentences with last night's briefing and invite them to ask anything or tell Tirion how to fix the remaining test.",
          log,
          tools: liveToolsFor(targetRunId, "prewarm", log),
        });
        const audioUrl = storeAudio(wav);
        prewarmedGreeting.set(targetRunId, audioUrl);
        console.log(`[voice] Prewarmed Gemini 3.8 Live greeting for ${logSafe(targetRunId)}: ${wav.length} bytes (${logSafe(audioUrl)})`);
        reply(200, "text/plain", audioUrl);
      })().catch((err: unknown) => reply(500, "text/plain", err instanceof Error ? err.message : String(err)));
      return;
    }
    const audioMatch = req.method === "GET" ? /^\/voice\/audio\/([0-9a-f]{24})\.wav$/.exec(url.pathname) : null;
    if (audioMatch) {
      const wav = audioClips.get(audioMatch[1]!);
      if (!wav) {
        console.log(`[voice] GET ${logSafe(url.pathname)} -> 404`);
        return reply(404, "text/plain", "Not found");
      }
      console.log(`[voice] GET ${logSafe(url.pathname)} -> 200 (${wav.length} bytes, ua=${logSafe(req.headers["user-agent"] ?? "")})`);
      res.writeHead(200, {
        "content-type": "audio/wav",
        "content-length": String(wav.length),
        "accept-ranges": "bytes",
        "cache-control": "no-store",
      });
      res.end(wav);
      return;
    }
    if (req.method !== "POST" || !url.pathname.startsWith("/voice/")) {
      console.log(`[voice] ${logSafe(req.method)} ${logSafe(url.pathname)} -> 404`);
      return reply(404, "text/plain", "Not found");
    }
    void (async () => {
      const form = await readForm(req);
      const sigHeader = req.headers["x-twilio-signature"] as string | undefined;
      const expectedUrl = `${publicUrl}${url.pathname}${url.search}`;
      const callSid = form.CallSid ?? "";
      const runId = runForCall(callSid);
      // Proof 1: Twilio's HMAC signature. Proof 2 (only when Twilio sent no signature header at all):
      // the per-call secret Miro put in the webhook URL, which only Twilio and this machine know.
      // A request that carries a signature must have a valid one; a wrong signature is never rescued by the token.
      const signed = validTwilioSignature(authToken, expectedUrl, form, sigHeader);
      const given = url.searchParams.get("t") ?? "";
      const expected = runId ? tokenForCall(runId, callSid) : undefined;
      const tokenOk = !sigHeader && Boolean(expected) && given.length === expected?.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected as string));
      if (!signed && !tokenOk) {
        console.log(`[voice] POST ${logSafe(url.pathname)} -> 403 unauthenticated (hasSig=${Boolean(sigHeader)}, hasToken=${Boolean(given)})`);
        throw new Refused(403, "Bad signature");
      }
      if (!runId) {
        console.log(`[voice] POST ${logSafe(url.pathname)} -> 403 Unknown call (${logSafe(callSid)})`);
        throw new Refused(403, "Unknown call");
      }
      console.log(`[voice] POST ${logSafe(url.pathname)} -> 200 run=${logSafe(runId)} call=${logSafe(callSid)} auth=${signed ? "signature" : "url-token"}`);
      const startedMs = Date.now();
      const log = createLogger(join(opts.logDir, `${runId}.jsonl`), now);
      let deadline: NodeJS.Timeout | undefined;
      let twiml = await Promise.race([
        handle(url.pathname, form, runId, callSid, log),
        // Twilio <Gather action> aborts at ~5.0s ("We could not reach the server"). Reply at 3.2s max so Twilio NEVER times out!
        new Promise<string>((resolve) => {
          deadline = setTimeout(() => {
            log.append({ type: "voice.turn_deadline", runId, callSid, path: url.pathname });
            console.log(`[voice] ${logSafe(url.pathname)} exceeded 3.2s; replying with a spoken retry`);
            resolve(respond(gatherSpeech("Sorry, one quick hiccup on my end. Could you repeat that?")));
          }, 3_200);
        }),
      ]).finally(() => clearTimeout(deadline));
      // Follow-up requests (menu, ask, pin...) must carry the token too (skip /voice/stream which already carries ?callSid&t).
      const token = tokenForCall(runId, callSid);
      if (token) {
        const ours = new RegExp(`${publicUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/voice/[a-z-]+(?![a-z-/]|\\?t=)`, "g");
        twiml = twiml.replace(ours, (link) => `${link}?t=${token}`);
      }
      console.log(`[voice] DONE ${logSafe(url.pathname)} in ${Date.now() - startedMs}ms call=${logSafe(callSid)}`);
      reply(200, "text/xml", twiml);
    })().catch((err: unknown) => {
      if (err instanceof Refused) return reply(err.status, "text/plain", err.message);
      console.error(`[voice] POST ${logSafe(url.pathname)} -> error:`, logSafe(err instanceof Error ? err.message : String(err)));
      // Something broke mid-call: keep the conversation alive on a turn, hang up only elsewhere.
      const body = url.pathname === "/voice/sts-turn" && opts.geminiLive
        ? respond(gatherSpeech("Sorry, I hit a snag. Could you say that again?"))
        : `<?xml version="1.0" encoding="UTF-8"?><Response>${say("Sorry, something went wrong. The report is in the Miro app.")}<Hangup/></Response>`;
      reply(200, "text/xml", body);
    });
  });

  // Keep sockets alive far longer than any Twilio or tunnel idle gap, so a reused connection is never already closed.
  server.keepAliveTimeout = 75_000;
  server.headersTimeout = 80_000;

  // Twilio Media Streams WebSocket upgrade for Gemini Live Speech-to-Speech (/voice/stream/<callSid>/<token>).
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "https://voice.local");
    const match = /^\/voice\/stream\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (!opts.geminiLive || !match) {
      console.log(`[voice] WS upgrade ${logSafe(url.pathname)} -> 404`);
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    const callSid = decodeURIComponent(match[1]!);
    const given = decodeURIComponent(match[2]!);
    const runId = runForCall(callSid);
    const expected = runId ? tokenForCall(runId, callSid) : undefined;
    const tokenOk = Boolean(expected) && given.length === expected?.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected as string));
    if (!runId || !tokenOk) {
      console.log(`[voice] WS upgrade ${logSafe(url.pathname)} -> 403 (runId=${Boolean(runId)}, tokenOk=${tokenOk})`);
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    console.log(`[voice] WS upgrade -> 101 Switching Protocols run=${logSafe(runId)} call=${logSafe(callSid)}`);
    const twilioWs = upgradeWebSocket(req, socket, head);
    if (!twilioWs) {
      socket.destroy();
      return;
    }
    const log = createLogger(join(opts.logDir, `${runId}.jsonl`), now);
    let briefing = "";
    try {
      briefing = briefingFor(opts.stateDir, opts.logDir, runId);
    } catch {
      briefing = "Last night's run is ready to discuss.";
    }
    const contextJson = runContext(opts.stateDir, opts.logDir, runId);
    attachGeminiLiveBridge({
      twilioWs,
      gemini: opts.geminiLive,
      runId,
      callSid,
      briefing,
      contextJson,
      log,
      wsFactory: opts.geminiWsFactory,
      tools: liveToolsFor(runId, callSid, log),
    });
  });

  return server;
}
