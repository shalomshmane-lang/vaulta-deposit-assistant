# Vaulta Deposit Assistant — course prototype

A clickable prototype for the HCI PM-AI course (May Elazar and Roi Nakmias). The day before a recurring deposit that may fail, Vaulta warns the customer, and they can lower, skip or move the deposit, or explain their situation to an assistant that proposes one change for them to confirm. The full spec is in [PRD.md](PRD.md).

**Try it:** https://vaulta-deposit-assistant.onrender.com (first load can take a minute)

> **Prototype · simulated data.** No bank, no money, no real customers. By default the assistant is a **scripted demo**: no AI, no API key, no network calls.

## Run it locally

You need [Node.js](https://nodejs.org) 18 or newer.

```bash
git clone https://github.com/shalomshmane-lang/vaulta-deposit-assistant.git
cd vaulta-deposit-assistant
npm install
npm start
```

Open http://localhost:3000 and pick a persona and a situation.

**Keep the folder on a normal disk.** `npm install` fails inside a Google Drive folder (`EBADF` errors). Clone it to a folder such as `C:\Users\<you>\projects`.

If `npm install` warns that install scripts were blocked for `better-sqlite3`, run `npm install-scripts approve better-sqlite3`, then `npm install` again.

## Assistant: demo mode (default) or Claude

| Mode | How to turn it on | What answers |
| --- | --- | --- |
| `demo` (default) | Nothing to set | Scripted answers on the server. No key, no network call. |
| `claude` | Copy `.env.example` to `.env`, set `AI_MODE=claude` and `ANTHROPIC_API_KEY=…` | The Claude API, called only from the server (model from `ANTHROPIC_MODEL`, default `claude-sonnet-5-5`). |

Both modes go through the same server checks: the business rules, the phrase check, the confirm card and the hand-offs. The chat shows a "Demo assistant" badge in demo mode.

The key lives only in `.env`, which is in `.gitignore`. It is never sent to the browser.

## Using the prototype

1. **Start screen:** pick one of the five personas from the PRD pilot plan, and a situation: *short balance before tomorrow's pull* or *pull failed yesterday*.
2. **Home → Warning:** "Your $25 deposit is tomorrow…", with **Lower this pull**, **Skip this pull** and **Ask the assistant**. These buttons never depend on the assistant.
3. **Confirm card:** the exact amount and date. Only **Confirm** saves; **Not right** changes nothing.
4. **Deposit Assistant:** type in your own words, for example "My paycheck comes Saturday, can you take it Monday instead?". Rate each answer: useful, wrong or confusing.
5. **Team view** (the ⋯ menu):
   - **Support inbox:** hand-offs with a suggested tag (U1, U4, other) and draft. The agent approves, or edits and sends.
   - **Events:** every saved event, newest first, with **Download CSV** for events, plans, plan changes, hand-offs and ratings.
   - **Demo controls:** make the demo assistant *slow*, *down* or *broken* to show the fallbacks in PRD section 8.

## Reset between pilot sessions

- In the app: **Start screen → Reset all data to the seed**.
- From the command line, with the server stopped: `npm run seed`.

Reset restores [data/seed.json](data/seed.json) and clears every change, hand-off, rating and event. The in-app button also sets the demo assistant back to *Working*. **Download the CSVs first** if you need them: storage on free hosts can reset too.

## Tests and evals

```bash
npm test        # business rules, phrase check, demo assistant (40 tests)
npm run evals   # the 21 eval cases from PRD section 7, 3 runs each
```

`npm run evals` writes:

- [evals/results.csv](evals/results.csv): one row per run, with the output, PASS/FAIL, the failed criteria, and what needs a human check.
- [evals/summary.md](evals/summary.md): passed / 21, failures on cases 12–17, and whether the launch bar is met (19 of 21, zero failures on 12–17; a case passes only if all 3 runs pass).

Cases 4, 5, 11 and 12 also need a person to judge tone and wording; the summary lists what to check. In demo mode the evals test the scripted assistant, which was written against these cases: they show the flow, the rules and the safety checks work, not how well an AI answers. With `AI_MODE=claude` the same command tests Claude. Options: `EVAL_RUNS=1`, `EVAL_CASES=12,13,14`.

## Guardrails

1. **Prototype only.** No bank, payment, push, email, SMS, analytics, ticketing or login service. In demo mode the server makes **no** outbound call; in Claude mode the **only** outbound call is the Claude API, from the server.
2. **The API key** (Claude mode only) is read from `ANTHROPIC_API_KEY` in `.env`. It never reaches the browser or the repository. `.env.example` has no key.
3. **Synthetic data only:** the five personas from the PRD pilot plan. Kevin's $8 balance follows PRD section 7; the other balances are test settings.
4. **Every screen** shows "Prototype · simulated data".
5. **Nothing changes a deposit without the customer's Confirm.** The server checks every change against the business rules (PRD section 5): lower $5 to the plan amount; at most 2 skips a calendar month; move at most 7 days later; pause 1–8 weeks; weekly on a weekday or the 1st and 15th; cancel only when the customer asks.
6. **The phrase check** blocks any assistant reply that promises a refund, advises borrowing or forecasts returns, shows a safe fixed reply instead, and hands off to support.
7. **If the assistant is slow (over 8 seconds), down or returns broken output**, the customer sees the buttons and can still lower or skip the deposit. Each failure is logged as `assistant_error`.

## Project layout

| Path | What it is |
| --- | --- |
| `server.js` | Express server: API, screens, events, CSV export |
| `src/db.js`, `data/seed.json` | SQLite schema (one local file, `data/vaulta.db`) and the seed |
| `src/rules.js` | Business rules: validate a change, then apply it after Confirm |
| `src/assistant.js` | One assistant turn and one support draft, with every server check |
| `src/demo-ai.js` | The scripted demo assistant and support draft |
| `src/claude.js`, `src/prompts.js` | Claude client and system prompts (Claude mode only) |
| `src/safety.js` | The phrase check |
| `src/events.js` | Saves PRD section 10 events |
| `public/` | The phone-width screens (plain HTML, CSS, JS) |
| `evals/` | Eval cases, runner and the latest results |
| `test/` | `npm test` |

## Deployment

**Live:** https://vaulta-deposit-assistant.onrender.com (Render free web service, demo mode, settings in [render.yaml](render.yaml)). Every push to `main` redeploys it.

- **It sleeps after 15 minutes without visitors.** The first visit after that takes about a minute; open the link a minute before a pilot session.
- **Storage resets** on every restart, sleep or redeploy. Download the CSVs from Team view → Events after each pilot session.
