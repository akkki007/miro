# Bonus things: the Morning Call

Plan for the extra features that make Miro stand out: an AI agent that **phones you in the
morning**, tells you what happened overnight, answers questions about the run, and lets you
approve the fixes from your phone.

**Deadline: Wed Dec 23, 11:59 PM IST.** Everything here is optional. The required items in
[SUBMISSION.md](SUBMISSION.md) come first: the 6-hour run log, a passing SonarQube gate on `main`,
the pull-the-plug test and the demo video. If time runs short, stop at a cut line (see
[Build order](#build-order-and-cut-lines)) and ship what works.

## Progress

| Phase | Status |
|---|---|
| 1.1 Briefing text | ✅ `src/reporter/voiceBriefing.ts` (+ tests) |
| 1.2 Twilio client | ✅ `src/reporter/phoneCall.ts` (+ tests, fake Twilio in `src/reporter/testHelpers.ts`) |
| 1.3 Omega step + Caller role | ✅ `call_owner` in the hunt, `call_shift_owner` in the shift; one call across a resume (workflow test) |
| 1.4 `nightshift call`, `--no-call`, doctor, docs | ✅ except the "📞 call placed" line in the report: the report is written *before* the call step, so it can't know yet. Skipped on purpose |
| 1.5 Real phone test | ⬜ needs the Twilio number and verified caller ID; step-by-step in [Morning-Call-Setup.md](Morning-Call-Setup.md) |
| 2.0 Voice server + public URL | ✅ `src/voice/server.ts`, `npm run voice` (127.0.0.1:4175, only `/voice/*`); every request needs a valid Twilio signature and a CallSid Miro placed. The call is two-way only when `<public URL>/voice/health` answers, else one-way as before. Doctor checks the settings, and the tunnel with `--online` |
| 2.1 Keypad menu | ✅ 1 repeat · 2 SMS · 3 question · 9 approve; per-call state in `runs/<id>/voice/<CallSid>.json` |
| 2.2 Report link by SMS | ✅ `src/voice/sms.ts`, once per run (`sms.json` before sending), only an https link (`NIGHTSHIFT_REPORT_BASE_URL`) |
| 2.3 Questions by voice | ✅ `src/voice/answer.ts`: Twilio speech (`en-IN`) → an Omega agent with **no tools** that sees only the run's files; 8 s limit, 8 questions a call |
| 2.4 Tests and hardening | ✅ 14 server tests with signed fake Twilio requests (bad/missing signature, unknown call, form-only, 16 KB cap, every key, the PIN lock, slow and failing approvals, a real phone approval through the Omega gate), plus signature (Twilio's own test vector), config, SMS and answer tests. PIN and token never logged |
| 2.5 A better voice | ⬜ stretch, not started |
| I3.1 Briefing audio | ✅ `src/reporter/briefingAudio.ts`; Omega steps `briefing_audio` (hunt) and `shift_briefing_audio` (shift) run *before* the report, so the report can show the player |
| I3.2 Player in the report | ✅ player + transcript under the headline (hunt and shift reports). Copy to the landing page's `/report/` is still a manual step |
| I3 real audio | ⬜ set `NIGHTSHIFT_BRIEFING_AUDIO=1` and run a hunt |
| I1.1 `approve` command | ✅ `approveNightShift` in `src/workflow/nightshift.ts` + `nightshift approve`. PRs get a **comment** only (no label: a label must exist in the repo first). Rejection needs `--reason` (Omega requires it) |
| I1.2 Approve by phone | ✅ key 9 → PIN (3 wrong tries lock it for the call) → "press 1" → `approveNightShift(..., { via: "phone" })`. Only for a hunt waiting at the gate; a shift says to use the app. A slow approval keeps going after the call ends |
| I1.3 Web app button | ✅ "Approve fixes" on a waiting hunt (with a confirm dialog) runs `nightshift approve --via web`; after a decision the page shows who decided |
| Real two-way test | ⬜ by a friend, following [Morning-Call-Setup.md](Morning-Call-Setup.md) |

Built by Claude Code, not Tirion (the team's choice); the README's "AI tools used" section says so.

---

## Why we are doing this

Most teams will submit the same thing: agents that work at night plus a Morning Report. Miro
already has strong agents and a strong report. The Morning Call adds a moment judges remember:
the phone rings at 7 AM, and a voice says "6 of your 7 flaky tests are fixed and verified."

Where it earns points (from the judging rules):

| Judging area | Points | How the call helps |
|---|---|---|
| How well you used Tirion | 25 | **Tirion builds the whole feature.** That is the "second feature built with Tirion" that SUBMISSION.md item 8 asks for, and we show it in the video |
| How well you used Omega | 25 | The call is a new **Omega step and agent role (Caller)**. It is checkpointed and calls only once, even after a crash and resume |
| Would a real team leave it running? | 20 | You don't have to open a laptop to know what happened. Approve by phone. Calls you only when something needs you |
| Demo video | 10 | The video opens with the phone ringing. It's memorable |
| Bonus: Best Morning Report | AirPods | A Morning Report you can **listen to** (idea 3) |
| Bonus: Best social post | Keyboard | A phone-ringing clip gets shared far more than a screenshot |

---

## Ground rules for every phase

1. **Tirion writes the code.** Paste the "Tirion prompt" from each phase into Tirion. Save each
   Tirion session id in SUBMISSION.md item 8 as proof. Review the result and fix it by hand only
   where needed.
2. **Follow the existing patterns.** The call works like `send_alert`
   ([src/reporter/webhook.ts](../src/reporter/webhook.ts)): record the attempt in a state file
   *before* the request goes out, so a resume never calls twice.
3. **No new npm packages.** Call Twilio's REST API with `fetch` and Basic auth, the way the
   webhook is posted. That keeps the dependency list short and SonarQube clean.
4. **Optional by default.** With no Twilio settings in `.env`, every new step is skipped, and the
   existing tests and the nightly GitHub Action behave as they do now.
5. **Secrets never reach a log.** The Twilio auth token, the PIN and phone numbers are masked in
   errors and logs, like the webhook URL is today.
6. **Done means:** `npm run typecheck` and `npm test` pass, new code has unit tests, and the
   SonarQube gate stays green on `main`.
7. **Don't touch the running 6-hour shift** or its clone. Build on this branch.

---

## Phase 0: Accounts and setup (about 30 minutes, done by a person)

| Step | What to do |
|---|---|
| 0.1 | Create a Twilio trial account. Note the **Account SID** and **Auth Token** |
| 0.2 | Verify your own phone number in Twilio (trial accounts can call only verified numbers) |
| 0.3 | Get a Twilio phone number (a US number is fine; it can call India) |
| 0.4 | Voice → Settings → **Geo permissions**: turn on India (or your country) |
| 0.5 | Add to `.env` (never commit it): see the block below |
| 0.6 | For Level 2 and idea 1 only: install `cloudflared` (or `ngrok`) for a public URL |

```bash
# --- Morning Call (optional) ---
TWILIO_ACCOUNT_SID=ACxxxxxxxxxxxxxxxx
TWILIO_AUTH_TOKEN=your-auth-token
TWILIO_FROM=+1xxxxxxxxxx          # your Twilio number
NIGHTSHIFT_CALL_TO=+91xxxxxxxxxx   # the phone to call, E.164 format
# Level 2 / idea 1 only:
# NIGHTSHIFT_VOICE_PUBLIC_URL=https://<random>.trycloudflare.com
# NIGHTSHIFT_CALL_PIN=482913       # 6 digits, for approving by phone
```

Trial account limits to know:
- Before your message plays, Twilio plays its own "trial account" notice and asks you to press a
  key. Keep that in mind when you record the video.
- There is about $15 of free credit, which is plenty for testing.
- SMS from a US number to Indian phones can be filtered (Indian DLT rules). If SMS doesn't
  arrive, use the existing Slack webhook or the Twilio WhatsApp sandbox instead.

---

## Level 1: The morning briefing call (one-way)

**Goal:** when a hunt or shift finishes, Omega runs a `call_owner` step. Twilio phones the owner
and reads a short spoken briefing built from the run's real data. No public server is needed:
the spoken text goes to Twilio inline, in the `Twiml` field of the create-call request.

```
detect → triage → remediate → morning_report → alert → call_owner → human_approval
                                                          │
                                         call.json written first ("dialing")
                                                          │
                                       POST api.twilio.com/.../Calls.json
                                                          │
                                                    📞 your phone
```

### Phase 1.1: The briefing text (about 45 minutes)

**New file:** `src/reporter/voiceBriefing.ts`, plus `voiceBriefing.test.ts`.

- `runBriefing(input: MorningReportInput): string` for a hunt, and `shiftBriefing(...)` for a
  shift. Both use the same data as `runAlertSummary` and `shiftAlertSummary` in `webhook.ts`.
- All facts come from the run's files, and **no model is used**, so the call can never state a
  number that isn't in the report.
- Written to be heard, not read:
  - Short sentences.
  - Test names made speakable: `test/flaky/cart.test.ts` becomes "the cart test".
  - Numbers as words where it helps.
  - At most about 110 words (about 45 seconds).
- Order: greeting → headline → what needs you → estimated saving → goodbye. Bad news goes
  before good news, the same way the Morning Report puts "What went wrong" first.
- `toTwiml(text, voice)` builds `<Response><Say voice="...">...</Say></Response>` and
  XML-escapes the text, because test names can contain `<`, `&` and quotes.

Example (from run `a1-check`):

> Good morning. This is Miro with your night shift report. Last night I found 7 flaky tests and
> fixed 6 of them. Every fix passed 20 shuffled reruns, and I blocked 1 cheat fix. One test needs
> you: the users test, which I could not fix. Nothing was merged; 6 pull requests are waiting for
> your review. The full report is in the Miro app. Have a good day.

**Done when:** unit tests cover a clean run, a run with failures, a run with no flaky tests,
a shift with a regression, and escaping of a test name that contains `<` and `&`.

### Phase 1.2: The Twilio client (about 1 hour)

**New file:** `src/reporter/phoneCall.ts`, plus `phoneCall.test.ts`. Mirror `webhook.ts`.

- `callConfigFromEnv(env)` reads `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` and
  `NIGHTSHIFT_CALL_TO`, plus an optional `NIGHTSHIFT_CALL_VOICE` (default: an en-IN Polly voice
  such as `Polly.Kajal-Neural`; check Twilio's voice list). It returns an empty config when any
  of them is missing.
- `checkPhoneNumber(raw)` accepts only E.164 numbers (`+` followed by 8–15 digits).
- `placeCallOnce({ statePath, config, twiml, log, runId, now })`:
  1. If `call.json` exists, log `call.skipped` and return. **This is what makes it call once.**
  2. Write `{ state: "dialing", at }` to `call.json` *before* the request.
  3. POST form-encoded `To`, `From` and `Twiml` to
     `https://api.twilio.com/2010-04-01/Accounts/<SID>/Calls.json` with Basic auth and a 10 s
     timeout.
  4. Save `{ state: "placed", callSid, at }` or `{ state: "failed", status, error }`.
  5. Log `call.placed` or `call.failed`. Remove the auth token and phone numbers from every error.
- `fetchFn` is injectable, so the tests never call Twilio.

**Done when:** tests prove one call across two `placeCallOnce` calls, a crash after "dialing"
is never retried, a Twilio 401 is recorded as failed with no token in the message, a bad number
is rejected, and nothing happens without config.

### Phase 1.3: The Omega step and the Caller role (about 1 hour)

**Change:** [src/workflow/nightshift.ts](../src/workflow/nightshift.ts) and
[src/workflow/shift.ts](../src/workflow/shift.ts).

- A new tool `call_owner` (`call_shift_owner` in a shift) with
  `annotations: { idempotent: true }`. It reads the run's data, builds the briefing, and calls
  `placeCallOnce` with `statePath: join(paths.dir, "call.json")`.
- Add it to the workflow right after the alert step:
  `toolStep("call", "call_owner", { arguments: { runId: "{{input.runId}}" } })`, and in the
  shift after `shift_alert`.
- Log an `agent.handoff` from **Reporter → Caller**, so the new role appears in the timeline in
  the web app and the Morning Report.
- The CLI passes `callConfigFromEnv(process.env)` in, the same way it passes the alert config
  today. A `--no-call` flag turns it off for one run.
- **A failed call never fails the run.** The report is already written, so the step returns
  `{ state: "failed" }` and the workflow continues.

**Done when:** a workflow test runs a hunt with a fake Twilio, kills it after the call step,
resumes, and asserts **exactly one** call request. A second test checks the step is skipped
without config.

### Phase 1.4: Manual trigger, doctor and docs (about 45 minutes)

- `nightshift call [<run-id>] [--again]` places the briefing call for a finished run (the latest
  run by default). `--again` moves the old `call.json` aside first. This is how we trigger the
  call on camera for the video.
- `nightshift doctor` reports whether the Morning Call is set up, and with `--online` checks the
  Twilio credentials with a GET on the account (no call is made).
- Update `.env.example` (block from Phase 0), the README status table and "How it works", and
  the "AI tools used" section (built by Tirion, with session ids).
- The Morning Report and shift report show one line: "📞 Briefing call placed at 07:02"
  (or "failed: …", or nothing when the feature is off).

### Phase 1.5: Real test (about 30 minutes, done by a person)

1. A short real hunt on `demo-repo` with the call turned on. Check that the phone rings and the
   briefing matches the report.
2. Pull-the-plug check: kill the hunt right after the call step, run `nightshift resume`, and
   confirm the phone does **not** ring again. The log shows `call.skipped`.
3. Record both with a screen capture plus the phone on camera. It's footage for the video.

#### Tirion prompt for Level 1

```text
In this repo (miro, TypeScript, Node 22, Omega workflows), add a "Morning Call": after the
Morning Report is written, an Omega step phones the owner with Twilio and reads a short spoken
briefing of the run. Follow docs/Bonus-Things.md Phases 1.1 to 1.4 exactly.

Rules:
- Copy the pattern of src/reporter/webhook.ts (sendAlertOnce): record the attempt in call.json
  BEFORE the request, so a resume never calls twice.
- Add no npm dependencies: call the Twilio REST API (Calls.json, form-encoded To/From/Twiml,
  Basic auth) with fetch and a 10 s timeout. Make fetch injectable for tests.
- The briefing text comes only from the run's data (no model). XML-escape it in the TwiML.
- Add the step after the alert step in src/workflow/nightshift.ts and src/workflow/shift.ts,
  log an agent.handoff Reporter -> Caller, and never fail the run when the call fails.
- Skip everything when TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM or NIGHTSHIFT_CALL_TO
  is missing. Never log the auth token or phone numbers.
- Add `nightshift call [<run-id>] [--again]` and a doctor check.
- Write vitest tests like src/reporter/webhook.test.ts, including one workflow test that kills
  and resumes and asserts exactly one call.
- Run `npm run typecheck` and `npm test` and fix everything until both pass.
```

---

## Level 2: The two-way call (you can talk back)

**Goal:** during the call you can press keys or **ask questions out loud** ("Why was the cart
test flaky?") and get answers from last night's real run data.

Approach: Twilio `<Gather>` over plain HTTP webhooks. Twilio turns your speech into text and
POSTs it to our server, our server asks the model and replies with `<Say>`, and the loop
repeats. It needs no WebSockets or audio streaming, so it is much safer to build in one day than
a live-audio API. A reply takes about 2–4 seconds.

```
📞 call ──▶ Twilio ──POST /voice/answer──▶ Miro voice server (port 4175)
                  ◀── TwiML: briefing + menu ──┘
caller says "why did the cart test fail?"
          Twilio ──POST /voice/ask (SpeechResult)──▶ voice server
                                                       │ reads runs/<id>/ files
                                                       │ asks the model (answers only from them)
                  ◀── TwiML: <Say>answer</Say> + <Gather> again ──┘
```

### Phase 2.0: The voice server and a public URL (about 1.5 hours)

**New files:** `src/voice/server.ts`, `src/voice/twilioSignature.ts`, and their tests.

- A **separate**, small server (`npm run voice`, port 4175) that serves only `/voice/*` routes.
  **Never put the web app (port 4174) on the internet.** It can start runs and clone repos.
- Expose it with `cloudflared tunnel --url http://127.0.0.1:4175`, and put the printed https URL
  in `NIGHTSHIFT_VOICE_PUBLIC_URL`. A quick tunnel's URL changes each time it starts, so update
  `.env` and restart the server.
- **Check every request's `X-Twilio-Signature`:**
  1. Compute HMAC-SHA1, keyed with the auth token, over the full public URL followed by the
     POST parameters sorted by name, each name immediately followed by its value.
  2. Base64 the result.
  3. Compare it to the header with `crypto.timingSafeEqual`.
  4. Answer **403** on a mismatch.
- Accept only calls that Miro placed: the `CallSid` must match one saved in a run's `call.json`.
  Map `CallSid → runId` from there, and never take a run id from the request.
- Limits: request body ≤ 16 KB, at most 8 question turns per call, after which the server says
  goodbye and hangs up.

**Change to Level 1:** when `NIGHTSHIFT_VOICE_PUBLIC_URL` is set, the call is placed with
`Url=<public>/voice/answer` instead of inline `Twiml`. Without it, the call falls back to the
Level 1 inline briefing, so the feature keeps working when the tunnel is down.

### Phase 2.1: Keypad menu (about 45 minutes)

After the briefing, `<Gather numDigits="1" action="/voice/menu">`:

| Key | Action |
|---|---|
| 1 | Hear the briefing again |
| 2 | Text me the report link (Phase 2.2) |
| 3 | Ask a question (Phase 2.3) |
| 9 | Approve the fixes (idea 1) |
| nothing | "Goodbye", and hang up |

### Phase 2.2: Report link by SMS (about 30 minutes)

- POST to Twilio `Messages.json` with the report link (`NIGHTSHIFT_REPORT_BASE_URL`, or the
  landing page's `/report/`). Only once per run: record it in `sms.json` before sending, the
  same pattern as the call.
- If SMS to India is filtered, say so in the call ("I've also posted the link in Slack") and
  rely on the existing webhook.

### Phase 2.3: Ask questions by voice (about 2 hours)

**New file:** `src/voice/answer.ts`, plus its test.

- `<Gather input="speech" language="en-IN" speechTimeout="auto" action="/voice/ask">`, with the
  prompt "Ask me anything about last night."
- `answerQuestion(runId, question)`:
  - **Context:** the run's `summary.json`, `groups.json`, `diagnoses/*.json`, `outcomes/*.json`,
    the Gatekeeper's rejections and the impact estimate, trimmed to about 6,000 tokens.
  - **Model:** the provider the agents already use ([src/agents/provider.ts](../src/agents/provider.ts)),
    with a fast model and low reasoning effort. Gemini Flash also works if we prefer it; it would
    be one new provider.
  - **System prompt:** answer only from the context, in under 60 spoken words, in plain words
    with no code. If the answer isn't in the context, say "I don't have that in last night's log."
  - **No tools and no actions.** The voice agent can only read.
- Each turn is logged as `voice.question` / `voice.answer` events in the run log (masked, no
  phone numbers). The log stays readable, and the web app can show the conversation later.
- Its own small spend cap (for example $0.05 per call), kept apart from the night's budget.
- If the model takes longer than about 8 seconds, answer "Sorry, that took too long. The full
  answer is in the report," so Twilio never times out (it waits 15 s).

**Questions to test with:** "Why was the cart test flaky?", "What cheat fix did you block?",
"Which test needs me?", "How much did last night cost?", and one off-topic question ("What's
the weather?"), which should get the "I don't have that" reply.

### Phase 2.4: Tests and hardening (about 1 hour)

- Unit tests with signed fake Twilio requests:
  - a valid signature gets 200
  - a wrong signature gets 403
  - an unknown CallSid gets 403
  - a turn limit is reached
  - an off-topic question gets the fallback
  - a slow model gets the timeout reply
- The SonarQube gate must stay green. Watch for hotspots on HMAC, input parsing and logging.

### Phase 2.5 (stretch): A better voice

Only if everything above is done. Generate the briefing with a stronger text-to-speech model
(Cartesia Sonic, ElevenLabs or Gemini TTS), save it as `reports/<run>.mp3`, and have the call
`<Play>` it from the voice server. This is the same file idea 3 uses, so it's one piece of work
for both. A live-audio conversation (Twilio Media Streams with the Gemini Live API) sounds more
natural but needs WebSocket audio streaming: **don't start it before the deadline.**

#### Tirion prompt for Level 2

```text
Extend the Morning Call in miro with a two-way call. Follow docs/Bonus-Things.md Phases 2.0
to 2.4 exactly.

Rules:
- A separate HTTP server src/voice/server.ts (npm run voice, 127.0.0.1:4175) serving only
  /voice/* routes. Never expose or change the web app server in src/ui/.
- Validate X-Twilio-Signature on every request (HMAC-SHA1 over the public URL plus sorted POST
  params, base64, timingSafeEqual), answer 403 otherwise. Map CallSid -> runId only from the
  call.json files Miro wrote; never trust a run id from the request.
- When NIGHTSHIFT_VOICE_PUBLIC_URL is set, place the call with Url=<public>/voice/answer;
  otherwise keep the Level 1 inline TwiML.
- Keypad menu: 1 repeat, 2 SMS the report link once (sms.json, same once-only pattern),
  3 ask a question, 9 approval (leave a stub; it is built in a later phase).
- Questions: <Gather input="speech" language="en-IN">, answer with the existing provider in
  src/agents/provider.ts from the run's own files only, under 60 words, no tools, own spend cap,
  8 s timeout with a fallback reply, at most 8 turns. Log voice.question / voice.answer events.
- No new npm dependencies. Body size limit 16 KB. Never log tokens, PINs or phone numbers.
- Write vitest tests with signed fake Twilio requests. Run typecheck and tests until they pass.
```

---

## Idea 1: Approve the fixes by phone

**Goal:** at the end of the call, "Press 9 to approve the 6 verified fixes." You enter your PIN
and confirm, and the Omega **human approval gate** is answered as approved. The phone becomes
part of the agent workflow instead of sitting on top of it.

**Approving does not merge anything.** Miro's promise is "0 auto-merges", so keep it. Approval
closes the Omega gate, records who approved, when and how, and marks the PRs. Merging stays a
person's job in GitHub.

### Phase I1.1: An `approve` command (about 1.5 hours; needed first)

Today the hunt pauses at `human_approval`, but **nothing resumes it**. Add that first, because
the phone, the web app and the CLI should all share it.

- `nightshift approve [<run-id>] [--reject] [--by <name>]` resumes the saved pipeline checkpoint
  with the approval decision. Use Omega's approval decision API (`WorkflowRunApprovalDecision` in
  `@future-agi/omega-core`, `workflow-run-lineage.d.ts`); check its exact shape before writing
  code.
- Make it work once: write `approval.json` (`{ decision, by, via, at }`) before resuming. A
  second approve reports "already approved at …".
- On approve: add a `nightshift:approved` label and a short comment to each PR
  ("Approved by the owner by phone at 07:04"), through the same `gh` wrapper as
  [src/reporter/pr.ts](../src/reporter/pr.ts). Never merge.
- Log `approval.decided` with `via: "cli" | "web" | "phone"`, and show it in the Morning Report
  ("Approved by phone at 07:04").
- Shifts: `shift.ts` has no approval step today. For the demo, use a hunt, and decide later
  whether a shift should get one.

### Phase I1.2: The phone flow (about 1 hour; needs Level 2 Phase 2.0 and 2.1)

1. Key 9 → "Enter your 6-digit PIN" (`<Gather numDigits="6" action="/voice/pin">`).
2. Check it against `NIGHTSHIFT_CALL_PIN` with `timingSafeEqual`. After **3 wrong tries**, lock
   approval for this call and say so. Don't read the PIN back, and don't log it.
3. Confirm: "Press 1 to approve 6 fixes, or 2 to cancel." Approve only on 1.
4. Call the same function as `nightshift approve`, with `via: "phone"` and the CallSid.
5. "Done. 6 pull requests are marked approved. Merging is up to you in GitHub. Goodbye."

### Phase I1.3: Web app button (about 30 minutes)

An **Approve fixes** button on the run page in the web app calls the same function
(`via: "web"`). It's cheap, useful, and shows that one approval path is shared by every channel.

**Done when:** tests cover approve, reject, a second approve, a wrong PIN locking after 3 tries,
and "no merge ever happens". A real run shows `approval.decided via phone` in the log and
"Approved by phone" in the report.

---

## Idea 3: A Morning Report you can listen to

**Goal:** the top of the HTML Morning Report gets a **▶ Listen to the briefing (45 s)** player
with the same briefing as the call, and its transcript under it.

### Phase I3.1: Make the audio file (about 1 hour)

- After the report is written, a `write_briefing_audio` step turns the Phase 1.1 briefing text
  into `reports/<run>.mp3` with a text-to-speech API (OpenAI's speech endpoint with the key we
  already have, or Gemini TTS, or Cartesia).
- It runs once: if the mp3 already exists, the step skips. A failure never fails the run; the
  report simply has no player.
- It only runs when `NIGHTSHIFT_BRIEFING_AUDIO=1`, and it counts toward the budget (a few cents
  at most).

### Phase I3.2: Player in the report (about 45 minutes)

- In [src/reporter/morningReportHtml.ts](../src/reporter/morningReportHtml.ts): an `<audio
  controls>` element with a **relative** link to the mp3, so the report still loads nothing from
  other sites. Add the transcript under it, which also helps people who can't play audio.
- The same in the shift report, and in the copy the landing page serves at `/report/`.
- With Level 2 running, the call `<Play>`s this same mp3, so the call and the report have the
  same voice.

**Done when:** a report with the audio shows the player and transcript, a report without it
looks exactly as it does today, and the HTML tests cover both.

---

## Idea 4: The demo video (3 minutes or less)

**Goal:** a video that ticks every required box *and* opens with the Morning Call.

### Phase I4.1: Record the pieces (about 1.5 hours)

| Clip | What it shows | Required? |
|---|---|---|
| A | Phone on the table at "7:00", it rings, you answer, the briefing plays (screen recording of the terminal next to it) | Our hook |
| B | Tirion building the Morning Call: the prompt, Tirion working, tests passing | **Yes** (Tirion building) |
| C | The agents at work: web app timeline, Runner → Triage → Detective → Fixer → Gatekeeper → Verifier → Reporter → Caller | **Yes** |
| D | A cheat fix blocked by the Gatekeeper | Strong point |
| E | Pull-the-plug: kill the process mid-run, `nightshift resume`, it continues from the last step, and the phone does **not** ring twice | **Yes** |
| F | Morning Report: the headline, "What went wrong", the ▶ Listen player | Strong point |
| G | (If built) Asking a question by voice, and approving with key 9 | Our hook |
| H | SonarQube Cloud: the gate passing on `main` | Strong point |

### Phase I4.2: Cut it to 3 minutes

| Time | Clip | Spoken line |
|---|---|---|
| 0:00–0:20 | A | "It's 7 AM. I didn't touch my laptop all night. Miro is calling me." |
| 0:20–0:35 | — | "Miro is a night shift of AI agents that hunts flaky tests, fixes them, and proves every fix." |
| 0:35–1:05 | C, D | The agent relay, and a cheat fix being rejected |
| 1:05–1:35 | E | The pull-the-plug test, ending with "...and it still called me exactly once" |
| 1:35–2:05 | B | "Tirion built this calling agent," with the prompt and green tests |
| 2:05–2:35 | F, G | Report, listen button, a voice question, approve by phone |
| 2:35–2:55 | H | SonarQube gate passing; "6-hour unattended run, log in the repo" |
| 2:55–3:00 | — | Name, repo link |

### Phase I4.3: Reuse it

- A 20–30 second cut of clip A plus G for the X and LinkedIn posts (tag Sonar, Future AGI and
  WeMakeDevs, and mention the Night Shift hackathon).
- Upload the video unlisted on YouTube and put the link in SUBMISSION.md.

---

## Build order and cut lines

Work from top to bottom. If time runs out, stop at a cut line: everything above it is complete
and demo-ready.

| # | Phase | Time | Needs |
|---|---|---|---|
| 1 | Phase 0: Twilio account and `.env` | 0.5 h | — |
| 2 | Level 1: Phases 1.1–1.4 (Tirion) | 3.5 h | 1 |
| 3 | Phase 1.5: real call and pull-the-plug check | 0.5 h | 2 |
| | **✂ Cut line 1: the Morning Call works. This alone is worth it.** | | |
| 4 | Idea 4, clips A, B, C, E recorded | 1 h | 3 |
| 5 | Idea 3: listenable report | 1.75 h | 2 |
| | **✂ Cut line 2: the call plus the listenable report, with video footage** | | |
| 6 | Phase I1.1: `approve` command | 1.5 h | — |
| 7 | Level 2: Phases 2.0–2.2 (server, menu, SMS) | 2.25 h | 2 |
| 8 | Phase I1.2–I1.3: approve by phone and web | 1.5 h | 6, 7 |
| | **✂ Cut line 3: approve by phone** | | |
| 9 | Level 2: Phases 2.3–2.4 (voice questions) | 3 h | 7 |
| 10 | Idea 4: cut the final video and social clip | 1.5 h | as much as is built |
| 11 | Phase 2.5: better voice (stretch) | 1 h | 5, 7 |

Leave **at least 3 hours before the deadline** for the final video, the submission form, the
feedback form and re-checking the SonarQube gate on `main`, whatever else is unfinished.

## Risks and fallbacks

| Risk | Fallback |
|---|---|
| Twilio trial can't call our number | Check geo permissions and the verified number; otherwise demo with a teammate's verified phone |
| Trial notice plays before the briefing | Press the key quickly on camera, or trim it in the edit |
| SMS to India filtered | Slack webhook (already built) or the Twilio WhatsApp sandbox |
| The tunnel URL changes or the tunnel drops | The call falls back to the Level 1 inline briefing automatically |
| Speech recognition mishears | Keep the keypad menu. Questions are a bonus, not the only path |
| Model answer is slow | 8 s timeout with a "see the report" reply |
| SonarQube flags new code | Fix before merging to `main`; the gate on `main` is a hard requirement |
| Running out of time | Stop at the last cut line reached and spend the rest on the video |
