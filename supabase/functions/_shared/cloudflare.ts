// Cloudflare Stream API (https://developers.cloudflare.com/stream/)
import { HttpError } from "./http.ts";

const ACCOUNT_ID = Deno.env.get("CLOUDFLARE_ACCOUNT_ID");
const API_TOKEN = Deno.env.get("CLOUDFLARE_STREAM_API_TOKEN");
// The "customer-<code>" part of https://customer-<code>.cloudflarestream.com
export const CUSTOMER_CODE = Deno.env.get("CLOUDFLARE_STREAM_CUSTOMER_CODE");

export const STREAM_BUCKET = "cloudflare-stream";

async function cf(path: string, init: RequestInit = {}) {
  if (!ACCOUNT_ID || !API_TOKEN) throw new HttpError(500, "Cloudflare Stream is not configured");
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/stream${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${API_TOKEN}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const body = await res.json();
  if (!res.ok || body.success === false) {
    throw new HttpError(502, `Cloudflare Stream: ${JSON.stringify(body.errors ?? body)}`);
  }
  return body.result;
}

/** What the sweep needs from a Stream video (GET /stream/{uid}). */
export type StreamVideo = {
  readyToStream: boolean;
  status?: { state?: string };
  duration?: number;
  size?: number;
};

/** The video, or null when Cloudflare has none with this uid (never uploaded, or already deleted). */
export async function getVideo(uid: string): Promise<StreamVideo | null> {
  if (!ACCOUNT_ID || !API_TOKEN) throw new HttpError(500, "Cloudflare Stream is not configured");
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/stream/${uid}`, {
    headers: { Authorization: `Bearer ${API_TOKEN}` },
  });
  if (res.status === 404) {
    await res.body?.cancel();
    return null;
  }
  const body = await res.json();
  if (!res.ok || body.success === false) {
    throw new HttpError(502, `Cloudflare Stream: ${JSON.stringify(body.errors ?? body)}`);
  }
  return body.result as StreamVideo;
}

/** Deletes the video and any unfinished upload; a video that is already gone is fine. */
export async function deleteVideo(uid: string): Promise<void> {
  if (!ACCOUNT_ID || !API_TOKEN) throw new HttpError(500, "Cloudflare Stream is not configured");
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/stream/${uid}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${API_TOKEN}` },
  });
  await res.body?.cancel();
  if (!res.ok && res.status !== 404) throw new HttpError(502, `Cloudflare Stream: delete ${uid} failed (${res.status})`);
}

/** One-time upload URL the app POSTs the file to (multipart, field "file"). */
export async function createDirectUpload(opts: { maxDurationSeconds: number; meta: Record<string, string> }) {
  const result = await cf("/direct_upload", {
    method: "POST",
    body: JSON.stringify({
      maxDurationSeconds: opts.maxDurationSeconds,
      requireSignedURLs: true,
      meta: opts.meta,
    }),
  });
  return { uid: result.uid as string, uploadURL: result.uploadURL as string };
}

// Signing key (POST /stream/keys, once): playback tokens are then signed here
// instead of one API call per view. Cloudflare recommends this above ~1,000
// views a day. Without it, tokens come from the /token API.
const SIGNING_KEY_ID = Deno.env.get("CLOUDFLARE_STREAM_SIGNING_KEY_ID");
const SIGNING_JWK = Deno.env.get("CLOUDFLARE_STREAM_SIGNING_JWK"); // the "jwk" field, base64 as returned

const b64url = (bytes: Uint8Array | string) =>
  btoa(typeof bytes === "string" ? bytes : String.fromCharCode(...bytes))
    .replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/**
 * RS256 token for one video, as Cloudflare documents for signing keys:
 * https://developers.cloudflare.com/stream/viewing-videos/securing-your-stream/#option-2-using-a-signing-key-to-create-signed-tokens
 */
export async function signLocally(
  key: { id: string; jwkBase64: string },
  uid: string,
  claims: { exp: number; downloadable?: boolean },
): Promise<string> {
  const jwk = JSON.parse(atob(key.jwkBase64));
  const cryptoKey = await crypto.subtle.importKey(
    "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const header = b64url(JSON.stringify({ alg: "RS256", kid: key.id }));
  const payload = b64url(JSON.stringify({
    sub: uid,
    kid: key.id,
    exp: claims.exp,
    nbf: Math.floor(Date.now() / 1000) - 60,
    ...(claims.downloadable ? { downloadable: true } : {}),
  }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", cryptoKey, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(new Uint8Array(sig))}`;
}

/** Short-lived signed token for a video that requires signed URLs. */
export async function signedToken(uid: string, opts: { downloadable?: boolean; ttlSeconds?: number } = {}) {
  const exp = Math.floor(Date.now() / 1000) + (opts.ttlSeconds ?? 3600);
  if (SIGNING_KEY_ID && SIGNING_JWK) {
    const token = await signLocally({ id: SIGNING_KEY_ID, jwkBase64: SIGNING_JWK }, uid, {
      exp,
      downloadable: opts.downloadable,
    });
    return { token, exp };
  }
  const result = await cf(`/${uid}/token`, {
    method: "POST",
    body: JSON.stringify({ exp, downloadable: opts.downloadable ?? false }),
  });
  return { token: result.token as string, exp };
}

/** Makes an MP4 rendition available for offline download (idempotent). */
export async function enableDownload(uid: string): Promise<{ status: string; percentComplete: number }> {
  const result = await cf(`/${uid}/downloads`, { method: "POST" });
  const d = result.default ?? {};
  return { status: d.status ?? "inprogress", percentComplete: d.percentComplete ?? 0 };
}

/**
 * Starts a resumable (tus) upload for files of any size. Returns the one-time
 * upload URL the client PATCHes to, and the video uid.
 * https://developers.cloudflare.com/stream/uploading-videos/direct-creator-uploads/#upload-via-tus
 */
export async function createTusUpload(opts: { length: number; maxDurationSeconds: number; name?: string }) {
  if (!ACCOUNT_ID || !API_TOKEN) throw new HttpError(500, "Cloudflare Stream is not configured");
  const b64 = (v: string) => btoa(unescape(encodeURIComponent(v)));
  const metadata = [
    `maxdurationseconds ${b64(String(opts.maxDurationSeconds))}`,
    "requiresignedurls",
    ...(opts.name ? [`name ${b64(opts.name)}`] : []),
  ].join(",");
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/stream?direct_user=true`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${API_TOKEN}`,
      "Tus-Resumable": "1.0.0",
      "Upload-Length": String(opts.length),
      "Upload-Metadata": metadata,
    },
  });
  const location = res.headers.get("Location");
  const uid = res.headers.get("stream-media-id");
  if (!res.ok || !location || !uid) {
    throw new HttpError(502, `Cloudflare Stream tus: ${res.status} ${await res.text()}`);
  }
  return { location, uid };
}

export function streamUrls(token: string) {
  if (!CUSTOMER_CODE) throw new HttpError(500, "CLOUDFLARE_STREAM_CUSTOMER_CODE is not set");
  const base = `https://customer-${CUSTOMER_CODE}.cloudflarestream.com/${token}`;
  return {
    hls: `${base}/manifest/video.m3u8`,
    mp4: `${base}/downloads/default.mp4`,
    thumbnail: `${base}/thumbnails/thumbnail.jpg`,
  };
}
