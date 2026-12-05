// deno test supabase/functions/_shared   (no network)
import { assert, assertEquals } from "jsr:@std/assert@1";
import { signLocally } from "./cloudflare.ts";

const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

Deno.test("signing-key tokens are RS256 JWTs Cloudflare can verify", async () => {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const key = { id: "key123", jwkBase64: btoa(JSON.stringify(jwk)) };
  const exp = Math.floor(Date.now() / 1000) + 3600;

  const token = await signLocally(key, "video-uid", { exp, downloadable: true });
  const [h, p, s] = token.split(".");
  assertEquals(JSON.parse(new TextDecoder().decode(fromB64url(h))), { alg: "RS256", kid: "key123" });
  const claims = JSON.parse(new TextDecoder().decode(fromB64url(p)));
  assertEquals(claims.sub, "video-uid");
  assertEquals(claims.kid, "key123");
  assertEquals(claims.exp, exp);
  assertEquals(claims.downloadable, true);
  assert(claims.nbf <= Date.now() / 1000);
  assert(!token.includes("=") && !token.includes("+") && !token.includes("/"), "base64url, no padding");

  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5", pair.publicKey, fromB64url(s), new TextEncoder().encode(`${h}.${p}`));
  assert(ok, "signature verifies with the public key");

  const plain = await signLocally(key, "video-uid", { exp });
  assertEquals("downloadable" in JSON.parse(new TextDecoder().decode(fromB64url(plain.split(".")[1]))), false);
});
