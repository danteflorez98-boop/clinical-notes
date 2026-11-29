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

Input: `{ action: "close", note, exchange?, spec_version?, model?, cost_usd? }`

1. Check auth. Reject an empty note.
2. Insert one `notes` row: `note_text` = the note exactly as shown (the spec already de-identifies it), `spec_version` and `model` from the note step, `cost_usd` = questions + note steps together. `suggestions_text` and `corrections` stay empty for now (the review and the corrections call fill them later).
3. Return `{ note_id }`.
4. If `exchange` came with it, start the background review (below). Older pages that send no exchange just save the note.

The page sends this when Dante confirms Close run. Only after it succeeds is the run cleared from the phone; if it fails, the run stays and the error shows, so a note is never lost. Start over (before a note exists) saves nothing.

### Background review — how it runs (plumbing)

Decided 30 Nov (Dante): the review runs from what the page sends at close, split into short pieces, and the function starts the pieces itself so the phone can close straight away.

1. **What close sends.** Close now also sends `exchange`: the whole run (transcript message, question reply, answers message, note reply). The page already holds all of it.
2. **Close saves first.** The note row is written exactly as before and `{ note_id }` comes back at once. A failed review never touches the saved note.
3. **Fan out.** Once the note is saved, the function sends itself one `{ action: "review", piece, note_id, exchange }` call per piece, in the background (`EdgeRuntime.waitUntil`). Each call is its own function run with its own time limit (about 150 s on the free plan), so no single piece can run the whole review over the limit.
4. **Auth for the self-calls.** Each self-call carries the same sign-in token that close came with, so the normal owner check applies and no new secret is needed. The pieces start within seconds, well inside the token's life.
5. **Pieces.** One piece for testing gaps and process points, plus one piece per model in "Models to confirm" (evidence search + critique). What each piece asks and writes is set out below, written before it's coded.
6. **What's kept.** The transcript passes through each piece's working memory only and is never written. Each piece writes its rows to `development_points` (`session_id` = the note id, `raised_by` = review). A failed piece logs its message only and writes nothing; the other pieces carry on. A failed piece can't be re-run later, because nothing it needs is kept (accepted, 30 Nov).

### Background review — the pieces

The clinical rules come from the spec, not the code. Each piece sends the live spec (cached, as in the steps) plus a short **review contract** that names which spec sections the piece follows and how to return them as rows. Where the contract departs from the spec, that's listed here.

**Departures from the spec (Dante, 30 Nov):**
- No four-item cap. The cap exists so a block gets read; these rows go to Recall, which merges repeats. Every point that passes the spec's own test (it would have changed the reasoning) is written.
- No read-back of what the critique is reacting to beyond `point`: every row states what he did or said plainly, then the fix, then why it mattered in this session.
- Every model is critiqued, one piece each, instead of the weakest first and the rest one per reply.
- Counting is Recall's job: a gap that recurs is a new row each session, and Recall groups rows by item, so the recurrence count comes for free.

**Row shape** (every piece returns a JSON array of these): `point_type`, `region`, `structure`, `test_name`, `point` (what he did or said, plainly; a model in his confirmed words), `how_to` (the correct approach or better wording), `why_it_matters` (what it cost or risked in this session, from his own case), `position_id` (model pieces only). Rows that don't parse or use an unknown `point_type` are dropped, never guessed at.

**Piece 1 — session review.** Follows the spec's Claude Suggestions rules (testing first, then the standing measure, instincts right and wrong, what was missed, what to consider next session), minus the client-explanations section. Point types: testing gap, test suggested, instinct right, instinct wrong, knowledge gap, and process for anything about the note, the questions or the flow (so it reaches the Builds review). No web search, so it reuses the run's cache (tools sit ahead of the spec in the cache; adding any would mean paying to cache the spec again). Also writes a readable version of the rows to `notes.suggestions_text` for that note.

**Piece 2 — one per model.** The function counts the `M1`, `M2`… lines in the Models to confirm section of the question reply and starts one piece per model, passing its number. Each piece:
1. Reads Dante's answer for that model from the answers message. Confirmed or corrected → that answer is the model. No answer, or "not what I meant" with nothing in its place → the piece stops: nothing in his words, nothing logged.
2. Reads the open Reasoning Matrix positions and picks the matching one, or none.
3. Follows the spec's client-explanations rules: up to 5 web searches, each link judged (established / plausible but unproven / inference), the refined model, a one- or two-sentence client script.
4. Writes one `development_points` row: `point_type` = model verdict, `point` = his model in his words, `how_to` = the refined model + client script, `why_it_matters` = the weakest link and what saying it that way risks, `position_id` = the match.
5. Logs to the Reasoning Matrix as the spec says: matching position → two `reasoning_entries` (clinic observation: what he said in clinic, effect neutral; evidence check: the link verdicts with sources, effect supports or challenges). No match → a new `reasoning_positions` row in his wording, status open, then the same two entries under it. `happened_on` = the close date. No client names anywhere.

**Papers worth reading (Dante, 30 Nov):** flagged, not sent to the ledger (a departure from the spec, which makes them "Read:" tasks). The model piece marks them in the evidence-check entry's `source_detail` with `[worth reading]`. Teaching from them is a job for Clinical Development: the Recall app there is to actively teach through his gaps as well as quiz, and papers are part of that material. How it does that is decided there, not here.

Both pieces: `session_id` = the note id, `raised_by` = review. Model: the run's model (Opus by default).

**Prompt shape for the pieces.** Same system prompt as the steps (spec + app contract), and the run's exchange as sent, so spec and transcript are read from cache when the review starts within a few minutes of the note. The piece's instructions go in one extra user message at the end ("this is the review step for the run above"), then the reply is read as JSON (first `[` or `{` to its match). Review input: `{ action: "review", piece: "session" | "model", model_no?, note_id, exchange, model? }`; it replies `{ started: true }` at once and does the work in the background.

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
3. **Note** — the note with a Copy button (copies rich text, bold kept, with a plain-text fallback), cost and timing at the bottom. Close run → clears it from the phone (the Supabase writes join this at step 7).

The run (transcript, replies, answers, view) is saved to the phone's storage after every change and restored on open.
