# Clinical Notes

Turns an appointment transcript into a Cliniko-ready note, outside Claude chat, on the Anthropic API.
Source of truth for the build: `Build Card — Clinical Notes` in the Builds project. The note rules themselves are the Clinical Notes Spec, master copy in Supabase table `specs` (latest version = live).

This README holds the **logic** for each piece, written before the code. If the code and this file disagree, this file wins and the code gets fixed.

## Path to completion

1. **Questions call** — transcript + spec → question block, or the note directly. *(deployed 28 Nov; untested until login and a bare page exist)*
2. **Note call** — answers → note + suggestions; Reasoning Matrix positions loaded; web search for model critiques.
3. **Corrections call** — "change X" → revised note.
4. **Login + bare page** — sign in, one paste box → questions, so step 1 can be tested on a real transcript. *(built 28 Nov; waiting on the account and Pages switch)*
5. **The full page** — tabs (about five), paste box, answer box, note copy box, suggestions panel, model toggle. Test the Cliniko paste here.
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
- **Privacy.** The transcript is held in memory for the request only. Nothing is written to the database until a tab closes (step 7). Request bodies are never logged; errors log the message only.
- **Cost.** Each response returns token use and an estimated `cost_usd` from a price table in the code (Opus 5.5: $4 in / $20 out / $5 cache write / $0.20 cache read per million tokens).

### Step 1 — questions

Input: `{ action: "questions", transcript, dictation?, model? }`

1. Check auth. Reject an empty transcript.
2. Load the live spec.
3. Send one user message: the transcript, then any extra dictation under its own heading.
4. The app contract asks the reply to open with one line, `QUESTIONS` or `NOTE`, then the reply exactly as the spec describes. The spec decides which route (questions only when the note would be wrong without them, or when there are models to read back).
5. Read the reply:
   - `QUESTIONS` → returned as `text` for the answer box.
   - `NOTE` → split at the spec's suggestions separator (`---` then **Claude's suggestions**) into `note` (the copy box) and `suggestions` (view-only panel).
   - No tag line → fall back: a reply containing **Treatment Summary** is a note, anything else is questions. `tagged: false` flags that this happened.
6. Return the result plus `exchange` (the messages so far, so the page can send them back for step 2), `spec_version`, `model`, `usage`, `cost_usd`, and `truncated` if the reply hit the token limit.

Open for step 2: the web search tool changes the cached prefix, so step 2 may not reuse step 1's spec cache. Check the cost on the first real runs before optimising.
