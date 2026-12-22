import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { getAgent, newToken, sha256, type Principal } from "./auth.js";
import { config } from "./config.js";
import { getDb, nowIso } from "./db.js";
import { Err } from "./errors.js";
import { log } from "./log.js";
import { hub } from "./events.js";
import { audit } from "./audit.js";
import { rateLimit } from "./rate-limit.js";
import { onUpgrade } from "./upgrades.js";
import { sanitizeMetadata } from "./metadata.js";

/**
 * First-class Android devices (Redroid containers, AVDs, or USB phones) connected via
 * `node tallylamp.mjs android` over an outbound WebSocket.
 *
 * - Admin-owned, mirroring linked browsers: agents only see and drive devices explicitly granted
 *   to them in `android_device_access`, at either 'read' or 'control' level.
 * - No inbound ports on the device host: the CLI dials out with subprotocol `tallylamp-android.v1`
 *   and `tallylamp.token.<tl_ad_...>`, mirroring gateways.
 * - Strict action allowlist on both server and bridge: raw `adb shell` strings are never exposed.
 * - Human takeover uses `android_control_leases`: while active, mutating agent actions fail with
 *   retryable `human_controlling_device`, while screenshots and UI-tree reads keep working.
 */

export const ANDROID_PROTOCOL = "tallylamp-android.v1";
export const ANDROID_TOKEN_PREFIX = "tallylamp.token.";
export const ANDROID_FRAME_RPC = 0x01;
export const ANDROID_FRAME_VIEWER = 0x02;

/** Close codes the CLI treats as final: reconnecting with the same token cannot help. */
export const ANDROID_CLOSE_REJECTED = 4401;
export const ANDROID_CLOSE_REMOVED = 4403;
export const ANDROID_CLOSE_REPLACED = 4409;
const CLOSE_RESTART = 1012;

const HEARTBEAT_MS = 20_000;
const RPC_TIMEOUT_MS = 30_000;
const NAME_MAX = 60;
const MAX_COORD = 16_384;
const MAX_UI_NODES = 10_000;
const PACKAGE_RE = /^[a-zA-Z0-9._]{1,128}$/;

export const ANDROID_KEYEVENTS = [
  "BACK",
  "HOME",
  "ENTER",
  "DEL",
  "TAB",
  "ESCAPE",
  "APP_SWITCH",
  "DPAD_UP",
  "DPAD_DOWN",
  "DPAD_LEFT",
  "DPAD_RIGHT",
  "WAKEUP",
  "SLEEP",
  "VOLUME_UP",
  "VOLUME_DOWN",
] as const;

export type AndroidKeyevent = (typeof ANDROID_KEYEVENTS)[number];
const KEYEVENT_SET: ReadonlySet<string> = new Set(ANDROID_KEYEVENTS);

/** Fixed share targets. The bridge holds the package, component and permissions; callers only pick a name. */
export const ANDROID_SHARE_TARGETS = ["instagram_story", "tiktok_share"] as const;
export type AndroidShareTarget = (typeof ANDROID_SHARE_TARGETS)[number];
const SHARE_TARGET_SET: ReadonlySet<string> = new Set(ANDROID_SHARE_TARGETS);
// 700 KB: the base64 of the largest picture, inside its MCP request, must stay under the server's 1 MB JSON body
// limit (express.json in server.ts), which parses /mcp before the bearer check. A 1080x1920 JPEG at quality 90 is ~250 KB.
export const SHARE_MEDIA_MAX_BYTES = 700 * 1024;
const SHARE_MEDIA_RPC_TIMEOUT_MS = 90_000;
const MEDIA_ID_RE = /^[0-9]{1,20}$/;

export type AndroidAccess = "read" | "control";

export type AndroidDeviceRow = {
  id: string;
  name: string;
  token_hash: string;
  created_by_type: string;
  created_by_id: string;
  created_at: string;
  connected_at: string | null;
  last_seen_at: string | null;
  remote_address: string | null;
  serial: string | null;
  model: string | null;
  android_version: string | null;
  abi: string | null;
  width: number | null;
  height: number | null;
  density: number | null;
  metadata_json: string;
};

export type AndroidControlState = {
  controllerType: "human" | "agent" | "none";
  controllerId: string | null;
  expiresAt: string | null;
  leaseToken: string | null;
};

export type AndroidUiBounds = {
  left: number;
  top: number;
  right: number;
  bottom: number;
  cx: number;
  cy: number;
};

export type AndroidUiNode = {
  index: number;
  depth: number;
  className: string;
  packageName: string;
  text: string;
  contentDesc: string;
  resourceId: string;
  clickable: boolean;
  scrollable: boolean;
  enabled: boolean;
  selected: boolean;
  bounds: AndroidUiBounds | null;
};

export type ValidatedAndroidAction =
  | { action: "tap"; x: number; y: number; thenKeyevent?: AndroidKeyevent; thenDelayMs?: number }
  | { action: "swipe"; x1: number; y1: number; x2: number; y2: number; durationMs: number }
  | { action: "text"; text: string }
  | { action: "keyevent"; keyevent: AndroidKeyevent }
  | { action: "open_url"; url: string; package?: string }
  | { action: "open_app"; package: string }
  | { action: "share_media"; target: AndroidShareTarget; imageBase64: string }
  | { action: "cleanup_media"; target: AndroidShareTarget; mediaId?: string };

export type ViewerFrame = {
  seq: number;
  data: Buffer;
  mimeType: string;
  width: number | null;
  height: number | null;
};

type ViewerListener = (frame: ViewerFrame) => void;

type PendingRpc = {
  expectsBinary: boolean;
  meta?: Record<string, unknown>;
  binary?: Buffer;
  resolve: (value: { meta: Record<string, unknown>; binary?: Buffer }) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
};

function rowById(id: string): AndroidDeviceRow | undefined {
  return getDb().prepare(`SELECT * FROM android_devices WHERE id = ?`).get(id) as AndroidDeviceRow | undefined;
}

export function androidDeviceRow(id: string): AndroidDeviceRow {
  const row = rowById(id);
  if (!row) throw Err.notFound("android device not found");
  return row;
}

function assertAdmin(principal: Principal): void {
  if (principal.type !== "admin") throw Err.unauthorized("only the administrator can manage android devices");
}

function parseMetadata(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function announce(type: string, deviceId: string, payload: Record<string, unknown> = {}): void {
  hub.emitEvent(type, { deviceId, ...payload });
}

export function androidControlState(deviceId: string): AndroidControlState {
  const row = getDb()
    .prepare(`SELECT controller_type, controller_id, expires_at, lease_token FROM android_control_leases WHERE device_id = ?`)
    .get(deviceId) as
    | { controller_type: "human" | "agent"; controller_id: string; expires_at: string; lease_token: string }
    | undefined;
  if (!row) return { controllerType: "none", controllerId: null, expiresAt: null, leaseToken: null };
  if (Date.parse(row.expires_at) <= Date.now()) {
    getDb().prepare(`DELETE FROM android_control_leases WHERE device_id = ?`).run(deviceId);
    announce("android.control.released", deviceId);
    announce("android.updated", deviceId);
    return { controllerType: "none", controllerId: null, expiresAt: null, leaseToken: null };
  }
  return {
    controllerType: row.controller_type,
    controllerId: row.controller_id,
    expiresAt: row.expires_at,
    leaseToken: row.lease_token,
  };
}

export function takeAndroidControl(deviceId: string, principal: Principal): AndroidControlState {
  assertAdmin(principal);
  androidDeviceRow(deviceId);
  const now = nowIso();
  const expires = new Date(Date.now() + config.humanLeaseTtlMs).toISOString();
  const leaseToken = randomBytes(16).toString("hex");
  getDb()
    .prepare(
      `INSERT INTO android_control_leases(device_id, controller_type, controller_id, lease_token, acquired_at, expires_at, forced)
       VALUES (?, 'human', ?, ?, ?, ?, 1)
       ON CONFLICT(device_id) DO UPDATE SET
         controller_type = 'human',
         controller_id = excluded.controller_id,
         lease_token = excluded.lease_token,
         acquired_at = excluded.acquired_at,
         expires_at = excluded.expires_at,
         forced = 1`,
    )
    .run(deviceId, principal.id, leaseToken, now, expires);
  audit({ actorType: principal.type, actorId: principal.id, action: "android.control.taken", targetType: "android_device", targetId: deviceId });
  announce("android.control.taken", deviceId, { controllerType: "human", controllerId: principal.id });
  announce("android.updated", deviceId);
  return androidControlState(deviceId);
}

export function heartbeatAndroidControl(deviceId: string, leaseToken: string, principal: Principal): AndroidControlState {
  assertAdmin(principal);
  const current = androidControlState(deviceId);
  if (current.controllerType !== "human" || !current.leaseToken || current.leaseToken !== leaseToken) {
    throw Err.unauthorized("no active human control lease matching leaseToken");
  }
  const expires = new Date(Date.now() + config.humanLeaseTtlMs).toISOString();
  getDb().prepare(`UPDATE android_control_leases SET expires_at = ? WHERE device_id = ?`).run(expires, deviceId);
  return androidControlState(deviceId);
}

export function releaseAndroidControl(deviceId: string, principal: Principal): AndroidControlState {
  assertAdmin(principal);
  androidDeviceRow(deviceId);
  getDb().prepare(`DELETE FROM android_control_leases WHERE device_id = ?`).run(deviceId);
  audit({ actorType: principal.type, actorId: principal.id, action: "android.control.released", targetType: "android_device", targetId: deviceId });
  announce("android.control.released", deviceId);
  announce("android.updated", deviceId);
  return { controllerType: "none", controllerId: null, expiresAt: null, leaseToken: null };
}

export function assertAndroidNotHumanControlled(deviceId: string): void {
  if (androidControlState(deviceId).controllerType === "human") {
    throw Err.humanControllingDevice();
  }
}

export function listAndroidDeviceAccess(deviceId: string): Array<{ agentId: string; agentName: string; access: AndroidAccess; createdAt: string }> {
  const rows = getDb()
    .prepare(
      `SELECT a.agent_id, ag.name AS agent_name, a.access, a.created_at
       FROM android_device_access a
       JOIN agents ag ON ag.id = a.agent_id
       WHERE a.device_id = ?
       ORDER BY ag.name`,
    )
    .all(deviceId) as Array<{ agent_id: string; agent_name: string; access: string; created_at: string }>;
  return rows.map((r) => ({
    agentId: r.agent_id,
    agentName: r.agent_name,
    access: r.access === "read" ? "read" : "control",
    createdAt: r.created_at,
  }));
}

export function androidDeviceView(row: AndroidDeviceRow, access: AndroidAccess, includeAdminFields = false) {
  const conn = connections.get(row.id);
  const ctrl = androidControlState(row.id);
  const base = {
    id: row.id,
    name: row.name,
    online: Boolean(conn),
    width: row.width,
    height: row.height,
    density: row.density,
    model: row.model,
    androidVersion: row.android_version,
    access,
    humanControlling: ctrl.controllerType === "human",
    control: {
      controllerType: ctrl.controllerType,
      controllerId: ctrl.controllerId,
      expiresAt: ctrl.expiresAt,
    },
    lastSeenAt: conn ? nowIso() : row.last_seen_at,
    metadata: parseMetadata(row.metadata_json),
  };
  if (!includeAdminFields) return base;
  return {
    ...base,
    serial: row.serial,
    abi: row.abi,
    connectedAt: conn ? row.connected_at : null,
    remoteAddress: row.remote_address,
    createdAt: row.created_at,
    agents: listAndroidDeviceAccess(row.id),
  };
}

export function createAndroidDevice(
  principal: Principal,
  input: { name?: unknown; metadata?: unknown },
): { row: AndroidDeviceRow; token: string } {
  assertAdmin(principal);
  const name = typeof input.name === "string" ? input.name.trim().replace(/\s+/g, " ") : "";
  if (!name) throw Err.invalid('name the Android device, for example "IG Pixel 7"');
  if (name.length > NAME_MAX) throw Err.invalid(`an Android device name is at most ${NAME_MAX} characters`);
  const clash = getDb().prepare(`SELECT 1 FROM android_devices WHERE lower(name) = lower(?)`).get(name);
  if (clash) throw Err.conflict(`an Android device named ${name} already exists`);
  const metadata = input.metadata === undefined ? {} : sanitizeMetadata(input.metadata);
  const id = randomBytes(8).toString("hex");
  const token = newToken("tl_ad");
  getDb()
    .prepare(
      `INSERT INTO android_devices(id, name, token_hash, created_by_type, created_by_id, created_at, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, name, sha256(token), principal.type, principal.id, nowIso(), JSON.stringify(metadata));
  audit({ actorType: principal.type, actorId: principal.id, action: "android.created", targetType: "android_device", targetId: id, detail: { name } });
  announce("android.created", id);
  return { row: androidDeviceRow(id), token };
}

export function removeAndroidDevice(principal: Principal, id: string): void {
  assertAdmin(principal);
  const row = androidDeviceRow(id);
  connections.get(id)?.shutdown("android device removed", ANDROID_CLOSE_REMOVED);
  getDb().prepare(`DELETE FROM android_devices WHERE id = ?`).run(id);
  audit({ actorType: principal.type, actorId: principal.id, action: "android.removed", targetType: "android_device", targetId: id, detail: { name: row.name } });
  announce("android.removed", id);
}

export function setAndroidDeviceAccess(principal: Principal, deviceId: string, agentId: string, access: unknown): void {
  assertAdmin(principal);
  androidDeviceRow(deviceId);
  const agent = getAgent(agentId);
  if (!agent) throw Err.notFound("agent not found");
  const level: AndroidAccess = access === "read" ? "read" : access === undefined || access === "control" ? "control" : (() => {
    throw Err.invalid('access must be "control" or "read"');
  })();
  getDb()
    .prepare(
      `INSERT INTO android_device_access(device_id, agent_id, access, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(device_id, agent_id) DO UPDATE SET access = excluded.access`,
    )
    .run(deviceId, agentId, level, nowIso());
  audit({
    actorType: principal.type,
    actorId: principal.id,
    action: "android.access.granted",
    targetType: "android_device",
    targetId: deviceId,
    detail: { agentId, access: level },
  });
  announce("android.updated", deviceId);
}

export function removeAndroidDeviceAccess(principal: Principal, deviceId: string, agentId: string): void {
  assertAdmin(principal);
  androidDeviceRow(deviceId);
  getDb().prepare(`DELETE FROM android_device_access WHERE device_id = ? AND agent_id = ?`).run(deviceId, agentId);
  audit({
    actorType: principal.type,
    actorId: principal.id,
    action: "android.access.revoked",
    targetType: "android_device",
    targetId: deviceId,
    detail: { agentId },
  });
  announce("android.updated", deviceId);
}

export function authorizeAndroidDevice(principal: Principal, deviceId: string): { row: AndroidDeviceRow; access: AndroidAccess } {
  const row = androidDeviceRow(deviceId);
  if (principal.type === "admin") return { row, access: "control" };
  const grant = getDb()
    .prepare(`SELECT access FROM android_device_access WHERE device_id = ? AND agent_id = ?`)
    .get(deviceId, principal.id) as { access: string } | undefined;
  if (!grant) throw Err.unauthorized("this agent does not have access to this android device");
  return { row, access: grant.access === "read" ? "read" : "control" };
}

export function listAndroidDevices(principal: Principal) {
  if (principal.type === "admin") {
    const rows = getDb().prepare(`SELECT * FROM android_devices ORDER BY created_at`).all() as AndroidDeviceRow[];
    return rows.map((r) => androidDeviceView(r, "control", true));
  }
  const rows = getDb()
    .prepare(
      `SELECT d.*, a.access AS granted_access
       FROM android_devices d
       JOIN android_device_access a ON a.device_id = d.id
       WHERE a.agent_id = ?
       ORDER BY d.created_at`,
    )
    .all(principal.id) as Array<AndroidDeviceRow & { granted_access: string }>;
  return rows.map((r) => androidDeviceView(r, r.granted_access === "read" ? "read" : "control", false));
}

export function androidCommand(token: string): string {
  const base = config.publicUrl.replace(/\/$/, "");
  return `curl -fsSLo tallylamp.mjs ${base}/tallylamp.mjs && TALLYLAMP_URL=${base} TALLYLAMP_ANDROID_TOKEN=${token} node tallylamp.mjs android`;
}

export function androidIsConnected(id: string): boolean {
  return connections.has(id);
}

function unescapeXml(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (m, entity: string) => {
    if (entity === "amp") return "&";
    if (entity === "lt") return "<";
    if (entity === "gt") return ">";
    if (entity === "quot") return '"';
    if (entity === "apos") return "'";
    if (entity.startsWith("#x")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return m;
  });
}

function parseBounds(raw: string): AndroidUiBounds | null {
  const m = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(raw.trim());
  if (!m) return null;
  const left = Number(m[1]);
  const top = Number(m[2]);
  const right = Number(m[3]);
  const bottom = Number(m[4]);
  return { left, top, right, bottom, cx: Math.round((left + right) / 2), cy: Math.round((top + bottom) / 2) };
}

/**
 * Parse Android `uiautomator dump` XML into structured nodes with precomputed center bounds.
 * Keeps up to 10,000 nodes so dense Litho/Compose screens (300-600+ nodes) are never truncated.
 */
export function parseUiAutomatorXml(xml: string, interactiveOnly = false): AndroidUiNode[] {
  const nodes: AndroidUiNode[] = [];
  const tokenRe = /<(\/?)node(\s[^>]*?)?(\/?)>|<!--[\s\S]*?-->/g;
  const attrRe = /([a-zA-Z0-9_:-]+)="([^"]*)"/g;
  let depth = 0;
  let idx = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(xml)) !== null) {
    if (match[0].startsWith("<!--")) continue;
    const isClose = match[1] === "/";
    if (isClose) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    const attrStr = match[2] ?? "";
    const isSelfClosing = match[3] === "/";
    const attrs: Record<string, string> = {};
    attrRe.lastIndex = 0;
    let a: RegExpExecArray | null;
    while ((a = attrRe.exec(attrStr)) !== null) {
      attrs[a[1]] = unescapeXml(a[2]);
    }
    const node: AndroidUiNode = {
      index: idx++,
      depth,
      className: attrs.class ?? "",
      packageName: attrs.package ?? "",
      text: attrs.text ?? "",
      contentDesc: attrs["content-desc"] ?? "",
      resourceId: attrs["resource-id"] ?? "",
      clickable: attrs.clickable === "true",
      scrollable: attrs.scrollable === "true",
      enabled: attrs.enabled !== "false",
      selected: attrs.selected === "true",
      bounds: attrs.bounds ? parseBounds(attrs.bounds) : null,
    };
    const keep = !interactiveOnly || Boolean(node.text || node.contentDesc || node.clickable || node.scrollable);
    if (keep && nodes.length < MAX_UI_NODES) nodes.push(node);
    if (!isSelfClosing) depth += 1;
  }
  return nodes;
}

function requireCoord(val: unknown, field: string): number {
  if (typeof val !== "number" || !Number.isInteger(val) || val < 0 || val > MAX_COORD) {
    throw Err.invalid(`${field} must be an integer between 0 and ${MAX_COORD}`);
  }
  return val;
}

/**
 * Viewer-safe validation: the human viewer gets the basic input actions only. share_media,
 * cleanup_media and the tap then* options are agent-only (see validateAgentAndroidAction).
 */
export function validateAndroidAction(input: Record<string, unknown>): ValidatedAndroidAction {
  return validateAction(input, false);
}

/** Full validation for agent calls through the MCP tool. */
export function validateAgentAndroidAction(input: Record<string, unknown>): ValidatedAndroidAction {
  return validateAction(input, true);
}

function requireShareTarget(val: unknown): AndroidShareTarget {
  if (typeof val !== "string" || !SHARE_TARGET_SET.has(val)) {
    throw Err.invalid(`target must be one of: ${ANDROID_SHARE_TARGETS.join(", ")}`);
  }
  return val as AndroidShareTarget;
}

function validateImageBase64(val: unknown): string {
  if (typeof val !== "string" || val.length === 0) throw Err.invalid("imageBase64 must be a non-empty base64 string");
  if (val.length > Math.ceil(SHARE_MEDIA_MAX_BYTES / 3) * 4) throw Err.invalid("image is larger than 700 KB");
  if (val.length % 4 !== 0) throw Err.invalid("imageBase64 must be valid base64");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(val)) throw Err.invalid("imageBase64 must be valid base64");
  const decodedSize = (val.length / 4) * 3 - (val.endsWith("==") ? 2 : val.endsWith("=") ? 1 : 0);
  if (decodedSize > SHARE_MEDIA_MAX_BYTES) throw Err.invalid("image is larger than 700 KB");
  const head = Buffer.from(val.slice(0, 16), "base64");
  const isJpeg = head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  const isPng =
    head.length >= 8 &&
    head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (!isJpeg && !isPng) throw Err.invalid("image must be a JPEG or PNG (magic bytes did not match)");
  return val;
}

function validateAction(input: Record<string, unknown>, agent: boolean): ValidatedAndroidAction {
  const action = input.action;
  if (action === "tap") {
    const x = requireCoord(input.x, "x");
    const y = requireCoord(input.y, "y");
    if (input.thenKeyevent === undefined && input.thenDelayMs === undefined) return { action: "tap", x, y };
    if (!agent) throw Err.invalid("thenKeyevent and thenDelayMs are not available from the viewer");
    if (input.thenKeyevent === undefined) throw Err.invalid("thenDelayMs requires thenKeyevent");
    if (typeof input.thenKeyevent !== "string" || !KEYEVENT_SET.has(input.thenKeyevent)) {
      throw Err.invalid(`thenKeyevent must be one of: ${ANDROID_KEYEVENTS.join(", ")}`);
    }
    const thenDelayMs = input.thenDelayMs === undefined ? 400 : input.thenDelayMs;
    if (typeof thenDelayMs !== "number" || !Number.isInteger(thenDelayMs) || thenDelayMs < 0 || thenDelayMs > 2000) {
      throw Err.invalid("thenDelayMs must be an integer between 0 and 2000");
    }
    return { action: "tap", x, y, thenKeyevent: input.thenKeyevent as AndroidKeyevent, thenDelayMs };
  }
  if (action === "swipe") {
    const durationMs = input.durationMs === undefined ? 300 : input.durationMs;
    if (typeof durationMs !== "number" || !Number.isInteger(durationMs) || durationMs < 50 || durationMs > 5000) {
      throw Err.invalid("durationMs must be an integer between 50 and 5000");
    }
    return {
      action: "swipe",
      x1: requireCoord(input.x1, "x1"),
      y1: requireCoord(input.y1, "y1"),
      x2: requireCoord(input.x2, "x2"),
      y2: requireCoord(input.y2, "y2"),
      durationMs,
    };
  }
  if (action === "text") {
    if (typeof input.text !== "string" || input.text.length < 1 || input.text.length > 500) {
      throw Err.invalid("text must be a non-empty string of at most 500 characters");
    }
    if (/[\u0000-\u001f\u007f]/.test(input.text)) {
      throw Err.invalid("text must not contain control characters or newlines");
    }
    return { action: "text", text: input.text };
  }
  if (action === "keyevent") {
    if (typeof input.keyevent !== "string" || !KEYEVENT_SET.has(input.keyevent)) {
      throw Err.invalid(`keyevent must be one of: ${ANDROID_KEYEVENTS.join(", ")}`);
    }
    return { action: "keyevent", keyevent: input.keyevent as AndroidKeyevent };
  }
  if (action === "open_url") {
    if (typeof input.url !== "string" || input.url.length < 8 || input.url.length > 2048) {
      throw Err.invalid("url must be an http(s) URL between 8 and 2048 characters");
    }
    if (/[\u0000-\u0020\u007f'"`\\<>]/.test(input.url)) {
      throw Err.invalid("url contains disallowed whitespace, quotes, or shell characters");
    }
    let parsed: URL;
    try {
      parsed = new URL(input.url);
    } catch {
      throw Err.invalid("url is not a valid URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw Err.invalid("url must use http:// or https://");
    }
    let pkg: string | undefined;
    if (input.package !== undefined) {
      if (typeof input.package !== "string" || !PACKAGE_RE.test(input.package)) {
        throw Err.invalid("package must be a valid Android package name");
      }
      pkg = input.package;
    }
    return { action: "open_url", url: input.url, ...(pkg ? { package: pkg } : {}) };
  }
  if (action === "open_app") {
    if (typeof input.package !== "string" || !PACKAGE_RE.test(input.package)) {
      throw Err.invalid("package must be a valid Android package name");
    }
    return { action: "open_app", package: input.package };
  }
  if (agent && action === "share_media") {
    return { action: "share_media", target: requireShareTarget(input.target), imageBase64: validateImageBase64(input.imageBase64) };
  }
  if (agent && action === "cleanup_media") {
    const target = requireShareTarget(input.target);
    if (input.mediaId === undefined) return { action: "cleanup_media", target };
    if (typeof input.mediaId !== "string" || !MEDIA_ID_RE.test(input.mediaId)) {
      throw Err.invalid("mediaId must be digits only");
    }
    return { action: "cleanup_media", target, mediaId: input.mediaId };
  }
  throw Err.invalid(
    agent
      ? 'action must be one of "tap", "swipe", "text", "keyevent", "open_url", "open_app", "share_media", "cleanup_media"'
      : 'action must be one of "tap", "swipe", "text", "keyevent", "open_url", "open_app"',
  );
}

class AndroidConnection {
  private answered = true;
  private readonly heartbeat: NodeJS.Timeout;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private viewers = new Set<ViewerListener>();
  private closed = false;

  constructor(
    readonly deviceId: string,
    private readonly ws: WebSocket,
  ) {
    ws.on("pong", () => {
      this.answered = true;
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        this.onBinary(buf);
      } else {
        this.onText(String(data));
      }
    });
    ws.on("close", (_code, reason) => {
      this.cleanup(reason.toString() || "socket closed");
    });
    ws.on("error", (err) => {
      log.warn("android bridge socket error", { deviceId, error: err.message });
      this.cleanup(err.message);
    });
    this.heartbeat = setInterval(() => {
      if (!this.answered) {
        log.warn("android bridge stopped answering", { deviceId });
        ws.terminate();
        return;
      }
      this.answered = false;
      try {
        ws.ping();
        ws.send(JSON.stringify({ type: "heartbeat" }));
      } catch {
        /* closing */
      }
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  private onBinary(buf: Buffer): void {
    if (buf.length < 5) return;
    const frameType = buf.readUInt8(0);
    const idOrSeq = buf.readUInt32BE(1);
    const payload = buf.subarray(5);
    if (frameType === ANDROID_FRAME_RPC) {
      const p = this.pending.get(idOrSeq);
      if (!p) return;
      p.binary = Buffer.from(payload);
      this.maybeResolve(idOrSeq, p);
      return;
    }
    if (frameType === ANDROID_FRAME_VIEWER) {
      const row = rowById(this.deviceId);
      const mimeType = payload[0] === 0xff && payload[1] === 0xd8 ? "image/jpeg" : "image/png";
      const frame: ViewerFrame = {
        seq: idOrSeq,
        data: Buffer.from(payload),
        mimeType,
        width: row?.width ?? null,
        height: row?.height ?? null,
      };
      for (const listener of this.viewers) {
        try {
          listener(frame);
        } catch {
          /* listener error */
        }
      }
    }
  }

  private onText(text: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.type === "hello") {
      this.handleHello(msg);
      return;
    }
    if (msg.type === "pong") {
      this.answered = true;
      return;
    }
    if (msg.type === "rpc_ok") {
      const id = Number(msg.id);
      const p = this.pending.get(id);
      if (!p) return;
      this.updateDimensions(msg.width, msg.height);
      p.meta = msg;
      this.maybeResolve(id, p);
      return;
    }
    if (msg.type === "rpc_err") {
      const id = Number(msg.id);
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      clearTimeout(p.timer);
      const message = typeof msg.message === "string" && msg.message ? msg.message : "android bridge error";
      const code = typeof msg.code === "string" ? msg.code : "";
      if (code === "device_unavailable") p.reject(Err.deviceUnavailable(message));
      else if (code === "invalid_request") p.reject(Err.invalid(message));
      else p.reject(Err.deviceUnavailable(message));
    }
  }

  private maybeResolve(id: number, p: PendingRpc): void {
    if (!p.meta) return;
    if (p.expectsBinary && !p.binary) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    p.resolve({ meta: p.meta, binary: p.binary });
  }

  private handleHello(msg: Record<string, unknown>): void {
    const clip = (v: unknown, n: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : null);
    const posInt = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v > 0 && v <= 16_384 ? v : null);
    try {
      getDb()
        .prepare(
          `UPDATE android_devices
           SET serial = COALESCE(?, serial),
               model = COALESCE(?, model),
               android_version = COALESCE(?, android_version),
               abi = COALESCE(?, abi),
               width = COALESCE(?, width),
               height = COALESCE(?, height),
               density = COALESCE(?, density),
               last_seen_at = ?
           WHERE id = ?`,
        )
        .run(
          clip(msg.serial, 128),
          clip(msg.model, 80),
          clip(msg.androidVersion, 32),
          clip(msg.abi, 32),
          posInt(msg.width),
          posInt(msg.height),
          posInt(msg.density),
          nowIso(),
          this.deviceId,
        );
      announce("android.updated", this.deviceId);
    } catch {
      /* device removed while connecting */
    }
  }

  private updateDimensions(width: unknown, height: unknown): void {
    const w = typeof width === "number" && Number.isInteger(width) && width > 0 && width <= 16_384 ? width : null;
    const h = typeof height === "number" && Number.isInteger(height) && height > 0 && height <= 16_384 ? height : null;
    if (!w || !h) return;
    try {
      getDb().prepare(`UPDATE android_devices SET width = ?, height = ?, last_seen_at = ? WHERE id = ?`).run(w, h, nowIso(), this.deviceId);
    } catch {
      /* removed */
    }
  }

  rpc(payload: Record<string, unknown>, expectsBinary = false, timeoutMs = RPC_TIMEOUT_MS): Promise<{ meta: Record<string, unknown>; binary?: Buffer }> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(Err.deviceUnavailable("android device bridge is not connected"));
    }
    const id = this.nextId++;
    if (this.nextId > 0x7fffffff) this.nextId = 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(Err.deviceRpcTimeout(`android device did not answer within ${Math.round(timeoutMs / 1000)} seconds`));
        }
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { expectsBinary, resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ type: "rpc", id, ...payload }));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(Err.deviceUnavailable(`failed to send rpc to android device: ${(err as Error).message}`));
      }
    });
  }

  addViewer(listener: ViewerListener, minIntervalMs = 350): void {
    const wasEmpty = this.viewers.size === 0;
    this.viewers.add(listener);
    if (wasEmpty && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: "viewer", active: true, minIntervalMs }));
      } catch {
        /* closing */
      }
    }
  }

  removeViewer(listener: ViewerListener): void {
    this.viewers.delete(listener);
    if (this.viewers.size === 0 && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: "viewer", active: false }));
      } catch {
        /* closing */
      }
    }
  }

  ackViewer(seq: number): void {
    if (this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: "viewer_ack", seq }));
      } catch {
        /* closing */
      }
    }
  }

  touch(): void {
    try {
      getDb().prepare(`UPDATE android_devices SET last_seen_at = ? WHERE id = ?`).run(nowIso(), this.deviceId);
    } catch {
      /* removed */
    }
  }

  shutdown(reason: string, code = 1000): void {
    if (this.closed) return;
    try {
      this.ws.close(code, reason);
    } catch {
      /* already closed */
    }
    this.cleanup(reason);
  }

  private cleanup(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    if (connections.get(this.deviceId) === this) connections.delete(this.deviceId);
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(Err.deviceUnavailable(`android device disconnected: ${reason}`));
    }
    this.pending.clear();
    this.viewers.clear();
    this.touch();
    log.info("android device disconnected", { deviceId: this.deviceId, reason });
    announce("android.disconnected", this.deviceId, { reason });
    announce("android.updated", this.deviceId);
  }
}

const connections = new Map<string, AndroidConnection>();

export function getAndroidConnection(deviceId: string): AndroidConnection | undefined {
  return connections.get(deviceId);
}

function requireConnection(deviceId: string): AndroidConnection {
  const conn = connections.get(deviceId);
  if (!conn) throw Err.deviceUnavailable("android device is offline; start `tallylamp android` on the device host");
  return conn;
}

export async function androidScreenshot(
  principal: Principal,
  deviceId: string,
): Promise<{ deviceId: string; width: number | null; height: number | null; mimeType: "image/png"; capturedAt: string; image: Buffer }> {
  const { row } = authorizeAndroidDevice(principal, deviceId);
  const conn = requireConnection(row.id);
  const { meta, binary } = await conn.rpc({ op: "screenshot" }, true);
  if (!binary || binary.length === 0) throw Err.deviceUnavailable("android bridge returned an empty screenshot");
  const updated = rowById(row.id);
  const width = typeof meta.width === "number" ? meta.width : (updated?.width ?? null);
  const height = typeof meta.height === "number" ? meta.height : (updated?.height ?? null);
  return {
    deviceId: row.id,
    width,
    height,
    mimeType: "image/png",
    capturedAt: nowIso(),
    image: binary,
  };
}

export async function androidUiTree(
  principal: Principal,
  deviceId: string,
  opts: { includeXml?: boolean; interactiveOnly?: boolean } = {},
): Promise<{
  deviceId: string;
  width: number | null;
  height: number | null;
  capturedAt: string;
  nodes: AndroidUiNode[];
  xml?: string;
}> {
  const { row } = authorizeAndroidDevice(principal, deviceId);
  const conn = requireConnection(row.id);
  const { meta } = await conn.rpc({ op: "ui_tree" }, false);
  const xml = typeof meta.xml === "string" ? meta.xml : "";
  if (!xml) throw Err.deviceUnavailable("android bridge returned an empty UI tree");
  const updated = rowById(row.id);
  const width = typeof meta.width === "number" ? meta.width : (updated?.width ?? null);
  const height = typeof meta.height === "number" ? meta.height : (updated?.height ?? null);
  const nodes = parseUiAutomatorXml(xml, Boolean(opts.interactiveOnly));
  return {
    deviceId: row.id,
    width,
    height,
    capturedAt: nowIso(),
    nodes,
    ...(opts.includeXml ? { xml } : {}),
  };
}

export async function androidAction(
  principal: Principal,
  deviceId: string,
  input: Record<string, unknown>,
): Promise<{
  deviceId: string;
  performed: ValidatedAndroidAction["action"];
  width: number | null;
  height: number | null;
  target?: AndroidShareTarget;
  mediaId?: string;
}> {
  const { row, access } = authorizeAndroidDevice(principal, deviceId);
  if (access !== "control") {
    throw Err.grantLevel("this agent only has read access to this android device; control access is required");
  }
  assertAndroidNotHumanControlled(row.id);
  const validated = validateAgentAndroidAction(input);
  const conn = requireConnection(row.id);
  const { meta } = await conn.rpc(
    { op: "action", ...validated },
    false,
    validated.action === "share_media" ? SHARE_MEDIA_RPC_TIMEOUT_MS : RPC_TIMEOUT_MS,
  );
  let mediaId: string | undefined;
  if (validated.action === "share_media") {
    if (typeof meta.mediaId !== "string" || !MEDIA_ID_RE.test(meta.mediaId)) {
      throw Err.deviceUnavailable("android bridge did not return a mediaId; it may be too old for share_media");
    }
    mediaId = meta.mediaId;
  }
  const updated = rowById(row.id);
  const width = typeof meta.width === "number" ? meta.width : (updated?.width ?? null);
  const height = typeof meta.height === "number" ? meta.height : (updated?.height ?? null);
  audit({
    actorType: principal.type,
    actorId: principal.id,
    action: `android.action.${validated.action}`,
    targetType: "android_device",
    targetId: row.id,
  });
  return {
    deviceId: row.id,
    performed: validated.action,
    width,
    height,
    ...(validated.action === "share_media" || validated.action === "cleanup_media" ? { target: validated.target } : {}),
    ...(mediaId ? { mediaId } : validated.action === "cleanup_media" && validated.mediaId ? { mediaId: validated.mediaId } : {}),
  };
}

/** Human-initiated action from the dashboard viewer while holding the control lease. */
export async function androidViewerAction(deviceId: string, input: Record<string, unknown>): Promise<void> {
  const validated = validateAndroidAction(input);
  const conn = requireConnection(deviceId);
  await conn.rpc({ op: "action", ...validated }, false);
}

function remoteAddress(req: IncomingMessage): string | null {
  const forwarded = config.trustProxy
    ? String(req.headers["x-forwarded-for"] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .pop()
    : undefined;
  const raw = forwarded || req.socket.remoteAddress || null;
  return raw ? raw.replace(/^::ffff:/, "").slice(0, 64) : null;
}

function offeredProtocols(req: IncomingMessage): string[] {
  return String(req.headers["sec-websocket-protocol"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function attachAndroidUpgrade(server: import("node:http").Server): WebSocketServer {
  const wss = new WebSocketServer({
    noServer: true,
    // Native lossless PNG screenshots at 1440x3200 can reach several MiB.
    maxPayload: 24 * 1024 * 1024,
    handleProtocols: (protocols) => (protocols.has(ANDROID_PROTOCOL) ? ANDROID_PROTOCOL : false),
  });
  onUpgrade(server, (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/api/v1/android-devices/connect") return false;
    const netSocket = socket as import("node:net").Socket;
    netSocket.setTimeout(15_000, () => socket.destroy());
    const offered = offeredProtocols(req);
    try {
      rateLimit(`android-connect:${remoteAddress(req) ?? "unknown"}`, 30, 15);
    } catch {
      socket.write("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return true;
    }
    if (!offered.includes(ANDROID_PROTOCOL)) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return true;
    }
    const token = offered.find((p) => p.startsWith(ANDROID_TOKEN_PREFIX))?.slice(ANDROID_TOKEN_PREFIX.length) ?? "";
    const row = token
      ? (getDb().prepare(`SELECT * FROM android_devices WHERE token_hash = ?`).get(sha256(token)) as AndroidDeviceRow | undefined)
      : undefined;
    wss.handleUpgrade(req, socket, head, (ws) => {
      netSocket.setTimeout(0);
      if (!row) {
        log.warn("android bridge connect rejected", { from: remoteAddress(req) });
        ws.close(ANDROID_CLOSE_REJECTED, "android device token rejected");
        return;
      }
      connections.get(row.id)?.shutdown("replaced by a new connection", ANDROID_CLOSE_REPLACED);
      const conn = new AndroidConnection(row.id, ws);
      connections.set(row.id, conn);
      const from = remoteAddress(req);
      getDb()
        .prepare(`UPDATE android_devices SET connected_at = ?, last_seen_at = ?, remote_address = ? WHERE id = ?`)
        .run(nowIso(), nowIso(), from, row.id);
      log.info("android device connected", { deviceId: row.id, from });
      audit({ actorType: "android_device", actorId: row.id, action: "android.connected", targetType: "android_device", targetId: row.id, detail: { from } });
      announce("android.connected", row.id);
      announce("android.updated", row.id);
    });
    return true;
  });
  return wss;
}

export function sweepAndroidDevices(): void {
  for (const conn of connections.values()) conn.touch();
  const expired = getDb()
    .prepare(`SELECT device_id FROM android_control_leases WHERE expires_at <= ?`)
    .all(nowIso()) as Array<{ device_id: string }>;
  for (const row of expired) {
    getDb().prepare(`DELETE FROM android_control_leases WHERE device_id = ?`).run(row.device_id);
    announce("android.control.released", row.device_id);
    announce("android.updated", row.device_id);
  }
  getDb().prepare(`DELETE FROM android_viewer_tickets WHERE expires_at <= ? OR used = 1`).run(nowIso());
}

export function closeAllAndroidDevices(): void {
  for (const conn of [...connections.values()]) conn.shutdown("server restarting", CLOSE_RESTART);
}
