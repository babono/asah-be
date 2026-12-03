// Pre-submit photo coverage hint for staff. See handler.ts for the contract.
// Uses the same AI_* secrets as ai-photo-check. Deployed with JWT verification on.
import OpenAI from "npm:openai@5";
import { handle, requireUser, serviceClient, userClient } from "../_shared/http.ts";
import type { ChatResponse } from "../ai-photo-check/provider.ts";
import { checkCoverage } from "./coverage.ts";
import { handlePrecheck, type PrecheckItem } from "./handler.ts";

const AI_API_KEY = Deno.env.get("AI_API_KEY");
const AI_MODEL = Deno.env.get("AI_MODEL");
const AI_PROVIDER = Deno.env.get("AI_PROVIDER") ?? "unknown";
const EXTRA_BODY = AI_PROVIDER === "qwen" ? { enable_thinking: false } : {};

const openai = AI_API_KEY && AI_MODEL
  ? new OpenAI({ apiKey: AI_API_KEY, baseURL: Deno.env.get("AI_BASE_URL"), timeout: 20_000, maxRetries: 0 })
  : null;

Deno.serve(handle((req) =>
  handlePrecheck(req, {
    requireUser: async (r) => (await requireUser(userClient(r))).id,
    loadItem: async (r, itemId) => {
      const { data } = await userClient(r).from("checklist_items")
        .select("label, ai_check_enabled, ai_views").eq("id", itemId).maybeSingle();
      return data as PrecheckItem | null;
    },
    mode: async () => {
      const { data } = await serviceClient().from("app_settings").select("value").eq("key", "ai_photo_check").maybeSingle();
      return (data?.value as { mode?: string } | null)?.mode ?? "off";
    },
    coverage: openai
      ? (input) =>
        checkCoverage({
          complete: (body) =>
            openai.chat.completions.create(
              body as unknown as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming,
            ) as Promise<ChatResponse>,
        }, AI_MODEL!, input, EXTRA_BODY)
      : null,
  })
));
