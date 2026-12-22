# Morning Call: setup and test guide

This guide takes you from a fresh clone to a real two-way phone call from Miro. Miro calls you,
reads last night's briefing, and lets you use the keypad:

| Key | What happens |
| --- | --- |
| 1 | Hear the briefing again |
| 2 | Get the report link by text message |
| 3 | Ask a question out loud (answered only from the run's own files) |
| 9 | Approve the fixes (asks for your PIN, then "press 1 to confirm") |

It takes about 30 minutes. Do the steps in order. Each step says what you should see. If you
see something else, check [When something goes wrong](#when-something-goes-wrong).

**Two rules before you start**

- Never commit `.env` and never paste the Twilio auth token into a chat. `.env` is already
  ignored by git.
- Expose only the voice server (port **4175**) through the tunnel. Never tunnel the web app
  (port 4174).

---

## 1. Install

You need Node 22.18 or newer and git.

```bash
git clone https://github.com/akkki007/miro.git
cd miro
git checkout feat/morning-call
npm ci
cp .env.example .env
```

Install `cloudflared` (it gives the voice server a public https address for free, and needs no
account):

```bash
# Windows
winget install --id Cloudflare.cloudflared
# macOS
brew install cloudflared
```

Check it: `cloudflared --version` prints a version.

## 2. Set up Twilio (free trial)

1. Sign up at twilio.com. The trial gives you free credit.
2. **Get a phone number.** In the Console home, click *Get a trial phone number* (or
   *Phone Numbers → Manage → Buy a number*). Pick one with **Voice** (and **SMS** if offered).
   This is `TWILIO_FROM`.
3. **Verify your own phone.** A trial account can only call verified numbers.
   *Phone Numbers → Manage → Verified Caller IDs → Add a new Caller ID*, enter your mobile
   number with the country code (for example `+91…`), and type in the code Twilio sends you.
   This is `NIGHTSHIFT_CALL_TO`.
4. **Allow calls to your country.** *Voice → Settings → Geo permissions*: tick your country
   (India for a `+91` number) and save. For key 2, do the same under
   *Messaging → Settings → Geo permissions*.
5. Copy the **Account SID** (starts with `AC`) and the **Auth Token** from the Console home page.

## 3. Fill in `.env`

Open `.env` and set these values. Phone numbers use E.164 format: a plus sign, the country
code, then the number, with no spaces.

```bash
# The model key (needed for the hunt and for key 3)
OPENAI_API_KEY=sk-...

# Morning Call
TWILIO_ACCOUNT_SID=AC...
TWILIO_AUTH_TOKEN=...
TWILIO_FROM=+1...            # the Twilio number from step 2.2
NIGHTSHIFT_CALL_TO=+91...    # your verified mobile from step 2.3
# Optional, an Indian English voice:
# NIGHTSHIFT_CALL_VOICE=Polly.Kajal-Neural

# Two-way call
NIGHTSHIFT_CALL_PIN=4826     # 4 to 8 digits, your choice; needed for key 9
# NIGHTSHIFT_VOICE_PUBLIC_URL is filled in at step 5
```

## 4. Check the settings (no call is placed)

```bash
npm run nightshift -- doctor --online
```

You should see these lines with `ok`:

```
ok    Morning Call on: calls +91…xxxx from +1…xxxx, voice Polly.Joanna
ok    Two-way call off; calls are one-way (...)
ok    Twilio access Twilio accepted the credentials (trial account); no call was placed
```

The phone numbers are shown masked. The Twilio check makes read-only requests and never calls
you. Fix any `fail` line before you go on (see the table at the end). A `warn` line about `gh`
or Tirion is fine.

## 5. Start the tunnel and the voice server

Use **two terminals** and keep both open during the whole test.

**Terminal A: the tunnel**

```bash
cloudflared tunnel --url http://127.0.0.1:4175
```

After a few seconds it prints an address like `https://some-words-here.trycloudflare.com`.
Copy it into `.env`, with nothing after `.com`:

```bash
NIGHTSHIFT_VOICE_PUBLIC_URL=https://some-words-here.trycloudflare.com
```

This address changes every time you restart cloudflared. When it changes, update `.env` and
restart terminal B.

**Terminal B: the voice server**

```bash
npm run voice
```

You should see:

```
Voice server on http://127.0.0.1:4175, reached by Twilio at https://some-words-here.trycloudflare.com
Check the tunnel: https://some-words-here.trycloudflare.com/voice/health should say "ok".
Approve by phone: on (key 9, PIN set). Questions: on (key 3).
```

**Check it:** open `https://some-words-here.trycloudflare.com/voice/health` in a browser. It
should show `ok`. Then, in a third terminal, run `npm run nightshift -- doctor --online` again.
You should now see:

```
ok    Two-way call on: Twilio reaches https://…, voice server on port 4175; approve by phone on (PIN set)
ok    Voice server answered through the tunnel; calls will be two-way
```

## 6. Make a run and get the call

In a third terminal, run a short hunt on the demo repo. It costs about one US cent of model
time and takes a few minutes:

```bash
npm run nightshift -- hunt --run-id call-test --reruns 10 --batch-size 5 --verify-runs 10
```

At the end, the hunt writes the Morning Report, then **your phone rings**. On a trial account,
Twilio first plays a short trial message and asks you to **press any key**. Press a key, and the
briefing starts. The run then waits for approval. The hunt prints
`Night Shift run call-test: awaiting_approval (fixed: …)`.

To get the call again for the same run later (for example after you change the tunnel address):

```bash
npm run nightshift -- call call-test --again
```

## 7. Test each key

Do these on the call, in this order:

| Step | Do | You should hear |
| --- | --- | --- |
| 1 | Listen | "Good morning. This is Miro…", then the menu, ending with "Press 9 to approve…" |
| 2 | Press **1** | The briefing again |
| 3 | Press **3** and ask "Which tests were flaky?" | A short answer about this run. Something the run doesn't contain gets "I don't have that in last night's log." |
| 4 | Stay quiet | It goes back to the menu |
| 5 | Press **2** | "I've texted you the link", or "There's no public link to the report yet" if `NIGHTSHIFT_REPORT_BASE_URL` is not set to an https address. Both are correct. |
| 6 | Press **9**, enter a **wrong** PIN | "Wrong PIN. Try again." (three wrong PINs lock approval for this call) |
| 7 | Press **9**, enter the **right** PIN, then press **1** | "Done. … approved … Nothing was merged" |

Key 2 can fail on a trial account. SMS from a US number to an Indian mobile is often blocked. If
that happens you hear "Sorry, I couldn't send the text", and the reason is in `sms.json` and the
log. The call itself carries on.

## 8. Check the results

1. **The report** says who approved:
   `reports/call-test.html` contains "Approved by the owner by phone at HH:MM UTC."
2. **The web app** shows the same: run `npm run ui`, open http://127.0.0.1:4174, open the
   `call-test` run. There is no "Approve fixes" button any more, just the sentence.
3. **The log** shows every step of the call:

   ```bash
   grep '"type":"\(call\|voice\|approval\|sms\)\.' runs/call-test.jsonl
   ```

   You should see `call.dialing` with `"mode":"two-way"`, `call.placed`, `voice.answered`,
   `voice.key`, `voice.question`, `voice.answer`, `voice.pin_wrong`, `voice.pin_ok`,
   `voice.approve` and `approval.decided`. No line contains the PIN, the auth token or a full
   phone number.
4. Press **9** again on a new call (`npm run nightshift -- call call-test --again`). It should
   say "This run was already decided."

**Test the web app button too.** Run a second hunt with `--run-id web-test --no-call`, open it in
the app, and click **Approve fixes**. The run page then shows "Approved by … in the web app".

## 9. What to send back

- A screenshot of `doctor --online` from step 5, with all `ok` lines.
- The output of the `grep` command from step 8.
- A short screen recording or voice memo of the call. It is useful for the demo video.
- Anything that didn't match this guide: the step, what you saw, and the matching log lines.

---

## When something goes wrong

| What you see | Why, and what to do |
| --- | --- |
| `fail Twilio access … HTTP 401` | Wrong SID or token. Copy both again from the Console home. |
| `fail … TWILIO_FROM is not a phone number on this Twilio account` | `TWILIO_FROM` must be the number Twilio gave you in step 2.2, in `+1…` form. |
| `fail … verify NIGHTSHIFT_CALL_TO` | Your mobile is not verified yet (step 2.3). |
| The call fails with Twilio error 21215 or 13227, or "geo permissions" | Allow your country in step 2.4. |
| The phone rings, but it's only the briefing and then hang-up, with no menu | The call went one-way: the voice server wasn't reachable when the call was placed. The log has `call.voice_unreachable`. Check that both terminals are running, that `/voice/health` says `ok`, and that `.env` has the current tunnel address. Then run `call call-test --again`. |
| You hear "an application error has occurred" | Twilio couldn't reach the tunnel, or the address in `.env` is old. Restart terminal B after any `.env` change. |
| Terminal B prints nothing when the phone rings | Twilio is calling a different address. Make sure `NIGHTSHIFT_VOICE_PUBLIC_URL` has exactly the address cloudflared printed. |
| The voice server answers `403 Bad signature` | `TWILIO_AUTH_TOKEN` in `.env` doesn't match the account that placed the call, or the public URL has a typo. |
| Key 3 says "Questions are turned off" | Terminal B couldn't set up the model. Check `OPENAI_API_KEY` and restart `npm run voice`. |
| Key 9 isn't offered | No `NIGHTSHIFT_CALL_PIN`, or the run is not waiting for approval (already decided, or it's a shift: approve shift hunts in the app). |
| Key 9 says "couldn't approve" | The hunt process may still be finishing. Wait a few seconds and try again, or use `npm run nightshift -- approve call-test`. |
| No call at all after the hunt | Run `npm run nightshift -- status call-test` and look for `call.*` lines in `runs/call-test.jsonl`. A run calls only once. Use `call call-test --again` to call again. |

## How it stays safe

- The voice server listens only on 127.0.0.1. The tunnel exposes only `/voice/*`.
- Every request must carry a valid Twilio signature (HMAC-SHA1 with your auth token), so nobody
  else can drive the call by posting to the public address.
- It only answers calls that Miro placed itself. The call ID must be in that run's `call.json`.
- Approving needs the PIN plus a confirm key. Three wrong PINs lock approval for that call.
- Approving never merges anything. Each pull request gets a comment, and merging stays with you.
- The auth token, the PIN and the full phone numbers are never written to logs.
