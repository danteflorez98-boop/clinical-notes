// clinical_notes — the Clinical Notes Edge Function.
// Logic lives in README.md ("Logic"). Code follows it; if they disagree, the README wins.
//
// v0.9.2 (5 Dec 2026): note step on Opus runs at effort "low" (thinking can't be switched off on Opus 5.5; effort is
//   the only dial, default medium). Trial on real notes; questions and reviews stay at the default. If the API
//   ever rejects the effort setting, the call is retried once without it, so a note never fails over this.
// v0.9.1 (4 Dec 2026): output cap 8,000 -> 24,000 tokens after a note was cut off; the note step logs where its
//   output went (lengths and block types only).
// v0.9 (2 Dec 2026): reliable review — the phone drops off and collects two review jobs (session, then models) and
//   retries until both land; session points matched against earlier headlines (repeats link via same_as); all models
//   in one call with no web search (evidence checked later). Close no longer starts the review itself.
// v0.8 (30 Nov 2026): background review — close (with the exchange) starts one "review" call per piece:
//   the session review (development points, suggestions_text) and one per confirmed model (verdict row + Reasoning Matrix).
// v0.7 (29 Nov 2026): "close" action — saves the finished note to `notes` when a run is closed.
// v0.6 (29 Nov 2026): "feedback" action — Dante's own process notes, saved verbatim to development_points.
// v0.5 (29 Nov 2026): pickup — with a `job` in the body, a step replies at once and finishes in the background;
//   the result is locked with the phone's one-off key and parked in `pickups` for "collect"/"drop".
// v0.4 (29 Nov 2026): note-only replies (suggestions and critique move to a later review step); one shared
//   contract so step 2 reuses step 1's cache (spec + transcript); "transcribe" action for the mic buttons.
// v0.3 (29 Nov 2026): step 2 (note call); questions reply split into sections.
// v0.2 (28 Nov 2026): locked to Dante's account; JWT checked in code (verify_jwt off at the gateway).
// v0.1 (28 Nov 2026): step 1 — transcript + spec -> questions (or the note, when nothing needs asking).
//
// POST { action: "questions", transcript, dictation?, model? }
//   -> { kind, sections? | note+suggestions, exchange, spec_version, model, usage, cost_usd, truncated }
// POST { action: "note", exchange, answers: { questions?, models?, assumptions? }, model? }
//   -> { kind: "note", note, exchange, spec_version, model, usage, cost_usd, truncated }
// POST multipart { audio, context? } (the mic buttons) -> { text }
// Either step + job: { id, key } -> { job_id, status: "working" }; the parked result (locked) holds the parsed
//   reply without the transcript: questions -> `reply`; note -> `added` (answers message + reply).
// POST { action: "collect", job_id } -> { status: working|ready|failed|missing, locked_result?, error?, age_s? }
// POST { action: "drop", job_id } -> { dropped: true }
// POST { action: "close", note, spec_version?, model?, cost_usd? } -> { note_id }
// POST { action: "review", piece: "session" | "models", note_id, exchange, model?, job: { id } } -> { job_id, status: "working" };
//   collect with "collect" (status only; the output is written to development_points and the Reasoning Matrix)
// POST { action: "feedback", text } -> { saved: true } (a development_points row: process, raised_by dante)
//
// Privacy: the transcript is held in memory for the request only and never parked. Writes: the finished,
// de-identified note at close; Dante's feedback; and in the steps, a pickup: the reply locked with a key the phone holds (never stored or logged), deleted on
// collection or after 30 minutes. Request bodies are never logged.

import { createClient } from "npm:@supabase/supabase-js@2";

const MODELS: Record<string, string> = { opus: "claude-opus-5-5", sonnet: "claude-sonnet-5-5" };
const DEFAULT_MODEL = "opus";
const MAX_TOKENS = 24000;
// Reasoning dial (README: "Reasoning"). Only the note step on Opus sets one; everything else uses the model default.
const NOTE_EFFORT: Record<string, string> = { "claude-opus-5-5": "low" };
// Web search: not used at present (evidence checks moved out of the close flow, 2 Dec).
const SEARCH_TOOL = { type: "web_search_20250305", name: "web_search", max_uses: 5 };
const MAX_CONTINUES = 3;

// USD per million tokens. Opus 5.5: published rates. Sonnet 5.5: input/output published; cache rates assumed at the usual ratios.
const PRICES: Record<string, { in: number; out: number; cacheWrite: number; cacheRead: number }> = {
  "claude-opus-5-5": { in: 4, out: 20, cacheWrite: 5, cacheRead: 0.2 },
  "claude-sonnet-5-5": { in: 2, out: 10, cacheWrite: 2.5, cacheRead: 0.2 },
};
const SEARCH_PRICE = 0.01; // per search

// The app contract — one for both steps, so step 2 reuses step 1's cache. Not a paraphrase of the spec:
// it only tells the model how the app reads its replies, and that the suggestions come later.
const APP_CONTRACT = `This runs inside the Clinical Notes app, not a chat. Each run is one transcript with fresh context.

When Dante sends a transcript, begin your reply with a single line that says QUESTIONS or NOTE, then a blank line, then the reply as the spec describes:
- QUESTIONS when you are outputting the question block. Put each part of the block under its own heading line, exactly "## Questions", "## Models to confirm" and "## Assumptions", in that order, leaving out any part that is empty. Dante answers each part in its own box.
- NOTE when you are outputting the note directly.

When Dante sends his answers, begin your reply with a single line that says NOTE, then a blank line, then the note.

In this app a NOTE reply is the Cliniko note only. Leave out Claude's suggestions and the client-explanations critique: they are produced in a separate review step after the run closes. Never put anything before the first line.`;

const cors = {
  "Access-Control-Allow-Origin": "https://danteflorez98-boop.github.io",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });

// Signed-in Supabase Auth user, and only Dante's account. His email is kept as a SHA-256 hash so it isn't
// published in this public repo; anyone else who signs in gets "Not signed in".
const OWNER_EMAIL_SHA256 = "c9108959f4a81b4b54fe5d8ddfd4d6678f6b6c474448bd86d1eee91b1740dd54";
async function sha256(text: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text.trim().toLowerCase()));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function authorised(req: Request, db: any): Promise<boolean> {
  const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) return false;
  const { data, error } = await db.auth.getUser(jwt);
  if (error || !data?.user?.email) return false;
  return (await sha256(data.user.email)) === OWNER_EMAIL_SHA256;
}

async function latestSpec(db: any) {
  const { data, error } = await db
    .from("specs")
    .select("version, spec_text")
    .eq("spec_name", "Clinical Notes")
    .order("created_at", { ascending: false })
    .limit(1)
    .single();
  if (error || !data) throw new Error("Couldn't load the Clinical Notes spec");
  return data as { version: string; spec_text: string };
}

// Open Reasoning Matrix positions, for the models review.
async function matrixPositions(db: any): Promise<string> {
  const { data, error } = await db
    .from("reasoning_positions")
    .select("id, statement, status, confidence, evidence_support")
    .is("succeeded_by", null)
    .order("created_on", { ascending: true });
  if (error) throw new Error("Couldn't load the Reasoning Matrix positions");
  return (data ?? [])
    .map((p: any) => `- [${p.id}] ${p.statement} (status: ${p.status ?? "?"}; confidence ${p.confidence ?? "?"}; evidence support ${p.evidence_support ?? "?"})`)
    .join("\n");
}

function firstUserMessage(transcript: string, dictation?: string) {
  let msg = `Transcript:\n\n${transcript.trim()}`;
  if (dictation?.trim()) msg += `\n\nExtra dictation or context:\n\n${dictation.trim()}`;
  return msg;
}

// One API call, continuing paused turns. Returns all text joined, usage summed, sources cited, last stop reason.
// The first message (the transcript) carries a cache breakpoint, so step 2 reads spec + transcript from cache.
async function callClaude(model: string, spec: string, messages: any[], tools?: any[], effort?: string) {
  const key = Deno.env.get("CLINICAL_NOTES_ANTHROPIC_KEY");
  if (!key) throw new Error("No CLINICAL_NOTES_ANTHROPIC_KEY");
  const convo = messages.map((m, i) =>
    i === 0 ? { role: m.role, content: [{ type: "text", text: m.content, cache_control: { type: "ephemeral" } }] } : m);
  const usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, web_search_requests: 0 };
  const texts: string[] = [];
  const hidden: Record<string, number> = {}; // non-text blocks (e.g. thinking), counted by type for the logs
  const sources = new Map<string, string>();
  let stop = "";
  for (let i = 0; i <= MAX_CONTINUES; i++) {
    const send = () => fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model,
        max_tokens: MAX_TOKENS,
        system: [
          { type: "text", text: spec, cache_control: { type: "ephemeral" } },
          { type: "text", text: APP_CONTRACT },
        ],
        messages: convo,
        ...(tools ? { tools } : {}),
        ...(effort ? { output_config: { effort } } : {}),
      }),
    });
    let res = await send();
    let data = await res.json().catch(() => null);
    if (!res.ok && effort && res.status === 400 && /effort|output_config/i.test(data?.error?.message ?? "")) {
      console.log(`effort "${effort}" rejected; retrying at the model default`);
      effort = undefined;
      res = await send();
      data = await res.json().catch(() => null);
    }
    if (!res.ok) throw new Error(data?.error?.message ?? `Anthropic HTTP ${res.status}`);
    const u = data.usage ?? {};
    usage.input_tokens += u.input_tokens ?? 0;
    usage.output_tokens += u.output_tokens ?? 0;
    usage.cache_creation_input_tokens += u.cache_creation_input_tokens ?? 0;
    usage.cache_read_input_tokens += u.cache_read_input_tokens ?? 0;
    usage.web_search_requests += u.server_tool_use?.web_search_requests ?? 0;
    for (const c of data.content ?? []) {
      if (c.type !== "text") { hidden[c.type] = (hidden[c.type] ?? 0) + 1; continue; }
      texts.push(c.text);
      for (const cit of c.citations ?? []) if (cit.url) sources.set(cit.url, cit.title ?? cit.url);
    }
    stop = data.stop_reason;
    if (stop !== "pause_turn") break;
    convo.push({ role: "assistant", content: data.content });
  }
  const text = texts.join("").trim();
  if (!text) throw new Error(`Empty reply (stop: ${stop})`);
  return { text, usage, stop, hidden, effort: effort ?? "default", sources: [...sources].map(([url, title]) => ({ title, url })) };
}

// Mic answers: OpenAI transcription (same model as the Journal), with keyword hints from the shared
// vocabulary table, a fixed clinical list, and the words of the section being answered.
const TRANSCRIBE_MODEL = "gpt-transcribe";
const CLINICAL_WORDS = ["DTM", "TrPT", "DN", "LTRs", "AAC", "QL", "PSIS", "ASIS", "ITB", "TFL", "SCM", "glute med", "glute min",
  "piriformis", "infraspinatus", "supraspinatus", "multifidi", "erector spinae", "obliques", "scalenes", "levator scapulae",
  "rhomboids", "trapezius", "gastrocnemius", "soleus", "tibialis anterior", "IASTM", "active release", "PR", "AR"];
async function transcribe(db: any, audio: File, context: string) {
  const key = Deno.env.get("OPENAI_API_KEY");
  if (!key) throw new Error("Transcription isn't set up (no OPENAI_API_KEY)");
  const { data: vocab } = await db.from("vocabulary").select("word");
  const fromContext = [...new Set((context.match(/[A-Za-z][A-Za-z-]{3,}/g) ?? []).map((w) => w.toLowerCase()))]
    .filter((w) => !/^(what|that|this|with|from|were|have|which|meant|recorded|session|left|right|side|only|there|their|they|then|than|your|into|when|does|done)$/.test(w))
    .slice(0, 80);
  const words = [...(vocab ?? []).map((v: any) => String(v.word)), ...CLINICAL_WORDS, ...fromContext];
  const form = new FormData();
  form.append("file", audio, audio.name && /\.[a-z0-9]+$/i.test(audio.name) ? audio.name : "answer.m4a");
  form.append("model", TRANSCRIBE_MODEL);
  for (const w of words) if (w && !/[<>\r\n]/.test(w)) form.append("keywords[]", w);
  const res = await fetch("https://api.openai.com/v1/audio/transcriptions", { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message ?? `Transcription HTTP ${res.status}`);
  if (typeof data?.text !== "string") throw new Error("No text in the transcription reply");
  return data.text.trim() as string;
}

function cost(model: string, u: any): number {
  const p = PRICES[model];
  if (!p) return 0;
  const usd =
    (u.input_tokens * p.in + u.output_tokens * p.out + u.cache_creation_input_tokens * p.cacheWrite + u.cache_read_input_tokens * p.cacheRead) / 1e6 +
    (u.web_search_requests ?? 0) * SEARCH_PRICE;
  return Math.round(usd * 10000) / 10000;
}

function splitNote(text: string) {
  const split = text.search(/\n\s*-{3,}\s*\n\s*\*\*Claude['’]s suggestions\*\*/i);
  const note = (split >= 0 ? text.slice(0, split) : text).trim();
  const suggestions = split >= 0 ? text.slice(split).replace(/^\s*-{3,}\s*/, "").trim() : "";
  return { note, suggestions };
}

// Splits a question block at its "## ..." headings. No headings -> everything is questions.
function splitSections(text: string): Record<string, string> {
  const keys: Record<string, string> = { questions: "questions", "models to confirm": "models", assumptions: "assumptions" };
  const parts = text.split(/^##\s+(Questions|Models to confirm|Assumptions)\s*$/im);
  if (parts.length < 3) return { questions: text.trim() };
  const out: Record<string, string> = {};
  const lead = parts[0].trim();
  for (let i = 1; i < parts.length; i += 2) {
    const k = keys[parts[i].toLowerCase()];
    const body = parts[i + 1]?.trim() ?? "";
    if (body) out[k] = out[k] ? `${out[k]}\n\n${body}` : body;
  }
  if (lead) out.questions = out.questions ? `${lead}\n\n${out.questions}` : lead;
  return out;
}

// Step 1 reply: QUESTIONS/NOTE line, then sections or note + suggestions.
function readQuestionsReply(raw: string) {
  const m = raw.match(/^\s*(QUESTIONS|NOTE)\s*\n/);
  const kind = m ? (m[1].toLowerCase() as "questions" | "note") : (/\*\*Treatment Summary\*\*/.test(raw) ? "note" : "questions");
  const text = m ? raw.slice(m[0].length).trim() : raw.trim();
  if (kind === "questions") return { kind, text, sections: splitSections(text), tagged: !!m };
  return { kind, text, ...splitNote(text), tagged: !!m };
}

// Step 2 reply: drop anything before the NOTE line (e.g. words before a search), then split.
// Text blocks are joined without separators (citations split sentences), so the NOTE line may follow
// preamble on the same line. Fallback: start at the first Treatment Summary heading.
function readNoteReply(raw: string) {
  const m = raw.match(/(?:^|[^A-Za-z])NOTE[ \t]*\n/);
  let text = raw;
  if (m && m.index !== undefined) text = raw.slice(m.index + m[0].length);
  else {
    const t = raw.indexOf("**Treatment Summary**");
    if (t > 0) text = raw.slice(t);
  }
  text = text.trim();
  return { kind: "note" as const, text, ...splitNote(text), tagged: !!m };
}

function validExchange(x: any): x is { role: string; content: string }[] {
  return Array.isArray(x) && x.length >= 2 && x.length <= 20 &&
    x.every((m) => (m?.role === "user" || m?.role === "assistant") && typeof m.content === "string");
}

function answersMessage(a: any) {
  const part = (label: string, v: unknown, fallback = "") => {
    const s = String(v ?? "").trim() || fallback;
    return s ? `${label}:\n${s}` : "";
  };
  const blocks = [
    part("Answers to the questions", a?.questions),
    part("Models to confirm", a?.models),
    part("Assumptions", a?.assumptions, "AAC"),
  ].filter(Boolean);
  return blocks.join("\n\n");
}

// ---- Pickup: lock a finished reply with the phone's key and park it until collected ----
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };
const PICKUP_MAX_AGE_MS = 30 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const b64 = (b: Uint8Array) => {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
};
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
function validJob(j: any): j is { id: string; key: string } {
  if (!j || typeof j.id !== "string" || !UUID.test(j.id) || typeof j.key !== "string") return false;
  try { return unb64(j.key).length === 32; } catch { return false; }
}
async function lock(keyB64: string, obj: unknown): Promise<string> {
  const key = await crypto.subtle.importKey("raw", unb64(keyB64), "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(obj))));
  return `${b64(iv)}.${b64(ct)}`;
}
const sweep = (db: any) => db.from("pickups").delete().lt("created_at", new Date(Date.now() - PICKUP_MAX_AGE_MS).toISOString());

// Jobs running in this worker, so they can be marked failed if the worker is shut down mid-job.
const activeJobs = new Set<string>();
let shutdownDb: any = null;
addEventListener("beforeunload", () => {
  if (!shutdownDb || !activeJobs.size) return;
  shutdownDb.from("pickups").update({ status: "failed", error: "Interrupted (the server stopped mid-step). Try again." })
    .in("id", [...activeJobs]).eq("status", "working").then(() => {}, () => {});
});

// The two steps. Each returns the full reply (old, wait-and-reply pages) and what gets parked (no transcript).
async function stepQuestions(db: any, model: string, body: any) {
  const spec = await latestSpec(db);
  const messages = [{ role: "user", content: firstUserMessage(String(body.transcript), body.dictation) }];
  const r = await callClaude(model, spec.spec_text, messages);
  const common = { ...readQuestionsReply(r.text), spec_version: spec.version, model, usage: r.usage,
    cost_usd: cost(model, r.usage), truncated: r.stop === "max_tokens" };
  return { full: { ...common, exchange: [...messages, { role: "assistant", content: r.text }] }, parked: { ...common, reply: r.text } };
}
async function stepNote(db: any, model: string, body: any) {
  const spec = await latestSpec(db);
  const added = [{ role: "user", content: answersMessage(body.answers) }];
  const r = await callClaude(model, spec.spec_text, [...body.exchange, ...added], undefined, NOTE_EFFORT[model]);
  added.push({ role: "assistant", content: r.text });
  const read = readNoteReply(r.text);
  // Lengths only, never content: shows where output tokens go when the note is short but output is high.
  console.log(`note step: effort ${r.effort}, out ${r.usage.output_tokens} tokens, stop ${r.stop}, reply ${r.text.length} chars, ` +
    `note ${read.note.length} chars, before NOTE line ${r.text.length - read.text.length} chars, hidden blocks ${JSON.stringify(r.hidden)}`);
  const common = { ...read, spec_version: spec.version, model, usage: r.usage,
    cost_usd: cost(model, r.usage), truncated: r.stop === "max_tokens" };
  return { full: { ...common, exchange: [...body.exchange, ...added] }, parked: { ...common, added } };
}

// ---- Background review (README: "Background review") ----
// Clinical rules come from the spec; these messages only say which section applies, the app's departures
// (no four-item cap, repeats matched by headline, no searching at close) and the JSON shape.
// Each piece is a job the phone drops off and collects (status only), and retries until it lands.
const SESSION_TYPES = ["testing gap", "test suggested", "instinct right", "instinct wrong", "knowledge gap", "process"];

const sessionReviewMsg = (known: string) => `This is the review step for the run above. The run is closed and the note is final.

Apply the spec's CLAUDE SUGGESTIONS rules to this session, with these app changes:
- No four-item cap. Include every point that would have changed the reasoning, every clear strength, and nothing else.
- Leave out client explanations; they are reviewed separately.
- Anything about how the note, the questions or the flow worked (anything that could change the spec or the app) is a "process" point.
- Before writing a point, check it against the points already raised in earlier sessions, listed below by id. If this session's point is the same point (same gap or strength, even if worded differently), it is a repeat.

Points already raised (id, type, headline):
${known || "(none yet)"}

Reply with a JSON array only, no other text. One object per point, in one of two shapes.
A repeat: {"same_as": the id from the list, "point": one line on what happened this session, "why_it_matters": one line, or null}
A new point: {"point_type": one of ${SESSION_TYPES.map((t) => `"${t}"`).join(", ")},
 "headline": a short, stable name for the point (under 10 words) that a later session could match, e.g. "No compensation check in shoulder abduction",
 "region": string or null, "structure": string or null, "test_name": string or null,
 "point": what was done or said in this session, stated plainly (no third person, no subject),
 "how_to": the correct approach or better wording; for a test, position, what is applied, what counts as positive, and what a positive and a negative would each tell; null for instinct right,
 "why_it_matters": what it cost or risked in this session, from this case; for instinct right, why it was right}
Keep every field to one or two sentences, except how_to for a test. No client names.`;

const modelsReviewMsg = (count: number, positions: string) => `This is the review step for the run above. The run is closed and the note is final.

Review the client explanations in the Models to confirm section (M1 to M${count}), using the spec's CLIENT EXPLANATIONS rules with these app changes: no web search (evidence is checked later, separately); every model gets looked at; papers are not suggested.

For each model, read Dante's answer. If he didn't confirm it or restate it in his own words, return {"n": number, "skip": true}.
Otherwise compare the model, as he confirmed or corrected it, with these open Reasoning Matrix positions (id in brackets):
${positions || "(none)"}

Reply with a JSON array only, no other text, one object per model:
{"n": the model number,
 "model": the model in Dante's confirmed words,
 "match": "same" (a position above already says this) | "different" (a position covers it but this says it differently: more confidently than recorded, or a version already moved on from) | "new" (no position covers it),
 "position_id": the matching position's id for same or different, else null,
 "headline": a short name for the model (under 10 words),
 "difference": for different, one or two sentences on how it differs from the recorded position, else null,
 "weakest_link": for new, the weakest link and what saying it this way to clients risks, else null,
 "refined_model": for new, what is more accurate, else null,
 "client_script": for new, one or two plain sentences to say in clinic instead, else null}
For new models, judge from what you already know and say where you are unsure; "I don't know" beats a hedged guess. No client names.`;

// The first JSON array ("[") or object ("{") in the reply, as expected (text blocks may carry words around it).
function extractJson(text: string, open: "[" | "{"): any {
  const start = text.indexOf(open);
  if (start < 0) throw new Error("No JSON in the review reply");
  const close = open === "[" ? "]" : "}";
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return JSON.parse(text.slice(start, i + 1));
  }
  throw new Error("Unfinished JSON in the review reply (cut off?)");
}
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const shorten = (s: string, n = 80) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// How many models (M1, M2…) the question reply asked about.
function modelCount(exchange: { role: string; content: string }[]): number {
  const reply = exchange[1]?.content ?? "";
  const models = splitSections(readQuestionsReply(reply).text ?? "").models ?? "";
  const nums = [...models.matchAll(/^\s*\**M(\d+)\b/gm)].map((m) => Number(m[1]));
  return nums.length ? Math.min(Math.max(...nums), 10) : 0;
}

async function sessionDone(db: any, noteId: string) {
  const { data } = await db.from("notes").select("suggestions_text").eq("id", noteId).maybeSingle();
  if (!data) throw new Error("That note isn't saved, so there's nothing to review");
  return data.suggestions_text !== null;
}
async function modelsDone(db: any, noteId: string, exchange: any[]) {
  if (modelCount(exchange) === 0) return true;
  const { count } = await db.from("development_points").select("id", { count: "exact", head: true })
    .eq("session_id", noteId).eq("point_type", "model verdict");
  return (count ?? 0) > 0;
}

async function reviewSession(db: any, model: string, noteId: string, exchange: any[]) {
  const spec = await latestSpec(db);
  const { data: origins, error: oErr } = await db.from("development_points")
    .select("id, point_type, headline, region, structure, test_name")
    .eq("raised_by", "review").is("same_as", null).not("headline", "is", null).neq("point_type", "model verdict")
    .order("created_at", { ascending: true });
  if (oErr) throw new Error("Couldn't load earlier points");
  const byId = new Map((origins ?? []).map((o: any) => [o.id, o]));
  const known = (origins ?? []).map((o: any) => `- [${o.id}] (${o.point_type}) ${o.headline}`).join("\n");
  // No tools: tools sit ahead of the system prompt in the cache, so leaving them out reuses the run's cache.
  const r = await callClaude(model, spec.spec_text, [...exchange, { role: "user", content: sessionReviewMsg(known) }]);
  const items = extractJson(r.text, "[");
  if (!Array.isArray(items)) throw new Error("Session review reply wasn't a list");
  const rows: any[] = [];
  for (const p of items) {
    const origin = typeof p?.same_as === "string" ? byId.get(p.same_as) as any : null;
    if (origin) {
      if (!str(p.point)) continue;
      rows.push({ session_id: noteId, raised_by: "review", same_as: origin.id, point_type: origin.point_type, headline: origin.headline,
        region: origin.region, structure: origin.structure, test_name: origin.test_name, point: str(p.point), how_to: null,
        why_it_matters: str(p.why_it_matters) });
    } else if (SESSION_TYPES.includes(p?.point_type) && str(p?.point)) {
      rows.push({ session_id: noteId, raised_by: "review", same_as: null, point_type: p.point_type,
        headline: str(p.headline) ?? shorten(str(p.point)!), region: str(p.region), structure: str(p.structure),
        test_name: str(p.test_name), point: str(p.point), how_to: str(p.how_to), why_it_matters: str(p.why_it_matters) });
    }
  }
  if (rows.length) {
    const { error } = await db.from("development_points").insert(rows);
    if (error) throw new Error("Couldn't save the session review rows");
  }
  const readable = rows.map((p: any) => p.same_as
    ? `- [${p.point_type}, again] ${p.headline}: ${p.point}${p.why_it_matters ? `\n  Why it matters: ${p.why_it_matters}` : ""}`
    : `- [${p.point_type}] ${p.headline}: ${p.point}` + (p.how_to ? `\n  Better: ${p.how_to}` : "") +
      (p.why_it_matters ? `\n  Why it matters: ${p.why_it_matters}` : "")).join("\n");
  // suggestions_text doubles as the "session review landed" marker, so it's written last and never left empty.
  const { error: nErr } = await db.from("notes").update({ suggestions_text: readable || "(nothing worth raising)" }).eq("id", noteId);
  if (nErr) throw new Error("Couldn't mark the session review as done");
  const repeats = rows.filter((x) => x.same_as).length;
  console.log(`review session ${noteId}: ${rows.length} rows (${repeats} repeats), out ${r.usage.output_tokens} tokens, US$${cost(model, r.usage)}`);
}

async function reviewModels(db: any, model: string, noteId: string, exchange: any[]) {
  const count = modelCount(exchange);
  if (!count) return;
  const spec = await latestSpec(db);
  const { data: open } = await db.from("reasoning_positions").select("id").is("succeeded_by", null);
  const openIds = new Set((open ?? []).map((p: any) => p.id));
  const r = await callClaude(model, spec.spec_text, [...exchange, { role: "user", content: modelsReviewMsg(count, await matrixPositions(db)) }]);
  const items = extractJson(r.text, "[");
  if (!Array.isArray(items)) throw new Error("Models review reply wasn't a list");
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Australia/Sydney" });
  let logged = 0;
  for (const v of items) {
    if (v?.skip) continue;
    const said = str(v?.model);
    if (!said) continue;
    let match = ["same", "different", "new"].includes(v.match) ? v.match : "new";
    let positionId = match !== "new" && openIds.has(v.position_id) ? v.position_id : null;
    if (!positionId) {
      match = "new";
      const { data, error } = await db.from("reasoning_positions").insert({ statement: said, status: "open" }).select("id").single();
      if (error || !data) throw new Error(`M${v.n}: couldn't add the new position`);
      positionId = data.id;
    }
    const difference = match === "different" ? str(v.difference) : null;
    const { error: entErr } = await db.from("reasoning_entries").insert({
      position: positionId, happened_on: today, source_type: "clinic observation", source_detail: `Clinical Notes review, note ${noteId}`,
      what_happened: `Explained to a client: ${said}${difference ? `\n\nDiffers from the recorded position: ${difference}` : ""}`, effect: "neutral" });
    if (entErr) throw new Error(`M${v.n}: couldn't log to the Reasoning Matrix`);
    const { data: first } = await db.from("development_points").select("id, headline").eq("point_type", "model verdict")
      .eq("position_id", positionId).is("same_as", null).order("created_at", { ascending: true }).limit(1).maybeSingle();
    const howTo = match === "new"
      ? [str(v.refined_model), str(v.client_script) ? `Say instead: ${v.client_script}` : null,
         "(From Claude's own knowledge; not yet checked against evidence.)"].filter(Boolean).join("\n\n")
      : null;
    const { error } = await db.from("development_points").insert({
      session_id: noteId, raised_by: "review", point_type: "model verdict", point: said, position_id: positionId,
      same_as: first?.id ?? null, headline: first?.headline ?? str(v.headline) ?? shorten(said),
      how_to: howTo, why_it_matters: match === "new" ? str(v.weakest_link) : difference,
    });
    if (error) throw new Error(`M${v.n}: couldn't save the model verdict row`);
    logged++;
  }
  console.log(`review models ${noteId}: ${logged} of ${count} logged, out ${r.usage.output_tokens} tokens, US$${cost(model, r.usage)}`);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  if (!(await authorised(req, db))) return json({ error: "Not signed in" }, 401);

  if ((req.headers.get("content-type") ?? "").includes("multipart/form-data")) {
    try {
      const form = await req.formData();
      const audio = form.get("audio");
      if (!(audio instanceof File) || !audio.size) return json({ error: "No audio" }, 400);
      return json({ text: await transcribe(db, audio, String(form.get("context") ?? "")) });
    } catch (e) {
      console.error("clinical_notes transcribe error:", (e as Error).message);
      return json({ error: (e as Error).message }, 500);
    }
  }

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Body must be JSON" }, 400); }
  const model = MODELS[body.model ?? DEFAULT_MODEL] ?? MODELS[DEFAULT_MODEL];

  try {
    if (body.action === "collect" || body.action === "drop") {
      if (typeof body.job_id !== "string" || !UUID.test(body.job_id)) return json({ error: "Bad job_id" }, 400);
      await sweep(db);
      if (body.action === "drop") {
        await db.from("pickups").delete().eq("id", body.job_id);
        return json({ dropped: true });
      }
      const { data } = await db.from("pickups").select("status, locked_result, error, created_at").eq("id", body.job_id).maybeSingle();
      if (!data) return json({ status: "missing" });
      return json({ status: data.status, locked_result: data.locked_result ?? undefined, error: data.error ?? undefined,
        age_s: Math.round((Date.now() - Date.parse(data.created_at)) / 1000) });
    }

    if (body.action === "close") {
      const note = String(body.note ?? "").trim();
      if (!note) return json({ error: "No note to save" }, 400);
      const cost_usd = Number.isFinite(Number(body.cost_usd)) && body.cost_usd !== null ? Number(body.cost_usd) : null;
      const { data, error } = await db.from("notes").insert({
        note_text: note,
        spec_version: body.spec_version ? String(body.spec_version) : null,
        model: body.model ? String(body.model) : null,
        cost_usd,
      }).select("id").single();
      if (error || !data) throw new Error("Couldn't save the note");
      return json({ note_id: data.id });
    }

    if (body.action === "review") {
      const noteId = String(body.note_id ?? "");
      const jobId = String(body.job?.id ?? "");
      const piece = body.piece === "session" || body.piece === "models" ? body.piece : null;
      if (!piece || !UUID.test(noteId) || !UUID.test(jobId) || !validExchange(body.exchange)) return json({ error: "Bad review request" }, 400);
      await sweep(db);
      const { error: insErr } = await db.from("pickups").insert({ id: jobId, step: `review_${piece}` });
      if (insErr) return insErr.code === "23505" ? json({ job_id: jobId, status: "working" }) : json({ error: "Couldn't start the review" }, 500);
      shutdownDb = db; activeJobs.add(jobId);
      const work = (async () => {
        try {
          const done = piece === "session" ? await sessionDone(db, noteId) : await modelsDone(db, noteId, body.exchange);
          if (!done) {
            if (piece === "session") await reviewSession(db, model, noteId, body.exchange);
            else await reviewModels(db, model, noteId, body.exchange);
          }
          await db.from("pickups").update({ status: "ready" }).eq("id", jobId);
        } catch (e) {
          console.error(`review ${piece} ${noteId} failed:`, (e as Error).message); // message only
          await db.from("pickups").update({ status: "failed", error: (e as Error).message.slice(0, 300) }).eq("id", jobId);
        } finally {
          activeJobs.delete(jobId);
        }
      })();
      EdgeRuntime.waitUntil(work);
      return json({ job_id: jobId, status: "working" });
    }

    if (body.action === "feedback") {
      const text = String(body.text ?? "").trim();
      if (!text) return json({ error: "Nothing to save" }, 400);
      const { error } = await db.from("development_points").insert({ point_type: "process", raised_by: "dante", point: text });
      if (error) throw new Error("Couldn't save the feedback");
      return json({ saved: true });
    }

    let step: ((db: any, model: string, body: any) => Promise<{ full: any; parked: any }>) | null = null;
    if (body.action === "questions") {
      if (!String(body.transcript ?? "").trim()) return json({ error: "No transcript" }, 400);
      step = stepQuestions;
    } else if (body.action === "note") {
      if (!validExchange(body.exchange)) return json({ error: "Missing or malformed exchange" }, 400);
      step = stepNote;
    }

    if (step) {
      // Old pages (no job): wait and reply, as before.
      if (body.job === undefined) return json((await step(db, model, body)).full);

      if (!validJob(body.job)) return json({ error: "Bad job" }, 400);
      const { id, key } = body.job;
      await sweep(db);
      const { error: insErr } = await db.from("pickups").insert({ id, step: body.action });
      // Same job sent twice (a reply lost on the way back): it's already running, so just say so.
      if (insErr) return insErr.code === "23505" ? json({ job_id: id, status: "working" }) : json({ error: "Couldn't start the job" }, 500);

      shutdownDb = db; activeJobs.add(id);
      const work = (async () => {
        try {
          const { parked } = await step!(db, model, body);
          await db.from("pickups").update({ status: "ready", locked_result: await lock(key, parked) }).eq("id", id);
        } catch (e) {
          console.error("clinical_notes job error:", (e as Error).message); // message only
          await db.from("pickups").update({ status: "failed", error: (e as Error).message.slice(0, 300) }).eq("id", id);
        } finally {
          activeJobs.delete(id);
        }
      })();
      EdgeRuntime.waitUntil(work);
      return json({ job_id: id, status: "working" });
    }

    return json({ error: `Unknown action: ${body.action}` }, 400);
  } catch (e) {
    console.error("clinical_notes error:", (e as Error).message); // message only — never the body
    return json({ error: (e as Error).message }, 500);
  }
});
