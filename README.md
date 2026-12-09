# Clinical Notes

Turns an appointment transcript into a Cliniko-ready note, outside Claude chat, on the Anthropic API.
Source of truth for the build: `Build Card — Clinical Notes` in the Builds project. The note rules themselves are the Clinical Notes Spec, master copy in Supabase table `specs` (latest version = live).

This README holds the **logic** for each piece, written before the code. If the code and this file disagree, this file wins and the code gets fixed.

## Path to completion

1. **Questions call** — transcript + spec → question block, or the note directly. *(live 28 Nov; first real run worked)*
2. **Note call** — answers → the note only. *(live 29 Nov; note-only since v0.4)*
3. **Corrections call** — "change X" → revised note.
4. **Login + page** — sign in; paste → questions in sections with answer boxes → submit → note. One run at a time, kept on the phone until closed. *(29 Nov)*
5. **Tabs** — about five runs open at once inside the one page. Test the Cliniko paste here.
6. **Dictation** — mic buttons for answers and corrections (OpenAI transcription, same as the Journal). *(answers and extra dictation: 29 Nov)*
7. **Close-run writes + background review** — closing saves the note and the confirmed models (Dante's words); a separate review then writes Claude's suggestions, development points and model critiques (with evidence searches, one short call per model) to Supabase, to be read later elsewhere.
8. **Parallel run** — about five real transcripts against chat. 95%+ paste-ready = it replaces chat.

## Pieces

- `supabase/functions/clinical_notes/index.ts` — the Edge Function (one function, an `action` per step)
- `supabase/migrations/` — SQL applied to project `lzgfhiwdxqtbbgnvnarm`
- `index.html` — the page, served by GitHub Pages from this repo; holds nothing, everything sits behind login. Currently the bare test version (step 4).

## Logic

### Shared

- **Auth.** Email + password sign-in through Supabase Auth (password, not a magic link, because Supabase's built-in email only sends to addresses on the Supabase team). The function checks the signed-in user's token itself and only answers Dante's account: his email is compared as a SHA-256 hash, so the address isn't published in this public repo. Every table has row-level security with no public policies, so the page's publishable key reads nothing. (A test door for Claude was considered and dropped 28 Nov; testing runs through the page.)
- **Spec.** Each call loads the newest `specs` row where `spec_name` = 'Clinical Notes'. Spec edits take effect on the next call, no redeploy.
- **Prompt shape.** System prompt = the spec, whole and unparaphrased, marked for caching; then one short app contract (the same for both steps) saying how the app reads the reply. The transcript message also carries a cache mark, so step 2 reads spec + transcript from cache. The contract adds no clinical rules, with one app decision: a NOTE reply is the Cliniko note only — Claude's suggestions and the model critique come from the review step after the run closes (Dante, 29 Nov: get the note out first, reflect later).
- **Models.** `opus` → `claude-opus-5-5` (default), `sonnet` → `claude-sonnet-5-5`.
- **Privacy.** The function holds the transcript in memory for the request only. The page keeps an open run (transcript included) in the phone's own storage so an iOS reload doesn't lose it; closing the run deletes it from the phone. The transcript never goes to Supabase. Until a run closes (step 7), the only thing written is a step's finished reply, locked with a key only the phone holds and deleted when collected (see Pickup). Request bodies are never logged; errors log the message only.
- **Reasoning.** On Opus 5.5 thinking is always on; the effort level (low / medium / high / xhigh / max, default medium) is the only control, and thinking counts as billed output. The note step on Opus runs at `low` (trial from 5 Dec: the questions step has already done the reasoning; 6,500–11,200 output tokens of thinking were seen on medium). Questions and both reviews use the model default. If the API rejects the effort setting, the call retries once without it. The note step logs the effort used.
- **Cost.** Each response returns token use and an estimated `cost_usd` from a price table in the code (Opus 5.5: $4 in / $20 out / $5 cache write / $0.20 cache read per million tokens; web search $10 per 1,000 searches).

### Step 1 — questions

Input: `{ action: "questions", transcript, dictation?, model? }`

1. Check auth. Reject an empty transcript.
2. Load the live spec.
3. Send one user message: the transcript, then any extra dictation under its own heading.
4. The app contract asks the reply to open with one line, `QUESTIONS` or `NOTE`, then the reply exactly as the spec describes. The spec decides which route (questions only when the note would be wrong without them, or when there are models to read back). In a questions reply, each part of the block sits under its own heading line — `## Questions`, `## Models to confirm`, `## Assumptions` — leaving out any part that's empty.
5. Read the reply:
   - `QUESTIONS` → split at those headings into `sections` (`questions`, `models`, `assumptions`), each shown with its own answer box. No headings found → the whole block goes in `questions`.
   - `NOTE` → split at the spec's suggestions separator (`---` then **Claude's suggestions**) into `note` (the copy box) and `suggestions` (view-only panel).
   - No tag line → fall back: a reply containing **Treatment Summary** is a note, anything else is questions. `tagged: false` flags that this happened.
6. Return the result plus `exchange` (the messages so far, so the page can send them back for step 2), `spec_version`, `model`, `usage`, `cost_usd`, and `truncated` if the reply hit the token limit.

### Step 2 — note

Input: `{ action: "note", exchange, answers: { questions?, models?, assumptions? }, model? }`

1. Check auth. `exchange` must be the messages step 1 returned (user, assistant), plain text only.
2. Load the live spec.
3. Send the exchange plus one new user message: the answers under their three headings (a blank assumptions answer is sent as "AAC").
4. No web search and no Reasoning Matrix here — those belong to the review step.
5. Read the reply: drop anything before the `NOTE` line; if suggestions slip in anyway, they're split off at the spec's separator.
6. Return `note`, the extended `exchange`, `spec_version`, `model`, `usage`, `cost_usd`, `truncated`.

### Pickup — working while the app is in the background

Problem: iOS freezes a Home Screen web app when Dante switches away, which drops the open request and fails the step. So the questions and note steps run as a job that the phone drops off and collects later (Dante, 29 Nov).

1. **Drop off.** Before sending, the page makes a job number (random UUID) and a one-off 256-bit key, and saves both in the run on the phone. It sends the normal step body plus `job: { id, key }`.
2. **Accept.** The function checks auth and the body, sweeps old pickups, inserts a `pickups` row (`id`, `step`, `status` = working) and replies straight away with `{ job_id, status: "working" }`. The work carries on as a background task (`EdgeRuntime.waitUntil`), so the phone can disconnect.
3. **Work.** Same Claude call as before. The finished reply is locked with the key (AES-GCM, fresh 12-byte IV) and written to `locked_result`; status → ready. On error: status → failed, `error` = the message only (never clinical text). If the function is about to be shut down mid-job, it marks the job failed ("interrupted").
4. **What's parked never holds the transcript.** The locked result carries the parsed reply and the new messages only: for questions, the reply text (the page rebuilds the transcript message itself, word for word as the function writes it, so the cache still matches); for the note, the answers message and the reply. The key is held in memory for the request only, never stored or logged, so the server can't open a parked result after the job ends.
5. **Collect.** `{ action: "collect", job_id }` → `{ status, locked_result?, error?, age_s }`. The page asks on open, whenever the app comes back into view, and every 3 s while a job is pending and the app is open. On ready it unlocks the result with its key, saves it into the run, then sends `{ action: "drop", job_id }` to delete the row. A failed job is dropped too; the page shows the reason and a Try again button that sends the step again as a new job. Not found after 20 s, or still working after 4 min → treated as lost, with Try again.
6. **Sweep.** Every call deletes pickups older than 30 minutes, so nothing uncollected lingers.
7. **Old pages.** A body without `job` is answered the old way (wait and reply), so a copy of the page that hasn't updated yet still works.

`pickups` table: `id` uuid (the job number, made by the phone), `step` (questions / note), `status` (working / ready / failed), `locked_result` (the scrambled reply), `error`, `created_at`. RLS on, no policies; only the function (service role) touches it.

Parked for later (Dante, 29 Nov): a progress bar estimated from past run times. "About a minute per step" is enough for now.

### Close run — save the note

Input: `{ action: "close", note, spec_version?, model?, cost_usd? }`

1. Check auth. Reject an empty note.
2. Insert one `notes` row: `note_text` = the note exactly as shown (the spec already de-identifies it), `spec_version` and `model` from the note step, `cost_usd` = questions + note steps together. `suggestions_text` is filled by the session review; `corrections` later by the corrections call.
3. Return `{ note_id }`.

The page sends this when Dante confirms Close run. If it fails, the run stays and the error shows, so a note is never lost. If it succeeds, the run leaves the screen but stays on the phone until its review has landed (below). Start over (before a note exists) saves nothing.

### Background review — how it runs

Decided 2 Dec (Dante), after the first real run lost its session review silently: **the session review must always land somewhere**; nothing about it needs to come back to the app. The transcript lives only on the phone, so the phone holds the run until the review is safely written, and retries until it is.

1. **After close** the phone moves the run into a "reviews pending" list on the phone (note id, the whole exchange, the model) and clears the screen for the next client.
2. **Two jobs, one after the other**, each dropped off and collected like the steps (see Pickup): first `review_session`, then `review_models`. One at a time, so the two never share a server's time limit. Input: `{ action: "review", piece: "session" | "models", note_id, exchange, model?, job: { id } }`. Each replies `{ job_id, status: "working" }` at once and works in the background; its output goes to the database, so the parked pickup carries a status only, no locked result.
3. **Already done?** Before working, each job checks whether that piece has already landed for this note (session: `notes.suggestions_text` is filled; models: any model verdict rows for the session). If so it reports ready without calling Claude again, so a retry never writes twice.
4. **Collect.** The phone checks each job every few seconds while the app is open and whenever it comes back into view. Ready → the piece is done. Failed, missing after 20 s, or still working after 4 min → that piece is retried.
5. **Retry.** Automatic, with a short wait between tries. After 5 failed tries in a row it stops retrying by itself and shows a "Retry review" button, so a broken review can't keep spending on API calls unseen. The run stays on the phone either way.
6. **Done.** When both pieces have landed the phone deletes the run. Only then is the transcript gone from the phone.
7. **Visible.** The paste screen shows a line while anything is pending: "1 review pending", or "Review retrying: <reason>", or "Review stuck: <reason>" with the button.

The transcript passes through the function's memory only and is never written to Supabase.

### Background review — what each piece does

Clinical rules come from the spec, not the code. Each piece sends the live spec (cached) plus the run's exchange, then one extra user message saying which spec section applies, the app's departures from it, and the JSON shape. The reply is read as JSON; items that don't parse or use an unknown type are dropped, never guessed at. No web search in either piece. Model: the run's model (Opus by default).

**Departures from the spec (Dante, 30 Nov and 2 Dec):** no four-item cap; every model gets looked at, not only the weakest; no evidence searches at close (evidence checks happen later, outside this flow); papers are never sent to the ledger.

**`development_points` is the hand-off to the Recall app** (Clinical Development). Clinical Notes writes; Recall only reads. Every column's meaning is stored in the database as a column description. Add-only: rows are never edited.

**Piece 1 — session review** (the spec's Claude Suggestions rules, minus client explanations).
1. Load the headline of every first-time point raised before (`same_as` blank, not a model verdict), each with its id and type.
2. One call: Claude lists every point from this session (testing gap, test suggested, instinct right, instinct wrong, knowledge gap, process) and checks each against those headlines.
   - **Raised before** → `{ same_as, point, why_it_matters? }`: one line on what happened this time. The row copies type, headline, region, structure and test from the first row; `how_to` stays blank (it's on the first row).
   - **New** → the full row: `point_type`, `headline` (short, stable name), `region`, `structure`, `test_name`, `point` (what he did, plainly), `how_to` (the fix; for a test, how to do it and what positive and negative each mean), `why_it_matters` (what it cost or risked in this session).
3. Write all rows in one insert (`session_id` = the note id, `raised_by` = review), then a readable version to `notes.suggestions_text` (also the "done" marker; "(nothing worth raising)" if empty).

**Piece 2 — models** (one call for all of them; the spec's Client Explanations rules, without searching).
1. The function counts the `M1`, `M2`… lines in the Models to confirm section. None → done, nothing to write.
2. Claude reads his answer for each model. Not confirmed or restated in his words → skipped. Otherwise it compares the model with the open Reasoning Matrix positions:
   - **Same** as a recorded position → logged as said again.
   - **Different** (matches a position but says it differently: more confident than recorded, or a version he's moved on from) → a short note on the difference.
   - **New** → a new position in his words, plus a short critique from Claude's own knowledge (weakest link, what's more accurate, a client script), marked as not yet checked against evidence.
3. Writes, per model: a `clinic observation` entry in `reasoning_entries` under the position (new positions created first, status open); then one `development_points` row, `point_type` = model verdict, `point` = his words, `position_id`, `headline`, and `same_as` = the first model verdict row for that position if there is one.
4. **Evidence later.** A position with no `evidence check` entry hasn't been checked. Recall (on request) or a scheduled job can find and research those later; that's designed outside this build.

### Feedback — Dante's own process notes

A Feedback button on every page (paste, questions, note) opens a box with its own Record button. Anything about how the app, the note or the flow works.

Input: `{ action: "feedback", text }`

1. Check auth. Reject empty text.
2. Insert one `development_points` row: `point_type` = process, `raised_by` = dante, `point` = his words exactly. No session link (it's about the app, not the client), no Claude call.
3. Return `{ saved: true }`. Saved straight away, so nothing waits on Close run.

Process points (his and the review's) are read in the periodic Builds review, his first, and turned into proposed spec or app changes. The Recall app skips them.

### Mic — transcription

Input: multipart `{ audio, context? }` (no `action` field; the content type marks it).

1. Check auth.
2. Send the audio to OpenAI transcription (`gpt-transcribe`, as the Journal does) with keyword hints: the shared `vocabulary` table, a fixed list of clinical terms and abbreviations, and the longer words of the section being answered (so structure names in the questions are spelled right).
3. Return `{ text }`. The page appends it to that box for Dante to check. Audio is never stored.

### The page (step 4 version)

One run at a time. Three views, the page never reloads between them:

1. **Paste** — transcript, optional extra dictation, model (Opus default). Get questions → the paste view hides.
2. **Questions** — one section per part of the question block (Questions, Models to confirm, Assumptions), each with the block's text and its own answer box. Assumptions' box hints "AAC". Voice: a Record button under each answer box (and under extra dictation): tap to start, tap to stop; the transcription is added to the box. One recording at a time. Submit → note call. If step 1 returned the note directly, this view is skipped.
3. **Note** — the note with a Copy button (copies rich text, bold kept, with a plain-text fallback), cost and timing at the bottom. The note's list lines ("- " bullets, "1." or "1)" numbers) become real lists in the view and in the copy, so Cliniko shows bullets and "1." numbering; consecutive list lines make one list, any other line ends it; question sections are left as written (Dante, 9 Dec). Costs show in AUD to two decimals ("$0.35"), converted with the day's USD→AUD rate from Frankfurter (free, no key), fetched once a day and kept on the phone (`clinical_notes_aud_rate`); with no rate yet they show as US$. Stored costs stay in USD (Dante, 5 Dec). Close run → clears it from the phone (the Supabase writes join this at step 7).

The run (transcript, replies, answers, view) is saved to the phone's storage after every change and restored on open.
