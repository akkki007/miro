import { describe, expect, test } from "vitest";
import type { Logger } from "../tools/log.ts";
import { pcmToWav, runGeminiConversationalTurn } from "./geminiTurn.ts";

const noopLog = (): { log: Logger; events: Record<string, unknown>[] } => {
  const events: Record<string, unknown>[] = [];
  return {
    events,
    log: { path: "test.jsonl", append: (e) => events.push(e) },
  };
};

describe("geminiTurn", () => {
  test("instant zero-API farewell handles goodbye phrases in 0 roundtrips", async () => {
    const { log, events } = noopLog();
    let called = false;
    const res = await runGeminiConversationalTurn({
      apiKey: "unused",
      runId: "r1",
      callSid: "CA1",
      briefing: "brief",
      contextJson: "{}",
      userSpoken: "No, that's all!",
      tools: {
        dispatchTirionFix: async () => "",
        approveFixes: async () => "",
        sendReportLink: async () => "",
      },
      log,
      fetchFn: (async () => {
        called = true;
        throw new Error("should not call fetch");
      }) as unknown as typeof fetch,
    });
    expect(called).toBe(false);
    expect(res).toEqual({ reply: "Alright, have a great day!", endCall: true });
    expect(events).toContainEqual(expect.objectContaining({ type: "voice.sts_tool", tool: "end_call" }));
  });

  test("fails over automatically on HTTP 429 and strips markdown from spoken answer", async () => {
    const { log } = noopLog();
    const tried: string[] = [];
    const res = await runGeminiConversationalTurn({
      apiKey: "k",
      runId: "r1",
      callSid: "CA1",
      briefing: "Found 2 flaky tests.",
      contextJson: JSON.stringify({ outcomes: [{ test: "cart.test.ts", status: "fixed" }] }),
      userSpoken: "What were the issues?",
      history: [{ role: "model", text: "Good morning!" }],
      tools: {
        dispatchTirionFix: async () => "",
        approveFixes: async () => "",
        sendReportLink: async () => "",
      },
      log,
      fetchFn: (async (url: string | URL) => {
        const u = String(url);
        tried.push(u);
        if (tried.length === 1) return new Response("rate limited", { status: 429 });
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "I fixed **`cart.test.ts`** cleanly." }] } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });
    expect(tried.length).toBe(2);
    expect(res).toEqual({ reply: "I fixed cart.test.ts cleanly.", endCall: false });
  });

  test("executes live tool calls (dispatch_tirion_fix, approve_fixes, send_report_link, end_call)", async () => {
    const { log } = noopLog();
    const tools = {
      dispatchTirionFix: async (a: { testId: string; guidance: string }) => `Dispatched ${a.testId}: ${a.guidance}`,
      approveFixes: async (a: { pin: string }) => `Approved with ${a.pin}`,
      sendReportLink: async () => "Sent SMS link",
    };

    const callWithTool = (name: string, args: Record<string, unknown>) =>
      runGeminiConversationalTurn({
        apiKey: "k",
        runId: "r1",
        callSid: "CA1",
        briefing: "b",
        contextJson: "{}",
        userSpoken: "do action",
        tools,
        log,
        fetchFn: (async () =>
          new Response(JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { name, args } }] } }] }), {
            status: 200,
          })) as unknown as typeof fetch,
      });

    expect(await callWithTool("dispatch_tirion_fix", { testId: "jobs.test.ts", guidance: "fix timer" })).toEqual({
      reply: "Dispatched jobs.test.ts: fix timer",
      endCall: false,
    });
    expect(await callWithTool("approve_fixes", { pin: "4826" })).toEqual({ reply: "Approved with 4826", endCall: false });
    expect(await callWithTool("send_report_link", {})).toEqual({ reply: "Sent SMS link", endCall: false });
    expect(await callWithTool("end_call", { farewell: "Talk soon!" })).toEqual({ reply: "Talk soon!", endCall: true });
  });

  test("pcmToWav writes a valid 44-byte RIFF WAVE header", () => {
    const pcm = Buffer.alloc(160);
    const wav = pcmToWav(pcm, 8_000);
    expect(wav.length).toBe(204);
    expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(wav.readUInt32LE(24)).toBe(8_000);
    expect(wav.readUInt32LE(40)).toBe(160);
  });
});
