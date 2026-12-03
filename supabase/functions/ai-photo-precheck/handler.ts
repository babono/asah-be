// POST { item_id, images: [base64 JPEG | data URL, ...] }  (signed-in user)
// -> { checked: true, photo_usable, views_missing: [{key, label}] }
//  | { checked: false, reason: "off" | "no_areas" | "not_configured" }
//
// A soft hint for staff before they submit ("also take a photo of the inside").
// It never blocks: on any failure the app simply shows nothing.
import { HttpError, json } from "../_shared/http.ts";
import type { PhotoView } from "../ai-photo-check/prompts/index.ts";
import { type CoverageResult, MAX_IMAGES, toDataUrl } from "./coverage.ts";

export type PrecheckItem = { label: string; ai_check_enabled: boolean; ai_views: PhotoView[] | null };

export type PrecheckDeps = {
  /** Throws HttpError(401) when the caller is not signed in. */
  requireUser(req: Request): Promise<string>;
  /** The item as the caller may see it (RLS), or null. */
  loadItem(req: Request, itemId: string): Promise<PrecheckItem | null>;
  mode(): Promise<string>;
  /** null when AI_API_KEY / AI_MODEL are not set. */
  coverage: ((input: { imageDataUrls: string[]; itemLabel: string; views: PhotoView[] }) => Promise<CoverageResult>) | null;
  log?: (line: string) => void;
};

export async function handlePrecheck(req: Request, deps: PrecheckDeps): Promise<Response> {
  const userId = await deps.requireUser(req);
  const body = await req.json().catch(() => null);
  const itemId = body?.item_id;
  if (typeof itemId !== "string") throw new HttpError(400, "item_id is required");
  const images = Array.isArray(body?.images) ? body.images : [];
  if (images.length === 0 || images.length > MAX_IMAGES) throw new HttpError(400, `send 1 to ${MAX_IMAGES} images`);
  const imageDataUrls = images.map((i: unknown) => toDataUrl(i));
  if (imageDataUrls.some((u: string | null) => u === null)) throw new HttpError(400, "images must be base64 JPEG, PNG or WebP");

  if ((await deps.mode()) === "off") return json({ checked: false, reason: "off" });
  const item = await deps.loadItem(req, itemId);
  if (!item || !item.ai_check_enabled) throw new HttpError(404, "Item not found");
  const views = (item.ai_views ?? []).filter((v) => v?.key && v?.label).map(({ key, label }) => ({ key, label }));
  if (views.length === 0) return json({ checked: false, reason: "no_areas" });
  if (!deps.coverage) return json({ checked: false, reason: "not_configured" });

  const started = Date.now();
  const r = await deps.coverage({ imageDataUrls: imageDataUrls as string[], itemLabel: item.label, views });
  (deps.log ?? console.log)(
    `ai-photo-precheck user=${userId} item=${itemId} photos=${images.length} missing=${r.views_missing.map((v) => v.key).join(",") || "-"} ` +
      `tokens=${r.usage.input}/${r.usage.output} ${Date.now() - started}ms`,
  );
  return json({ checked: true, photo_usable: r.photo_usable, views_missing: r.views_missing });
}
