# Clinical Notes

Turns an appointment transcript into a Cliniko-ready note, outside Claude chat, on the Anthropic API.
Source of truth for the build: `Build Card — Clinical Notes` in the Builds project. The note rules themselves are the Clinical Notes Spec, master copy in Supabase table `specs` (latest version = live).

This README holds the **logic** for each piece, written before the code. If the code and this file disagree, this file wins and the code gets fixed.

## Path to completion

1. **Questions call** — transcript + spec → question block, or the note directly. *(live 28 Nov; first real run worked)*
2. **Note call** — answers → note + suggestions; Reasoning Matrix positions loaded; web search for model critiques. *(built 29 Nov)*
3. **Corrections call** — "change X" → revised note.
4. **Login + page** — sign in; paste → questions in sections with answer boxes → submit → note. One run at a time, kept on the phone until closed. *(29 Nov)*
5. **Tabs** — about five runs open at once inside the one page. Test the Cliniko paste here.
6. **Dictation** — mic buttons for answers and corrections (OpenAI transcription, same as the Journal).
7. **Close-tab writes** — `notes`, `development_points`, `reasoning_entries`, "Read:" tasks.
8. **Parallel run** — about five real transcripts against chat. 95%+ paste-ready = it replaces chat.

## Pieces

- `supabase/functions/clinical_notes/index.ts` — the Edge Function (one function, an `action` per step)
- `supabase/migrations/` — SQL applied to project `lzgfhiwdxqtbbgnvnarm`
- `index.html` — the page, served by GitHub Pages from this repo; holds nothing, everything sits behind login. Currently the bare test version (step 4).

## Logic

### Shared

- **Auth.** Email + password sign-in through Supabase Auth (password, not a magic link, because Supabase's built-in email only sends to addresses on the Supabase team). The function checks the signed-in user's token itself and only answers Dante's account: his email is compared as a SHA-256 hash, so the address isn't published in this public repo. Every table has row-level security with no public policies, so the page's publishable key reads nothing. (A test door for Claude was considered and dropped 28 Nov; testing runs through the page.)
- **Spec.** Each call loads the newest `specs` row where `spec_name` = 'Clinical Notes'. Spec edits take effect on the next call, no redeploy.
- **Prompt shape.** System prompt = the spec, whole and unparaphrased, marked for caching; then a short app contract saying how the app reads the reply. The contract adds no clinical rules.
- **Models.** `opus` → `claude-opus-5-5` (default), `sonnet` → `claude-sonnet-5-5`.
- **Privacy.** The function holds the transcript in memory for the request only. The page keeps an open run (transcript included) in the phone's own storage so an iOS reload doesn't lose it; closing the run deletes it from the phone. The transcript never goes to Supabase. Nothing is written to the database until a run closes (step 7). Request bodies are never logged; errors log the message only.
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
3. If there are models to confirm (a `models` answer or a models section in step 1's reply), load the Reasoning Matrix: `reasoning_positions` that haven't been superseded, one line each with id, statement, status, confidence and evidence support. Passed in the message, not cached (it changes).
4. Send the exchange plus one new user message: the answers under their three headings (a blank assumptions answer is sent as "AAC"), then the positions if loaded.
5. The app contract for this step: write the note now; begin with the `NOTE` line; the positions are provided and the Matrix can't be written to from here (logging happens when the run closes); search the evidence with the web search tool before any verdict on a client explanation, as the spec requires; critique the weakest model in full and list the rest by short name, because the app can't take a follow-up reply yet.
6. Web search tool on (`web_search_20250305`, up to 5 searches). If the API pauses a long turn (`pause_turn`), continue it, up to 3 times.
7. Read the reply: drop anything before the `NOTE` line, split into `note` and `suggestions` at the spec's separator. Collect the cited sources (title, url) for the suggestions panel.
8. Return `note`, `suggestions`, `sources`, the extended `exchange`, `spec_version`, `model`, `usage`, `cost_usd`, `truncated`.

Open: the web search tool changes the cached prefix, so step 2 doesn't reuse step 1's spec cache (later notes' step 2 do reuse each other's). The free Supabase plan stops a function at 150 seconds; Opus plus searches may come close. Measure on real runs.

### The page (step 4 version)

One run at a time. Three views, the page never reloads between them:

1. **Paste** — transcript, optional extra dictation, model (Opus default). Get questions → the paste view hides.
2. **Questions** — one section per part of the question block (Questions, Models to confirm, Assumptions), each with the block's text and its own answer box. Assumptions' box hints "AAC". Voice: the iPhone keyboard's own dictation for now; mic buttons with OpenAI transcription come at step 6. Submit → note call. If step 1 returned the note directly, this view is skipped.
3. **Note** — the note in a copy box with a Copy button, Claude's suggestions and sources below, cost and timing at the bottom. Close run → clears it from the phone (the Supabase writes join this at step 7).

The run (transcript, replies, answers, view) is saved to the phone's storage after every change and restored on open.
