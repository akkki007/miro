# Tirion task: call only when something needs the owner

Run on the machine where Tirion is installed, from the repo root on branch `feat/morning-call`:

```bash
tirion --prompt "$(sed -n '/^---8<---$/,/^--->8---$/p' docs/Tirion-Morning-Call-Prompt.md | sed '1d;$d')" --format result-json
```

Save the session id, time, tool calls and cost from the result in `docs/SUBMISSION.md` item 8.
Then review the diff, run `npx tsc --noEmit` and `npx vitest run`, fix by hand only what is
wrong, and note what you fixed (that is useful for the Tirion feedback in SUBMISSION.md).

---8<---
You are working in the miro repo (Node 22, TypeScript run by type stripping with
erasableSyntaxOnly: no constructor parameter properties, no enums; tests with Vitest).
Add an option so the Morning Call phones the owner only when a run needs them.

Setting: NIGHTSHIFT_CALL_WHEN = "always" (default, today's behaviour) or "attention".
With "attention", a run "needs the owner" when any of these is true:
- a hunt: any outcome has status "rejected" or "unresolved", or the run failed;
- a shift: any cycle has status "failed" or has regressions (cycle.regressions.length > 0).
A run that needs nothing places no call.

Where the code is:
- src/reporter/phoneCall.ts: CallConfig and callConfigFromEnv. Add `when?: "always" | "attention"`
  read from NIGHTSHIFT_CALL_WHEN; any other value is ignored (stays "always").
- src/workflow/nightshift.ts: the `call_owner` tool (callOwnerTool) calls placeCallOnce.
  Decide there, before placeCallOnce, using loadRunOutcomes(stateDir, runId).
- src/workflow/shift.ts: the `call_shift_owner` tool, the same decision using loadCycles.
- src/tools/doctor.ts: morningCallCheck's "on:" detail should end with
  "; calls always" or "; calls only when something needs you".
- .env.example: document NIGHTSHIFT_CALL_WHEN in the "Morning Call" block.
- README.md: one sentence in the "The Morning Call" section.

Rules:
- When no call is needed, do NOT write call.json (so `nightshift call <run>` can still phone
  later), and log one event: { type: "call.not_needed", runId, reason: "nothing needs you" }.
- Keep the existing guarantees: at most one call per run across a resume; a failing call never
  fails the run; never log the auth token or phone numbers.
- `nightshift call` (src/workflow/callNow.ts) always calls: the owner asked for it.
- No new npm packages.

Tests (follow the style of src/reporter/phoneCall.test.ts, which has a fake Twilio in
src/reporter/testHelpers.ts and full-workflow tests using startNightShift):
- callConfigFromEnv reads "attention", defaults to "always", ignores junk.
- With "attention", a hunt where everything was fixed (or nothing was flaky) places no call,
  writes no call.json and logs call.not_needed.
- With "attention", a hunt with an unresolved or rejected test calls once.
- A shift with a regression calls; a clean shift does not.
- The doctor detail shows the mode.

Done when `npx tsc --noEmit` and `npx vitest run` both pass.
--->8---
