// deno test supabase/functions/ai-photo-check   (no network, no Supabase: everything is faked)
import { assert, assertEquals, assertMatch } from "jsr:@std/assert@1";
import {
  type ChatClient,
  type ChatResponse,
  createPhotoChecker,
  extractJson,
  mergeOutputs,
  type ModelOutput,
  normalise,
} from "./provider.ts";
import { type ClaimedCheck, handle, MAX_FILE_BYTES, MAX_PHOTOS, supplyList, type WorkerDeps } from "./worker.ts";

const SECRET = "test-secret";
const VIEWS = [{ key: "outside", label: "Area luar" }, { key: "inside", label: "Bilik toilet" }];
const CHECK: ClaimedCheck = {
  check_id: "c1",
  photos: [
    { bucket: "asah-media", object_key: "f1/outside.jpg" },
    { bucket: "asah-media", object_key: "f1/inside.jpg" },
  ],
  criteria: "Lantai kering\nKloset bersih",
  supplies: "- Sabun di wastafel\n- Tisu toilet",
  views: VIEWS,
  item_label: "Toilets clean and stocked",
  prompt_version: "clean-v2",
  locale: "id",
};
const CLEAN = {
  photo_usable: true,
  right_area: true,
  views_seen: ["outside", "inside"],
  findings: [
    { criterion: "Lantai kering", status: "ok", note: "" },
    { criterion: "Kloset bersih", status: "ok", note: "" },
  ],
  supplies: [{ item: "Sabun di wastafel", status: "ok" }, { item: "Tisu toilet", status: "ok" }],
  confidence: 0.9,
  reasons: ["Semua kriteria terpenuhi"],
};
const DIRTY = {
  ...CLEAN,
  findings: [
    { criterion: "Lantai kering", status: "problem", note: "Ada genangan air di depan kloset" },
    { criterion: "Kloset bersih", status: "ok", note: "" },
  ],
};

const reply = (content: string): ChatResponse => ({
  choices: [{ message: { content } }],
  usage: { prompt_tokens: 1500, completion_tokens: 150 },
});

/** A fake model that answers from a script; a function entry is called (e.g. to throw). */
function fakeClient(script: (ChatResponse | ((body: Record<string, unknown>) => ChatResponse))[]) {
  const calls: Record<string, unknown>[] = [];
  const client: ChatClient = {
    complete: (body) => {
      calls.push(body);
      const next = script.shift();
      if (!next) throw new Error("unexpected model call");
      return Promise.resolve(typeof next === "function" ? next(body) : next);
    },
  };
  return { client, calls };
}

function setup(client: ChatClient, opts: { file?: Blob; claimed?: ClaimedCheck[] } = {}) {
  const completed: { id: string; result: Record<string, unknown> }[] = [];
  const failed: { id: string; error: string }[] = [];
  const downloads: string[] = [];
  let claimCalls = 0;
  const deps: WorkerDeps = {
    workerSecret: SECRET,
    provider: "qwen",
    checkPhoto: createPhotoChecker(client, "qwen3-vl-plus"),
    claim: () => {
      claimCalls++;
      return Promise.resolve(opts.claimed ?? [CHECK]);
    },
    download: (_bucket, key) => {
      downloads.push(key);
      return Promise.resolve(opts.file ?? new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: "image/jpeg" }));
    },
    complete: (id, result) => {
      completed.push({ id, result });
      return Promise.resolve();
    },
    fail: (id, error) => {
      failed.push({ id, error });
      return Promise.resolve();
    },
    log: () => {},
  };
  const run = (secret = SECRET) =>
    handle(new Request("http://x", { method: "POST", headers: { Authorization: `Bearer ${secret}` } }), deps);
  return { deps, run, completed, failed, downloads, claimCalls: () => claimCalls };
}

type Content = { type: string; text?: string; image_url?: { url: string } }[];
const userContent = (body: Record<string, unknown>) => (body.messages as { content: unknown }[])[1].content as Content;

Deno.test("all photos of an answer go to the model in one request", async () => {
  const { client, calls } = fakeClient([reply(JSON.stringify(CLEAN))]);
  const t = setup(client);
  const res = await t.run();
  assertEquals(await res.json(), { claimed: 1, done: 1, failed: 0 });
  assertEquals(calls.length, 1);
  assertEquals(t.downloads, ["f1/outside.jpg", "f1/inside.jpg"]);
  const content = userContent(calls[0]);
  assertEquals(content.filter((p) => p.type === "image_url").length, 2);
  assertMatch(content[1].image_url!.url, /^data:image\/jpeg;base64,/);
  // the prompt carries the areas, the standard and the cleaned-up supplies
  assert(content[0].text!.includes('"inside": Bilik toilet'));
  assert(content[0].text!.includes("- Sabun di wastafel\n- Tisu toilet"));
  assertEquals(calls[0].temperature, 0);
  assertEquals(calls[0].response_format, { type: "json_object" });
});

Deno.test("a clean report is saved as clean, with findings, usage, provider and model", async () => {
  const { client } = fakeClient([reply(JSON.stringify(CLEAN))]);
  const t = setup(client);
  await t.run();
  const r = t.completed[0].result;
  assertEquals([r.verdict, r.confidence, r.provider, r.model], ["clean", 0.9, "qwen", "qwen3-vl-plus"]);
  assertEquals([r.input_tokens, r.output_tokens], [1500, 150]);
  assertEquals(r.reasons, ["Semua kriteria terpenuhi"]);
  assertEquals((r.findings as unknown[]).length, 2);
  assertEquals([r.views_missing, r.supplies_missing], [[], []]);
  assertEquals(r.raw, CLEAN);
  assert(!JSON.stringify(r).includes("base64"), "images are never stored");
});

Deno.test("any visible problem makes it not clean, with the problem notes as reasons", async () => {
  const { client } = fakeClient([reply(JSON.stringify(DIRTY))]);
  const t = setup(client);
  await t.run();
  const r = t.completed[0].result;
  assertEquals(r.verdict, "not_clean");
  assertEquals(r.reasons, ["Ada genangan air di depan kloset"]);
});

Deno.test("missing soap is reported separately and does not make it not clean", async () => {
  const report = { ...CLEAN, supplies: [{ item: "Sabun di wastafel", status: "missing" }, { item: "Tisu toilet", status: "not_visible" }] };
  const { client } = fakeClient([reply(JSON.stringify(report))]);
  const t = setup(client);
  await t.run();
  const r = t.completed[0].result;
  assertEquals(r.verdict, "clean");
  assertEquals(r.supplies_missing, ["Sabun di wastafel"]);
});

Deno.test("a photo area nobody photographed is missing and makes a clean-looking check unsure", async () => {
  const report = { ...CLEAN, views_seen: ["outside"] };
  const { client } = fakeClient([reply(JSON.stringify(report))]);
  const t = setup(client);
  await t.run();
  const r = t.completed[0].result;
  assertEquals(r.views_missing, ["inside"]);
  assertEquals(r.verdict, "unsure");
  assertEquals(r.reasons, ["Belum ada foto: Bilik toilet"]);
});

Deno.test("a visible problem stays not clean even with an area missing", () => {
  const r = normalise({ ...DIRTY, views_seen: ["outside"] } as never, VIEWS);
  assertEquals(r.verdict, "not_clean");
  assertEquals(r.views_missing, ["inside"]);
});

Deno.test("verdict rules: unusable or wrong place is unsure, nothing visible is unsure", () => {
  assertEquals(normalise({ ...DIRTY, photo_usable: false } as never, VIEWS).verdict, "unsure");
  assertEquals(normalise({ ...DIRTY, right_area: false } as never, VIEWS).verdict, "unsure");
  const blind = { ...CLEAN, findings: CLEAN.findings.map((f) => ({ ...f, status: "not_visible" })) };
  assertEquals(normalise(blind as never, VIEWS).verdict, "unsure");
  assertEquals(normalise({ ...CLEAN, confidence: 1.7 } as never, VIEWS).confidence, 1);
});

Deno.test("JSON wrapped in text is extracted", async () => {
  const { client } = fakeClient([reply("Hasil:\n```json\n" + JSON.stringify(DIRTY) + "\n```")]);
  const t = setup(client);
  await t.run();
  assertEquals(t.completed[0].result.verdict, "not_clean");
});

Deno.test("invalid output is retried once, then the valid answer is used", async () => {
  const { client, calls } = fakeClient([reply("not json at all"), reply(JSON.stringify(CLEAN))]);
  const t = setup(client);
  await t.run();
  assertEquals(calls.length, 2);
  assertEquals(t.completed[0].result.input_tokens, 3000, "tokens of both calls are counted");
});

Deno.test("invalid output twice fails the check", async () => {
  const { client } = fakeClient([reply('{"verdict":"dirty"}'), reply("nope")]);
  const t = setup(client);
  const res = await t.run();
  assertEquals(await res.json(), { claimed: 1, done: 0, failed: 1 });
  assertEquals(t.failed, [{ id: "c1", error: "model returned invalid output twice" }]);
});

Deno.test("provider timeout fails the check", async () => {
  const { client } = fakeClient([() => {
    throw new Error("Request timed out.");
  }]);
  const t = setup(client);
  await t.run();
  assertEquals(t.failed, [{ id: "c1", error: "Request timed out." }]);
});

Deno.test("a provider that rejects response_format is retried without it", async () => {
  const { client, calls } = fakeClient([
    () => {
      throw Object.assign(new Error("response_format is not supported"), { status: 400 });
    },
    reply(JSON.stringify(CLEAN)),
  ]);
  const t = setup(client);
  await t.run();
  assertEquals(calls[1].response_format, undefined);
  assertEquals(t.completed.length, 1);
});

Deno.test("files over 5 MB fail without calling the model", async () => {
  const { client, calls } = fakeClient([]);
  const t = setup(client, { file: new Blob([new Uint8Array(MAX_FILE_BYTES + 1)], { type: "image/jpeg" }) });
  await t.run();
  assertEquals(calls.length, 0);
  assertEquals(t.failed[0].error, "file too large");
});

Deno.test("at most MAX_PHOTOS photos are sent", async () => {
  const photos = Array.from({ length: MAX_PHOTOS + 2 }, (_, i) => ({ bucket: "b", object_key: `p${i}.jpg` }));
  const { client, calls } = fakeClient([reply(JSON.stringify(CLEAN))]);
  const t = setup(client, { claimed: [{ ...CHECK, photos }] });
  await t.run();
  assertEquals(userContent(calls[0]).filter((p) => p.type === "image_url").length, MAX_PHOTOS);
});

Deno.test("wrong bearer secret gets 401 and claims nothing", async () => {
  const { client } = fakeClient([]);
  const t = setup(client);
  const res = await t.run("wrong");
  assertEquals(res.status, 401);
  await res.body?.cancel();
  assertEquals(t.claimCalls(), 0);
});

Deno.test("without a configured model nothing is claimed", async () => {
  const { client } = fakeClient([]);
  const t = setup(client);
  t.deps.checkPhoto = null;
  const res = await t.run();
  assertEquals(res.status, 500);
  await res.body?.cancel();
  assertEquals(t.claimCalls(), 0);
});

Deno.test("one failing check does not stop the others", async () => {
  const claimed = ["a", "b", "c", "d"].map((id) => ({ ...CHECK, check_id: id }));
  const { client } = fakeClient([
    reply(JSON.stringify(CLEAN)),
    () => {
      throw new Error("boom");
    },
    reply(JSON.stringify(CLEAN)),
    reply(JSON.stringify(CLEAN)),
  ]);
  const t = setup(client, { claimed });
  const res = await t.run();
  assertEquals(await res.json(), { claimed: 4, done: 3, failed: 1 });
});

Deno.test("provider-specific fields are sent with every request", async () => {
  const { client, calls } = fakeClient([reply(JSON.stringify(CLEAN))]);
  const checkPhoto = createPhotoChecker(client, "qwen3-vl-plus", { enable_thinking: false });
  await checkPhoto({
    imageDataUrls: ["data:image/jpeg;base64,AA=="],
    itemLabel: "x",
    criteria: "y",
    supplies: [],
    views: [],
    promptVersion: "clean-v2",
  });
  assertEquals(calls[0].enable_thinking, false);
});

Deno.test("supply lists accept bullets and numbering", () => {
  assertEquals(supplyList("- Sabun\n• Tisu\n3. Pengering\n\n"), ["Sabun", "Tisu", "Pengering"]);
  assertEquals(supplyList(null), []);
});

Deno.test("extractJson handles braces inside strings", () => {
  assertEquals(extractJson('ok {"reasons":["a } b"],"n":1} trailing {x}'), { reasons: ["a } b"], n: 1 });
  assertEquals(extractJson("no json"), undefined);
});

// ---------- clean-v4: one call per photo, answers merged ----------

const V4 = { ...CHECK, prompt_version: "clean-v4" };
const OUTSIDE_OK = { ...CLEAN, views_seen: ["outside"], findings: [CLEAN.findings[0], { criterion: "Kloset bersih", status: "not_visible", note: "" }] };
const INSIDE_RUST = {
  ...CLEAN,
  views_seen: ["inside"],
  findings: [
    { criterion: "Lantai kering", status: "problem", note: "Ada karat di dinding dekat pipa bidet" },
    { criterion: "Kloset bersih", status: "ok", note: "" },
  ],
  supplies: [{ item: "Sabun di wastafel", status: "not_visible" }, { item: "Tisu toilet", status: "ok" }],
  confidence: 0.7,
};

Deno.test("clean-v4 sends each photo in its own request and merges the answers", async () => {
  const { client, calls } = fakeClient([reply(JSON.stringify(OUTSIDE_OK)), reply(JSON.stringify(INSIDE_RUST))]);
  const t = setup(client, { claimed: [V4] });
  await t.run();
  assertEquals(calls.length, 2);
  for (const c of calls) assertEquals(userContent(c).filter((p) => p.type === "image_url").length, 1);
  const r = t.completed[0].result as Record<string, unknown>;
  assertEquals(r.verdict, "not_clean");
  assertEquals(r.reasons, ["Ada karat di dinding dekat pipa bidet"]);
  assertEquals(r.views_missing, []); // each area was seen in one of the photos
  assertEquals(r.input_tokens, 3000); // usage of both calls
});

Deno.test("merge: a problem in any photo wins, ok beats not visible, supplies ok if seen anywhere", () => {
  const m = mergeOutputs([OUTSIDE_OK, INSIDE_RUST] as ModelOutput[]);
  assertEquals(m.findings.map((f) => f.status), ["problem", "ok"]);
  assertEquals(m.findings[0].note, "Ada karat di dinding dekat pipa bidet");
  assertEquals(m.supplies.map((x) => x.status), ["ok", "ok"]);
  assertEquals(m.views_seen.sort(), ["inside", "outside"]);
  assertEquals(m.confidence, 0.7);
});

Deno.test("merge: notes of the same problem in several photos are joined once each", () => {
  const a = { ...DIRTY, findings: [{ criterion: "Lantai kering", status: "problem", note: "Genangan" }, DIRTY.findings[1]] };
  const b = { ...DIRTY, findings: [{ criterion: "Lantai kering", status: "problem", note: "Noda di sudut" }, DIRTY.findings[1]] };
  const m = mergeOutputs([a, b, a] as ModelOutput[]);
  assertEquals(m.findings[0].note, "Genangan; Noda di sudut");
});

Deno.test("merge: unusable or wrong-place photos are left out; if all are, the first answer stands", () => {
  const blurry = { ...DIRTY, photo_usable: false };
  assertEquals(mergeOutputs([blurry, CLEAN] as ModelOutput[]), CLEAN as ModelOutput);
  const wrong = { ...CLEAN, right_area: false };
  assertEquals(mergeOutputs([blurry, wrong] as ModelOutput[]), blurry as ModelOutput);
});

Deno.test("clean-v4 with a single photo makes one request", async () => {
  const { client, calls } = fakeClient([reply(JSON.stringify(CLEAN))]);
  const t = setup(client, { claimed: [{ ...V4, photos: [CHECK.photos[0]] }] });
  await t.run();
  assertEquals(calls.length, 1);
});
