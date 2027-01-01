import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { buffer } from "node:stream/consumers";

/**
 * Local stand-ins for the two kinds of storage files can be served from (src/storage.ts).
 * The bucket checks signatures from the request as it arrived, the way S3 does, and shares no
 * code with the signer it tests.
 */
type Base = { url: string; requests: string[]; objects: Map<string, { body: Buffer; type: string }>; close: () => Promise<void> };

async function listen(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

export const BUCKET_KEYS = { kind: "bucket", name: "files", accessKeyId: "AKTEST", secretAccessKey: "s3cret/with+signs" } as const;

export type FakeBucket = Base & {
  /** Answer the next matching request with this instead. */
  fail: ((method: string, key: string) => { status: number; code?: string } | undefined) | null;
  /** Hold uploads until this resolves. */
  hold: Promise<void> | null;
  /** Let web pages upload, as a bucket with the rule from the dashboard in its CORS policy does. */
  cors: boolean;
};

export async function fakeBucket(opts: { region?: string; secret?: string } = {}): Promise<FakeBucket> {
  const region = opts.region ?? "auto";
  const secret = opts.secret ?? BUCKET_KEYS.secretAccessKey;
  const bucket = { requests: [], objects: new Map(), fail: null, hold: null, cors: false } as unknown as FakeBucket;
  const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();
  const no = (res: http.ServerResponse, status: number, code: string, more = "") =>
    void res.writeHead(status, { "content-type": "application/xml" }).end(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>no</Message>${more}</Error>`);

  const { url, close } = await listen(async (req, res) => {
    const [path, query = ""] = req.url!.split("?") as [string, string?];
    const q = new URLSearchParams(query);
    const key = decodeURIComponent(path).replace(/^\/files\//, "");
    bucket.requests.push(`${req.method} ${key}`);
    if (bucket.cors) res.setHeader("access-control-allow-origin", "*");
    if (req.method === "OPTIONS") {
      if (!bucket.cors) return no(res, 403, "AccessForbidden");
      return void res.writeHead(200, { "access-control-allow-methods": "PUT", "access-control-allow-headers": "content-type" }).end();
    }
    const fault = bucket.fail?.(req.method!, key);
    if (fault) return no(res, fault.status, fault.code ?? "InternalError");
    if (!path.startsWith("/files/")) return no(res, 404, "NoSuchBucket");

    const [keyId, day, signedFor] = (q.get("X-Amz-Credential") ?? "").split("/");
    if (keyId !== BUCKET_KEYS.accessKeyId) return no(res, 403, "InvalidAccessKeyId");
    if (signedFor !== region) return no(res, 400, "AuthorizationQueryParametersError", `<Region>${region}</Region>`);
    const at = q.get("X-Amz-Date")!;
    const signedAt = Date.parse(at.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));
    if (Date.now() > signedAt + Number(q.get("X-Amz-Expires")) * 1000) return no(res, 403, "AccessDenied");
    const signed = query.split("&").filter((p) => !p.startsWith("X-Amz-Signature=")).sort().join("&");
    const canonical = [req.method, path, signed, `host:${req.headers.host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
    const scope = `${day}/${region}/s3/aws4_request`;
    const toSign = ["AWS4-HMAC-SHA256", at, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
    const signature = hmac(hmac(hmac(hmac(hmac(`AWS4${secret}`, day!), region), "s3"), "aws4_request"), toSign).toString("hex");
    if (signature !== q.get("X-Amz-Signature")) return no(res, 403, "SignatureDoesNotMatch");

    if (req.method === "PUT") {
      if (req.headers["content-length"] === undefined) return no(res, 411, "MissingContentLength");
      const body = await buffer(req);
      await bucket.hold;
      bucket.objects.set(key, { body, type: req.headers["content-type"] ?? "" });
      return void res.writeHead(200).end();
    }
    if (req.method === "DELETE") {
      bucket.objects.delete(key);
      return void res.writeHead(204).end();
    }
    const found = bucket.objects.get(key);
    if (!found) return no(res, 404, "NoSuchKey");
    res.writeHead(200, {
      "content-length": found.body.length,
      "content-type": q.get("response-content-type") ?? found.type,
      ...(q.has("response-content-disposition") ? { "content-disposition": q.get("response-content-disposition")! } : {}),
    });
    res.end(req.method === "HEAD" ? undefined : found.body);
  });
  return Object.assign(bucket, { url, close });
}

export type FakeTransfer = Base & { auth: string | undefined };

/** transfer.sh, as far as its own source goes: where files go, what comes back, and who may send them. */
export async function fakeTransfer(login: { user: string; password: string } | null = { user: "me", password: "pass" }): Promise<FakeTransfer> {
  const server = { requests: [], objects: new Map() } as unknown as FakeTransfer;
  const removals = new Map<string, string>();
  const { url, close } = await listen(async (req, res) => {
    const parts = decodeURIComponent(req.url!).split("/").slice(1);
    server.requests.push(`${req.method} ${req.url}`);
    const end = (status: number, text = "") => void res.writeHead(status, { "content-type": "text/plain" }).end(text);
    if (req.method === "PUT") {
      if (login && req.headers.authorization !== `Basic ${Buffer.from(`${login.user}:${login.password}`).toString("base64")}`) return end(401, "Not authorized\n");
      const body = await buffer(req);
      if (!body.length) return end(400, "Could not upload empty file\n");
      const token = randomBytes(5).toString("hex");
      const removal = randomBytes(8).toString("hex");
      const name = parts[0]!;
      server.objects.set(`${token}/${name}`, { body, type: String(req.headers["max-days"]) });
      removals.set(`${token}/${name}`, removal);
      // It builds its own address from what reached it, which behind a proxy can be plain http.
      const at = `http://behind-a-proxy/${token}/${encodeURIComponent(name)}`;
      res.setHeader("x-url-delete", `${at}/${removal}`);
      return end(200, `${at}\n`);
    }
    if (req.method === "DELETE") {
      const key = parts.slice(0, 2).join("/");
      if (!server.objects.has(key) || removals.get(key) !== parts[2]) return end(404, "Not Found\n");
      server.objects.delete(key);
      return end(200);
    }
    const key = (parts[0] === "get" ? parts.slice(1) : parts).join("/");
    const found = server.objects.get(key);
    if (!found) return end(404, "Not Found\n");
    res.writeHead(200, { "content-length": found.body.length, "content-disposition": `attachment; filename="${parts.at(-1)}"` });
    res.end(req.method === "HEAD" ? undefined : found.body);
  });
  return Object.assign(server, { url, close });
}
