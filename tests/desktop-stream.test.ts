import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { spawn } from "node:child_process";
import { createAgent } from "../src/auth.js";
import type { ChromeRuntime } from "../src/chrome.js";
import { desktopCaptureRunning, stopDesktopCapture } from "../src/desktop-capture.js";
import { chromeWindowArea, STREAM_BOUNDARY } from "../src/desktop-stream.js";
import { startTestServer, json, type TestCtx } from "./helpers.js";

type Part = { headers: Record<string, string>; body: Buffer };

/** Reads multipart parts off a streaming response, one at a time. */
function partReader(res: Response) {
  const reader = res.body!.getReader();
  let buf = Buffer.alloc(0);
  const fill = async () => {
    const { value, done } = await reader.read();
    if (done) return false;
    buf = Buffer.concat([buf, Buffer.from(value)]);
    return true;
  };
  return {
    async next(): Promise<Part | null> {
      for (;;) {
        const headEnd = buf.indexOf("\r\n\r\n");
        if (headEnd !== -1) {
          const lines = buf.subarray(0, headEnd).toString().split("\r\n");
          assert.equal(lines[0], `--${STREAM_BOUNDARY}`);
          const headers: Record<string, string> = {};
          for (const line of lines.slice(1)) {
            const i = line.indexOf(":");
            headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
          }
          const length = Number(headers["content-length"]);
          if (buf.length >= headEnd + 4 + length + 2) {
            const body = Buffer.from(buf.subarray(headEnd + 4, headEnd + 4 + length));
            buf = buf.subarray(headEnd + 4 + length + 2);
            return { headers, body };
          }
        }
        if (!(await fill())) return null;
      }
    },
    cancel: () => reader.cancel(),
  };
}

describe("agent desktop stream", () => {
  let ctx: TestCtx;
  let owner: ReturnType<typeof createAgent>;
  let other: ReturnType<typeof createAgent>;
  let id: string;
  let rt: ChromeRuntime;
  let saved: { display: string | null; desktopSpawn: ChromeRuntime["desktopSpawn"] };
  const env = { xvfb: process.env.TALLYLAMP_XVFB, fake: process.env.TALLYLAMP_FAKE_CHROME, defaultAccess: process.env.TALLYLAMP_AGENT_DESKTOP_DEFAULT };
  const calls: Array<{ bin: string; args: string[]; child: EventEmitter & { stdout: PassThrough; killed: boolean; kill: () => boolean } }> = [];
  const jpeg = (n: number) => Buffer.from([255, 216, n, 255, 217]);
  const url = (browserId: string, fps = 30) => `${ctx.url}/mcp/desktop-stream?browserId=${browserId}&fps=${fps}`;
  const open = (token: string, browserId = id) => fetch(url(browserId), { headers: { Authorization: `Bearer ${token}` } });

  before(async () => {
    process.env.TALLYLAMP_AGENT_DESKTOP_DEFAULT = "0";
    ctx = await startTestServer();
    owner = createAgent({ name: "Stream owner" });
    other = createAgent({ name: "Other agent" });
    id = (await ctx.browsers.create({ principal: owner.agent, via: "mcp", name: "Stream test" })).id;
    rt = await ctx.browsers.ensureRunning(id);
    saved = { display: rt.display, desktopSpawn: rt.desktopSpawn };
    rt.display = ":99";
    rt.xvfb = {} as ChromeRuntime["xvfb"];
    rt.desktopSpawn = ((bin: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), killed: false, kill() { this.killed = true; return true; } });
      calls.push({ bin, args, child });
      return child;
    }) as unknown as typeof spawn;
    process.env.TALLYLAMP_XVFB = "1";
    process.env.TALLYLAMP_FAKE_CHROME = "0";
  });
  after(async () => {
    stopDesktopCapture(id);
    rt.display = saved.display;
    rt.desktopSpawn = saved.desktopSpawn;
    rt.xvfb = undefined;
    await ctx.close();
    for (const [key, value] of [["TALLYLAMP_XVFB", env.xvfb], ["TALLYLAMP_FAKE_CHROME", env.fake], ["TALLYLAMP_AGENT_DESKTOP_DEFAULT", env.defaultAccess]]) {
      if (value === undefined) delete process.env[key!]; else process.env[key!] = value;
    }
  });

  it("needs the token and the same permission as desktop screenshots", async () => {
    assert.equal((await fetch(url(id))).status, 401);
    const denied = await open(owner.token);
    assert.equal(denied.status, 403);
    assert.match(await denied.text(), /Allow agent control/);
    const grant = await json(`${ctx.url}/api/v1/browsers/${id}/agent-desktop`, {
      method: "PUT", headers: { Cookie: ctx.cookie, "Content-Type": "application/json" }, body: JSON.stringify({ enabled: true }),
    });
    assert.equal(grant.status, 200);
    const foreign = await open(other.token);
    assert.equal(foreign.status, 403);
    await foreign.body?.cancel();
    assert.equal(calls.length, 0, "no capture for a refused stream");
  });

  it("sends changed frames only, from the shared capture, and stops it when the reader leaves", async () => {
    const res = await open(owner.token);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type")!, new RegExp(`multipart/x-mixed-replace; boundary=${STREAM_BOUNDARY}`));
    const parts = partReader(res);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].bin, "ffmpeg");
    const ffmpeg = calls[0].child;
    ffmpeg.stdout.emit("data", jpeg(1));
    let part = (await parts.next())!;
    assert.deepEqual(part.body, jpeg(1));
    assert.equal(part.headers["content-type"], "image/jpeg");
    assert.equal(part.headers["x-screen"], `${rt.screen.width}x${rt.screen.height}`);
    // Chrome's window area follows from CDP, and the same picture goes out again carrying it.
    if (!part.headers["x-window"]) part = (await parts.next())!;
    assert.deepEqual(part.body, jpeg(1));
    assert.match(part.headers["x-window"] ?? "", /^\d+,\d+,\d+,\d+$/);
    // The same picture again is not sent; the next different one is.
    ffmpeg.stdout.emit("data", jpeg(1));
    await new Promise((r) => setTimeout(r, 100)); // Past the frame interval: a repeat would go out now.
    ffmpeg.stdout.emit("data", jpeg(2));
    assert.deepEqual((await parts.next())!.body, jpeg(2));
    await parts.cancel();
    // Unsubscribed: the capture idles out on its own timer rather than at once.
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(desktopCaptureRunning(id), true);
    stopDesktopCapture(id);
    assert.equal(ffmpeg.killed, true);
  });

  it("a human taking over ends the stream and stops the capture", async () => {
    const before = calls.length;
    const res = await open(owner.token);
    const parts = partReader(res);
    const ffmpeg = calls[before].child;
    ffmpeg.stdout.emit("data", jpeg(7));
    assert.deepEqual((await parts.next())!.body, jpeg(7));
    ctx.browsers.acquireControl(id, "human", "admin", { force: true });
    assert.equal(await parts.next(), null, "the response ended");
    assert.equal(ffmpeg.killed, true);
    assert.equal(desktopCaptureRunning(id), false);
    ctx.browsers.releaseControl(id);
  });

  it("measures the union of Chrome's windows, once per window, without devtools or minimized ones", async () => {
    const windows: Record<string, { windowId: number; bounds: Record<string, unknown> }> = {
      a: { windowId: 1, bounds: { left: 100, top: 50, width: 1280, height: 800 } },
      b: { windowId: 1, bounds: { left: 100, top: 50, width: 1280, height: 800 } },
      popup: { windowId: 2, bounds: { left: 1300, top: 100, width: 500, height: 700 } },
      min: { windowId: 3, bounds: { left: 0, top: 0, width: 2560, height: 1600, windowState: "minimized" } },
      dev: { windowId: 4, bounds: { left: 0, top: 0, width: 2560, height: 1600 } },
    };
    const cdp = {
      send: async (method: string, params?: Record<string, unknown>) => {
        if (method === "Target.getTargets") {
          return { targetInfos: [
            { targetId: "a", type: "page", url: "https://a" },
            { targetId: "b", type: "page", url: "https://b" },
            { targetId: "popup", type: "page", url: "https://popup" },
            { targetId: "min", type: "page", url: "https://min" },
            { targetId: "dev", type: "page", url: "devtools://devtools" },
            { targetId: "sw", type: "service_worker", url: "https://a/sw.js" },
            { targetId: "gone", type: "page", url: "https://gone" },
          ] };
        }
        const w = windows[String(params?.targetId)];
        if (!w) throw new Error("No target with given id found");
        return w;
      },
    };
    assert.deepEqual(await chromeWindowArea(cdp), { x: 100, y: 50, width: 1700, height: 800 });
    assert.equal(await chromeWindowArea({ send: async () => ({ targetInfos: [] }) }), null);
  });
});
