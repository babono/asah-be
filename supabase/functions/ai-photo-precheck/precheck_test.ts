// deno test supabase/functions/ai-photo-precheck   (model and Supabase faked)
import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import { HttpError } from "../_shared/http.ts";
import type { ChatClient, ChatResponse } from "../ai-photo-check/provider.ts";
import { checkCoverage, toDataUrl } from "./coverage.ts";
import { handlePrecheck, type PrecheckDeps, type PrecheckItem } from "./handler.ts";

const VIEWS = [{ key: "outside", label: "Area luar" }, { key: "inside", label: "Bilik toilet" }];
const ITEM: PrecheckItem = { label: "Toilets clean and stocked", ai_check_enabled: true, ai_views: VIEWS };
const IMG = "data:image/jpeg;base64,/9j/AA==";

const reply = (content: string): ChatResponse => ({
  choices: [{ message: { content } }],
  usage: { prompt_tokens: 900, completion_tokens: 20 },
});

function fakeClient(answers: string[]) {
  const calls: Record<string, unknown>[] = [];
  const client: ChatClient = {
    complete: (body) => {
      calls.push(body);
      const a = answers.shift();
      if (a === undefined) throw new Error("unexpected call");
      return Promise.resolve(reply(a));
    },
  };
  return { client, calls };
}

function deps(over: Partial<PrecheckDeps> = {}, answers = ['{"views_seen":["outside"],"photo_usable":true}']) {
  const { client, calls } = fakeClient(answers);
  const d: PrecheckDeps = {
    requireUser: () => Promise.resolve("u1"),
    loadItem: () => Promise.resolve(ITEM),
    mode: () => Promise.resolve("shadow"),
    coverage: (input) => checkCoverage(client, "qwen3-vl-plus", input),
    log: () => {},
    ...over,
  };
  return { d, calls };
}

const post = (body: unknown) => new Request("http://x", { method: "POST", body: JSON.stringify(body) });

Deno.test("reports the areas no photo shows", async () => {
  const { d, calls } = deps();
  const res = await handlePrecheck(post({ item_id: "i1", images: [IMG] }), d);
  assertEquals(await res.json(), { checked: true, photo_usable: true, views_missing: [{ key: "inside", label: "Bilik toilet" }] });
  const content = (calls[0].messages as { content: unknown }[])[1].content as { type: string }[];
  assertEquals(content.filter((p) => p.type === "image_url").length, 1);
});

Deno.test("all areas covered: nothing missing", async () => {
  const { d } = deps({}, ['Jawaban: {"views_seen":["outside","inside"],"photo_usable":true}']);
  const res = await handlePrecheck(post({ item_id: "i1", images: [IMG, IMG] }), d);
  assertEquals((await res.json()).views_missing, []);
});

Deno.test("mode off: no model call", async () => {
  const { d, calls } = deps({ mode: () => Promise.resolve("off") });
  const res = await handlePrecheck(post({ item_id: "i1", images: [IMG] }), d);
  assertEquals(await res.json(), { checked: false, reason: "off" });
  assertEquals(calls.length, 0);
});

Deno.test("an item without photo areas is not checked", async () => {
  const { d, calls } = deps({ loadItem: () => Promise.resolve({ ...ITEM, ai_views: [] }) });
  const res = await handlePrecheck(post({ item_id: "i1", images: [IMG] }), d);
  assertEquals(await res.json(), { checked: false, reason: "no_areas" });
  assertEquals(calls.length, 0);
});

Deno.test("an item the caller cannot see, or without AI, is 404", async () => {
  for (const item of [null, { ...ITEM, ai_check_enabled: false }]) {
    const { d } = deps({ loadItem: () => Promise.resolve(item) });
    const e = await assertRejects(() => handlePrecheck(post({ item_id: "i1", images: [IMG] }), d), HttpError);
    assertEquals(e.status, 404);
  }
});

Deno.test("bad requests are 400", async () => {
  const { d } = deps();
  for (const body of [{ images: [IMG] }, { item_id: "i1", images: [] }, { item_id: "i1", images: ["not base64!"] },
    { item_id: "i1", images: Array(7).fill(IMG) }]) {
    const e = await assertRejects(() => handlePrecheck(post(body), d), HttpError);
    assertEquals(e.status, 400);
  }
});

Deno.test("signed-out callers are refused before anything else", async () => {
  const { d, calls } = deps({ requireUser: () => Promise.reject(new HttpError(401, "Not signed in")) });
  const e = await assertRejects(() => handlePrecheck(post({ item_id: "i1", images: [IMG] }), d), HttpError);
  assertEquals(e.status, 401);
  assertEquals(calls.length, 0);
});

Deno.test("invalid model output is retried once", async () => {
  const { d, calls } = deps({}, ["no idea", '{"views_seen":["inside"],"photo_usable":false}']);
  const res = await handlePrecheck(post({ item_id: "i1", images: [IMG] }), d);
  assertEquals(await res.json(), { checked: true, photo_usable: false, views_missing: [{ key: "outside", label: "Area luar" }] });
  assertEquals(calls.length, 2);
});

Deno.test("toDataUrl accepts data URLs and bare base64 only", () => {
  assertEquals(toDataUrl("/9j/AA=="), "data:image/jpeg;base64,/9j/AA==");
  assertEquals(toDataUrl(IMG), IMG);
  assertEquals(toDataUrl("data:text/html;base64,AA=="), null);
  assertEquals(toDataUrl("<script>"), null);
  assertEquals(toDataUrl(42), null);
});
