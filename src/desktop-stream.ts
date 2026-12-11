import { spawn } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Principal } from "./auth.js";
import type { BrowserManager } from "./browsers.js";
import { CdpClient, browserWsUrl } from "./cdp.js";
import type { ChromeRuntime } from "./chrome.js";
import { audit } from "./audit.js";
import { authorizeAgentDesktop } from "./agent-desktop.js";
import { desktopSubscribe, stopDesktopCapture } from "./desktop-capture.js";
import { hub } from "./events.js";

/**
 * An agent's live view of its browser's display, as one long HTTP response (MJPEG:
 * multipart/x-mixed-replace). Polling tallylamp_desktop_screenshot costs an MCP call and a
 * round trip per frame and runs into the per-agent call limit at about four frames a second;
 * this costs one call for as long as the agent watches.
 *
 * Same permission as the screenshot tool, checked again on every browser event and every
 * 250 ms, so a human taking over or the permission going ends the stream at once. Frames come
 * from the capture the screenshot tool shares. Only changed frames are sent, at most `fps` a
 * second, and a slow reader gets the newest frame when it catches up, never a backlog.
 *
 * Each part carries X-Screen (the display size) and X-Window (the area Chrome's windows
 * cover, popups included, in display pixels), so the reader can crop to Chrome without its
 * own calls to measure the windows.
 */
export const STREAM_BOUNDARY = "tallylampframe";
const DEFAULT_FPS = 15;
const MAX_FPS = 30;
/** The response ends after this long; the reader reconnects. Bounds a forgotten stream. */
const MAX_STREAM_MS = 15 * 60_000;
/** An empty part this often when nothing changed, so proxies and readers see a live stream. */
const KEEPALIVE_MS = 5_000;
const WINDOW_POLL_MS = 500;
const CHECK_MS = 250;

export type Area = { x: number; y: number; width: number; height: number };

/** The union of every open Chrome window that shows a tab. Null when there are none. */
export async function chromeWindowArea(cdp: Pick<CdpClient, "send">): Promise<Area | null> {
  const { targetInfos } = (await cdp.send("Target.getTargets")) as {
    targetInfos: Array<{ targetId: string; type: string; subtype?: string; url?: string }>;
  };
  const seen = new Set<number>();
  const rects: Area[] = [];
  for (const t of targetInfos) {
    if (t.type !== "page" || t.subtype || String(t.url ?? "").startsWith("devtools://")) continue;
    let got: { windowId: number; bounds: { left?: number; top?: number; width?: number; height?: number; windowState?: string } };
    try {
      got = (await cdp.send("Browser.getWindowForTarget", { targetId: t.targetId })) as typeof got;
    } catch {
      continue; // Closed between the listing and the lookup.
    }
    if (seen.has(got.windowId)) continue;
    seen.add(got.windowId);
    const b = got.bounds;
    if (b.windowState === "minimized" || !(Number(b.width) > 0) || !(Number(b.height) > 0)) continue;
    rects.push({ x: Math.max(0, b.left ?? 0), y: Math.max(0, b.top ?? 0), width: b.width!, height: b.height! });
  }
  if (!rects.length) return null;
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  return {
    x,
    y,
    width: Math.max(...rects.map((r) => r.x + r.width)) - x,
    height: Math.max(...rects.map((r) => r.y + r.height)) - y,
  };
}

type Options = {
  fps?: number;
  spawnProcess?: typeof spawn;
  /** How the window area is read. Tests replace it; production asks Chrome over CDP. */
  windowArea?: (rt: ChromeRuntime) => { read: () => Promise<Area | null>; close: () => void };
};

function cdpWindowArea(rt: ChromeRuntime) {
  let cdp: CdpClient | null = null;
  let closed = false;
  return {
    async read() {
      if (closed) return null;
      try {
        if (!cdp) {
          const client = new CdpClient(await browserWsUrl(rt.cdpUrl, 3_000), 3_000);
          await client.connect();
          if (closed) { void client.close(); return null; }
          client.onClose = () => { if (cdp === client) cdp = null; };
          cdp = client;
        }
        return await chromeWindowArea(cdp);
      } catch (e) {
        void cdp?.close();
        cdp = null;
        throw e;
      }
    },
    close() {
      closed = true;
      void cdp?.close();
      cdp = null;
    },
  };
}

/**
 * Serve the stream. Authorization failures throw before anything is written, so the caller's
 * error handler answers them as usual; after that, problems end the response.
 */
export function streamAgentDesktop(browsers: BrowserManager, principal: Principal, id: string,
  req: IncomingMessage, res: ServerResponse, options: Options = {}): void {
  const rt = authorizeAgentDesktop(browsers, principal, id);
  const spawnProcess = rt.desktopSpawn ?? options.spawnProcess ?? spawn;
  const fps = Math.min(MAX_FPS, Math.max(1, Math.round(Number(options.fps) || DEFAULT_FPS)));
  const interval = 1000 / fps;
  const env = { PATH: process.env.PATH, DISPLAY: rt.display!, LANG: "C.UTF-8" };

  res.writeHead(200, {
    "Content-Type": `multipart/x-mixed-replace; boundary=${STREAM_BOUNDARY}`,
    "Cache-Control": "no-store",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  req.socket.setNoDelay(true);
  audit({ actorType: principal.type, actorId: principal.id, action: "agent.desktop.stream", targetType: "browser", targetId: id, detail: { fps } });
  browsers.touch(id);

  let ended = false;
  let latest: Buffer | null = null;
  let lastSent: Buffer | null = null;
  let lastSentAt = 0;
  let area: Area | null = null;
  let areaChanged = false;
  let waitingDrain = false;
  let timer: NodeJS.Timeout | null = null;
  let lastTouch = Date.now();

  const write = (headers: Record<string, string>, body: Buffer) => {
    const head = Object.entries({ ...headers, "Content-Length": String(body.length) }).map(([k, v]) => `${k}: ${v}\r\n`).join("");
    const ok = res.write(Buffer.concat([Buffer.from(`--${STREAM_BOUNDARY}\r\n${head}\r\n`), body, Buffer.from("\r\n")]));
    lastSentAt = Date.now();
    if (!ok) {
      waitingDrain = true;
      res.once("drain", () => { waitingDrain = false; schedule(); });
    }
  };

  const flush = () => {
    timer = null;
    if (ended || waitingDrain) return;
    const frame = latest ?? (areaChanged ? lastSent : null);
    latest = null;
    if (!frame || (!areaChanged && lastSent && frame.equals(lastSent))) return;
    areaChanged = false;
    const headers: Record<string, string> = { "Content-Type": "image/jpeg", "X-Screen": `${rt.screen.width}x${rt.screen.height}` };
    if (area) headers["X-Window"] = `${area.x},${area.y},${area.width},${area.height}`;
    write(headers, frame);
    lastSent = frame;
    if (Date.now() - lastTouch > 10_000) { lastTouch = Date.now(); browsers.touch(id); }
  };

  function schedule() {
    if (ended || waitingDrain || timer) return;
    timer = setTimeout(flush, Math.max(0, lastSentAt + interval - Date.now()));
  }

  const keepalive = setInterval(() => {
    if (!ended && !waitingDrain && Date.now() - lastSentAt >= KEEPALIVE_MS) write({ "Content-Type": "text/plain" }, Buffer.alloc(0));
  }, KEEPALIVE_MS);
  keepalive.unref();

  const windows = (options.windowArea ?? cdpWindowArea)(rt);
  let reading = false;
  const readArea = () => {
    if (reading || ended) return;
    reading = true;
    windows.read().then((next) => {
      if (ended || !next) return;
      if (!area || area.x !== next.x || area.y !== next.y || area.width !== next.width || area.height !== next.height) {
        area = next;
        areaChanged = true;
        schedule();
      }
    }, () => { /* Keep the last area; the next poll reconnects. */ }).finally(() => { reading = false; });
  };
  const poll = setInterval(readArea, WINDOW_POLL_MS);
  poll.unref();

  const end = () => {
    if (ended) return;
    ended = true;
    if (timer) clearTimeout(timer);
    clearInterval(keepalive);
    clearInterval(poll);
    clearInterval(guard);
    clearTimeout(lifetime);
    hub.off(`browser:${id}`, check);
    windows.close();
    unsubscribe();
    res.end();
  };

  function check() {
    if (ended) return;
    try {
      if (authorizeAgentDesktop(browsers, principal, id) !== rt) throw new Error("browser restarted");
    } catch {
      // Whoever may no longer look must not leave a capture of the screen running.
      stopDesktopCapture(id);
      end();
    }
  }

  const unsubscribe = desktopSubscribe(id, rt, env, {
    frame: (frame) => { latest = frame; schedule(); },
    end: () => end(),
  }, spawnProcess);
  hub.on(`browser:${id}`, check);
  const guard = setInterval(check, CHECK_MS);
  guard.unref();
  const lifetime = setTimeout(end, MAX_STREAM_MS);
  lifetime.unref();
  req.on("close", end);
  res.on("close", end);
  // The first area right away, not half a second in.
  readArea();
}
