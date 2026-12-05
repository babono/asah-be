import { assertEquals } from "jsr:@std/assert@1";
import type { StreamVideo } from "../_shared/cloudflare.ts";
import { type StaleRow, sweep, type SweepDeps } from "./sweep.ts";

function fake(rows: StaleRow[], videos: Record<string, StreamVideo | null>, inUse: string[] = []) {
  const updates: Record<string, Record<string, unknown>> = {};
  const removed: string[] = [];
  const deletedVideos: string[] = [];
  let cutoff: Date | null = null;
  const deps: SweepDeps = {
    stale: (before) => {
      cutoff = before;
      return Promise.resolve(rows);
    },
    video: (uid) => {
      if (!(uid in videos)) return Promise.reject(new Error("cloudflare down"));
      return Promise.resolve(videos[uid]);
    },
    deleteVideo: (uid) => {
      deletedVideos.push(uid);
      return Promise.resolve();
    },
    update: (id, v) => {
      updates[id] = { ...updates[id], ...v };
      return Promise.resolve();
    },
    remove: (id) => {
      if (inUse.includes(id)) return Promise.resolve("in_use" as const);
      removed.push(id);
      return Promise.resolve("deleted" as const);
    },
  };
  return { deps, updates, removed, deletedVideos, cutoff: () => cutoff };
}

const row = (id: string, status: StaleRow["status"] = "uploading"): StaleRow => ({ id, object_key: `cf-${id}`, status });

Deno.test("only looks at rows older than 2 hours", async () => {
  const f = fake([], {});
  const now = new Date("2026-12-05T12:00:00Z");
  await sweep(f.deps, now);
  assertEquals(f.cutoff()?.toISOString(), "2026-12-05T10:00:00.000Z");
});

Deno.test("deletes abandoned uploads at Cloudflare and in the database", async () => {
  const f = fake([row("a"), row("b")], {
    "cf-a": { readyToStream: false, status: { state: "pendingupload" } },
    "cf-b": null, // Cloudflare already dropped it
  });
  const r = await sweep(f.deps);
  assertEquals(r.removed, 2);
  assertEquals(f.removed, ["a", "b"]);
  assertEquals(f.deletedVideos, ["cf-a"]);
  assertEquals(f.updates, {});
});

Deno.test("repairs rows whose webhook was missed", async () => {
  const f = fake([row("a"), row("b", "processing")], {
    "cf-a": { readyToStream: true, status: { state: "ready" }, duration: 17.76, size: 22107400 },
    "cf-b": { readyToStream: false, status: { state: "error" } },
  });
  const r = await sweep(f.deps);
  assertEquals([r.ready, r.failed, r.removed], [1, 1, 0]);
  assertEquals(f.updates.a, { status: "ready", duration_seconds: 18, size_bytes: 22107400 });
  assertEquals(f.updates.b, { status: "failed" });
});

Deno.test("leaves videos Cloudflare is still transcoding", async () => {
  const f = fake([row("a"), row("b", "processing")], {
    "cf-a": { readyToStream: false, status: { state: "inprogress" } },
    "cf-b": { readyToStream: false, status: { state: "queued" } },
  });
  const r = await sweep(f.deps);
  assertEquals(r.processing, 2);
  assertEquals(f.updates, { a: { status: "processing" } });
  assertEquals(f.removed, []);
  assertEquals(f.deletedVideos, []);
});

Deno.test("marks a row failed instead of deleting it when something points at it", async () => {
  const f = fake([row("a")], { "cf-a": null }, ["a"]);
  const r = await sweep(f.deps);
  assertEquals([r.removed, r.failed], [0, 1]);
  assertEquals(f.updates.a, { status: "failed" });
});

Deno.test("one failing row does not stop the rest", async () => {
  const f = fake([row("x"), row("a")], { "cf-a": null });
  const r = await sweep(f.deps);
  assertEquals(r.errors.length, 1);
  assertEquals(f.removed, ["a"]);
});
