// The one place that talks to the vision model. Any OpenAI-compatible API works
// (Qwen on Alibaba Cloud Model Studio, DeepSeek, OpenRouter...): switching is
// AI_BASE_URL / AI_MODEL only.
//
// The model reports each point of the standard; the verdict, missing photo
// areas and missing supplies are derived here, so the rules stay in code.
import { z } from "npm:zod@3";
import { type PhotoView, PROMPTS } from "./prompts/index.ts";

export type Finding = { criterion: string; status: "ok" | "problem" | "not_visible"; note: string };

export type PhotoCheckResult = {
  verdict: "clean" | "not_clean" | "unsure";
  confidence: number;
  right_area: boolean;
  photo_usable: boolean;
  reasons: string[];
  findings: Finding[];
  views_missing: string[];
  supplies_missing: string[];
};

export const ModelOutputSchema = z.object({
  photo_usable: z.boolean(),
  right_area: z.boolean(),
  views_seen: z.array(z.string()).default([]),
  findings: z.array(z.object({
    criterion: z.string(),
    status: z.enum(["ok", "problem", "not_visible"]),
    note: z.string().default(""),
  })).max(30),
  supplies: z.array(z.object({
    item: z.string(),
    status: z.enum(["ok", "missing", "not_visible"]),
  })).max(20).default([]),
  confidence: z.number(),
  reasons: z.array(z.string()).max(5).default([]),
});
export type ModelOutput = z.infer<typeof ModelOutputSchema>;

export type CheckPhotoInput = {
  imageDataUrls: string[];
  itemLabel: string;
  criteria: string;
  supplies: string[];
  views: PhotoView[];
  promptVersion: string;
};

export type CheckPhotoOutput = {
  result: PhotoCheckResult;
  raw: unknown; // the model's parsed JSON, before normalising (never the images)
  usage: { input: number; output: number };
  model: string;
};

export type CheckPhoto = (input: CheckPhotoInput) => Promise<CheckPhotoOutput>;

/** The subset of a chat completion response we read. */
export type ChatResponse = {
  choices: { message?: { content?: string | null } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
};

/** Sends one chat completion request (an OpenAI client in production, a fake in tests). */
export type ChatClient = { complete(body: Record<string, unknown>): Promise<ChatResponse> };

/**
 * @param extraBody provider-specific request fields, e.g. `{ enable_thinking: false }` for Qwen
 *   so hybrid thinking models answer directly instead of paying for reasoning tokens.
 */
export function createPhotoChecker(
  client: ChatClient,
  model: string,
  extraBody: Record<string, unknown> = {},
): CheckPhoto {
  // Some providers reject response_format; after the first rejection, stop sending it.
  let jsonMode = true;

  async function call(messages: unknown[]): Promise<ChatResponse> {
    const body = { ...extraBody, model, temperature: 0, messages };
    if (jsonMode) {
      try {
        return await client.complete({ ...body, response_format: { type: "json_object" } });
      } catch (e) {
        if ((e as { status?: number })?.status !== 400) throw e;
        jsonMode = false;
      }
    }
    return await client.complete(body);
  }

  return async ({ imageDataUrls, itemLabel, criteria, supplies, views, promptVersion }) => {
    const prompt = PROMPTS[promptVersion];
    if (!prompt) throw new Error(`unknown prompt version ${promptVersion}`);
    if (imageDataUrls.length === 0) throw new Error("no photos");
    const text = prompt.userText({ itemLabel, criteria, supplies, views });
    const usage = { input: 0, output: 0 };

    async function ask(urls: string[]): Promise<ModelOutput> {
      const messages = [
        { role: "system", content: prompt.SYSTEM },
        {
          role: "user",
          content: [{ type: "text", text }, ...urls.map((url) => ({ type: "image_url", image_url: { url } }))],
        },
      ];
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await call(messages);
        usage.input += res.usage?.prompt_tokens ?? 0;
        usage.output += res.usage?.completion_tokens ?? 0;
        const parsed = ModelOutputSchema.safeParse(extractJson(res.choices[0]?.message?.content ?? ""));
        if (parsed.success) return parsed.data;
      }
      throw new Error("model returned invalid output twice");
    }

    if (prompt.perPhoto && imageDataUrls.length > 1) {
      const perPhoto = await Promise.all(imageDataUrls.map((url) => ask([url])));
      const merged = mergeOutputs(perPhoto);
      return { result: normalise(merged, views), raw: { merged, per_photo: perPhoto }, usage, model };
    }
    const out = await ask(imageDataUrls);
    return { result: normalise(out, views), raw: out, usage, model };
  };
}

/**
 * Combines the answers for each photo of one check (per-photo prompts):
 * - only usable photos of the right place count; if none, the first answer stands
 * - a point is a problem if any photo shows one, else ok if any photo shows it fine,
 *   else not visible; points are matched by position (one per line of the standard)
 * - a supply is ok if any photo shows it, missing only if never seen ok
 * - areas seen are the union; confidence is the lowest
 */
export function mergeOutputs(outs: ModelOutput[]): ModelOutput {
  const counted = outs.filter((o) => o.photo_usable && o.right_area);
  if (counted.length === 0) return outs[0];
  if (counted.length === 1) return counted[0];

  const rank = { problem: 2, ok: 1, not_visible: 0 } as const;
  const findings: ModelOutput["findings"] = [];
  const n = Math.max(...counted.map((o) => o.findings.length));
  for (let i = 0; i < n; i++) {
    const at = counted.map((o) => o.findings[i]).filter((f): f is ModelOutput["findings"][number] => Boolean(f));
    const status = at.reduce<Finding["status"]>((best, f) => (rank[f.status] > rank[best] ? f.status : best), "not_visible");
    const notes = [...new Set(at.filter((f) => f.status === status).map((f) => f.note.trim()).filter(Boolean))];
    findings.push({ criterion: at[0].criterion, status, note: status === "ok" ? "" : notes.join("; ") });
  }

  const supplyRank = { ok: 2, missing: 1, not_visible: 0 } as const;
  const supplies: ModelOutput["supplies"] = [];
  const m = Math.max(0, ...counted.map((o) => o.supplies.length));
  for (let i = 0; i < m; i++) {
    const at = counted.map((o) => o.supplies[i]).filter((x): x is ModelOutput["supplies"][number] => Boolean(x));
    type SupplyStatus = ModelOutput["supplies"][number]["status"];
    const status = at.reduce<SupplyStatus>((best, x) => (supplyRank[x.status] > supplyRank[best] ? x.status : best), "not_visible");
    supplies.push({ item: at[0].item, status });
  }

  const problems = findings.filter((f) => f.status === "problem");
  return {
    photo_usable: true,
    right_area: true,
    views_seen: [...new Set(counted.flatMap((o) => o.views_seen))],
    findings,
    supplies,
    confidence: Math.min(...counted.map((o) => o.confidence)),
    reasons: problems.length ? problems.map((f) => f.note || f.criterion) : ["Semua kriteria terpenuhi"],
  };
}

/**
 * Turns the model's per-point report into the stored result:
 * - unusable photos or the wrong place: "unsure"
 * - any visible problem: "not_clean"
 * - nothing could be judged: "unsure"
 * - otherwise "clean"
 * Missing supplies never affect the verdict.
 */
export function normalise(o: ModelOutput, views: PhotoView[]): PhotoCheckResult {
  const trim = (s: string) => s.trim().slice(0, 200);
  const findings = o.findings.map((f) => ({ criterion: trim(f.criterion), status: f.status, note: trim(f.note) }));
  const problems = findings.filter((f) => f.status === "problem");
  const judged = findings.filter((f) => f.status !== "not_visible");

  const seen = new Set(o.views_seen);
  const missingViews = views.filter((v) => !seen.has(v.key));

  // A problem that is visible is real even if an area is missing. Without one,
  // an area nobody photographed means the AI cannot call it clean: a manager
  // should look (staff skipping the cubicle photo must not pass as clean).
  let verdict: PhotoCheckResult["verdict"];
  if (!o.photo_usable || !o.right_area) verdict = "unsure";
  else if (problems.length > 0) verdict = "not_clean";
  else if (findings.length > 0 && judged.length === 0) verdict = "unsure";
  else if (missingViews.length > 0) verdict = "unsure";
  else verdict = "clean";

  const reasons = verdict === "not_clean"
    ? problems.map((f) => f.note || f.criterion)
    : verdict === "clean"
    ? ["Semua kriteria terpenuhi"]
    : missingViews.length > 0 && o.photo_usable && o.right_area
    ? [`Belum ada foto: ${missingViews.map((v) => v.label).join(", ")}`]
    : o.reasons;

  return {
    verdict,
    confidence: Math.min(1, Math.max(0, o.confidence)),
    right_area: o.right_area,
    photo_usable: o.photo_usable,
    reasons: reasons.slice(0, 3).map(trim),
    findings,
    views_missing: missingViews.map((v) => v.key),
    supplies_missing: o.supplies.filter((s) => s.status === "missing").map((s) => trim(s.item)),
  };
}

/** Parses the text as JSON, or else the first balanced {...} object inside it. */
export function extractJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // fall through: look for an object wrapped in prose or a code fence
  }
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) {
      try {
        return JSON.parse(text.slice(start, i + 1));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}
