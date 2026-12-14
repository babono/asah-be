// deno test supabase/functions/ai-practical-check   (no network)
import { assert, assertEquals } from "jsr:@std/assert@1";
import { frameTimes, movementWindows, planSegments } from "./frames.ts";
import { createSegmentChecker, normalise } from "./provider.ts";
import { type ClaimedPracticalCheck, combineWindows, handle, processCheck, type PracticalWorkerDeps } from "./worker.ts";

const crit = (id: string, step: string | null) => ({ criterion_id: id, title: `Line ${id}`, ai_criteria: `Standard ${id}`, step });
const settings = { fps: 1, maxFrames: 90 };

Deno.test("frames: one per second, centred, capped and floored", () => {
  assertEquals(frameTimes(0, 4, 60, settings), [0.5, 1.5, 2.5, 3.5]);
  assertEquals(frameTimes(10, 11, 60, settings).length, 4); // a 1 s step still gets 4 frames
  assertEquals(frameTimes(0, 300, 300, settings).length, 90); // a long step is capped
  assert(frameTimes(55, 60, 60, settings).every((t) => t <= 59.9));
});

Deno.test("segments follow the step marks; unmarked steps fall back to the whole video", () => {
  const steps = [
    { key: "greet", title: "Greet", start: 0 },
    { key: "order", title: "Take the order", start: 20 },
    { key: "bill", title: "Bring the bill", start: null },
  ];
  const { segments, steps: timed } = planSegments(
    [crit("a", "greet"), crit("b", "order"), crit("c", "bill"), crit("d", null)],
    steps, 50, settings,
  );
  assertEquals(segments.map((s) => [s.step, s.start, s.end, s.criteria.map((c) => c.criterion_id)]), [
    ["greet", 0, 20, ["a"]],
    ["order", 20, 50, ["b"]],
    [null, 0, 50, ["c", "d"]],
  ]);
  assertEquals(timed.map((s) => s.end), [20, 50, null]);
});

Deno.test("a video without a duration cannot be planned", () => {
  let error = "";
  try {
    planSegments([crit("a", null)], [], 0, settings);
  } catch (e) {
    error = (e as Error).message;
  }
  assertEquals(error, "video has no duration yet");
});

const frames = [{ t: 1, dataUrl: "x" }, { t: 2, dataUrl: "y" }];
const lines = [{ criterion_id: "A", title: "A", standard: "a" }, { criterion_id: "B", title: "B", standard: "b" }];

Deno.test("normalise: unusable video makes every line unsure", () => {
  const r = normalise({ video_usable: false, right_task: true, findings: [{ key: "l1", verdict: "redo", at_seconds: 1, note: "x" }], reasons: [] },
    { lines, frames });
  assertEquals(r.results.map((x) => x.verdict), ["unsure", "unsure"]);
  assert(!r.usable);
});

Deno.test("normalise: a different activity makes lines unsure but the video stays usable", () => {
  const r = normalise({ video_usable: true, right_task: false, findings: [{ key: "l1", verdict: "pass", at_seconds: 1, note: "" }], reasons: [] },
    { lines, frames });
  assertEquals(r.results.map((x) => x.verdict), ["unsure", "unsure"]);
  assert(r.usable);
});

Deno.test("normalise: maps keys back, drops impossible times, fills skipped lines", () => {
  const r = normalise({ video_usable: true, right_task: true, reasons: [], findings: [
    { key: "l1", verdict: "redo", at_seconds: 99, note: " Garpu di kanan " },
  ] }, { lines, frames });
  assertEquals(r.results, [
    { criterion_id: "A", verdict: "redo", at_seconds: null, note: "Garpu di kanan" },
    { criterion_id: "B", verdict: "unsure", at_seconds: null, note: "" },
  ]);
});

Deno.test("the model gets a time label before every frame", async () => {
  let sent: Record<string, unknown> = {};
  const check = createSegmentChecker({
    complete: (body) => {
      sent = body;
      return Promise.resolve({
        choices: [{ message: { content: '{"video_usable":true,"right_task":true,"findings":[{"key":"l1","verdict":"pass","at_seconds":2,"note":""}]}' } }],
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      });
    },
  }, "m");
  const out = await check({ promptVersion: "practical-v1", moduleTitle: "T", setup: null, stepTitle: "S", stepHint: null,
    lines: [lines[0]], frames });
  const content = (sent.messages as { content: unknown }[])[1].content as { type: string; text?: string }[];
  assertEquals(content.slice(1).map((c) => c.type === "text" ? c.text : c.type), ["t=1s", "image_url", "t=2s", "image_url"]);
  assertEquals(out.results[0], { criterion_id: "A", verdict: "pass", at_seconds: 2, note: "" });
});

function deps(over: Partial<PracticalWorkerDeps> = {}) {
  const completed: Record<string, Record<string, unknown>> = {};
  const failed: Record<string, string> = {};
  const fetched: number[] = [];
  const d: PracticalWorkerDeps = {
    workerSecret: "s",
    provider: "test",
    checkSegment: (input) => Promise.resolve({
      usable: true,
      results: input.lines.map((l) => ({ criterion_id: l.criterion_id, verdict: "redo" as const, at_seconds: input.frames[0].t, note: `no ${l.title}` })),
      reasons: [],
      raw: { n: input.frames.length },
      usage: { input: 10, output: 1 },
      model: "m",
    }),
    claim: () => Promise.resolve([]),
    frame: (_uid, t) => {
      fetched.push(t);
      return Promise.resolve(new Uint8Array([1, 2, 3]));
    },
    complete: (id, r) => {
      completed[id] = r;
      return Promise.resolve();
    },
    fail: (id, e) => {
      failed[id] = e;
      return Promise.resolve();
    },
    log: () => {},
    ...over,
  };
  return { d, completed, failed, fetched };
}

const claimed: ClaimedPracticalCheck = {
  check_id: "c1", bucket: "cloudflare-stream", object_key: "uid", duration_seconds: 10, module_title: "Table setting",
  setup: null, criteria: [crit("a", "s1"), crit("b", "s2")],
  steps: [{ key: "s1", title: "One", start: 0 }, { key: "s2", title: "Two", start: 4 }],
  prompt_version: "practical-v1", settings: { fps: 1, max_frames_per_call: 90, frame_height: 480 },
};

Deno.test("worker: frames per step, one result per line, usage summed", async () => {
  const { d, completed, fetched } = deps();
  assert(await processCheck(claimed, d));
  const r = completed.c1;
  assertEquals((r.results as { verdict: string }[]).map((x) => x.verdict), ["redo", "redo"]);
  assertEquals(r.frames, fetched.length);
  assertEquals(r.input_tokens, 20);
  assertEquals(r.reasons, ["no Line a", "no Line b"]);
  assertEquals((r.steps as { end: number }[]).map((s) => s.end), [4, 10]);
});

Deno.test("worker: a failed frame records the failure", async () => {
  const { d, failed } = deps({ frame: () => Promise.reject(new Error("frame at 0.5s: HTTP 404")) });
  assert(!(await processCheck(claimed, d)));
  assertEquals(failed.c1, "frame at 0.5s: HTTP 404");
});

Deno.test("worker: storage videos are not checked", async () => {
  const { d, failed } = deps();
  assert(!(await processCheck({ ...claimed, bucket: "asah-media" }, d)));
  assertEquals(failed.c1, "only Cloudflare Stream videos can be checked");
});

Deno.test("worker: needs the secret", async () => {
  const { d } = deps();
  const res = await handle(new Request("http://x", { method: "POST", headers: { Authorization: "Bearer nope" } }), d);
  assertEquals(res.status, 401);
});

Deno.test("movement lines are split into short overlapping windows with more frames", () => {
  const steps = [{ key: "nod", title: "Nod", start: 2 }, { key: "end", title: "End", start: 6 }];
  const { segments } = planSegments(
    [crit("a", "nod"), { ...crit("b", "nod"), kind: "movement" as const }, { ...crit("c", null), kind: "movement" as const }],
    steps, 10, { ...settings, movement: { fps: 4, windowSeconds: 3, maxWindows: 12 } },
  );
  assertEquals(segments.map((s) => [s.step, s.kind, s.start, s.end, s.criteria.map((c) => c.criterion_id), s.times.length]), [
    ["nod", "still", 2, 6, ["a"], 4],
    ["nod", "movement", 2, 5, ["b"], 12],
    ["nod", "movement", 3, 6, ["b"], 12],
    [null, "movement", 0, 3, ["c"], 12],
    [null, "movement", 2.3, 5.3, ["c"], 12],
    [null, "movement", 4.7, 7.7, ["c"], 12],
    [null, "movement", 7, 10, ["c"], 12],
  ]);
});

Deno.test("movement windows: short spans stay whole, long ones get wider windows instead of more", () => {
  const m = { fps: 4, windowSeconds: 3, maxWindows: 12 };
  assertEquals(movementWindows(1, 3, m), [[1, 3]]);
  const long = movementWindows(0, 100, m);
  assertEquals(long.length, 12);
  assertEquals([long[0][0], long[11][1]], [0, 100]);
  assert(long.every(([a, b], i) => b - a >= 3 && (i === 0 || a < long[i - 1][1]))); // overlapping
});

Deno.test("movement defaults: 3 s windows at 4 frames a second", () => {
  const { segments } = planSegments([{ ...crit("a", null), kind: "movement" as const }], [], 3, settings);
  assertEquals(segments.map((s) => s.times.length), [12]);
});

Deno.test("a movement line passes if any window shows it, else the first redo, else unsure", () => {
  const r = (verdict: "pass" | "redo" | "unsure", note = "") => ({ criterion_id: "x", verdict, at_seconds: null, note });
  assertEquals(combineWindows("x", [r("redo", "no nod"), r("pass"), r("unsure")]).verdict, "pass");
  assertEquals(combineWindows("x", [r("unsure"), r("redo", "no nod"), r("redo", "later")]).note, "no nod");
  assertEquals(combineWindows("x", [r("unsure")]).verdict, "unsure");
  assertEquals(combineWindows("x", []).verdict, "unsure");
});

Deno.test("worker: movement lines use the movement prompt and settings, one call per window", async () => {
  const prompts: string[] = [];
  const { d, completed } = deps({
    checkSegment: (input) => {
      prompts.push(`${input.promptVersion}:${input.frames.length}`);
      const motion = input.promptVersion === "practical-motion-v1";
      return Promise.resolve({
        usable: true,
        // Only the last window sees the movement.
        results: input.lines.map((l) => ({
          criterion_id: l.criterion_id,
          verdict: motion && input.frames[0].t < 7 ? "redo" as const : "pass" as const,
          at_seconds: null, note: "",
        })),
        reasons: [], raw: {}, usage: { input: 1, output: 1 }, model: "m",
      });
    },
  });
  const c: ClaimedPracticalCheck = {
    ...claimed,
    criteria: [crit("a", "s1"), { ...crit("b", "s2"), kind: "movement" }],
    settings: { ...claimed.settings, movement_fps: 3, movement_window_seconds: 3, movement_max_windows: 12 },
  };
  assert(await processCheck(c, d));
  assertEquals(prompts.sort(), ["practical-motion-v1:9", "practical-motion-v1:9", "practical-motion-v1:9", "practical-v1:4"]);
  assertEquals((completed.c1.raw as { kind: string }[]).map((r) => r.kind), ["still", "movement", "movement", "movement"]);
  assertEquals((completed.c1.results as { verdict: string }[]).map((r) => r.verdict), ["pass", "pass"]);
});
Deno.test("the movement prompt asks for an observation before the verdict, and keeps it", async () => {
  let sent: Record<string, unknown> = {};
  const check = createSegmentChecker({
    complete: (body) => {
      sent = body;
      return Promise.resolve({
        choices: [{ message: { content: '{"video_usable":true,"right_task":true,"findings":[{"key":"l1","observation":"Head dips at 16.4s and comes back.","verdict":"pass","at_seconds":16.4,"note":""}]}' } }],
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      });
    },
  }, "m");
  const out = await check({ promptVersion: "practical-motion-v1", moduleTitle: "T", setup: null, stepTitle: "S", stepHint: null,
    lines: [lines[0]], frames: [{ t: 16, dataUrl: "x" }, { t: 16.4, dataUrl: "y" }, { t: 17, dataUrl: "z" }] });
  const messages = sent.messages as { content: unknown }[];
  assert((messages[0].content as string).includes("MOVEMENT"));
  assert(((messages[1].content as { text?: string }[])[0].text ?? "").includes('"observation"'));
  assertEquals(out.results[0].verdict, "pass");
  assertEquals((out.raw as { findings: { observation: string }[] }).findings[0].observation, "Head dips at 16.4s and comes back.");
});
