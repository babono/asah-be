// AI check of practical test videos (spec: migration 20261206100000_ai_practical_check.sql).
// Called every minute by pg_cron + pg_net with `Authorization: Bearer <AI_WORKER_SECRET>`.
// Deploy with --no-verify-jwt. Uses the same model secrets as ai-photo-check
// (AI_PROVIDER, AI_BASE_URL, AI_API_KEY, AI_MODEL) and the Cloudflare Stream secrets.
import OpenAI from "npm:openai@5";
import { serviceClient } from "../_shared/http.ts";
import { CUSTOMER_CODE, signedToken } from "../_shared/cloudflare.ts";
import type { ChatResponse } from "../ai-photo-check/provider.ts";
import { createSegmentChecker } from "./provider.ts";
import { type ClaimedPracticalCheck, handle } from "./worker.ts";

const AI_API_KEY = Deno.env.get("AI_API_KEY");
const AI_MODEL = Deno.env.get("AI_MODEL");
const AI_BASE_URL = Deno.env.get("AI_BASE_URL");
const AI_PROVIDER = Deno.env.get("AI_PROVIDER") ?? "unknown";
const EXTRA_BODY = AI_PROVIDER === "qwen" ? { enable_thinking: false } : {};

const checkSegment = AI_API_KEY && AI_MODEL
  ? (() => {
    const openai = new OpenAI({ apiKey: AI_API_KEY, baseURL: AI_BASE_URL, timeout: 90_000, maxRetries: 0 });
    return createSegmentChecker({
      complete: (body) =>
        openai.chat.completions.create(
          body as unknown as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming,
        ) as Promise<ChatResponse>,
    }, AI_MODEL, EXTRA_BODY);
  })()
  : null;

const supabase = serviceClient();

async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.message}`);
  return data as T;
}

// One signed token per video for the whole run (frames are fetched within minutes).
const tokens = new Map<string, Promise<string>>();

async function frame(uid: string, seconds: number, height: number): Promise<Uint8Array> {
  if (!CUSTOMER_CODE) throw new Error("CLOUDFLARE_STREAM_CUSTOMER_CODE is not set");
  if (!tokens.has(uid)) tokens.set(uid, signedToken(uid, { ttlSeconds: 3600 }).then((t) => t.token));
  const token = await tokens.get(uid)!;
  // A square box with fit=clip keeps the aspect ratio: landscape and portrait
  // videos both come out with `height` px on the short side. Cloudflare wants
  // even sizes (854 for 480).
  const box = Math.round((height * 16) / 9 / 2) * 2;
  const url = `https://customer-${CUSTOMER_CODE}.cloudflarestream.com/${token}/thumbnails/thumbnail.jpg` +
    `?time=${seconds}s&width=${box}&height=${box}&fit=clip`;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url);
    if (res.ok) return new Uint8Array(await res.arrayBuffer());
    await res.body?.cancel();
    if (attempt >= 2 || res.status < 500) throw new Error(`frame at ${seconds}s: HTTP ${res.status}`);
    await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
  }
}

Deno.serve((req) =>
  handle(req, {
    workerSecret: Deno.env.get("AI_WORKER_SECRET"),
    provider: AI_PROVIDER,
    checkSegment,
    claim: async (limit) =>
      (await rpc<ClaimedPracticalCheck[] | null>("ai_claim_practical_checks", { p_limit: limit })) ?? [],
    frame,
    complete: (id, result) => rpc("ai_complete_practical_check", { p_check: id, p_result: result }),
    fail: (id, message) => rpc("ai_fail_practical_check", { p_check: id, p_error: message }),
  }).catch((e) => {
    console.error("ai-practical-check run failed:", e instanceof Error ? e.message : e);
    return new Response(JSON.stringify({ error: "worker error" }), { status: 500 });
  })
);
