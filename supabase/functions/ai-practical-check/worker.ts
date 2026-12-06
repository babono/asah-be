// One worker run: claim a practical test whose video is ready, take still
// frames of each step from Cloudflare Stream, ask the model about each step's
// rubric lines and save one verdict per line. Free of Deno.env and network
// clients so it can be tested with fakes; index.ts wires in the real ones.
import { encodeBase64 } from "jsr:@std/encoding@1/base64";
import { type Criterion, planSegments, type Step } from "./frames.ts";
import type { CheckSegment, LineResult, SegmentResult } from "./provider.ts";

/** Videos are heavy: one check per run keeps a run well inside the function time limit. */
export const BATCH_SIZE = 1;
export const FRAME_CONCURRENCY = 6;
export const MAX_FRAME_BYTES = 2 * 1024 * 1024;

/** A row returned by rpc ai_claim_practical_checks. */
export type ClaimedPracticalCheck = {
  check_id: string;
  bucket: string;
  object_key: string;
  duration_seconds: number | null;
  module_title: string;
  setup: string | null;
  criteria: Criterion[];
  steps: Step[];
  prompt_version: string;
  settings: { fps?: number; max_frames_per_call?: number; frame_height?: number };
};

export type PracticalWorkerDeps = {
  workerSecret: string | undefined;
  provider: string;
  /** null when AI_API_KEY / AI_MODEL are not set: nothing is claimed. */
  checkSegment: CheckSegment | null;
  claim(limit: number): Promise<ClaimedPracticalCheck[]>;
  /** A still JPEG of the video at `seconds`, at most `height` px on its short side. */
  frame(uid: string, seconds: number, height: number): Promise<Uint8Array>;
  complete(checkId: string, result: Record<string, unknown>): Promise<void>;
  fail(checkId: string, error: string): Promise<void>;
  log?: (line: string) => void;
};

function respond(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export async function handle(req: Request, deps: PracticalWorkerDeps): Promise<Response> {
  if (!deps.workerSecret || req.headers.get("Authorization") !== `Bearer ${deps.workerSecret}`) {
    return respond({ error: "Unauthorized" }, 401);
  }
  if (!deps.checkSegment) return respond({ error: "AI_API_KEY or AI_MODEL is not set" }, 500);
  const claimed = await deps.claim(BATCH_SIZE);
  let done = 0;
  for (const c of claimed) if (await processCheck(c, deps)) done++;
  return respond({ claimed: claimed.length, done, failed: claimed.length - done });
}

export async function processCheck(c: ClaimedPracticalCheck, deps: PracticalWorkerDeps): Promise<boolean> {
  const log = deps.log ?? console.log;
  const started = Date.now();
  try {
    if (c.bucket !== "cloudflare-stream") throw new Error("only Cloudflare Stream videos can be checked");
    const fps = c.settings.fps ?? 1;
    const maxFrames = c.settings.max_frames_per_call ?? 90;
    const height = c.settings.frame_height ?? 480;
    const { segments, steps } = planSegments(c.criteria, c.steps ?? [], c.duration_seconds ?? 0, { fps, maxFrames });

    // Fetch every frame once, even if two segments share a moment.
    const allTimes = [...new Set(segments.flatMap((s) => s.times))];
    const images = new Map<number, string>();
    await mapPool(allTimes, FRAME_CONCURRENCY, async (t) => {
      const bytes = await deps.frame(c.object_key, t, height);
      if (bytes.length > MAX_FRAME_BYTES) throw new Error(`frame at ${t}s too large`);
      images.set(t, `data:image/jpeg;base64,${encodeBase64(bytes)}`);
    });

    const modelStarted = Date.now();
    const outs: SegmentResult[] = [];
    for (const s of segments) {
      outs.push(await deps.checkSegment!({
        promptVersion: c.prompt_version,
        moduleTitle: c.module_title,
        setup: c.setup,
        stepTitle: s.title,
        stepHint: s.hint,
        lines: s.criteria.map((x) => ({ criterion_id: x.criterion_id, title: x.title, standard: x.ai_criteria })),
        frames: s.times.map((t) => ({ t, dataUrl: images.get(t)! })),
      }));
    }
    const latency = Date.now() - modelStarted;

    const results: LineResult[] = c.criteria.map((x) =>
      outs.flatMap((o) => o.results).find((r) => r.criterion_id === x.criterion_id) ??
        { criterion_id: x.criterion_id, verdict: "unsure", at_seconds: null, note: "" }
    );
    const redoNotes = results.filter((r) => r.verdict === "redo" && r.note).map((r) => r.note);
    await deps.complete(c.check_id, {
      video_usable: outs.every((o) => o.usable),
      results,
      reasons: (redoNotes.length ? redoNotes : outs.flatMap((o) => o.reasons)).slice(0, 3),
      frames: allTimes.length,
      steps,
      raw: outs.map((o, i) => ({ step: segments[i].step, times: segments[i].times, output: o.raw })),
      provider: deps.provider,
      model: outs[0]?.model,
      input_tokens: outs.reduce((n, o) => n + o.usage.input, 0),
      output_tokens: outs.reduce((n, o) => n + o.usage.output, 0),
      latency_ms: latency,
    });
    log(`ai-practical-check ${c.check_id} frames=${allTimes.length} segments=${segments.length} ` +
      `${results.map((r) => r.verdict[0]).join("")} ${Date.now() - started}ms`);
    return true;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    log(`ai-practical-check ${c.check_id} failed ${Date.now() - started}ms: ${message}`);
    try {
      await deps.fail(c.check_id, message);
    } catch (e2) {
      log(`ai-practical-check ${c.check_id} could not record failure: ${e2 instanceof Error ? e2.message : e2}`);
    }
    return false;
  }
}

async function mapPool<T>(items: T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const run = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, run));
}
