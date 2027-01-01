import { createHash, createHmac } from "node:crypto";
import { Readable } from "node:stream";
import { disposition, sendFile } from "./http-util.js";
import type { Store } from "./storage.js";

/**
 * The five things file sharing asks of a bucket, one object at a time, each through a presigned
 * URL (AWS Signature Version 4). Cloudflare R2, Railway, Backblaze, MinIO and AWS all take the
 * same signature, and it is forty lines, so this is here instead of an SDK.
 *
 * A presigned URL is also the point: whoever holds one talks to the bucket directly, so the
 * bytes never pass through this host or show up on its bill.
 */
export type Bucket = {
  endpoint: string;
  name: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  /** https://BUCKET.host/key instead of https://host/BUCKET/key. */
  virtualHost: boolean;
};

/** One request may send this much (S3 and R2). Larger objects need multipart, which this does not do. */
export const MAX_OBJECT_BYTES = 5 * 1024 ** 3;

const hmac = (key: string | Buffer, data: string): Buffer => createHmac("sha256", key).update(data).digest();

/** RFC 3986. encodeURIComponent leaves these five alone and the signature does not. */
const enc = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function presign(
  b: Bucket,
  method: "GET" | "PUT" | "HEAD" | "DELETE",
  key: string,
  opts: { expiresSec: number; query?: Record<string, string>; at?: Date },
): string {
  const at = (opts.at ?? new Date()).toISOString().replace(/[-:]|\.\d{3}/g, "");
  const scope = `${at.slice(0, 8)}/${b.region}/s3/aws4_request`;
  const base = new URL(b.endpoint);
  const host = b.virtualHost ? `${b.name}.${base.host}` : base.host;
  const path = `${base.pathname.replace(/\/$/, "")}${b.virtualHost ? "" : `/${enc(b.name)}`}/${key.split("/").map(enc).join("/")}`;
  const query: Record<string, string> = {
    ...opts.query,
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${b.accessKeyId}/${scope}`,
    "X-Amz-Date": at,
    "X-Amz-Expires": String(opts.expiresSec),
    "X-Amz-SignedHeaders": "host",
  };
  const qs = Object.keys(query).sort().map((k) => `${enc(k)}=${enc(query[k]!)}`).join("&");
  const canonical = [method, path, qs, `host:${host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", at, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
  const signing = hmac(hmac(hmac(hmac(`AWS4${b.secretAccessKey}`, at.slice(0, 8)), b.region), "s3"), "aws4_request");
  return `${base.protocol}//${host}${path}?${qs}&X-Amz-Signature=${hmac(signing, toSign).toString("hex")}`;
}

/** The bucket said no, in its own words: "HTTP 403 SignatureDoesNotMatch". */
export class BucketError extends Error {
  readonly code: string | null;
  /** The region it wanted the request signed for, when that was the trouble. */
  readonly region: string | null;

  constructor(readonly status: number, body = "") {
    const tag = (name: string) => new RegExp(`<${name}>([^<]{1,200})</${name}>`).exec(body)?.[1] ?? null;
    const code = tag("Code");
    super(`the bucket answered HTTP ${status}${code ? ` ${code}` : ""}`);
    this.code = code;
    this.region = tag("Region") ?? /expecting '([a-z0-9-]{1,40})'/.exec(body)?.[1] ?? null;
  }
}

const QUICK_MS = 20_000;

/** Everything Tallylamp writes goes under this, so it can share a bucket with something else. */
const PREFIX = "tallylamp/";

/** A bucket as somewhere to keep files. What it calls an object is "BUCKET/KEY". */
export function bucketStore(b: Bucket): Store {
  const keyOf = (object: string) => object.slice(b.name.length + 1);
  const keyFor = (id: string, name: string) => `${PREFIX}${id}/${name}`;
  return {
    has: (object) => object.startsWith(`${b.name}/`),
    async put(id, name, body, size, type, signal) {
      await putObject(b, keyFor(id, name), body, size, type, signal);
      return `${b.name}/${keyFor(id, name)}`;
    },
    size: (object) => headObject(b, keyOf(object)),
    read: (object) => getObject(b, keyOf(object)),
    remove: (object) => deleteObject(b, keyOf(object)),
    // It only has to outlive the redirect to it.
    url: (object, name, type, method = "GET") => presign(b, method, keyOf(object), {
      expiresSec: 300,
      query: { "response-content-disposition": disposition(name), "response-content-type": type },
    }),
    direct: (id, name, seconds) => ({
      object: `${b.name}/${keyFor(id, name)}`,
      url: presign(b, "PUT", keyFor(id, name), { expiresSec: seconds }),
    }),
  };
}

/** Send one object. */
export async function putObject(b: Bucket, key: string, body: Readable, size: number, type: string, signal?: AbortSignal): Promise<void> {
  const res = await sendFile(presign(b, "PUT", key, { expiresSec: 3600 }), { "content-type": type }, body, size, { signal });
  if (res.status !== 200) throw new BucketError(res.status, res.text);
}

/** Its size, or null when it is not there. */
export async function headObject(b: Bucket, key: string): Promise<number | null> {
  const res = await fetch(presign(b, "HEAD", key, { expiresSec: 60 }), { method: "HEAD", signal: AbortSignal.timeout(QUICK_MS) });
  if (res.status === 404) return null;
  if (!res.ok) throw new BucketError(res.status);
  return Number(res.headers.get("content-length"));
}

export async function deleteObject(b: Bucket, key: string): Promise<void> {
  const res = await fetch(presign(b, "DELETE", key, { expiresSec: 60 }), { method: "DELETE", signal: AbortSignal.timeout(QUICK_MS) });
  if (!res.ok && res.status !== 404) throw new BucketError(res.status, await res.text().catch(() => ""));
}

export async function getObject(b: Bucket, key: string): Promise<Readable> {
  const res = await fetch(presign(b, "GET", key, { expiresSec: 60 }));
  if (!res.ok || !res.body) throw new BucketError(res.status, await res.text().catch(() => ""));
  return Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
}
