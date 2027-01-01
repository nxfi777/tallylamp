import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { startTestServer, json, type TestCtx } from "./helpers.js";
import { BUCKET_KEYS, fakeBucket, fakeTransfer } from "./stores.js";
import { sendFile } from "../src/http-util.js";
import { presign } from "../src/s3.js";
import { checkStorage, storage, storageView } from "../src/storage.js";
import { getDb } from "../src/db.js";

let ctx: TestCtx;
type About = { storage: ReturnType<typeof storageView>; probe: { reach: string; upload: string | null } | null; left?: number; error?: { message: string } };

const api = async (method: string, path = "", body?: unknown, headers: Record<string, string> = { Cookie: ctx.cookie }) => {
  const res = await json(`${ctx.url}/api/v1/storage${path}`, { method, headers: { "Content-Type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: res.body as About };
};
const refusal = async (body: unknown): Promise<string> => {
  const res = await api("PUT", "", body);
  assert.equal(res.status, 400, JSON.stringify(res.body));
  return res.body.error!.message;
};

describe("storage for shared files", () => {
  before(async () => { ctx = await startTestServer(); });
  after(async () => ctx.close());
  afterEach(async () => {
    for (const name of ["ENDPOINT", "BUCKET", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY"]) delete process.env[`TALLYLAMP_S3_${name}`];
    getDb().exec(`DELETE FROM meta WHERE key = 'storage'`);
    await checkStorage();
  });

  it("signs addresses exactly as AWS's published example does", () => {
    const url = presign(
      { endpoint: "https://s3.amazonaws.com", name: "examplebucket", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", region: "us-east-1", virtualHost: true },
      "GET", "test.txt", { expiresSec: 86400, at: new Date("2013-05-24T00:00:00Z") },
    );
    assert.equal(new URL(url).host, "examplebucket.s3.amazonaws.com");
    assert.equal(new URL(url).searchParams.get("X-Amz-Signature"), "aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
  });

  it("gives up on one that takes a file and then never answers", async () => {
    const quiet = http.createServer((req) => void req.resume());
    await new Promise<void>((r) => quiet.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(quiet.address() as AddressInfo).port}/`;
    await assert.rejects(sendFile(url, {}, Readable.from([Buffer.from("x")]), 1, { quietMs: 100 }), /nothing moved for 0\.1 seconds/);
    quiet.closeAllConnections();
    quiet.close();
  });

  it("starts with none, and only an administrator can see or change that", async () => {
    assert.deepEqual((await api("GET")).body, { storage: null, probe: null });
    for (const [method, path] of [["GET", ""], ["PUT", ""], ["DELETE", ""], ["POST", "/check"]] as const) {
      const res = await api(method, path, method === "PUT" ? {} : undefined, { Authorization: `Bearer ${ctx.agentToken}` });
      assert.equal(res.status, 403, `${method} ${path}`);
    }
  });

  it("connects a bucket once it has been seen to work, leaves nothing in it, and never shows the keys", async () => {
    const bucket = await fakeBucket();
    try {
      // Pasted the way Cloudflare shows it, with the bucket on the end.
      const res = await api("PUT", "", { ...BUCKET_KEYS, name: "", endpoint: `${bucket.url}/files/` });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.storage, { kind: "bucket", source: "dashboard", name: "files", host: new URL(bucket.url).host, working: true, error: null });
      assert.deepEqual(bucket.requests, ["PUT tallylamp/connection-test/tallylamp.txt", "HEAD tallylamp/connection-test/tallylamp.txt", "DELETE tallylamp/connection-test/tallylamp.txt"]);
      assert.equal(bucket.objects.size, 0);
      assert.ok(!JSON.stringify((await api("GET")).body).includes(BUCKET_KEYS.secretAccessKey));
      // What the dashboard tries from the operator's own browser is an address that works.
      assert.equal((await fetch(res.body.probe!.upload!, { method: "PUT", body: "x" })).status, 200);

      const off = await api("DELETE");
      assert.deepEqual(off.body, { storage: null, probe: null });
      assert.equal(storage(), null);
    } finally {
      await bucket.close();
    }
  });

  it("works out the region a bucket wants by itself", async () => {
    const bucket = await fakeBucket({ region: "eu-central-003" });
    try {
      const res = await api("PUT", "", { ...BUCKET_KEYS, endpoint: bucket.url });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.storage!.working, true);
      // And remembers: the next check asks once.
      bucket.requests.length = 0;
      assert.equal((await api("POST", "/check")).body.storage!.working, true);
      assert.equal(bucket.requests.length, 3);
    } finally {
      await bucket.close();
    }
  });

  it("says which field is wrong, and keeps what was connected before", async () => {
    const bucket = await fakeBucket();
    const other = await fakeBucket({ secret: "different" });
    try {
      const good = { ...BUCKET_KEYS, endpoint: bucket.url };
      assert.equal((await api("PUT", "", good)).status, 200);
      const host = new URL(bucket.url).host;
      assert.match(await refusal({ ...good, endpoint: "" }), /^The address is missing/);
      assert.match(await refusal({ ...good, endpoint: "ftp://x" }), /^The address is not a web address; it looks like https:/);
      assert.match(await refusal({ ...good, name: "" }), /^The bucket's name is missing/);
      assert.match(await refusal({ ...good, name: "no spaces" }), /"no spaces" is not a bucket name/);
      assert.match(await refusal({ ...good, accessKeyId: " " }), /^The access key ID is missing/);
      assert.match(await refusal({ ...good, secretAccessKey: "" }), /^The secret access key is missing/);
      assert.equal(await refusal({ ...good, name: "filez" }), `There is no bucket called filez at ${host}.`);
      assert.equal(await refusal({ ...good, accessKeyId: "WRONG" }), `${host} does not know that access key ID.`);
      assert.equal(await refusal({ ...good, endpoint: other.url }), "The secret access key does not go with that access key ID.");
      bucket.fail = () => ({ status: 403, code: "AccessDenied" });
      assert.equal(await refusal(good), "Those keys are not allowed to use files. They have to be able to read, write and delete objects in it.");
      bucket.fail = null;
      await other.close();
      assert.equal(await refusal({ ...good, endpoint: other.url }), `Nothing answered at ${new URL(other.url).host}. Check the address.`);
      assert.deepEqual((await api("GET")).body.storage, { kind: "bucket", source: "dashboard", name: "files", host, working: true, error: null });
    } finally {
      await bucket.close();
    }
  });

  it("connects a transfer.sh server, and tells one from a website", async () => {
    const server = await fakeTransfer();
    const website = http.createServer((_req, res) => void res.end("<h1>Hello</h1>"));
    await new Promise<void>((r) => website.listen(0, "127.0.0.1", r));
    const websiteUrl = `http://127.0.0.1:${(website.address() as AddressInfo).port}`;
    try {
      const host = new URL(server.url).host;
      const login = { kind: "transfer.sh", url: `${server.url}/`, user: "me", password: "pass" };
      const res = await api("PUT", "", login);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.storage, { kind: "transfer.sh", source: "dashboard", name: null, host, working: true, error: null });
      assert.deepEqual(res.body.probe, { reach: `${server.url}/`, upload: null });
      assert.equal(server.objects.size, 0, "what it was tried with is gone again");
      assert.ok(!JSON.stringify(res.body).includes("pass"));

      assert.equal(await refusal({ ...login, password: "nope" }), `${host} did not accept that user name and password.`);
      assert.equal(await refusal({ ...login, url: websiteUrl }), `${new URL(websiteUrl).host} answered, but not like a transfer.sh server. Check the address.`);
      assert.match(await refusal({ ...login, url: "" }), /^The address is missing/);

      // The login can be in the address, and a server may have none.
      const open = await fakeTransfer(null);
      assert.equal((await api("PUT", "", { kind: "transfer.sh", url: server.url.replace("//", "//me:pass@") })).status, 200);
      assert.equal((await api("PUT", "", { kind: "transfer.sh", url: open.url })).status, 200);
      await open.close();
    } finally {
      await server.close();
      website.closeAllConnections();
      website.close();
    }
  });

  it("takes a bucket from the environment, which the dashboard then cannot change", async () => {
    const bucket = await fakeBucket();
    try {
      process.env.TALLYLAMP_S3_ENDPOINT = bucket.url;
      process.env.TALLYLAMP_S3_BUCKET = "files";
      process.env.TALLYLAMP_S3_ACCESS_KEY_ID = BUCKET_KEYS.accessKeyId;
      await checkStorage();
      assert.deepEqual([storageView()!.working, storageView()!.error], [false, "TALLYLAMP_S3_SECRET_ACCESS_KEY is missing"]);
      process.env.TALLYLAMP_S3_SECRET_ACCESS_KEY = BUCKET_KEYS.secretAccessKey;
      await checkStorage();
      assert.equal(storageView()!.source, "environment");
      assert.equal(storageView()!.working, true);
      for (const method of ["PUT", "DELETE"]) {
        const res = await api(method, "", method === "PUT" ? { ...BUCKET_KEYS, endpoint: bucket.url } : undefined);
        assert.equal(res.status, 409);
        assert.match(res.body.error!.message, /set by its TALLYLAMP_S3_ variables/);
      }
    } finally {
      await bucket.close();
    }
  });

  it("sets one aside while it does not answer, and picks it up again", async () => {
    const bucket = await fakeBucket();
    try {
      assert.equal((await api("PUT", "", { ...BUCKET_KEYS, endpoint: bucket.url })).status, 200);
      bucket.fail = () => ({ status: 503, code: "SlowDown" });
      const down = (await api("POST", "/check")).body.storage!;
      assert.deepEqual([down.working, down.error], [false, `${new URL(bucket.url).host} answered HTTP 503 SlowDown.`]);
      assert.equal(storage(), null);
      bucket.fail = null;
      await checkStorage(60_000);
      assert.equal(storage(), null, "it was looked at a moment ago");
      await checkStorage();
      assert.ok(storage());
    } finally {
      await bucket.close();
    }
  });
});
