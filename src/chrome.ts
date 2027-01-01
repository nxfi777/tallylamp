import { spawn, type ChildProcess, execFile } from "node:child_process";
import { createConnection } from "node:net";
import { mkdirSync, readFileSync, renameSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { mkdtemp, rmdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { config } from "./config.js";
import { mergeFolder } from "./folder.js";
import { allowedCpus } from "./host-limits.js";
import { log } from "./log.js";

export type SandboxStatus = "sandboxed" | "disabled" | "fell-back" | "unknown";
export type GpuStatus = "hardware" | "software" | "unknown";

export type ChromeRuntime = {
  display: string | null;
  cdpPort: number;
  cdpUrl: string;
  xvfb?: ChildProcess;
  chrome: ChildProcess;
  pgid?: number;
  sandboxStatus: SandboxStatus;
  gpuStatus: GpuStatus;
  profileDir: string;
  downloadDir: string;
  /** The X root window this Chrome draws on. The ceiling for any viewer-driven resize. */
  screen: { width: number; height: number };
  /**
   * Set when the display is on another host (a worker): runs ffmpeg and xdotool there
   * instead of here. `display` then names the worker's display, which only the worker uses.
   */
  desktopSpawn?: typeof spawn;
};

/** Parse a "W,H" config pair, falling back when either half is not a positive number. */
export function parseSize(pair: string, fallback: { width: number; height: number }): { width: number; height: number } {
  const [w, h] = pair.split(",").map((n) => Number(n.trim()));
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return fallback;
  return { width: Math.round(w), height: Math.round(h) };
}

const CHROME_ENV_ALLOW = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "FONTCONFIG_PATH",
  "SSL_CERT_FILE",
  "TMPDIR",
  "TMP",
  "TEMP",
]);

export function sanitizedChromeEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (CHROME_ENV_ALLOW.has(k) && v !== undefined) env[k] = v;
  }
  Object.assign(env, extra);
  return env;
}

export function usernsSupported(): boolean {
  try {
    const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
    const r = spawnSync("unshare", ["--user", "--map-root-user", "true"], { stdio: "ignore" });
    return r.status === 0;
  } catch {
    return false;
  }
}

export function decideSandbox(mode = config.sandbox): { args: string[]; status: SandboxStatus } {
  const supported = usernsSupported();
  if (mode === "off") return { args: ["--no-sandbox", "--disable-setuid-sandbox"], status: "disabled" };
  if (mode === "on") {
    if (!supported) throw new Error("TALLYLAMP_SANDBOX=on but unprivileged user namespaces are unavailable");
    return { args: [], status: "sandboxed" };
  }
  if (supported) return { args: [], status: "sandboxed" };
  log.warn("user namespaces unavailable; Chrome renderer sandbox disabled (--no-sandbox)");
  return { args: ["--no-sandbox", "--disable-setuid-sandbox"], status: "fell-back" };
}

/**
 * SwiftShader is gated behind --enable-unsafe-swiftshader in current Chrome, so without it
 * a GPU-less container has no WebGL at all: `canvas.getContext("webgl")` returns null and
 * any site with a 3D or shader-backed renderer hits its own error boundary.
 *
 * --disable-gpu-compositing keeps SwiftShader for WebGL only. Without it Chrome takes
 * SwiftShader for a real GPU and draws every page through it, and one frame of a page with
 * large gradients can take seconds: on Meta's Business login page, with Chrome on 4 CPUs, a
 * click took about 7 s to show and used 3 to 4 cores, against about 0.1 s and 1 core with
 * Chrome's own software drawing. The next page waits as well, because its first WebGL call
 * needs the same GPU process. WebGL's renderer string, limits and extensions are unchanged.
 */
const SWIFTSHADER = ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--disable-gpu-compositing"];

/** A Linux host with no DRI node has no GPU to hand Chrome — the normal container case. */
function hasGpuDevice(): boolean {
  if (process.platform !== "linux") return true;
  return existsSync("/dev/dri");
}

export function gpuArgs(mode = config.gpu): { args: string[]; status: GpuStatus } {
  if (mode === "software") return { args: SWIFTSHADER, status: "software" };
  if (mode === "hardware") return { args: [], status: "hardware" };
  // auto: fall back to software WebGL where there is demonstrably no GPU, rather than
  // leaving Chrome with no working WebGL backend at all.
  if (!hasGpuDevice()) return { args: SWIFTSHADER, status: "software" };
  return { args: [], status: "unknown" };
}

/**
 * Flags that cut Chrome's thread count on a host with a process ceiling, off unless set.
 *
 * --renderer-process-limit is a soft cap that site isolation exceeds, and measured worse for
 * memory here before (see the flag list in launchChrome). It has not been soak-tested.
 *
 * Two others are deliberately not offered. --in-process-gpu would save the GPU process, about
 * 30 threads with SwiftShader, but Chrome 154 dies at launch with it here. Turning site
 * isolation off would cut the most, one process per site, and it is the boundary between the
 * signed-in sessions these browsers hold.
 */
export function threadReductionArgs(): string[] {
  return config.rendererProcessLimit > 0 ? [`--renderer-process-limit=${config.rendererProcessLimit}`] : [];
}

let cpuRotation = 0;

/**
 * The CPUs the next Chrome is pinned to, as a taskset list, or null to leave it unpinned.
 *
 * Chrome sizes its thread pools from the CPU count it sees, and a Railway container sees 48
 * CPUs while its quota is 32. Pinning each Chrome to a few CPUs lowers that count, if Chrome
 * reads it from sched_getaffinity (check navigator.hardwareConcurrency under taskset; that is
 * the same number). Windows rotate across the allowed CPUs so two browsers do not share one.
 */
export function chromeCpuList(): string | null {
  const n = config.chromeCpus;
  if (n <= 0 || process.platform !== "linux") return null;
  const cpus = allowedCpus();
  if (!cpus || n >= cpus.length) return null;
  const start = (cpuRotation++ * n) % cpus.length;
  return Array.from({ length: n }, (_, i) => cpus[(start + i) % cpus.length]).join(",");
}

function waitPort(port: number, host = "127.0.0.1", timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const sock = createConnection({ host, port }, () => {
        sock.end();
        resolve();
      });
      sock.on("error", () => {
        sock.destroy();
        if (Date.now() - start > timeoutMs) reject(new Error(`CDP port ${port} did not open in ${timeoutMs}ms`));
        else setTimeout(tryOnce, 100);
      });
    };
    tryOnce();
  });
}

export async function allocatePort(): Promise<number> {
  const net = await import("node:net");
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      if (!addr || typeof addr === "string") {
        s.close();
        reject(new Error("port alloc failed"));
        return;
      }
      const port = addr.port;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

function nextDisplay(): string {
  const n = 100 + Math.floor(Math.random() * 4000);
  return `:${n}`;
}

export function clearSingletonLocks(profile: string): void {
  for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    const p = path.join(profile, name);
    try {
      rmSync(p, { force: true });
    } catch {
      /* ignore */
    }
  }
}

/**
 * Make a browser save its pages' downloads in the folder that is its files (folder.ts), and open
 * its own file windows there. Chrome takes this from the profile and from nowhere else: there is
 * no flag for it. Up to 0.14.1 one was passed all the same, which did nothing, and downloads
 * went to $HOME/Downloads. That is inside the profile here, so what is there is brought over.
 */
export async function keepDownloadsIn(downloadDir: string, profileDir: string): Promise<void> {
  try {
    const before = path.join(profileDir, "Downloads");
    if (existsSync(before)) {
      await mergeFolder(before, downloadDir);
      // Stays while there is an unfinished download in it, which Chrome may yet go on with.
      await rmdir(before).catch(() => undefined);
    }
    const file = path.join(profileDir, "Default", "Preferences");
    const text = existsSync(file) ? readFileSync(file, "utf8") : "{}";
    // Numbers go back as they were written. Chrome drops a preference whose 1.0 has become a 1.
    const keep = (_key: string, value: unknown, at: { source: string }) =>
      (typeof value === "number" ? (JSON as unknown as { rawJSON: (s: string) => unknown }).rawJSON(at.source) : value);
    const prefs = JSON.parse(text, keep as (key: string, value: unknown) => unknown) as Record<string, Record<string, unknown> | undefined>;
    const wanted = [["download", "default_directory"], ["savefile", "default_directory"], ["selectfile", "last_directory"]] as const;
    if (wanted.every(([group, key]) => prefs[group]?.[key] === downloadDir)) return;
    for (const [group, key] of wanted) prefs[group] = { ...prefs[group], [key]: downloadDir };
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(`${file}.new`, JSON.stringify(prefs), { mode: 0o600 });
    renameSync(`${file}.new`, file);
  } catch (e) {
    // The browser still works. Its downloads only go where Files does not look.
    log.warn("could not set where this browser saves its downloads", { error: (e as Error).message });
  }
}

export async function launchChrome(opts: {
  extensionsEnabled?: boolean;
  profileDir: string;
  downloadDir: string;
  proxyPort?: number;
  upstreamProxy?: boolean;
  windowSize?: string;
}): Promise<ChromeRuntime> {
  mkdirSync(opts.profileDir, { recursive: true });
  mkdirSync(opts.downloadDir, { recursive: true });
  clearSingletonLocks(opts.profileDir);
  const isNew = !existsSync(path.join(opts.profileDir, "Default", "Preferences"));
  await keepDownloadsIn(path.resolve(opts.downloadDir), opts.profileDir);

  const cdpPort = await allocatePort();
  const sandbox = decideSandbox();
  const gpu = gpuArgs();
  const size = opts.windowSize ?? config.windowSize;
  const windowDims = parseSize(size, { width: 1280, height: 800 });
  // The screen must be at least the window, or Chrome opens larger than the display it is on.
  const screenDims = config.xvfb
    ? (() => {
        const s = parseSize(config.xvfbScreen, windowDims);
        return { width: Math.max(s.width, windowDims.width), height: Math.max(s.height, windowDims.height) };
      })()
    : windowDims;
  let display: string | null = process.env.DISPLAY ?? null;
  let xvfb: ChildProcess | undefined;

  if (config.xvfb) {
    display = nextDisplay();
    const xvfbSize = `${screenDims.width}x${screenDims.height}x24`;
    // On SwiftShader, Chrome renders in its own GPU process and only hands the display finished
    // pixels, so nothing uses the X server's GLX. Xvfb loads Mesa for it anyway, and with Mesa
    // its 117 MB LLVM: about 85 MB resident per browser, and the same again in page cache.
    const glx = gpu.status === "software" ? ["-extension", "GLX"] : [];
    xvfb = spawn("Xvfb", [display, "-screen", "0", xvfbSize, "-nolisten", "tcp", "-ac", ...glx], {
      env: sanitizedChromeEnv(),
      stdio: "ignore",
      detached: true,
    });
    xvfb.unref();
    const sock = `/tmp/.X11-unix/X${display.slice(1)}`;
    const start = Date.now();
    while (!existsSync(sock)) {
      if (Date.now() - start > 5000) throw new Error("Xvfb failed to start");
      await sleep(50);
    }
  }

  const args = [
    `--remote-debugging-port=${cdpPort}`,
    "--remote-debugging-address=127.0.0.1",
    "--remote-allow-origins=*",
    `--user-data-dir=${opts.profileDir}`,
    `--disk-cache-dir=${path.join(opts.profileDir, "Cache")}`,
    "--no-first-run",
    "--no-default-browser-check",
    // Reopen saved tabs and session cookies rather than making a kept profile
    // look like a fresh browser after every stop/start.
    "--restore-last-session",
    // Chrome ships component extensions with background pages and spawns a renderer for
    // each. Measured: 7 renderers and ~1215 MB per browser without these, 5 and ~934 MB
    // with them. Deliberately NOT --renderer-process-limit (measured worse, and it
    // collapses site isolation) and NOT --memory-pressure-off (increases memory).
    ...(opts.extensionsEnabled ? [] : ["--disable-extensions"]),
    "--disable-component-extensions-with-background-pages",
    "--disable-background-networking",
    "--disable-component-update",
    "--no-pings",
    "--mute-audio",
    "--disable-sync",
    "--disable-dev-shm-usage",
    `--window-size=${size}`,
    "--disable-session-crashed-bubble",
    "--hide-crash-restore-bubble",
    ...sandbox.args,
    ...gpu.args,
    ...threadReductionArgs(),
  ];
  if (opts.proxyPort) {
    args.push(`--proxy-server=http://127.0.0.1:${opts.proxyPort}`);
    // <-loopback> removes the implicit localhost bypass so pages cannot reach
    // sibling CDP/viewer ports. Our process still talks to CDP directly.
    args.push("--proxy-bypass-list=<-loopback>");
  }
  if (opts.upstreamProxy) {
    // HTTP proxies do not carry UDP. Do not let QUIC/WebRTC silently use a direct route.
    args.push("--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
  }
  if (isNew) args.push("about:blank");

  const env = sanitizedChromeEnv({
    HOME: opts.profileDir,
    ...(display ? { DISPLAY: display } : {}),
  });

  // taskset sets the affinity and then execs Chrome in place, so the pid, and the process group
  // that stopRuntime kills, are still Chrome's own.
  const cpus = chromeCpuList();
  const chrome = spawn(cpus ? "taskset" : config.chromeBin, cpus ? ["-c", cpus, config.chromeBin, ...args] : args, {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  chrome.stderr?.on("data", (d) => log.debug("chrome stderr", String(d).slice(0, 300)));
  chrome.on("exit", (code, signal) => {
    log.info("chrome exited", { code, signal, pid: chrome.pid });
  });

  try {
    await waitPort(cdpPort, "127.0.0.1", config.startupTimeoutMs);
  } catch (e) {
    killProcessTree(chrome.pid);
    xvfb?.kill("SIGTERM");
    throw e;
  }

  return {
    display,
    cdpPort,
    cdpUrl: `http://127.0.0.1:${cdpPort}`,
    xvfb,
    chrome,
    pgid: chrome.pid,
    sandboxStatus: sandbox.status,
    gpuStatus: gpu.status,
    screen: screenDims,
    profileDir: opts.profileDir,
    downloadDir: opts.downloadDir,
  };
}

export function killProcessTree(pid?: number): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* ignore */
    }
  }
}

/**
 * True once a process has ended, by exit code or by signal. A Chrome killed by a signal has a
 * null `exitCode` and is still gone. Stand-ins for worker and linked browsers leave `signalCode`
 * undefined, so both fields are compared loosely.
 */
export function exited(child: Pick<ChildProcess, "exitCode" | "signalCode">): boolean {
  return child.exitCode != null || child.signalCode != null;
}

/**
 * Release what a Chrome that ended by itself leaves behind. Its renderers and GPU process can
 * outlive it in its process group, and its Xvfb, spawned separately, always does: about 85 MB
 * at the default screen size, kept for the life of the process.
 */
export function releaseEnded(rt: ChromeRuntime): void {
  if (rt.pgid && rt.pgid !== process.pid) {
    try { process.kill(-rt.pgid, "SIGKILL"); } catch { /* the group has already gone */ }
  }
  if (rt.xvfb?.pid) {
    try { process.kill(rt.xvfb.pid, "SIGKILL"); } catch { /* ignore */ }
  }
}

async function closeChrome(rt: ChromeRuntime, timeoutMs: number): Promise<void> {
  const response = await fetch(`${rt.cdpUrl}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
  const { webSocketDebuggerUrl } = await response.json() as { webSocketDebuggerUrl: string };
  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(webSocketDebuggerUrl, { handshakeTimeout: timeoutMs });
    const timer = setTimeout(() => { ws.terminate(); reject(new Error("Chrome close timed out")); }, timeoutMs);
    ws.once("open", () => ws.send(JSON.stringify({ id: 1, method: "Browser.close" })));
    ws.once("message", () => { clearTimeout(timer); ws.terminate(); resolve(); });
    ws.once("close", () => { clearTimeout(timer); resolve(); });
    ws.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
}

export async function stopRuntime(rt: ChromeRuntime, timeoutMs = config.shutdownTimeoutMs): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  // Closing Chrome through CDP flushes cookies and profile storage. Killing its
  // process group or display first can lose writes made just before a stop.
  if (!exited(rt.chrome) && timeoutMs > 0) {
    try {
      await closeChrome(rt, Math.max(1, Math.min(1_000, Math.floor(timeoutMs / 3))));
    } catch {
      killProcessTree(rt.chrome.pid);
    }
  }
  while (!exited(rt.chrome) && Date.now() < deadline) {
    await sleep(50);
  }
  if (!exited(rt.chrome) && rt.chrome.pid) {
    try {
      process.kill(-rt.chrome.pid, "SIGKILL");
    } catch {
      try {
        process.kill(rt.chrome.pid, "SIGKILL");
      } catch {
        /* ignore */
      }
    }
    const killedDeadline = Date.now() + 1_000;
    while (!exited(rt.chrome) && Date.now() < killedDeadline) await sleep(25);
  }
  if (rt.xvfb?.pid) {
    try {
      process.kill(rt.xvfb.pid, "SIGKILL");
    } catch {
      /* ignore */
    }
  }
  if (!exited(rt.chrome)) throw new Error("Chrome did not exit; its profile remains locked");
  clearSingletonLocks(rt.profileDir);
}

export async function chromeVersion(bin = config.chromeBin): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, ["--version"], { timeout: 5000 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout).trim());
    });
  });
}

export async function withTempProfile<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tallylamp-ref-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function writeFirstRunAck(profileDir: string): void {
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(path.join(profileDir, "First Run"), "");
}
