import { randomBytes } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { sha256 } from "./auth.js";
import { config, trustedOrigins } from "./config.js";
import { getDb, nowIso } from "./db.js";
import { log } from "./log.js";
import { onUpgrade } from "./upgrades.js";
import { audit } from "./audit.js";
import {
  androidControlState,
  androidDeviceRow,
  androidViewerAction,
  getAndroidConnection,
  type ViewerFrame,
} from "./android.js";

const VIEWER_HIGH_WATER_BYTES = 1024 * 1024;

export function issueAndroidViewerTicket(
  deviceId: string,
  principalRef: string,
  mode: "watch" | "control",
): string {
  androidDeviceRow(deviceId);
  const token = randomBytes(24).toString("base64url");
  const id = randomBytes(8).toString("hex");
  const expires = new Date(Date.now() + config.viewerTicketTtlMs).toISOString();
  getDb()
    .prepare(
      `INSERT INTO android_viewer_tickets(id, device_id, session_id, token_hash, mode, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, deviceId, principalRef, sha256(token), mode, nowIso(), expires);
  return token;
}

function verifyAdminRef(ref: string): void {
  if (ref === "admin") return;
  if (ref.startsWith("session:")) {
    const row = getDb()
      .prepare(`SELECT principal_type, expires_at FROM sessions WHERE token_hash = ?`)
      .get(ref.slice("session:".length)) as { principal_type: string; expires_at: string } | undefined;
    if (!row || row.principal_type !== "admin" || Date.parse(row.expires_at) < Date.now()) {
      throw new Error("the session that requested this ticket has ended");
    }
    return;
  }
  throw new Error("invalid android viewer ticket");
}

export function consumeAndroidViewerTicket(
  token: string,
  deviceId: string,
): { mode: "watch" | "control" } {
  const row = getDb()
    .prepare(`SELECT id, device_id, session_id, mode, expires_at, used FROM android_viewer_tickets WHERE token_hash = ?`)
    .get(sha256(token)) as
    | { id: string; device_id: string; session_id: string; mode: "watch" | "control"; expires_at: string; used: number }
    | undefined;
  if (!row) throw new Error("invalid android viewer ticket");
  if (row.device_id !== deviceId) throw new Error("ticket is for a different android device");
  if (row.used) throw new Error("ticket already used");
  if (Date.parse(row.expires_at) < Date.now()) throw new Error("ticket expired");
  const took = getDb()
    .prepare(`UPDATE android_viewer_tickets SET used = 1 WHERE id = ? AND used = 0`)
    .run(row.id);
  if (Number(took.changes) !== 1) throw new Error("ticket already used");
  verifyAdminRef(row.session_id);
  return { mode: row.mode === "control" ? "control" : "watch" };
}

class UpgradeRefused extends Error {
  constructor(readonly status: 401 | 403, message: string) {
    super(message);
  }
}

export function attachAndroidViewerUpgrade(server: import("node:http").Server): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  onUpgrade(server, (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const m = url.pathname.match(/^\/api\/v1\/android-devices\/([^/]+)\/view$/);
    if (!m) return false;
    const netSocket = socket as import("node:net").Socket;
    netSocket.setTimeout(15_000, () => socket.destroy());
    const deviceId = m[1];
    const token = url.searchParams.get("ticket") ?? "";
    try {
      const origin = req.headers.origin;
      const originTrusted = typeof origin === "string" && trustedOrigins().includes(origin.replace(/\/$/, ""));
      if (origin !== undefined && !originTrusted) throw new UpgradeRefused(403, "foreign origin");
      const ticket = consumeAndroidViewerTicket(token, deviceId);
      wss.handleUpgrade(req, socket, head, (ws) => {
        netSocket.setTimeout(0);
        runAndroidViewer(ws, deviceId, ticket.mode);
      });
    } catch (e) {
      const status = e instanceof UpgradeRefused ? e.status : 401;
      const text = status === 403 ? "Forbidden" : "Unauthorized";
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      log.warn("android viewer upgrade rejected", { error: (e as Error).message });
    }
    return true;
  });
  return wss;
}

function runAndroidViewer(ws: WebSocket, deviceId: string, mode: "watch" | "control"): void {
  const send = (data: object) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
  };
  const conn = getAndroidConnection(deviceId);
  if (!conn) {
    send({ type: "error", message: "Android device is offline." });
    ws.close(1008, "device offline");
    return;
  }

  let device;
  try {
    device = androidDeviceRow(deviceId);
  } catch {
    send({ type: "error", message: "Android device not found." });
    ws.close(1008, "not found");
    return;
  }

  audit({
    actorType: "admin",
    actorId: "admin",
    action: "android.viewer.opened",
    targetType: "android_device",
    targetId: deviceId,
    detail: { mode },
  });

  send({
    type: "ready",
    deviceId,
    mode,
    width: device.width,
    height: device.height,
    model: device.model,
  });

  const onFrame = (frame: ViewerFrame) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > VIEWER_HIGH_WATER_BYTES) return;
    send({
      type: "frame",
      seq: frame.seq,
      mimeType: frame.mimeType,
      width: frame.width,
      height: frame.height,
      data: frame.data.toString("base64"),
    });
    conn.ackViewer(frame.seq);
  };

  conn.addViewer(onFrame, mode === "control" ? 250 : 400);

  ws.on("message", (raw) => {
    if (mode !== "control") return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(String(raw)) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.type !== "action") return;
    if (androidControlState(deviceId).controllerType !== "human") {
      send({ type: "error", message: "Human control lease has ended; take control again." });
      return;
    }
    void androidViewerAction(deviceId, msg).catch((err) => {
      send({ type: "error", message: (err as Error).message });
    });
  });

  const cleanup = () => {
    conn.removeViewer(onFrame);
  };
  ws.on("close", cleanup);
  ws.on("error", cleanup);
}
