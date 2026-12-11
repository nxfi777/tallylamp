import { spawn, type ChildProcess } from "node:child_process";
import type { ChromeRuntime } from "./chrome.js";
import { JpegFrames } from "./desktop-viewer.js";
import { Err } from "./errors.js";

/**
 * Agent screenshots from one running capture per browser, instead of one ffmpeg per call.
 *
 * Starting ffmpeg is nearly all of a one-shot screenshot: on a production worker
 * (2560x1600 display) the first byte took 122 ms at p50, and turning probing off saved
 * nothing. A capture that is already running hands out a frame every 33 ms at 30 fps,
 * for 47% of one core (24% at 15 fps), so it runs only while screenshots are being asked
 * for and stops once they have not been for IDLE_STOP_MS.
 *
 * A screenshot must show the screen as it is after the call began: an agent clicks, then
 * looks. The next frame out of a running capture may have been grabbed before the call
 * (it was still being scaled and encoded), so a call waits for the frame after that one.
 * A capture started by the call itself has nothing older to give.
 */
const CAPTURE_FPS = 30;
const IDLE_STOP_MS = 5_000;

type Env = NodeJS.ProcessEnv;
type Waiter = { minIndex: number; resolve: (frame: Buffer) => void; reject: (error: Error) => void };

class DesktopCapture {
  private readonly frames = new JpegFrames();
  private readonly waiters = new Set<Waiter>();
  private count = 0;
  private idle: NodeJS.Timeout | undefined;
  private stopped = false;
  readonly child: ChildProcess;

  constructor(readonly rt: ChromeRuntime, env: Env, spawnProcess: typeof spawn, private readonly onEnd: () => void) {
    this.child = spawnProcess("ffmpeg", ["-nostdin", "-loglevel", "error", "-threads", "1", "-filter_threads", "1",
      "-probesize", "32", "-f", "x11grab", "-draw_mouse", "0", "-framerate", String(CAPTURE_FPS),
      "-video_size", `${rt.screen.width}x${rt.screen.height}`, "-i", `${rt.display}.0`, "-vf", "scale=w='min(1600,iw)':h=-2",
      "-c:v", "mjpeg", "-threads", "1", "-q:v", "6", "-f", "image2pipe", "pipe:1"], { env, stdio: ["ignore", "pipe", "ignore"] });
    this.child.stdout!.on("data", (chunk: Buffer) => {
      let frames: Buffer[];
      try { frames = this.frames.push(chunk); } catch (e) { this.stop(e as Error); return; }
      for (const frame of frames) {
        this.count += 1;
        for (const w of [...this.waiters]) {
          if (this.count <= w.minIndex) continue;
          this.waiters.delete(w);
          w.resolve(Buffer.from(frame));
        }
      }
    });
    this.child.on("error", () => this.stop(Err.browserUnavailable("native operation could not start; check ffmpeg on the host")));
    this.child.on("close", () => this.stop(Err.browserUnavailable("native operation failed; inspect the browser before retrying")));
    this.keepAlive();
  }

  get alive(): boolean {
    return !this.stopped;
  }

  /** The first frame grabbed after now. `fresh` when this call started the capture. */
  next(fresh: boolean): { promise: Promise<Buffer>; cancel: () => void } {
    this.keepAlive();
    let waiter!: Waiter;
    const promise = new Promise<Buffer>((resolve, reject) => {
      waiter = { minIndex: fresh ? 0 : this.count + 1, resolve, reject };
    });
    this.waiters.add(waiter);
    return { promise, cancel: () => { this.waiters.delete(waiter); } };
  }

  stop(error: Error = Err.browserUnavailable("desktop capture stopped")): void {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.idle);
    this.child.kill("SIGKILL");
    for (const w of this.waiters) w.reject(error);
    this.waiters.clear();
    this.onEnd();
  }

  private keepAlive(): void {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), IDLE_STOP_MS);
    this.idle.unref();
  }
}

const captures = new Map<string, DesktopCapture>();

/** The next frame of this browser's display grabbed after the call, from its shared capture. */
export function desktopFrame(id: string, rt: ChromeRuntime, env: Env, spawnProcess: typeof spawn = spawn): { promise: Promise<Buffer>; cancel: () => void } {
  let capture = captures.get(id);
  // A restarted browser has a new runtime, and maybe a new display.
  if (capture && (!capture.alive || capture.rt !== rt)) { capture.stop(); capture = undefined; }
  const fresh = !capture;
  if (!capture) {
    const created: DesktopCapture = new DesktopCapture(rt, env, spawnProcess, () => { if (captures.get(id) === created) captures.delete(id); });
    capture = created;
    captures.set(id, capture);
  }
  return capture.next(fresh);
}

/** Stop a browser's capture now: a human took over, the permission went, the browser stopped. */
export function stopDesktopCapture(id: string): void {
  captures.get(id)?.stop();
}

/** For tests. */
export function desktopCaptureRunning(id: string): boolean {
  return captures.get(id)?.alive ?? false;
}
