// Calls the vision model for one segment of a practical test video. Any
// OpenAI-compatible API works (same AI_BASE_URL / AI_MODEL as the photo check).
// Frames go as images with a time label before each, so the model can say
// when it saw something.
import { z } from "npm:zod@3";
import { extractJson } from "../ai-photo-check/provider.ts";
import type { ChatClient, ChatResponse } from "../ai-photo-check/provider.ts";
import { PROMPTS } from "./prompts/index.ts";

export type Verdict = "pass" | "redo" | "unsure";
export type LineResult = { criterion_id: string; verdict: Verdict; at_seconds: number | null; note: string };

export const SegmentOutputSchema = z.object({
  video_usable: z.boolean(),
  right_task: z.boolean().default(true),
  findings: z.array(z.object({
    key: z.string(),
    /** Movement prompt: what the body part did, written before the verdict. Kept in raw. */
    observation: z.string().optional(),
    verdict: z.enum(["pass", "redo", "unsure"]),
    at_seconds: z.number().nullable().default(null),
    note: z.string().default(""),
  })).max(30),
  reasons: z.array(z.string()).max(5).default([]),
});
export type SegmentOutput = z.infer<typeof SegmentOutputSchema>;

export type SegmentInput = {
  promptVersion: string;
  moduleTitle: string;
  setup: string | null;
  stepTitle: string;
  stepHint: string | null;
  lines: { criterion_id: string; title: string; standard: string }[];
  frames: { t: number; dataUrl: string }[];
};

export type SegmentResult = {
  usable: boolean;
  results: LineResult[];
  reasons: string[];
  raw: unknown;
  usage: { input: number; output: number };
  model: string;
};

export type CheckSegment = (input: SegmentInput) => Promise<SegmentResult>;

export function createSegmentChecker(client: ChatClient, model: string, extraBody: Record<string, unknown> = {}): CheckSegment {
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

  return async (input) => {
    const prompt = PROMPTS[input.promptVersion];
    if (!prompt) throw new Error(`unknown prompt version ${input.promptVersion}`);
    if (input.frames.length === 0) throw new Error("no frames");
    // Short keys keep ids out of the prompt; mapped back below.
    const lines = input.lines.map((l, i) => ({ key: `l${i + 1}`, title: l.title, standard: l.standard }));
    const content: unknown[] = [{
      type: "text",
      text: prompt.userText({
        moduleTitle: input.moduleTitle,
        setup: input.setup,
        stepTitle: input.stepTitle,
        stepHint: input.stepHint,
        lines,
      }),
    }];
    for (const f of input.frames) {
      content.push({ type: "text", text: `t=${f.t}s` });
      content.push({ type: "image_url", image_url: { url: f.dataUrl } });
    }
    const messages = [{ role: "system", content: prompt.SYSTEM }, { role: "user", content }];

    const usage = { input: 0, output: 0 };
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await call(messages);
      usage.input += res.usage?.prompt_tokens ?? 0;
      usage.output += res.usage?.completion_tokens ?? 0;
      const parsed = SegmentOutputSchema.safeParse(extractJson(res.choices[0]?.message?.content ?? ""));
      if (parsed.success) {
        return { ...normalise(parsed.data, input), raw: parsed.data, usage, model };
      }
    }
    throw new Error("model returned invalid output twice");
  };
}

/**
 * One result per line, always:
 * - unusable frames or a different activity: every line "unsure"
 * - a line the model skipped: "unsure"
 * - "at_seconds" kept only when it is one of the frame times' range
 */
export function normalise(o: SegmentOutput, input: Pick<SegmentInput, "lines" | "frames">): Omit<SegmentResult, "raw" | "usage" | "model"> {
  const trim = (s: string) => s.trim().slice(0, 200);
  // "usable" is about the picture; a wrong task makes every line unsure but the video is still clear.
  const usable = o.video_usable;
  const judge = o.video_usable && o.right_task;
  const first = input.frames[0]?.t ?? 0;
  const last = input.frames[input.frames.length - 1]?.t ?? 0;
  const results = input.lines.map((l, i): LineResult => {
    const f = o.findings.find((x) => x.key === `l${i + 1}`);
    if (!judge || !f) {
      const note = !o.video_usable ? "Video tidak cukup jelas untuk dinilai"
        : !o.right_task ? "Video tidak menunjukkan tugas ini" : "";
      return { criterion_id: l.criterion_id, verdict: "unsure", at_seconds: null, note };
    }
    const at = f.at_seconds !== null && f.at_seconds >= first - 1 && f.at_seconds <= last + 1
      ? Math.round(f.at_seconds * 10) / 10
      : null;
    return { criterion_id: l.criterion_id, verdict: f.verdict, at_seconds: f.verdict === "unsure" ? null : at, note: trim(f.note) };
  });
  return { usable, results, reasons: o.reasons.slice(0, 3).map(trim) };
}
