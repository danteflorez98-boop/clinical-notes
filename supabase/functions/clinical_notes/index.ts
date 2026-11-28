// clinical_notes — the Clinical Notes Edge Function.
// Logic lives in README.md ("Logic"). Code follows it; if they disagree, the README wins.
//
// v0.2 (28 Nov 2026): locked to Dante's account; JWT checked in code (verify_jwt off at the gateway).
// v0.1 (28 Nov 2026): step 1 only — transcript + spec -> questions (or the note, when nothing needs asking).
//
// POST JSON { action: "questions", transcript, dictation?, model?: "opus" | "sonnet" }
//   -> { kind: "questions" | "note", text, note?, suggestions?, exchange, spec_version, model, usage, cost_usd, truncated }
//
// Privacy: the transcript is held in memory for the request only. Nothing is written to the database
// in this step, and request bodies are never logged.

import { createClient } from "npm:@supabase/supabase-js@2";

const MODELS: Record<string, string> = { opus: "claude-opus-5-5", sonnet: "claude-sonnet-5-5" };
const DEFAULT_MODEL = "opus";
const MAX_TOKENS = 8000;

// USD per million tokens. Opus 5.5: published rates. Sonnet 5.5: input/output published; cache rates assumed at the usual ratios.
const PRICES: Record<string, { in: number; out: number; cacheWrite: number; cacheRead: number }> = {
  "claude-opus-5-5": { in: 4, out: 20, cacheWrite: 5, cacheRead: 0.2 },
  "claude-sonnet-5-5": { in: 2, out: 10, cacheWrite: 2.5, cacheRead: 0.2 },
};

// The app contract. Not a paraphrase of the spec — it only tells the model how the app reads its reply.
const APP_CONTRACT = `This runs inside the Clinical Notes app, not a chat. Each run is one transcript with fresh context.

Begin your reply with a single line that says QUESTIONS or NOTE, then a blank line, then the reply exactly as the spec describes:
- QUESTIONS when you are outputting the question block (questions, then Models to confirm, then assumptions — or Models to confirm alone).
- NOTE when you are outputting the note directly, followed by Claude's suggestions after the separator the spec gives.

Never put anything before that first line.`;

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

function firstUserMessage(transcript: string, dictation?: string) {
  let msg = `Transcript:\n\n${transcript.trim()}`;
  if (dictation?.trim()) msg += `\n\nExtra dictation or context:\n\n${dictation.trim()}`;
  return msg;
}

async function callClaude(model: string, spec: string, messages: any[]) {
  const key = Deno.env.get("CLINICAL_NOTES_ANTHROPIC_KEY");
  if (!key) throw new Error("No CLINICAL_NOTES_ANTHROPIC_KEY");
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: MAX_TOKENS,
      system: [
        { type: "text", text: spec, cache_control: { type: "ephemeral" } },
        { type: "text", text: APP_CONTRACT },
      ],
      messages,
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message ?? `Anthropic HTTP ${res.status}`);
  const text = (data?.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("").trim();
  if (!text) throw new Error(`Empty reply (stop: ${data?.stop_reason})`);
  return { text, usage: data.usage ?? {}, stop: data.stop_reason as string };
}

function cost(model: string, u: any): number {
  const p = PRICES[model];
  if (!p) return 0;
  const usd =
    ((u.input_tokens ?? 0) * p.in +
      (u.output_tokens ?? 0) * p.out +
      (u.cache_creation_input_tokens ?? 0) * p.cacheWrite +
      (u.cache_read_input_tokens ?? 0) * p.cacheRead) / 1e6;
  return Math.round(usd * 10000) / 10000;
}

// Reads the reply: the QUESTIONS/NOTE line, then (for a note) the split at the suggestions separator.
function readReply(raw: string) {
  const m = raw.match(/^\s*(QUESTIONS|NOTE)\s*\n/);
  const kind = m ? (m[1].toLowerCase() as "questions" | "note") : (/\*\*Treatment Summary\*\*/.test(raw) ? "note" : "questions");
  const text = m ? raw.slice(m[0].length).trim() : raw.trim();
  if (kind === "questions") return { kind, text, tagged: !!m };
  const split = text.search(/\n\s*-{3,}\s*\n\s*\*\*Claude['’]s suggestions\*\*/i);
  const note = (split >= 0 ? text.slice(0, split) : text).trim();
  const suggestions = split >= 0 ? text.slice(split).replace(/^\s*-{3,}\s*/, "").trim() : "";
  return { kind, text, note, suggestions, tagged: !!m };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  if (!(await authorised(req, db))) return json({ error: "Not signed in" }, 401);

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Body must be JSON" }, 400); }

  try {
    if (body.action === "questions") {
      const transcript = String(body.transcript ?? "");
      if (!transcript.trim()) return json({ error: "No transcript" }, 400);
      const model = MODELS[body.model ?? DEFAULT_MODEL] ?? MODELS[DEFAULT_MODEL];
      const spec = await latestSpec(db);
      const messages = [{ role: "user", content: firstUserMessage(transcript, body.dictation) }];
      const r = await callClaude(model, spec.spec_text, messages);
      const reply = readReply(r.text);
      return json({
        ...reply,
        exchange: [...messages, { role: "assistant", content: r.text }],
        spec_version: spec.version,
        model,
        usage: r.usage,
        cost_usd: cost(model, r.usage),
        truncated: r.stop === "max_tokens",
      });
    }
    return json({ error: `Unknown action: ${body.action}` }, 400);
  } catch (e) {
    console.error("clinical_notes error:", (e as Error).message); // message only — never the body
    return json({ error: (e as Error).message }, 500);
  }
});
