import { spawn, type ChildProcess } from "node:child_process";
import type { Principal } from "./auth.js";
import { getAgent, requireScope } from "./auth.js";
import type { BrowserManager } from "./browsers.js";
import { exited } from "./chrome.js";
import { config } from "./config.js";
import { Err } from "./errors.js";
import { hub } from "./events.js";
import { audit } from "./audit.js";
import { desktopFrame, stopDesktopCapture } from "./desktop-capture.js";
import { desktopInput, desktopKey } from "./desktop-viewer.js";

type Action = { action?: unknown; [key: string]: unknown };
type Command = { args: string[]; release: string[] };
/** Browsers with a native input operation running. Screenshots only read, so they never take it. */
const busy = new Set<string>();

const DRAG_POINTS = 64;
/** Under the 3 s limit on one native operation, with room for xdotool to start. */
const DRAG_MAX_MS = 2000;
/** Pages tell a drag from a click by what happens between the press and the first move. */
const DRAG_HOLD_S = "0.040";

/** Atomic actions only: agents cannot leave keys/buttons pressed across tool calls. */
export function agentDesktopCommand(input: Action, size: { width: number; height: number }): Command {
  const move = () => {
    const args = desktopInput({ type: "mouse", event: "mouseMoved", x: input.x, y: input.y }, size);
    if (!args) throw Err.invalid("x and y must be within the screenshot's screenWidth and screenHeight");
    return args;
  };
  if (input.action === "move") return { args: move(), release: [] };
  if (input.action === "click") {
    const button = input.button ?? "left";
    if (button !== "left" && button !== "middle" && button !== "right") throw Err.invalid("invalid mouse button");
    const b = { left: "1", middle: "2", right: "3" }[button];
    // xdotool waits --delay after every click, the last one included, so only a double click has one.
    const double = input.doubleClick === true;
    return { args: [...move(), "click", "--repeat", double ? "2" : "1", "--delay", double ? "80" : "0", b], release: ["mouseup", b] };
  }
  if (input.action === "drag") {
    // Press, follow the path, release: one command, so the button never outlives the call.
    const button = input.button ?? "left";
    if (button !== "left" && button !== "middle" && button !== "right") throw Err.invalid("invalid mouse button");
    const b = { left: "1", middle: "2", right: "3" }[button];
    if (!Array.isArray(input.path) || input.path.length < 2 || input.path.length > DRAG_POINTS) throw Err.invalid(`path must be 2 to ${DRAG_POINTS} points, for example [{"x":10,"y":10},{"x":200,"y":10}]`);
    const durationMs = input.durationMs ?? 300;
    if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0 || durationMs > DRAG_MAX_MS) throw Err.invalid(`durationMs must be 0 to ${DRAG_MAX_MS}`);
    const [from, ...rest] = input.path.map((point: { x?: unknown; y?: unknown } | null) => {
      const args = desktopInput({ type: "mouse", event: "mouseMoved", x: point?.x, y: point?.y }, size);
      if (!args) throw Err.invalid("every point in path must be within the screenshot's screenWidth and screenHeight");
      return args;
    });
    const pause = ["sleep", (durationMs / rest.length / 1000).toFixed(3)];
    return {
      args: [...from!, "mousedown", b, "sleep", DRAG_HOLD_S, ...rest.flatMap((to) => [...pause, ...to]), "sleep", DRAG_HOLD_S, "mouseup", b],
      release: ["mouseup", b],
    };
  }
  if (input.action === "scroll") {
    move();
    const args = desktopInput({ type: "scroll", x: input.x, y: input.y, deltaX: input.deltaX, deltaY: input.deltaY }, size);
    if (!args) throw Err.invalid("supply a finite, nonzero scroll delta");
    return { args, release: [] };
  }
  if (input.action === "type") {
    const args = desktopInput({ type: "paste", text: input.text }, size);
    if (!args) throw Err.invalid("text must contain 1 to 2048 characters");
    const typedKeys = [...new Set([...String(input.text)].map(desktopKey).filter((key): key is string => key !== null))];
    return { args, release: ["keyup", ...typedKeys, "Return", "Tab", "Shift_L", "Shift_R", "Control_L", "Control_R", "Alt_L", "Alt_R", "Super_L", "Super_R"] };
  }
  if (input.action === "key") {
    if (!Array.isArray(input.keys) || input.keys.length < 1 || input.keys.length > 4) throw Err.invalid("keys must be an array of 1 to 4 keys, for example ['Control', 'l']");
    const keys = input.keys.map(desktopKey);
    if (keys.some(k => !k)) throw Err.invalid("unsupported key; use named keys or single characters, not command strings");
    return { args: ["key", "--clearmodifiers", keys.join("+")], release: ["keyup", ...keys as string[]] };
  }
  if (input.action === "openExtensions") {
    // xdotool type consumes the rest of argv. Use a trailing newline for Enter, not a
    // second command that would be typed literally into Chrome's address bar.
    return { args: ["key", "--clearmodifiers", "ctrl+l", "type", "--clearmodifiers", "--delay", "0", "--", "chrome://extensions/\n"], release: ["keyup", "Control_L", "l", "Return"] };
  }
  throw Err.invalid("unknown desktop action");
}

export function authorizeAgentDesktop(browsers: BrowserManager, p: Principal, id: string) {
  const row = browsers.row(id);
  browsers.assertAccess(p, row, "control");
  // Lending never includes this higher privilege, even if the borrower has ordinary control.
  if (p.type !== "admin" && (row.owner_type !== "agent" || row.owner_id !== p.id)) throw Err.unauthorized("native browser access is owner-only; borrowing is not permission");
  if (p.type !== "admin") requireScope(p, "browser:read:own");
  if (p.type === "agent") {
    const live = getAgent(p.id);
    if (!live || live.type !== "agent" || !live.enabled) throw Err.credentialRevoked("agent disabled");
    requireScope(live, "browser:read:own");
    requireScope(live, "browser:control:own");
  }
  if (!row.agent_desktop_enabled) throw Err.unauthorized("User permission required. Ask the user or administrator to open this browser in the dashboard, go to Settings > Extensions, and turn on Allow agent control. Explain that this grants full Chrome UI access, including settings and host-file dialogs. Wait for approval; do not retry or try to enable it yourself.");
  if (browsers.isHumanControlled(id)) throw Err.humanControlling();
  const rt = browsers.runtime(id);
  if (!rt?.display || !(rt.desktopSpawn || (config.fullBrowser && rt.xvfb)) || exited(rt.chrome)) {
    throw Err.browserUnavailable("native browser tools need a running browser with a dedicated Xvfb display");
  }
  if (rt.screen.width * rt.screen.height > 16_000_000) throw Err.invalid("desktop exceeds the capture size limit");
  return rt;
}

/**
 * Input runs as a short-lived xdotool; screenshots come from a capture shared while they are
 * being asked for (desktop-capture.ts). Never a desktop WebSocket or a human viewer ticket.
 */
export async function agentDesktop(browsers: BrowserManager, principal: Principal, id: string, input: Action,
  screenshot: boolean, spawnProcess: typeof spawn = spawn): Promise<{ image?: Buffer; screenWidth: number; screenHeight: number; imageWidth?: number; imageHeight?: number }> {
  const rt = authorizeAgentDesktop(browsers, principal, id);
  // On a worker the display is there, and so are ffmpeg and xdotool (x11-remote.ts).
  if (rt.desktopSpawn) spawnProcess = rt.desktopSpawn;
  const command = screenshot ? null : agentDesktopCommand(input, rt.screen);
  if (!screenshot && busy.has(id)) throw Err.browserUnavailable("another native browser operation is in progress; retry after it finishes");
  if (!screenshot) busy.add(id);
  const env = { PATH: process.env.PATH, DISPLAY: rt.display!, LANG: "C.UTF-8" };
  let child: ChildProcess | undefined;
  let abort: ((reason: Error) => void) | undefined;
  const check = () => {
    // A person taking over is refused in there. Another agent joining this browser is not a reason to stop.
    if (authorizeAgentDesktop(browsers, principal, id) !== rt) throw Err.browserUnavailable("the browser restarted during the native operation");
  };
  const onEvent = () => {
    try { check(); } catch (e) {
      // Whoever may no longer look must not leave a capture of the screen running.
      if (screenshot) stopDesktopCapture(id);
      abort?.(e as Error);
    }
  };
  hub.on(`browser:${id}`, onEvent);
  const guard = setInterval(onEvent, 50);
  guard.unref();
  browsers.touch(id);
  audit({ actorType: principal.type, actorId: principal.id, action: screenshot ? "agent.desktop.screenshot" : "agent.desktop.action", targetType: "browser", targetId: id,
    detail: screenshot ? {} : { action: String(input.action) } }); // Never log typed text or image data.
  try {
    check();
    const image = await new Promise<Buffer | undefined>((resolve, reject) => {
      let settled = false;
      let cancelFrame: (() => void) | undefined;
      const finish = (error?: Error, frame?: Buffer) => {
        if (settled) return;
        settled = true; clearTimeout(timeout);
        cancelFrame?.();
        child?.kill("SIGKILL");
        if (error) reject(error); else resolve(frame);
      };
      const timeout = setTimeout(() => finish(Err.browserUnavailable("native operation timed out; inspect the browser before retrying")), screenshot ? 10_000 : 3000);
      timeout.unref();
      abort = (error) => finish(error);
      if (screenshot) {
        let request: ReturnType<typeof desktopFrame>;
        try { request = desktopFrame(id, rt, env, spawnProcess); }
        catch { finish(Err.browserUnavailable("native operation could not start")); return; }
        cancelFrame = request.cancel;
        request.promise.then(
          (frame) => { try { check(); finish(undefined, frame); } catch (e) { finish(e as Error); } },
          (e) => finish(e as Error),
        );
        return;
      }
      try { child = spawnProcess("xdotool", command!.args, { env, stdio: ["ignore", "ignore", "ignore"] }); }
      catch { finish(Err.browserUnavailable("native operation could not start")); return; }
      child.on("error", () => finish(Err.browserUnavailable("native operation could not start; check xdotool on the host")));
      child.on("close", (code) => {
        if (settled) return;
        try { check(); if (code !== 0) throw Err.browserUnavailable("native operation failed; inspect the browser before retrying"); finish(); }
        catch (e) { finish(e as Error); }
      });
    });
    check();
    const imageWidth = Math.min(1600, rt.screen.width);
    const imageHeight = Math.round(rt.screen.height * imageWidth / rt.screen.width / 2) * 2;
    return { ...(image ? { image, imageWidth, imageHeight } : {}), screenWidth: rt.screen.width, screenHeight: rt.screen.height };
  } finally {
    abort = undefined; clearInterval(guard); hub.off(`browser:${id}`, onEvent); child?.kill("SIGKILL");
    // Release keys even on cancellation. Keep the operation lock until cleanup completes so
    // another agent call cannot start typing while these keyups are still in flight.
    try {
      if (command?.release.length) await new Promise<void>(resolve => {
        const release = spawnProcess("xdotool", command.release, { env, stdio: "ignore" });
        const timeout = setTimeout(() => { release.kill("SIGKILL"); resolve(); }, 1000);
        timeout.unref();
        const done = () => { clearTimeout(timeout); resolve(); };
        release.on("error", done); release.on("close", done);
      });
    } finally { if (!screenshot) busy.delete(id); }
  }
}
