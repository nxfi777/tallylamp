import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { startTestServer, json, type TestCtx } from "./helpers.js";
import { BUCKET_KEYS, fakeBucket, fakeTransfer, type FakeBucket } from "./stores.js";
import { createAgent, DEFAULT_AGENT_SCOPES } from "../src/auth.js";
import type { BrowserRow } from "../src/browsers.js";
import { downloadDir, filesDir } from "../src/config.js";
import { getDb } from "../src/db.js";
import type { FileView, Upload, UploadState } from "../src/files.js";
import { sizeText } from "../src/files-api.js";
import { cleanName, receiveInto } from "../src/folder.js";
import { letIn } from "../src/lending.js";
import { callFileTool, pathHint, uploadPaths } from "../src/mcp-files.js";
import { resetRateLimits } from "../src/rate-limit.js";
import { checkStorage, connectStorage, disconnectStorage, storage } from "../src/storage.js";

let ctx: TestCtx;
let owner: ReturnType<typeof createAgent>;
let row: BrowserRow;
let made = 0;
const admin = { type: "admin", id: "admin", name: "Administrator", scopes: ["*"] } as const;

type Reply<T> = { status: number; body: T & { error?: { code: string; message: string } } };
const as = (who: "admin" | string): Record<string, string> => (who === "admin" ? { Cookie: ctx.cookie } : { Authorization: `Bearer ${who}` });
async function api<T = Record<string, never>>(who: string, method: string, at: string, body?: unknown): Promise<Reply<T>> {
  const res = await json(`${ctx.url}/api/v1/browsers/${row.id}/files${at}`, {
    method, headers: { "Content-Type": "application/json", ...as(who) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: res.body as Reply<T>["body"] };
}
const list = async (who = "admin") => (await api<{ files: FileView[]; more: number }>(who, "GET", "")).body.files;
const open = async (name: string, size?: number, who = "admin") => (await api<Upload>(who, "POST", "", { name, size })).body;
const link = async (name: string, hours?: number, who = "admin") => {
  const res = await api<{ link: NonNullable<FileView["link"]> }>(who, "POST", `/${encodeURIComponent(name)}/link`, { hours });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.link;
};
const put = (url: string, body: BodyInit, headers: Record<string, string> = {}) => json(url, { method: "PUT", body, headers });
const person = { Accept: "text/html,application/xhtml+xml" };
/** Follow nothing: where a download is sent is the thing being tested. */
const get = (url: string, headers: Record<string, string> = {}) => fetch(url, { headers, redirect: "manual" });

/** A file where this browser's Chrome would have saved it. */
function downloaded(name: string, content: string | Buffer, at = Date.now()): string {
  mkdirSync(downloadDir(row.id), { recursive: true });
  const file = path.join(downloadDir(row.id), name);
  writeFileSync(file, content);
  utimesSync(file, at / 1000, at / 1000);
  return file;
}
const inFolder = (name: string) => readFileSync(path.join(downloadDir(row.id), name), "utf8");

/** The page's upload code, given just enough of a browser to run in. */
async function withXhr(): Promise<{ sizeText: (bytes: number) => string; sendFile: (file: File, how: { server: string; open: (f: File) => Promise<{ url: string; direct?: string | null }>; moved?: (share: number) => void }) => { done: Promise<string>; cancel: () => void } }> {
  (globalThis as Record<string, unknown>).XMLHttpRequest = class {
    upload: { onprogress?: (e: { loaded: number }) => void } = {};
    onload?: () => void;
    onerror?: () => void;
    onabort?: () => void;
    status = 0;
    responseText = "";
    private headers: Record<string, string> = {};
    private stop = new AbortController();
    private target: [string, string] = ["", ""];
    open(method: string, url: string) { this.target = [method, url]; }
    setRequestHeader(name: string, value: string) { this.headers[name] = value; }
    abort() { this.stop.abort(); }
    send(body: Blob | null) {
      const [method, url] = this.target;
      if (body) setImmediate(() => this.upload.onprogress?.({ loaded: body.size }));
      fetch(url, { method, body, headers: this.headers, signal: this.stop.signal })
        .then(async (res) => { this.responseText = await res.text(); this.status = res.status; })
        .then(() => this.onload?.(), () => (this.stop.signal.aborted ? this.onabort : this.onerror)?.());
    }
  };
  // @ts-expect-error plain JS served to browsers
  return import("../dashboard/upload.js");
}

describe("files in and out of a hosted browser", () => {
  before(async () => { ctx = await startTestServer(); });
  after(async () => ctx.close());
  beforeEach(async () => {
    resetRateLimits();
    owner = createAgent({ name: `owner-${++made}`, scopes: [...DEFAULT_AGENT_SCOPES, "browser:lend"], maxBrowsers: 5 });
    row = await ctx.browsers.create({ principal: owner.agent, via: "mcp", name: `files-${made}` });
  });

  it("makes a name safe without making it somebody else's", () => {
    for (const [given, kept] of [
      ["../../etc/passwd", "passwd"], ["C:\\Users\\me\\tax 2026.pdf", "tax 2026.pdf"], ["report\u202Efdp.exe", "reportfdp.exe"],
      ["a\nb\0.txt", "ab.txt"], ["film.mp4.crdownload", "film.mp4"], ["", "file"], ["..", "file"], ["/", "file"], [undefined, "file"], [".env", ".env"], ["日本語.pdf", "日本語.pdf"],
      // Under these it would be taken for one Chrome has not finished.
      ["sheet.ods.crswap.crdownload", "sheet.ods"], [".com.google.Chrome.a1B2c3", "com.google.Chrome.a1B2c3"],
    ] as const) assert.equal(cleanName(given), kept);
    const long = cleanName(`${"é".repeat(400)}.pdf`);
    assert.ok(long.endsWith("é.pdf") && Buffer.byteLength(long) <= 200, long);
  });

  it("lists what is in the folder, newest first, and nothing that is not a file", async () => {
    assert.deepEqual(await list(), []);
    const now = Date.now();
    downloaded("old.txt", "old", now - 60_000);
    downloaded("new.txt", "newer", now - 30_000);
    downloaded("big.iso", "", now);
    downloaded("big.iso.crdownload", "half of it", now);
    mkdirSync(path.join(downloadDir(row.id), "a folder"));
    symlinkSync("/etc/hosts", path.join(downloadDir(row.id), "hosts"));
    // Chrome's own name for a download it has not finished, and one it never will.
    downloaded("Unconfirmed 42.crdownload", "gave up", now - 3_600_000);
    assert.deepEqual((await list()).map((f) => [f.id, f.name, f.size, f.partial, f.from.type]), [
      ["big.iso.crdownload", "big.iso", 10, "downloading", "page"], ["new.txt", "new.txt", 5, undefined, "page"],
      ["old.txt", "old.txt", 3, undefined, "page"], ["Unconfirmed 42.crdownload", "Unconfirmed 42", 7, "unfinished", "page"],
    ]);
    for (const [name, why] of [["big.iso", "big.iso is still downloading"], ["Unconfirmed 42.crdownload", "Unconfirmed 42 did not finish downloading"]] as const) {
      assert.equal((await api("admin", "POST", `/${encodeURIComponent(name)}/link`)).body.error!.message, why);
    }
    assert.equal((await api("admin", "DELETE", "/big.iso.crdownload")).status, 409);
    assert.equal((await api("admin", "DELETE", "/Unconfirmed%2042.crdownload")).status, 200);
    for (const name of ["hosts", "a folder", "nothing", "..%2f..%2ftallylamp.sqlite"]) {
      assert.equal((await api("admin", "GET", `/${name}/content`)).status, 404, name);
    }
  });

  it("never takes a file Chrome is still working on for a finished one", async () => {
    const now = Date.now();
    const listed = async () => (await list()).map((f) => [f.id, f.name, f.size, f.partial]);
    // What a download starts as, and stays while somebody is asked where to save it.
    downloaded(".com.google.Chrome.a1B2c3", "all of it", now);
    // The name it is about to get, dated ahead so that it is still new on a slow machine.
    downloaded("report.pdf", "", now + 60_000);
    const started = [".com.google.Chrome.a1B2c3", "Unconfirmed a1B2c3", 9, "downloading"];
    assert.deepEqual(await listed(), [started]);
    assert.equal((await api("admin", "POST", "/.com.google.Chrome.a1B2c3/link")).body.error!.message, "Unconfirmed a1B2c3 is still downloading");

    // A page writing a file by itself: a new one, and one that is whole until the page is done.
    downloaded("export.csv", "", now - 60_000);
    downloaded("export.csv.crswap", "half", now - 1000);
    downloaded("notes.txt", "as it was", now - 60_000);
    downloaded("notes.txt.crswap", "as it w", now - 2000);
    // Empty because it is, and what a Chrome that was killed has left.
    downloaded("empty.txt", "", now - 70_000);
    downloaded(".org.chromium.Chromium.Zz9x8Y", "some", now - 3_600_000);
    assert.deepEqual(await listed(), [
      started, ["export.csv.crswap", "export.csv", 4, "downloading"], ["notes.txt.crswap", "notes.txt", 7, "downloading"],
      ["notes.txt", "notes.txt", 9, undefined], ["empty.txt", "empty.txt", 0, undefined],
      [".org.chromium.Chromium.Zz9x8Y", "Unconfirmed Zz9x8Y", 4, "unfinished"],
    ]);
    assert.equal((await api("admin", "POST", "/export.csv/link")).body.error!.message, "export.csv is still downloading");
    assert.equal(await (await get(`${ctx.url}/api/v1/browsers/${row.id}/files/notes.txt/content`, as("admin"))).text(), "as it was");
    assert.equal((await api("admin", "DELETE", "/.org.chromium.Chromium.Zz9x8Y")).status, 200);
    assert.equal(existsSync(path.join(downloadDir(row.id), ".org.chromium.Chromium.Zz9x8Y")), false);
  });

  it("takes a file in parts, from any origin, and carries on after a break", async () => {
    const text = "the quick brown fox jumps over the lazy dog";
    const up = await open("fox.txt", text.length, owner.token);
    assert.deepEqual([up.name, up.direct], ["fox.txt", null]);
    const preflight = await fetch(up.url, { method: "OPTIONS", headers: { Origin: "https://elsewhere.example", "Access-Control-Request-Method": "PUT" } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
    assert.match(preflight.headers.get("access-control-allow-headers")!, /content-range/);

    const part = (from: number, to: number) => put(up.url, text.slice(from, to), { "Content-Range": `bytes ${from}-${to - 1}/${text.length}` });
    assert.deepEqual((await part(0, 10)).body, { name: "fox.txt", received: 10, size: text.length, done: false });
    assert.deepEqual(await list(), [], "half a file is not there yet");
    const ahead = await part(20, 30);
    assert.equal(ahead.status, 409);
    assert.match(JSON.stringify(ahead.body), /10 bytes of this file have arrived; continue from there/);

    // The connection drops in the middle of a part. What had arrived is kept.
    const { hostname, port, pathname } = new URL(up.url);
    const socket = net.connect(Number(port), hostname);
    socket.write(`PUT ${pathname} HTTP/1.1\r\nHost: x\r\nContent-Range: bytes 10-${text.length - 1}/${text.length}\r\nContent-Length: ${text.length - 10}\r\n\r\n${text.slice(10, 25)}`);
    await sleep(150);
    socket.destroy();
    await sleep(50);
    assert.deepEqual((await json(up.url)).body, { name: "fox.txt", received: 25, size: text.length, done: false });
    assert.deepEqual((await part(25, text.length)).body, { name: "fox.txt", received: text.length, size: text.length, done: true });

    assert.equal(inFolder("fox.txt"), text);
    assert.deepEqual((await list()).map((f) => [f.name, f.from]), [["fox.txt", { type: "agent", name: owner.agent.name }]]);
    assert.equal(((await json(`${up.url}/done`, { method: "POST" })).body as UploadState).done, true, "asking again is harmless");
    assert.deepEqual(readdirSync(filesDir()), []);
  });

  it("forgets an upload its sender gives up on, but not a file that has arrived", async () => {
    const up = await open("half.bin", 10);
    await put(up.url, "12345", { "Content-Range": "bytes 0-4/10" });
    assert.equal(readdirSync(filesDir()).length, 1);
    assert.deepEqual((await json(up.url, { method: "DELETE" })).body, { ended: true });
    assert.deepEqual(readdirSync(filesDir()), []);
    assert.equal((await put(up.url, "67890", { "Content-Range": "bytes 5-9/10" })).status, 404);

    const whole = await open("whole.txt", 2);
    assert.equal((await put(whole.url, "ok")).status, 200);
    await json(whole.url, { method: "DELETE" });
    assert.equal(inFolder("whole.txt"), "ok");
  });

  it("is sent to by the dashboard's own code, over a line that keeps failing", async () => {
    const { sendFile } = await withXhr();
    // Somewhere between the page and here, the second part is cut off and the next question refused.
    const seen: string[] = [];
    const line = http.createServer((req, res) => {
      const what = `${req.method} ${req.headers["content-range"] ?? ""}`.trim();
      seen.push(what);
      if (seen.length === 3) return void res.writeHead(502).end("<h1>Bad gateway</h1>");
      const on = http.request(`${ctx.url}${req.url}`, { method: req.method, headers: req.headers }, (from) => {
        res.writeHead(from.statusCode!, from.headers);
        from.pipe(res);
      }).on("error", () => res.destroy());
      if (seen.length !== 2) return void req.pipe(on);
      let passed = 0;
      req.on("data", (chunk: Buffer) => {
        on.write(chunk);
        if ((passed += chunk.length) > 5_000_000) { req.destroy(); on.destroy(); }
      });
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => line.once("listening", resolve));
    const server = `http://127.0.0.1:${(line.address() as AddressInfo).port}`;
    try {
      const bytes = randomBytes(40 * 1024 * 1024);
      const shares: number[] = [];
      const sending = sendFile(new File([bytes], "film.mp4"), { server, open: (f) => open(f.name, f.size), moved: (share) => shares.push(share) });
      assert.equal(await sending.done, "film.mp4");
      assert.ok(readFileSync(path.join(downloadDir(row.id), "film.mp4")).equals(bytes));
      assert.equal(shares.at(-1), 1);
      const starts = seen.filter((s) => s.startsWith("PUT")).map((s) => Number(/bytes (\d+)/.exec(s)![1]));
      assert.deepEqual(starts.slice(0, 2), [0, 16 * 1024 * 1024]);
      assert.deepEqual(seen.slice(2, 4), ["GET", "GET"], "it asks what arrived until it is told");
      assert.ok(starts[2]! > starts[1]!, "and does not send that again");
      assert.equal(starts.length, 4);

      assert.equal(await sendFile(new File([], "empty.txt"), { server, open: (f) => open(f.name, f.size) }).done, "empty.txt");
      assert.equal(inFolder("empty.txt"), "");

      // What is wrong with the file, or with asking for it, is said at once and not tried again.
      const before = seen.length;
      const folder = Object.assign(new File([], "a folder"), { slice: () => ({ arrayBuffer: () => Promise.reject(new Error("NotFoundError")) }) });
      await assert.rejects(sendFile(folder, { server, open: () => assert.fail("nothing to open") }).done, /If it is a folder, zip it first/);
      await assert.rejects(sendFile(new File(["x"], "x"), { server, open: () => Promise.reject(new Error("No room.")) }).done, /^Error: No room\.$/);
      assert.equal(seen.length, before);
      await assert.rejects(sendFile(new File(["xyz"], "x"), { server, open: () => open("x", 2) }).done, /opened for a file of 2 bytes, not 3/);

      const stopped = sendFile(new File([bytes], "again.mp4"), { server, open: (f) => open(f.name, f.size), moved: () => stopped.cancel() });
      await assert.rejects(stopped.done);
      await sleep(50);
      assert.deepEqual(readdirSync(filesDir()), [], "what had arrived of a cancelled upload is gone");
    } finally {
      line.close();
      line.closeAllConnections();
    }
  });

  it("lets a second request for the same file take over from one that has stalled", async () => {
    const up = await open("slow.txt", 10);
    const { hostname, port, pathname } = new URL(up.url);
    const stalled = net.connect(Number(port), hostname);
    stalled.on("error", () => undefined);
    stalled.write(`PUT ${pathname} HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\n01234`);
    await sleep(150);
    const rest = await put(up.url, "56789", { "Content-Range": "bytes 5-9/10" });
    assert.equal((rest.body as UploadState).done, true, JSON.stringify(rest.body));
    assert.equal(inFolder("slow.txt"), "0123456789");
    stalled.destroy();
  });

  it("never replaces a file that is there already", async () => {
    downloaded("bill.pdf", "theirs");
    for (const name of ["bill.pdf", "bill.pdf"]) await put((await open(name)).url, "mine");
    assert.equal(inFolder("bill.pdf"), "theirs");
    assert.deepEqual((await list()).map((f) => f.name).sort(), ["bill (1).pdf", "bill (2).pdf", "bill.pdf"]);
  });

  it("holds an upload to what it was opened for", async () => {
    for (const size of [-1, 1.5, "many"]) assert.equal((await api("admin", "POST", "", { name: "x", size })).status, 400, String(size));
    assert.equal((await api("admin", "POST", "", { name: "x", size: 6 * 1024 ** 3 })).body.error!.message, "a file can be at most 5 GB");
    const up = await open("x.bin", 4);
    assert.match(JSON.stringify((await put(up.url, "too long")).body), /opened for a file of 4 bytes, not 8/);
    assert.equal((await put(up.url, "too long", { "Content-Range": "bytes 0-3/4" })).status, 413);
    assert.equal((await put(up.url, "1234", { "Content-Range": "bytes 0-3/*" })).status, 400);
    assert.equal((await json(`${up.url}/done`, { method: "POST" })).status, 409);
    assert.equal((await put(`${ctx.url}/u/tl_up_invented`, "x")).status, 404);
    // With no size named, a body that ends properly is the whole file, however it was sent.
    const streamed = await open("streamed.txt");
    const res = await fetch(streamed.url, { method: "PUT", body: new Blob(["in ", "pieces"]).stream(), duplex: "half" } as RequestInit);
    assert.deepEqual(await res.json(), { name: "streamed.txt", received: 9, size: 9, done: true });
    // And an address ends with its time, along with whatever part of the file it got.
    const late = await open("late.txt", 10);
    await put(late.url, "0123", { "Content-Range": "bytes 0-3/10" });
    getDb().prepare(`UPDATE shared_files SET upload_until = ? WHERE ready_at IS NULL`).run(new Date(Date.now() - 1000).toISOString());
    assert.equal((await put(late.url, "456789", { "Content-Range": "bytes 4-9/10" })).status, 404);
    await ctx.browsers.files.sweep(true);
    assert.deepEqual(readdirSync(filesDir()), []);
  });

  it("tells a sender why while the file is still on its way", async () => {
    const inTime = () => ({ signal: AbortSignal.timeout(5_000) });
    const up = await open("endless.bin", 4);
    // No length, as curl sends what it is given through a pipe.
    const req = http.request(up.url, { method: "PUT" });
    const sending = setInterval(() => req.write(Buffer.alloc(64 * 1024)), 2);
    const [res] = (await once(req, "response", inTime()).finally(() => clearInterval(sending))) as [http.IncomingMessage];
    assert.equal(res.statusCode, 413);
    assert.match(await text(res), /more than the 4 bytes this file was going to be/);
    // What was on its way by then is read past, so a sender that only looks at the end gets there.
    req.end(Buffer.alloc(32 * 1024 * 1024));
    await once(req, "finish", inTime());
    await json(up.url, { method: "DELETE" });
  });

  it("leaves room on the disk, whether or not it was told how large a file is", async () => {
    const part = path.join(filesDir(), "room.part");
    const GB = 1024 ** 3;
    const full = { code: "disk_full", status: 507 };
    const megabytes = (n: number) => Readable.from(Array.from({ length: n }, () => Buffer.alloc(1024 * 1024)));
    await assert.rejects(receiveInto(part, megabytes(1), 0, GB, { coming: GB, free: async () => GB }), full);
    assert.equal(existsSync(part), false, "refused before any of it was written");
    // The room can go while it arrives. What is here already stays, to go on from.
    const room = [GB, GB / 4];
    await assert.rejects(receiveInto(part, megabytes(80), 0, GB, { free: async () => room.shift()! }), full);
    assert.ok(statSync(part).size > 0);
    const have = await receiveInto(part, megabytes(40), 0, GB, { free: async () => GB });
    assert.equal(have, 40 * 1024 * 1024);
    rmSync(part);
  });

  it("gives a borrower only what arrived during the loan, and only with control", async () => {
    const scopes = [...DEFAULT_AGENT_SCOPES, "browser:borrow"];
    const borrower = createAgent({ name: "borrower", scopes, maxBrowsers: 1 });
    downloaded("private.pdf", "before the loan", Date.now() - 3_600_000);
    assert.equal((await api(borrower.token, "GET", "")).status, 403);

    letIn(ctx.browsers, admin, row.id, borrower.agent.id, "read");
    const refused = await api(borrower.token, "GET", "");
    assert.equal(refused.status, 403);
    assert.match(refused.body.error!.message, /your grant on this browser is "read", which does not cover its files/);

    letIn(ctx.browsers, admin, row.id, borrower.agent.id, "control");
    downloaded("theirs.txt", "during the loan", Date.now() + 2000);
    assert.deepEqual((await list(borrower.token)).map((f) => f.name), ["theirs.txt"]);
    assert.equal((await api(borrower.token, "GET", "/private.pdf/content")).status, 404);
    assert.equal((await api(borrower.token, "POST", "/private.pdf/link")).status, 404);
    assert.deepEqual((await list(owner.token)).map((f) => f.name), ["theirs.txt", "private.pdf"]);

    // Deleting is for the owner, except for what the borrower put there.
    assert.match((await api(borrower.token, "DELETE", "/theirs.txt")).body.error!.message, /only files you sent are yours to delete/);
    await sleep(1100);
    await put((await open("sent.txt", undefined, borrower.token)).url, "x");
    assert.equal((await api(borrower.token, "DELETE", "/sent.txt")).status, 200);
    assert.equal((await api(owner.token, "DELETE", "/theirs.txt")).status, 200);
    assert.deepEqual(readdirSync(downloadDir(row.id)), ["private.pdf"]);
  });

  it("hands a file over as a download, whatever is in it", async () => {
    downloaded("<b>résumé.html", "<script>alert(1)</script>");
    const at = `${ctx.url}/api/v1/browsers/${row.id}/files/${encodeURIComponent("<b>résumé.html")}/content`;
    const res = await fetch(at, { headers: as("admin") });
    assert.equal(await res.text(), "<script>alert(1)</script>");
    assert.equal(res.headers.get("content-disposition"), `attachment; filename="<b>r_sum_.html"; filename*=UTF-8''%3Cb%3Er%C3%A9sum%C3%A9.html`);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("content-security-policy"), "sandbox; default-src 'none'");
    const some = await fetch(at, { headers: { ...as("admin"), Range: "bytes=1-6" } });
    assert.deepEqual([some.status, await some.text()], [206, "script"]);
  });

  it("makes one link per file, which shows a person a page and a program the file", async () => {
    downloaded("<i>plan & co.txt", "the plan");
    const first = await link("<i>plan & co.txt");
    assert.match(first.url, new RegExp(`^${ctx.url}/f/[\\w-]{22}/`));
    assert.ok(Math.abs(Date.parse(first.expiresAt) - Date.now() - 24 * 3_600_000) < 5_000, "a day by default");

    const page = await get(first.url, person);
    const html = await page.text();
    assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
    assert.match(page.headers.get("content-security-policy")!, /^default-src 'none'/);
    assert.ok(html.includes("<h1>&#60;i&#62;plan &#38; co.txt</h1>") && html.includes("8 bytes") && html.includes("another 24 hours"), html);
    assert.equal((await list())[0]!.link!.opened, 0, "looking is not downloading");

    for (const res of [await get(first.url), await get(`${first.url}?dl=1`, person)]) {
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-disposition")!, /^attachment/);
      assert.equal(await res.text(), "the plan");
    }
    assert.equal((await get(first.url, { Range: "bytes=4-" })).status, 206, "a download picked up again");
    assert.equal((await list())[0]!.link!.opened, 2);

    // Asking again gives the same address, for longer or, from the administrator, for less.
    const longer = await link("<i>plan & co.txt", 48, owner.token);
    assert.equal(longer.url, first.url);
    assert.equal((await link("<i>plan & co.txt", 1, owner.token)).expiresAt, longer.expiresAt, "an agent does not cut short a link somebody has sent out");
    assert.ok(Date.parse((await link("<i>plan & co.txt", 1)).expiresAt) < Date.now() + 3_700_000);
    for (const hours of [0, -1, 721, "day"]) assert.equal((await api("admin", "POST", `/${encodeURIComponent("<i>plan & co.txt")}/link`, { hours })).status, 400, String(hours));
  });

  it("ends a link when it is turned off, runs out, or the file is not that file any more", async () => {
    const ended = async (url: string) => {
      const [forPerson, forProgram] = [await get(url, person), await get(url)];
      assert.deepEqual([forPerson.status, forProgram.status], [404, 404]);
      assert.match(await forPerson.text(), /<h1>This link no longer works<\/h1>/);
      assert.match(await forProgram.text(), /^This link no longer works\./);
    };
    downloaded("a.txt", "one");
    const off = await link("a.txt");
    assert.equal((await api("admin", "DELETE", "/a.txt/link")).status, 200);
    await ended(off.url);
    assert.equal((await list())[0]!.link, null);

    const late = await link("a.txt");
    assert.notEqual(late.url, off.url);
    getDb().prepare(`UPDATE file_links SET expires_at = ?`).run(new Date(Date.now() - 1000).toISOString());
    await ended(late.url);
    await ctx.browsers.files.sweep(true);
    assert.equal((getDb().prepare(`SELECT COUNT(*) AS n FROM file_links`).get() as { n: number }).n, 0);

    const changed = await link("a.txt");
    downloaded("a.txt", "two", Date.now() + 5000);
    await ended(changed.url);
    const deleted = await link("a.txt");
    assert.equal((await api("admin", "DELETE", "/a.txt")).status, 200);
    await ended(deleted.url);
    await ended(`${ctx.url}/f/never-was-one`);
  });

  it("takes everything with a browser that is deleted", async () => {
    downloaded("a.txt", "one");
    const shared = await link("a.txt");
    const half = await open("half.txt", 10);
    await put(half.url, "01234", { "Content-Range": "bytes 0-4/10" });
    await ctx.browsers.destroy(row.id, admin);
    assert.equal((await get(shared.url)).status, 404);
    assert.equal((await json(half.url)).status, 404);
    assert.deepEqual(readdirSync(filesDir()), []);
    assert.equal(existsSync(downloadDir(row.id)), false);
  });

  it("gives agents names instead of paths", async () => {
    const call = async (name: string, args: Record<string, unknown>) => {
      const { content } = await callFileTool(ctx.browsers, owner.agent, name, args, row.id);
      const [first] = content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
      return first!.type === "text" && first!.text!.startsWith("{") ? JSON.parse(first!.text!) : first;
    };
    assert.deepEqual(await call("tallylamp_list_files", {}), { files: [] });
    const sent = await call("tallylamp_send_file", { file: "/home/me/notes.md", content: "# Hi" });
    assert.deepEqual([sent.sent, sent.size], ["notes.md", 4]);
    const [file] = (await call("tallylamp_list_files", {})).files;
    assert.deepEqual([file.name, file.size, file.from, "id" in file, "link" in file], ["notes.md", 4, { type: "agent", name: owner.agent.name }, false, false]);
    assert.deepEqual(await call("tallylamp_get_file", { file: "notes.md", as: "content" }), { type: "text", text: "# Hi" });

    const command = (await call("tallylamp_send_file", { file: "/tmp/it's here.bin" })).runThisOnYourMachine as string;
    assert.match(command, new RegExp(`^curl -fsS -T '/tmp/it'\\\\''s here\\.bin' '${ctx.url}/u/tl_up_`));
    const got = await call("tallylamp_get_file", { file: "notes.md", hours: 2 });
    assert.equal(got.toSaveItOnYourMachine, `curl -fL -o 'notes.md' '${got.link}'`);
    assert.equal(await (await get(got.link)).text(), "# Hi");

    downloaded("pixel.png", Buffer.from("89504e470d0a1a0a", "hex"));
    assert.deepEqual(await call("tallylamp_get_file", { file: "pixel.png", as: "content" }), { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" });
    downloaded("data.zip", Buffer.from([0x50, 0x4b, 0, 1]));
    await assert.rejects(call("tallylamp_get_file", { file: "data.zip", as: "content" }), /data\.zip is neither text nor an image; ask for a link/);
    downloaded("long.txt", "x".repeat(100_001));
    await assert.rejects(call("tallylamp_get_file", { file: "long.txt", as: "content" }), /at most 100000 fit in an answer; ask for a link/);
    await assert.rejects(call("tallylamp_send_file", { file: "x", content: "x".repeat(700_001) }), /leave it out and run the command/);
    await assert.rejects(call("tallylamp_get_file", {}), /file is required/);

    // In upload_file, a name becomes a copy under the temp directory, which is all the bridge takes.
    const { paths, said } = await uploadPaths(ctx.browsers, owner.agent, row, ["notes.md", "/home/me/other.md"]) as { paths: string[]; said: string[][] };
    assert.match(paths[0]!, /\/notes\.md$/);
    assert.equal(readFileSync(paths[0]!, "utf8"), "# Hi");
    assert.deepEqual([paths[1], said], ["/home/me/other.md", [[paths[0], "notes.md"]]]);
    await assert.rejects(uploadPaths(ctx.browsers, owner.agent, row, ["missing.md"]), /no file called missing\.md .*Send it with tallylamp_send_file first/);
    assert.match(pathHint(["/home/me/other.md"])!, /That is a path, and this browser cannot read your machine's disk\. .* such as "other\.md"\.$/);
    assert.equal(pathHint(["notes.md"]), null);
    await ctx.browsers.stop(row.id);
    assert.equal(existsSync(paths[0]!), false, "gone with the Chrome that could still read it");
  });

  it("says sizes the way a person would", async () => {
    const page = (await withXhr()).sizeText;
    for (const n of [0, 1, 999, 1000, 99_499, 999_499, 999_500, 1_240_000, 99_500_000, 5e9, 5e15]) assert.equal(page(n), sizeText(n));
    assert.deepEqual([0, 1, 999, 1000, 99_940, 999_600, 1_540_000, 250_000_000, 5_368_709_120].map(sizeText),
      ["0 bytes", "1 byte", "999 bytes", "1 KB", "100 KB", "1.0 MB", "1.5 MB", "250 MB", "5.4 GB"]);
  });
});

describe("files with storage connected", () => {
  let bucket: FakeBucket;
  const leave = () => ctx.browsers.files.leaveStorage();
  const mine = (b = bucket) => [...b.objects.keys()].filter((k) => !k.includes("connection-test"));

  before(async () => { ctx = await startTestServer(); });
  after(async () => ctx.close());
  beforeEach(async () => {
    resetRateLimits();
    bucket = await fakeBucket();
    await connectStorage(admin, { ...BUCKET_KEYS, endpoint: bucket.url }, leave);
    bucket.requests.length = 0;
    owner = createAgent({ name: `owner-${++made}`, maxBrowsers: 5 });
    row = await ctx.browsers.create({ principal: owner.agent, via: "mcp", name: `stored-${made}` });
  });
  afterEach(async () => {
    bucket.fail = null;
    await disconnectStorage(admin, leave);
    await bucket.close();
    await ctx.browsers.destroy(row.id, admin);
  });

  it("copies a shared file there once, and sends every download to the copy", async () => {
    downloaded("résumé (2).pdf", "all of it");
    const shared = await link("résumé (2).pdf");
    assert.deepEqual(mine(), [], "nothing is copied for a link nobody opens");

    const first = await Promise.all([get(shared.url), get(shared.url), get(`${shared.url}?dl=1`, person)]);
    assert.deepEqual(first.map((r) => r.status), [302, 302, 302]);
    assert.equal(bucket.requests.filter((r) => r.startsWith("PUT")).length, 1, "three at once, one copy");
    const there = await fetch(first[0]!.headers.get("location")!);
    assert.equal(await there.text(), "all of it");
    assert.match(there.headers.get("content-disposition")!, /^attachment; .*filename\*=UTF-8''r%C3%A9sum%C3%A9%20%282%29\.pdf$/);
    assert.equal(there.headers.get("content-type"), "application/pdf");
    assert.equal((await list())[0]!.link!.opened, 3);
    // The dashboard's own download costs nothing either, now that there is a copy.
    assert.equal((await get(`${ctx.url}/api/v1/browsers/${row.id}/files/${encodeURIComponent("résumé (2).pdf")}/content`, as("admin"))).status, 302);

    assert.equal((await api("admin", "DELETE", `/${encodeURIComponent("résumé (2).pdf")}/link`)).status, 200);
    await ctx.browsers.files.sweep(true);
    assert.deepEqual(mine(), [], "the copy goes with the link");
  });

  it("starts the copy when somebody opens the page, and says so if it takes a while", async () => {
    downloaded("film.mp4", "frames");
    const shared = await link("film.mp4");
    let release!: () => void;
    bucket.hold = new Promise((r) => { release = r; });
    assert.equal((await get(shared.url, person)).status, 200);
    const waiting = await get(`${shared.url}?dl=1`, person);
    assert.deepEqual([waiting.status, waiting.headers.get("refresh")], [200, "2"]);
    assert.match(await waiting.text(), /<h1>film\.mp4<\/h1>[\s\S]*starts by itself as soon as it is ready/);
    assert.equal((await list())[0]!.link!.opened, 0);
    release();
    await sleep(50);
    assert.equal((await get(`${shared.url}?dl=1`, person)).status, 302);
    assert.equal(bucket.requests.filter((r) => r.startsWith("PUT")).length, 1);
  });

  it("serves a file itself when its copy is not getting anywhere", async () => {
    downloaded("film.mp4", "frames");
    const shared = await link("film.mp4");
    let release!: () => void;
    bucket.hold = new Promise((r) => { release = r; });
    assert.equal((await get(`${shared.url}?dl=1`, person)).headers.get("refresh"), "2");
    const { copies } = ctx.browsers.files as unknown as { copies: Map<string, { began: number }> };
    for (const job of copies.values()) job.began -= 60_000;
    for (const headers of [person, {}]) {
      const res = await get(`${shared.url}?dl=1`, headers);
      assert.deepEqual([res.status, res.headers.get("refresh"), await res.text()], [200, null, "frames"]);
    }
    // It is still the one everybody is sent to, should it arrive after all.
    release();
    await sleep(50);
    assert.equal((await get(`${shared.url}?dl=1`)).status, 302);
    assert.equal(bucket.requests.filter((r) => r.startsWith("PUT")).length, 1);
  });

  it("makes another copy when the one it had was cleared away", async () => {
    downloaded("a.txt", "abc");
    const shared = await link("a.txt");
    await get(shared.url);
    bucket.objects.clear();
    const again = await get(shared.url);
    assert.equal(await (await fetch(again.headers.get("location")!)).text(), "abc");
  });

  it("serves a file itself when the copy fails, without trying and paying again for every download", async () => {
    downloaded("a.txt", "abc");
    const shared = await link("a.txt");
    bucket.fail = (method, key) => (method === "PUT" && key.endsWith("a.txt") ? { status: 507, code: "QuotaExceeded" } : undefined);
    for (let i = 0; i < 3; i++) assert.equal(await (await get(shared.url)).text(), "abc");
    assert.equal(bucket.requests.filter((r) => r.startsWith("PUT") && r.endsWith("a.txt")).length, 1);
  });

  it("serves a file itself while a bucket is down, and goes back to the copy after", async () => {
    downloaded("a.txt", "abc");
    const shared = await link("a.txt");
    assert.equal((await get(shared.url)).status, 302);
    bucket.fail = () => ({ status: 500 });
    assert.deepEqual([(await get(shared.url)).status, (await get(shared.url)).status], [200, 200]);
    await checkStorage();
    assert.equal(storage(), null);
    bucket.fail = null;
    await checkStorage();
    assert.equal((await get(shared.url)).status, 302);
    assert.equal(bucket.requests.filter((r) => r.startsWith("PUT") && r.endsWith("a.txt")).length, 1, "the copy was still good");
  });

  it("does not copy an empty file, which a transfer.sh server would refuse", async () => {
    downloaded("empty.txt", "");
    const res = await get((await link("empty.txt")).url);
    assert.deepEqual([res.status, await res.text(), mine()], [200, "", []]);
  });

  it("takes its copies away when it is disconnected, and the links go on working", async () => {
    downloaded("a.txt", "abc");
    const shared = await link("a.txt");
    await get(shared.url);
    assert.equal(mine().length, 1);
    assert.equal(await disconnectStorage(admin, leave), 0);
    assert.deepEqual(mine(), []);
    const res = await get(shared.url);
    assert.deepEqual([res.status, await res.text()], [200, "abc"]);
  });

  it("says how many copies it could not take away", async () => {
    downloaded("a.txt", "abc");
    await get((await link("a.txt")).url);
    bucket.fail = (method) => (method === "DELETE" ? { status: 403, code: "AccessDenied" } : undefined);
    assert.equal(await disconnectStorage(admin, leave), 1);
  });

  it("drops a copy that was still going up when its bucket was disconnected", async () => {
    downloaded("a.txt", "abc");
    const shared = await link("a.txt");
    let release!: () => void;
    bucket.hold = new Promise((r) => { release = r; });
    const waiting = get(shared.url);
    await sleep(50);
    await disconnectStorage(admin, leave);
    release();
    assert.equal(await (await waiting).text(), "abc");
    await sleep(50);
    assert.deepEqual(mine(), []);
  });

  it("does the same with a transfer.sh server", async () => {
    const server = await fakeTransfer();
    try {
      downloaded("my photos.zip", "zip zip");
      const shared = await link("my photos.zip");
      await get(shared.url);
      assert.equal(mine().length, 1);
      // Connecting another one leaves the first.
      assert.equal(await connectStorage(admin, { kind: "transfer.sh", url: server.url, user: "me", password: "pass" }, leave), 0);
      assert.deepEqual(mine(), []);

      const res = await get(shared.url);
      assert.equal(res.status, 302);
      assert.match(res.headers.get("location")!, new RegExp(`^${server.url}/get/[0-9a-f]+/my%20photos\\.zip$`), "its own address, not the one it thinks it has");
      assert.equal(await (await fetch(res.headers.get("location")!)).text(), "zip zip");
      assert.equal([...server.objects.values()][0]!.type, "31", "and it goes by itself, should nobody here be left to delete it");
      // The server clears its old files out on a schedule of its own.
      server.objects.clear();
      assert.equal(await (await fetch((await get(shared.url)).headers.get("location")!)).text(), "zip zip");
      await api("admin", "DELETE", `/${encodeURIComponent("my photos.zip")}/link`);
      await ctx.browsers.files.sweep(true);
      assert.equal(server.objects.size, 0);
    } finally {
      await server.close();
    }
  });
});
