// Quick "did the photos cover every area?" check, used by the app while staff
// fill a checklist (before submit). It never judges cleanliness: that is the
// worker's job after submit, and staff never see AI verdicts.
import { z } from "npm:zod@3";
import { type ChatClient, extractJson } from "../ai-photo-check/provider.ts";
import type { PhotoView } from "../ai-photo-check/prompts/index.ts";

export const MAX_IMAGES = 6;

const CoverageSchema = z.object({
  photo_usable: z.boolean(),
  views_seen: z.array(z.string()).default([]),
});

const SYSTEM = `You look at photos a restaurant employee took for a checklist item and say which of
the listed areas appear in them. Do not judge cleanliness. An area counts as shown when a
reasonable part of it is clearly visible in at least one photo.
Respond with a single JSON object and nothing else.`;

function userText(itemLabel: string, views: PhotoView[]): string {
  return `Checklist item: ${itemLabel}

Areas:
${views.map((v) => `- "${v.key}": ${v.label}`).join("\n")}

Return JSON: {"views_seen": [keys of the areas shown], "photo_usable": true if the photos are clear enough to see what they show}`;
}

export type CoverageResult = {
  photo_usable: boolean;
  views_missing: PhotoView[];
  usage: { input: number; output: number };
};

export async function checkCoverage(
  client: ChatClient,
  model: string,
  input: { imageDataUrls: string[]; itemLabel: string; views: PhotoView[] },
  extraBody: Record<string, unknown> = {},
): Promise<CoverageResult> {
  const messages = [
    { role: "system", content: SYSTEM },
    {
      role: "user",
      content: [
        { type: "text", text: userText(input.itemLabel, input.views) },
        ...input.imageDataUrls.map((url) => ({ type: "image_url", image_url: { url } })),
      ],
    },
  ];
  const usage = { input: 0, output: 0 };
  for (let attempt = 0; attempt < 2; attempt++) {
    // No response_format here: the answer is tiny and extractJson copes with prose around it.
    const res = await client.complete({ ...extraBody, model, temperature: 0, max_tokens: 200, messages });
    usage.input += res.usage?.prompt_tokens ?? 0;
    usage.output += res.usage?.completion_tokens ?? 0;
    const parsed = CoverageSchema.safeParse(extractJson(res.choices[0]?.message?.content ?? ""));
    if (parsed.success) {
      const seen = new Set(parsed.data.views_seen);
      return {
        photo_usable: parsed.data.photo_usable,
        views_missing: input.views.filter((v) => !seen.has(v.key)),
        usage,
      };
    }
  }
  throw new Error("model returned invalid output twice");
}

/** Accepts "data:image/jpeg;base64,..." or bare base64; returns a data URL or null. */
export function toDataUrl(image: unknown, maxChars = 4_000_000): string | null {
  if (typeof image !== "string" || image.length === 0 || image.length > maxChars) return null;
  if (image.startsWith("data:image/")) return /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(image) ? image : null;
  return /^[A-Za-z0-9+/=]+$/.test(image) ? `data:image/jpeg;base64,${image}` : null;
}
