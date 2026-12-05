// Clears abandoned video uploads, hourly via pg_cron + pg_net with
// `Authorization: Bearer <MEDIA_SWEEP_SECRET>` (same value as Vault `media_sweep_secret`).
// Deploy with --no-verify-jwt.
//
// A Stream row still "uploading"/"processing" 2 hours after it was created is
// checked at Cloudflare: finished → ready (the webhook was missed), error →
// failed, still transcoding → left alone, never uploaded or gone → the
// Cloudflare upload and the row are deleted (or the row is marked failed when
// something still points at it).
import { json, serviceClient } from "../_shared/http.ts";
import { deleteVideo, getVideo, STREAM_BUCKET } from "../_shared/cloudflare.ts";
import { type StaleRow, sweep } from "./sweep.ts";

const SECRET = Deno.env.get("MEDIA_SWEEP_SECRET");

Deno.serve(async (req) => {
  if (!SECRET || req.headers.get("Authorization") !== `Bearer ${SECRET}`) {
    return json({ error: "Unauthorized" }, 401);
  }
  const db = serviceClient();
  const result = await sweep({
    async stale(before, limit) {
      const { data, error } = await db.from("media_files")
        .select("id, object_key, status")
        .eq("bucket", STREAM_BUCKET)
        .in("status", ["uploading", "processing"])
        .lt("created_at", before.toISOString())
        .order("created_at")
        .limit(limit);
      if (error) throw new Error(error.message);
      return data as StaleRow[];
    },
    video: getVideo,
    deleteVideo,
    async update(id, values) {
      const { error } = await db.from("media_files").update(values).eq("id", id);
      if (error) throw new Error(error.message);
    },
    async remove(id) {
      const { error } = await db.from("media_files").delete().eq("id", id);
      if (!error) return "deleted";
      if (error.code === "23503") return "in_use";
      throw new Error(error.message);
    },
  });
  if (result.errors.length) console.error("stream-sweep", result.errors);
  return json(result);
});
