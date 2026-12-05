// Decides what happens to Stream videos whose media_files row is still
// "uploading" (or "processing") long after it was created. Kept free of
// Supabase/Cloudflare clients so it can be unit tested.
import type { StreamVideo } from "../_shared/cloudflare.ts";

export const STALE_AFTER_MS = 2 * 60 * 60 * 1000;
export const BATCH = 100;

export type StaleRow = { id: string; object_key: string; status: "uploading" | "processing" };

export type SweepDeps = {
  /** Stream rows still uploading/processing that were created before `before`. */
  stale(before: Date, limit: number): Promise<StaleRow[]>;
  video(uid: string): Promise<StreamVideo | null>;
  deleteVideo(uid: string): Promise<void>;
  update(id: string, values: Record<string, unknown>): Promise<void>;
  /** Deletes the row; "in_use" when something (a lesson block, a submission) still points at it. */
  remove(id: string): Promise<"deleted" | "in_use">;
};

export type SweepResult = { ready: number; failed: number; processing: number; removed: number; errors: string[] };

/** Cloudflare is still working on these; leave them alone. */
const WORKING = new Set(["queued", "downloading", "inprogress"]);

export async function sweep(deps: SweepDeps, now = new Date()): Promise<SweepResult> {
  const result: SweepResult = { ready: 0, failed: 0, processing: 0, removed: 0, errors: [] };
  const rows = await deps.stale(new Date(now.getTime() - STALE_AFTER_MS), BATCH);
  for (const row of rows) {
    try {
      const v = await deps.video(row.object_key);
      const state = v?.status?.state;
      if (v?.readyToStream) {
        // Upload finished but the webhook never landed: repair the row.
        await deps.update(row.id, {
          status: "ready",
          duration_seconds: v.duration && v.duration > 0 ? Math.round(v.duration) : null,
          size_bytes: v.size ?? null,
        });
        result.ready++;
      } else if (state === "error") {
        await deps.update(row.id, { status: "failed" });
        result.failed++;
      } else if (v && state && WORKING.has(state)) {
        if (row.status !== "processing") await deps.update(row.id, { status: "processing" });
        result.processing++;
      } else {
        // Never uploaded (pendingupload) or gone at Cloudflare: abandoned.
        if (v) await deps.deleteVideo(row.object_key);
        if ((await deps.remove(row.id)) === "in_use") {
          await deps.update(row.id, { status: "failed" });
          result.failed++;
        } else {
          result.removed++;
        }
      }
    } catch (e) {
      result.errors.push(`${row.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return result;
}
