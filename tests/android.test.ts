import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { startTestServer, json, type TestCtx } from "./helpers.js";
import { createAgent } from "../src/auth.js";
import {
  ANDROID_CLOSE_REJECTED,
  ANDROID_CLOSE_REMOVED,
  ANDROID_CLOSE_REPLACED,
  ANDROID_FRAME_RPC,
  ANDROID_FRAME_VIEWER,
  ANDROID_PROTOCOL,
  ANDROID_TOKEN_PREFIX,
  androidIsConnected,
  parseUiAutomatorXml,
  validateAndroidAction,
  validateAgentAndroidAction,
} from "../src/android.js";

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../bin/tallylamp.mjs");

// Minimal valid 1080x2400 PNG header + payload bytes for lossless binary round-trip verification.
function makeFakePng(width = 1080, height = 2400): Buffer {
  const buf = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

let ctx: TestCtx;

const admin = (endpoint: string, method = "GET", body?: unknown) =>
  json(`${ctx.url}/api/v1${endpoint}`, {
    method,
    headers: { Cookie: ctx.cookie, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

async function mcp(method: string, params: unknown, token: string, extra: Record<string, string> = {}) {
  return json(`${ctx.url}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": "2025-11-25",
      ...extra,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

function rpcResult(body: unknown): Record<string, unknown> | undefined {
  if (body && typeof body === "object") return (body as { result?: Record<string, unknown> }).result;
  for (const line of String(body).split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    try {
      return (JSON.parse(trimmed.slice(5).trim()) as { result?: Record<string, unknown> }).result;
    } catch {
      /* keep scanning */
    }
  }
  return undefined;
}

async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function encodeFrame(frameType: number, idOrSeq: number, payload: Buffer): Buffer {
  const out = Buffer.allocUnsafe(5 + payload.length);
  out.writeUInt8(frameType, 0);
  out.writeUInt32BE(idOrSeq, 1);
  payload.copy(out, 5);
  return out;
}

function fakeAndroidBridge(
  token: string,
  opts: { png?: Buffer; xml?: string; width?: number; height?: number } = {},
) {
  const width = opts.width ?? 1080;
  const height = opts.height ?? 2400;
  const png = opts.png ?? makeFakePng(width, height);
  const xml =
    opts.xml ??
    `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.instagram.android" content-desc="" clickable="false" enabled="true" scrollable="false" selected="false" bounds="[0,0][1080,2400]">
    <node index="0" text="View insights" resource-id="com.instagram.android:id/insights_btn" class="android.widget.TextView" package="com.instagram.android" content-desc="View Reel &amp;amp; insights" clickable="true" enabled="true" scrollable="false" selected="false" bounds="[48,1820][420,1900]" />
    <node index="1" text="" resource-id="com.instagram.android:id/retention_chart" class="android.view.View" package="com.instagram.android" content-desc="" clickable="false" enabled="true" scrollable="false" selected="false" bounds="[40,900][1040,1400]" />
  </node>
</hierarchy>`;

  const ws = new WebSocket(`${ctx.url.replace(/^http/, "ws")}/api/v1/android-devices/connect`, [
    ANDROID_PROTOCOL,
    `${ANDROID_TOKEN_PREFIX}${token}`,
  ]);
  const actions: Array<Record<string, unknown>> = [];
  let viewerActive = false;
  let seq = 0;

  ws.on("open", () => {
    ws.send(
      JSON.stringify({
        type: "hello",
        serial: "127.0.0.1:5555",
        model: "Pixel 7",
        androidVersion: "14",
        abi: "arm64-v8a",
        width,
        height,
        density: 420,
      }),
    );
  });

  ws.on("message", (data, isBinary) => {
    if (isBinary) return;
    const msg = JSON.parse(String(data)) as Record<string, unknown>;
    if (msg.type === "heartbeat") {
      ws.send(JSON.stringify({ type: "pong" }));
      return;
    }
    if (msg.type === "viewer") {
      viewerActive = Boolean(msg.active);
      if (viewerActive) {
        seq += 1;
        ws.send(encodeFrame(ANDROID_FRAME_VIEWER, seq, png));
      }
      return;
    }
    if (msg.type !== "rpc") return;
    const id = Number(msg.id);
    if (msg.op === "screenshot") {
      ws.send(encodeFrame(ANDROID_FRAME_RPC, id, png));
      ws.send(JSON.stringify({ type: "rpc_ok", id, mimeType: "image/png", width, height }));
      return;
    }
    if (msg.op === "ui_tree") {
      ws.send(JSON.stringify({ type: "rpc_ok", id, xml, width, height }));
      return;
    }
    if (msg.op === "action") {
      actions.push(msg);
      ws.send(JSON.stringify({ type: "rpc_ok", id, ok: true, width, height }));
    }
  });

  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
  });

  return { ws, actions, png, closed, isViewerActive: () => viewerActive };
}

describe("Android unit helpers", () => {
  it("parses uiautomator XML without truncating 650+ Litho/Compose nodes and unescapes entities once", () => {
    const children = Array.from({ length: 650 }, (_, i) =>
      `<node index="${i}" text="${i === 10 ? "Retention &amp;amp; 3s &lt;hold&gt;" : ""}" resource-id="com.instagram.android:id/node_${i}" class="android.view.View" package="com.instagram.android" content-desc="" clickable="${i % 50 === 0}" enabled="true" scrollable="false" selected="false" bounds="[10,${i * 2}][210,${i * 2 + 20}]" />`,
    ).join("\n");
    const xml = `<?xml version="1.0"?><hierarchy rotation="0"><node index="0" text="" class="android.widget.FrameLayout" package="com.instagram.android" bounds="[0,0][1080,2400]">${children}</node></hierarchy>`;
    const full = parseUiAutomatorXml(xml, false);
    assert.equal(full.length, 651);
    assert.equal(full[0].depth, 0);
    assert.equal(full[11].depth, 1);
    assert.equal(full[11].text, "Retention &amp; 3s <hold>");
    assert.deepEqual(full[11].bounds, { left: 10, top: 20, right: 210, bottom: 40, cx: 110, cy: 30 });

    const interactive = parseUiAutomatorXml(xml, true);
    assert.equal(interactive.length, 14); // 13 clickable (0, 50, ..., 600) + 1 with text (index 10)
  });

  it("validates share_media, cleanup_media and the tap then* options (agent path only)", () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40)]).toString("base64");
    const png = makeFakePng(10, 10).toString("base64");
    assert.deepEqual(validateAgentAndroidAction({ action: "share_media", target: "instagram_story", imageBase64: jpeg }), {
      action: "share_media",
      target: "instagram_story",
      imageBase64: jpeg,
    });
    assert.equal(validateAgentAndroidAction({ action: "share_media", target: "tiktok_share", imageBase64: png }).action, "share_media");
    const bad = (input: Record<string, unknown>, re: RegExp) => assert.throws(() => validateAgentAndroidAction(input), re);
    bad({ action: "share_media", target: "instagram_story", imageBase64: "not base64!!" }, /base64/);
    bad({ action: "share_media", target: "instagram_story", imageBase64: "abc" }, /base64/);
    bad({ action: "share_media", target: "instagram_story", imageBase64: Buffer.from("GIF89a-not-allowed-here").toString("base64") }, /JPEG or PNG/);
    bad({ action: "share_media", target: "instagram_story", imageBase64: Buffer.from([0xff, 0xd8]).toString("base64") }, /JPEG or PNG/);
    const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(700 * 1024)]).toString("base64");
    bad({ action: "share_media", target: "instagram_story", imageBase64: big }, /700 KB/);
    const exact = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(700 * 1024 - 3)]).toString("base64");
    assert.equal(validateAgentAndroidAction({ action: "share_media", target: "instagram_story", imageBase64: exact }).action, "share_media");
    // The largest allowed picture must still fit through /mcp: server.ts parses JSON bodies with a 1 MB limit.
    const request = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "tallylamp_android_action", arguments: { deviceId: "d".repeat(64), action: "share_media", target: "instagram_story", imageBase64: exact } },
    });
    assert.ok(Buffer.byteLength(request) < 1024 * 1024, `largest share_media request is ${Buffer.byteLength(request)} bytes`);
    bad({ action: "share_media", target: "com.evil.app", imageBase64: jpeg }, /target/);
    bad({ action: "share_media", imageBase64: jpeg }, /target/);
    bad({ action: "cleanup_media", target: "nope" }, /target/);
    bad({ action: "cleanup_media", target: "instagram_story", mediaId: "12; rm -rf /" }, /digits/);
    bad({ action: "cleanup_media", target: "instagram_story", mediaId: 12 }, /digits/);
    assert.deepEqual(validateAgentAndroidAction({ action: "cleanup_media", target: "instagram_story", mediaId: "1000000089" }), {
      action: "cleanup_media",
      target: "instagram_story",
      mediaId: "1000000089",
    });
    assert.deepEqual(validateAgentAndroidAction({ action: "cleanup_media", target: "tiktok_share" }), { action: "cleanup_media", target: "tiktok_share" });

    assert.deepEqual(validateAgentAndroidAction({ action: "tap", x: 5, y: 6, thenKeyevent: "HOME" }), {
      action: "tap", x: 5, y: 6, thenKeyevent: "HOME", thenDelayMs: 400,
    });
    assert.equal((validateAgentAndroidAction({ action: "tap", x: 5, y: 6, thenKeyevent: "HOME", thenDelayMs: 0 }) as { thenDelayMs: number }).thenDelayMs, 0);
    bad({ action: "tap", x: 5, y: 6, thenKeyevent: "POWER" }, /thenKeyevent/);
    bad({ action: "tap", x: 5, y: 6, thenKeyevent: "HOME", thenDelayMs: 2001 }, /thenDelayMs/);
    bad({ action: "tap", x: 5, y: 6, thenKeyevent: "HOME", thenDelayMs: -1 }, /thenDelayMs/);
    bad({ action: "tap", x: 5, y: 6, thenKeyevent: "HOME", thenDelayMs: 1.5 }, /thenDelayMs/);
    bad({ action: "tap", x: 5, y: 6, thenDelayMs: 100 }, /requires thenKeyevent/);

    // The human viewer path never sees any of it.
    assert.throws(() => validateAndroidAction({ action: "share_media", target: "instagram_story", imageBase64: jpeg }), /action must be one of/);
    assert.throws(() => validateAndroidAction({ action: "cleanup_media", target: "instagram_story" }), /action must be one of/);
    assert.throws(() => validateAndroidAction({ action: "tap", x: 1, y: 1, thenKeyevent: "HOME" }), /viewer/);
    assert.throws(() => validateAndroidAction({ action: "tap", x: 1, y: 1, thenDelayMs: 100 }), /viewer/);
    assert.deepEqual(validateAndroidAction({ action: "tap", x: 1, y: 1 }), { action: "tap", x: 1, y: 1 });
  });

  it("validates actions strictly and accepts query-string URLs with package", () => {
    assert.deepEqual(
      validateAndroidAction({
        action: "open_url",
        url: "https://www.instagram.com/reel/CxYz123/?igsh=abc&utm_source=test",
        package: "com.instagram.android",
      }),
      {
        action: "open_url",
        url: "https://www.instagram.com/reel/CxYz123/?igsh=abc&utm_source=test",
        package: "com.instagram.android",
      },
    );
    assert.throws(() => validateAndroidAction({ action: "open_url", url: "javascript:alert(1)" }), /http/);
    assert.throws(() => validateAndroidAction({ action: "open_url", url: "https://example.com/'rm -rf /" }), /disallowed/);
    assert.throws(() => validateAndroidAction({ action: "keyevent", keyevent: "SHELL_INJECT" }), /keyevent/);
    assert.throws(() => validateAndroidAction({ action: "tap", x: -1, y: 10 }), /integer/);
    assert.throws(() => validateAndroidAction({ action: "open_app", package: "com.ig;id" }), /package/);
  });
});

describe("First-class Android devices (API, MCP, Viewer, CLI)", () => {
  before(async () => {
    ctx = await startTestServer();
  });
  after(async () => {
    await ctx.close();
  });

  it("rejects bad bridge tokens with 4401, replaces stale bridges with 4409, and disconnects removed devices with 4403", async () => {
    const bad = fakeAndroidBridge("tl_ad_invalid_token_value");
    assert.equal((await bad.closed).code, ANDROID_CLOSE_REJECTED);

    const created = await admin("/android-devices", "POST", { name: "Redroid Lifecycle" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const { device, token } = created.body as { device: { id: string }; token: string };

    const first = fakeAndroidBridge(token);
    await until(() => androidIsConnected(device.id), "first bridge connected");

    const second = fakeAndroidBridge(token);
    assert.equal((await first.closed).code, ANDROID_CLOSE_REPLACED);
    await until(() => androidIsConnected(device.id), "second bridge connected");

    const del = await admin(`/android-devices/${device.id}`, "DELETE");
    assert.equal(del.status, 200);
    assert.equal((await second.closed).code, ANDROID_CLOSE_REMOVED);
    assert.equal(androidIsConnected(device.id), false);
  });

  it("serves all 4 MCP tools with per-device access, lossless PNG, parsed UI tree, and human takeover guards", async () => {
    const created = await admin("/android-devices", "POST", { name: "IG Pixel 7", metadata: { project: "godseye", labels: { brand: "acme" } } });
    assert.equal(created.status, 201);
    const { device, token } = created.body as { device: { id: string }; token: string };

    const bridge = fakeAndroidBridge(token);
    await until(() => androidIsConnected(device.id), "bridge online");
    await new Promise((r) => setTimeout(r, 50));

    const ctrlAgent = createAgent({ name: "God's Eye Worker" });
    const readAgent = createAgent({ name: "Read-Only Inspector" });
    const outsider = createAgent({ name: "Outsider Agent" });

    assert.equal((await admin(`/android-devices/${device.id}/agents/${ctrlAgent.agent.id}`, "PUT", { access: "control" })).status, 200);
    assert.equal((await admin(`/android-devices/${device.id}/agents/${readAgent.agent.id}`, "PUT", { access: "read" })).status, 200);

    const openSession = async (bearer: string) => {
      const init = await mcp(
        "initialize",
        { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "godseye-test", version: "1" } },
        bearer,
      );
      const headers = { "MCP-Session-Id": init.headers.get("mcp-session-id")! };
      return {
        listTools: async () => rpcResult((await mcp("tools/list", {}, bearer, headers)).body) as { tools: Array<{ name: string }> },
        call: async (name: string, args: Record<string, unknown> = {}) =>
          rpcResult((await mcp("tools/call", { name, arguments: args }, bearer, headers)).body) as {
            isError?: boolean;
            content: Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
          },
      };
    };

    const ctrlMcp = await openSession(ctrlAgent.token);
    const readMcp = await openSession(readAgent.token);
    const outMcp = await openSession(outsider.token);

    // 1. tools/list advertises all 4 Android tools
    const toolNames = new Set((await ctrlMcp.listTools()).tools.map((t) => t.name));
    for (const expected of [
      "tallylamp_list_android_devices",
      "tallylamp_android_screenshot",
      "tallylamp_android_ui_tree",
      "tallylamp_android_action",
    ]) {
      assert.ok(toolNames.has(expected), `missing tool ${expected}`);
    }

    // 2. Visibility matches per-device allowlist
    const outList = JSON.parse((await outMcp.call("tallylamp_list_android_devices")).content[0].text!);
    assert.equal(outList.devices.length, 0);
    const outShot = await outMcp.call("tallylamp_android_screenshot", { deviceId: device.id });
    assert.equal(outShot.isError, true);
    assert.equal(JSON.parse(outShot.content[0].text!).error.code, "unauthorized");

    const ctrlList = JSON.parse((await ctrlMcp.call("tallylamp_list_android_devices")).content[0].text!);
    assert.equal(ctrlList.devices.length, 1);
    assert.equal(ctrlList.devices[0].id, device.id);
    assert.equal(ctrlList.devices[0].online, true);
    assert.equal(ctrlList.devices[0].width, 1080);
    assert.equal(ctrlList.devices[0].height, 2400);
    assert.equal(ctrlList.devices[0].humanControlling, false);
    assert.equal(ctrlList.devices[0].access, "control");

    // 3. Lossless PNG screenshot round-trip
    const shotRes = await ctrlMcp.call("tallylamp_android_screenshot", { deviceId: device.id });
    assert.ok(!shotRes.isError, JSON.stringify(shotRes));
    const shotMeta = JSON.parse(shotRes.content[0].text!);
    assert.equal(shotMeta.deviceId, device.id);
    assert.equal(shotMeta.width, 1080);
    assert.equal(shotMeta.height, 2400);
    assert.equal(shotMeta.mimeType, "image/png");
    assert.equal(shotRes.content[1].type, "image");
    assert.equal(shotRes.content[1].mimeType, "image/png");
    assert.deepEqual(Buffer.from(shotRes.content[1].data!, "base64"), bridge.png);

    // 4. UI tree (default parsed without xml, and with includeXml + interactiveOnly)
    const treeRes = await ctrlMcp.call("tallylamp_android_ui_tree", { deviceId: device.id });
    assert.ok(!treeRes.isError);
    const tree = JSON.parse(treeRes.content[0].text!);
    assert.equal(tree.xml, undefined);
    assert.equal(tree.nodes.length, 3);
    const chartNode = tree.nodes.find((n: { resourceId: string }) => n.resourceId.endsWith("retention_chart"));
    assert.deepEqual(chartNode.bounds, { left: 40, top: 900, right: 1040, bottom: 1400, cx: 540, cy: 1150 });

    const treeFiltered = JSON.parse(
      (await ctrlMcp.call("tallylamp_android_ui_tree", { deviceId: device.id, interactiveOnly: true, includeXml: true })).content[0].text!,
    );
    assert.equal(treeFiltered.nodes.length, 1);
    assert.equal(treeFiltered.nodes[0].text, "View insights");
    assert.equal(treeFiltered.nodes[0].contentDesc, "View Reel &amp; insights");
    assert.ok(treeFiltered.xml.includes("<hierarchy"));

    // 5. Read-only agent can screenshot/ui_tree but is refused actions
    const readShot = await readMcp.call("tallylamp_android_screenshot", { deviceId: device.id });
    assert.ok(!readShot.isError);
    const readAct = await readMcp.call("tallylamp_android_action", { deviceId: device.id, action: "tap", x: 100, y: 200 });
    assert.equal(readAct.isError, true);
    assert.equal(JSON.parse(readAct.content[0].text!).error.code, "grant_level_insufficient");
    assert.equal(JSON.parse(readAct.content[0].text!).error.retryable, false);

    // 6. Control agent can execute open_url with package
    const openRes = await ctrlMcp.call("tallylamp_android_action", {
      deviceId: device.id,
      action: "open_url",
      url: "https://www.instagram.com/reel/ABC123/",
      package: "com.instagram.android",
    });
    assert.ok(!openRes.isError, JSON.stringify(openRes));
    assert.equal(bridge.actions.length, 1);
    assert.equal(bridge.actions[0].package, "com.instagram.android");

    // 7. Human takeover blocks actions with retryable human_controlling_device, while read tools stay live
    const took = await admin(`/android-devices/${device.id}/control`, "POST");
    assert.equal(took.status, 200);
    const blocked = await ctrlMcp.call("tallylamp_android_action", { deviceId: device.id, action: "tap", x: 200, y: 300 });
    assert.equal(blocked.isError, true);
    const blockedErr = JSON.parse(blocked.content[0].text!).error;
    assert.equal(blockedErr.code, "human_controlling_device");
    assert.equal(blockedErr.retryable, true);

    assert.ok(!(await ctrlMcp.call("tallylamp_android_screenshot", { deviceId: device.id })).isError);
    assert.ok(!(await ctrlMcp.call("tallylamp_android_ui_tree", { deviceId: device.id })).isError);

    // 8. Live viewer streams frame and forwards human tap while control lease is active
    const ticketRes = await admin(`/android-devices/${device.id}/viewer-ticket`, "POST", { mode: "control" });
    assert.equal(ticketRes.status, 200);
    const { ticket } = ticketRes.body as { ticket: string };
    const viewerWs = new WebSocket(`${ctx.url.replace(/^http/, "ws")}/api/v1/android-devices/${device.id}/view?ticket=${encodeURIComponent(ticket)}`);
    const receivedFrames: Array<Record<string, unknown>> = [];
    viewerWs.on("message", (d) => {
      const m = JSON.parse(String(d)) as Record<string, unknown>;
      if (m.type === "frame") receivedFrames.push(m);
    });
    await until(() => receivedFrames.length >= 1, "viewer received frame");
    assert.deepEqual(Buffer.from(String(receivedFrames[0].data), "base64"), bridge.png);
    viewerWs.send(JSON.stringify({ type: "action", action: "tap", x: 500, y: 600 }));
    await until(() => bridge.actions.length === 2, "human tap forwarded to bridge");
    assert.equal(bridge.actions[1].x, 500);
    viewerWs.close();
    await until(() => !bridge.isViewerActive(), "viewer stopped on close");

    // 9. Releasing control unblocks agent actions again
    assert.equal((await admin(`/android-devices/${device.id}/control`, "DELETE")).status, 200);
    const afterRelease = await ctrlMcp.call("tallylamp_android_action", { deviceId: device.id, action: "keyevent", keyevent: "BACK" });
    assert.ok(!afterRelease.isError, JSON.stringify(afterRelease));
    assert.equal(bridge.actions.length, 3);

    bridge.ws.close();
  });

  it("runs the real `bin/tallylamp.mjs android` CLI against a mock adb binary", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "tallylamp-adb-mock-"));
    const logFile = path.join(tmp, "adb.log");
    const pngFile = path.join(tmp, "screen.png");
    const fakePng = makeFakePng(720, 1600);
    writeFileSync(pngFile, fakePng);
    const mockAdb = path.join(tmp, "adb");
    writeFileSync(
      mockAdb,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");
const rest = args[0] === "-s" ? args.slice(2) : args;
if (rest[0] === "devices") {
  process.stdout.write("List of devices attached\\n127.0.0.1:5555\\tdevice\\n");
} else if (rest[0] === "shell" && rest[1] === "getprop") {
  const map = { "ro.product.model": "Redroid14", "ro.build.version.release": "14", "ro.product.cpu.abi": "x86_64" };
  process.stdout.write((map[rest[2]] || "") + "\\n");
} else if (rest[0] === "shell" && rest[1] === "wm" && rest[2] === "size") {
  process.stdout.write("Physical size: 720x1600\\n");
} else if (rest[0] === "shell" && rest[1] === "wm" && rest[2] === "density") {
  process.stdout.write("Physical density: 320\\n");
} else if (rest[0] === "exec-out" && rest[1] === "screencap") {
  process.stdout.write(fs.readFileSync(${JSON.stringify(pngFile)}));
} else if (rest[0] === "exec-out" && rest[1] === "uiautomator") {
  process.stdout.write("<?xml version=\\"1.0\\"?><hierarchy rotation=\\"0\\"><node index=\\"0\\" text=\\"Insights\\" class=\\"android.widget.TextView\\" package=\\"com.instagram.android\\" clickable=\\"true\\" bounds=\\"[10,20][110,80]\\" /></hierarchy>UI hierchary dumped to: /dev/tty\\n");
}
`,
    );
    chmodSync(mockAdb, 0o755);

    const created = await admin("/android-devices", "POST", { name: "CLI Redroid" });
    assert.equal(created.status, 201);
    const { device, token } = created.body as { device: { id: string }; token: string };
    const agent = createAgent({ name: "CLI Test Agent" });
    assert.equal((await admin(`/android-devices/${device.id}/agents/${agent.agent.id}`, "PUT", { access: "control" })).status, 200);

    let child: ChildProcess | undefined;
    try {
      child = spawn(process.execPath, [cli, "android", "--allow-sleep", "--adb", mockAdb], {
        env: { ...process.env, TALLYLAMP_URL: ctx.url, TALLYLAMP_ANDROID_TOKEN: token },
        stdio: ["ignore", "pipe", "pipe"],
      });
      await until(() => androidIsConnected(device.id), "CLI bridge connected");

      const init = await mcp(
        "initialize",
        { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "cli-test", version: "1" } },
        agent.token,
      );
      const headers = { "MCP-Session-Id": init.headers.get("mcp-session-id")! };
      const call = async (name: string, args: Record<string, unknown> = {}) =>
        rpcResult((await mcp("tools/call", { name, arguments: args }, agent.token, headers)).body) as {
          isError?: boolean;
          content: Array<{ type: string; text?: string; data?: string }>;
        };

      const shot = await call("tallylamp_android_screenshot", { deviceId: device.id });
      assert.ok(!shot.isError, JSON.stringify(shot));
      assert.equal(JSON.parse(shot.content[0].text!).width, 720);
      assert.equal(JSON.parse(shot.content[0].text!).height, 1600);
      assert.deepEqual(Buffer.from(shot.content[1].data!, "base64"), fakePng);

      const tree = await call("tallylamp_android_ui_tree", { deviceId: device.id });
      assert.ok(!tree.isError, JSON.stringify(tree));
      assert.equal(JSON.parse(tree.content[0].text!).nodes[0].text, "Insights");

      const open = await call("tallylamp_android_action", {
        deviceId: device.id,
        action: "open_url",
        url: "https://www.instagram.com/reel/XYZ987/?igsh=1&foo=2",
        package: "com.instagram.android",
      });
      assert.ok(!open.isError, JSON.stringify(open));

      const logged = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      const openCmd = logged.find((a) => a.includes("am") && a.includes("start"));
      assert.ok(openCmd, `expected am start command in ${JSON.stringify(logged)}`);
      assert.deepEqual(openCmd, [
        "-s",
        "127.0.0.1:5555",
        "shell",
        "am",
        "start",
        "-a",
        "android.intent.action.VIEW",
        "-d",
        "'https://www.instagram.com/reel/XYZ987/?igsh=1&foo=2'",
        "-p",
        "com.instagram.android",
      ]);
    } finally {
      child?.kill("SIGTERM");
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  describe("share_media / cleanup_media / tap-then-key through the real bridge CLI", () => {
    const MOCK = (logFile: string, stateFile: string, tmp: string) => `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");
const rest = args[0] === "-s" ? args.slice(2) : args;
const stateFile = ${JSON.stringify(stateFile)};
const read = () => { try { return JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { return { files: {}, next: 1000000089 }; } };
const write = (st) => fs.writeFileSync(stateFile, JSON.stringify(st));
const st = read();
const nameIn = (s) => (String(s).match(/tl-[0-9a-f]{16}\\.(?:jpg|png)/) || [])[0];
const row = (id, name, rel) => "Row: 0 _id=" + id + ", _display_name=" + name + ", relative_path=" + rel + "\\n";
if (rest[0] === "devices") process.stdout.write("List of devices attached\\n127.0.0.1:5555\\tdevice\\n");
else if (rest[0] === "shell" && rest[1] === "getprop") process.stdout.write("x\\n");
else if (rest[0] === "shell" && rest[1] === "wm") process.stdout.write(rest[2] === "size" ? "Physical size: 720x1520\\n" : "Physical density: 320\\n");
else if (rest[0] === "push") {
  const name = nameIn(rest[2]);
  fs.copyFileSync(rest[1], ${JSON.stringify(tmp)} + "/pushed-" + name);
  st.files[name] = { id: null }; write(st);
} else if (rest[0] === "shell" && rest[1] === "am" && rest[2] === "broadcast") {
  const name = nameIn(rest[rest.length - 1]);
  if (st.files[name]) { st.files[name].id = String(st.next++); write(st); }
  process.stdout.write("Broadcast completed: result=0\\n");
} else if (rest[0] === "shell" && rest[1] === "content" && rest[2] === "query") {
  const where = rest[rest.indexOf("--where") + 1];
  const m = /^_id=(\\d+)$/.exec(where);
  if (m) {
    if (st.foreign && st.foreign.id === m[1]) process.stdout.write(row(st.foreign.id, st.foreign.name, st.foreign.rel));
    else {
      const n = Object.keys(st.files).find((k) => st.files[k].id === m[1]);
      process.stdout.write(n ? row(m[1], n, "Pictures/tallylamp-share/") : "No result found.\\n");
    }
  } else {
    const n = nameIn(where);
    process.stdout.write(n && st.files[n] && st.files[n].id ? row(st.files[n].id, n, "Pictures/tallylamp-share/") : "No result found.\\n");
  }
} else if (rest[0] === "shell" && rest[1] === "pm" && rest[2] === "grant") {
  if (st.failGrant) process.stdout.write("Exception occurred while executing 'grant':\\njava.lang.SecurityException\\n");
} else if (rest[0] === "shell" && rest[1] === "pm" && rest[2] === "revoke") {
  process.stdout.write("Exception occurred while executing 'revoke': permission not granted\\n");
} else if (rest[0] === "shell" && rest[1] === "am" && rest[2] === "start") {
  process.stdout.write(st.failAm ? "Error: Activity class {x/y} does not exist.\\n" : "Starting: Intent { act=android.intent.action.SEND }\\n");
} else if (rest[0] === "shell" && rest[1] === "rm") {
  const name = nameIn(rest[3]); if (name) delete st.files[name]; write(st);
}
`;

    type Harness = {
      call: (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>;
      log: () => string[][];
      state: () => { files: Record<string, unknown> };
      setState: (patch: Record<string, unknown>) => void;
      tmp: string;
    };

    async function withBridge(fn: (h: Harness) => Promise<void>) {
      const tmp = mkdtempSync(path.join(os.tmpdir(), "tallylamp-share-mock-"));
      const logFile = path.join(tmp, "adb.log");
      const stateFile = path.join(tmp, "state.json");
      const mockAdb = path.join(tmp, "adb");
      writeFileSync(mockAdb, MOCK(logFile, stateFile, tmp));
      chmodSync(mockAdb, 0o755);
      const created = await admin("/android-devices", "POST", { name: `Share ${Math.random()}` });
      const { device, token } = created.body as { device: { id: string }; token: string };
      const agent = createAgent({ name: "Share Agent" });
      await admin(`/android-devices/${device.id}/agents/${agent.agent.id}`, "PUT", { access: "control" });
      let child: ChildProcess | undefined;
      try {
        child = spawn(process.execPath, [cli, "android", "--allow-sleep", "--adb", mockAdb], {
          env: { ...process.env, TALLYLAMP_URL: ctx.url, TALLYLAMP_ANDROID_TOKEN: token },
          stdio: ["ignore", "ignore", "ignore"],
        });
        await until(() => androidIsConnected(device.id), "CLI bridge connected");
        const init = await mcp("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "share-test", version: "1" } }, agent.token);
        const headers = { "MCP-Session-Id": init.headers.get("mcp-session-id")! };
        const readState = () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { files: {}, next: 1000000089 });
        await fn({
          call: async (args) =>
            rpcResult((await mcp("tools/call", { name: "tallylamp_android_action", arguments: { deviceId: device.id, ...args } }, agent.token, headers)).body) as never,
          log: () =>
            readFileSync(logFile, "utf8")
              .trim()
              .split("\n")
              .map((l) => JSON.parse(l) as string[])
              .filter((a) => !a.includes("getprop") && !a.includes("wm") && !a.includes("devices")),
          state: readState,
          setState: (patch) => writeFileSync(stateFile, JSON.stringify({ ...readState(), ...patch })),
          tmp,
        });
      } finally {
        child?.kill("SIGTERM");
        rmSync(tmp, { recursive: true, force: true });
      }
    }

    const S = ["-s", "127.0.0.1:5555"];
    const MEDIA = "content://media/external/images/media";
    const DIR = "/sdcard/Pictures/tallylamp-share";
    const IG_PERMS = ["android.permission.READ_MEDIA_IMAGES", "android.permission.CAMERA", "android.permission.RECORD_AUDIO"];
    const flatten = (h: Harness) => h.log().map((a) => a.slice(2).join(" "));

    it("tap with thenKeyevent runs one device shell command", async () => {
      await withBridge(async (h) => {
        assert.ok(!(await h.call({ action: "tap", x: 360, y: 1200, thenKeyevent: "HOME" })).isError);
        assert.ok(!(await h.call({ action: "tap", x: 1, y: 2, thenKeyevent: "BACK", thenDelayMs: 0 })).isError);
        assert.ok(!(await h.call({ action: "tap", x: 3, y: 4 })).isError);
        assert.deepEqual(h.log(), [
          [...S, "shell", "input tap 360 1200; sleep 0.4; input keyevent KEYCODE_HOME"],
          [...S, "shell", "input tap 1 2; sleep 0; input keyevent KEYCODE_BACK"],
          [...S, "shell", "input", "tap", "3", "4"],
        ]);
      });
    });

    it("text turns spaces into %s and keeps < and / inside single quotes", async () => {
      await withBridge(async (h) => {
        assert.ok(!(await h.call({ action: "text", text: "come hang <3" })).isError);
        assert.ok(!(await h.call({ action: "text", text: "https://twitch.tv/moapika" })).isError);
        assert.deepEqual(h.log(), [
          [...S, "shell", "input", "text", "'come%shang%s<3'"],
          [...S, "shell", "input", "text", "'https://twitch.tv/moapika'"],
        ]);
      });
    });

    it("share_media pushes, scans, grants and starts the share activity; cleanup_media undoes it", async () => {
      await withBridge(async (h) => {
        const img = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("jpeg-bytes")]);
        const r = await h.call({ action: "share_media", target: "instagram_story", imageBase64: img.toString("base64") });
        assert.ok(!r.isError, JSON.stringify(r));
        const out = JSON.parse(r.content[0].text!);
        assert.equal(out.target, "instagram_story");
        assert.match(out.mediaId, /^[0-9]+$/);
        const log = h.log();
        const name = (log[1][log[1].length - 1].match(/tl-[0-9a-f]{16}\.jpg/) ?? [])[0];
        assert.ok(name, JSON.stringify(log[1]));
        assert.deepEqual(log[0], [...S, "shell", "mkdir", "-p", DIR]);
        assert.deepEqual([log[1][2], log[1][4]], ["push", `${DIR}/${name}`]);
        assert.deepEqual(log.slice(2), [
          [...S, "shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE", "-d", `file://${DIR}/${name}`],
          [...S, "shell", "content", "query", "--uri", MEDIA, "--projection", "_id:_display_name:relative_path", "--where", `'_display_name='\\''${name}'\\'''`],
          ...IG_PERMS.map((p) => [...S, "shell", "pm", "grant", "com.instagram.android", p]),
          [...S, "shell", "am", "start", "-a", "android.intent.action.SEND", "-t", "image/jpeg", "--eu", "android.intent.extra.STREAM", `${MEDIA}/${out.mediaId}`, "-n", "com.instagram.android/com.instagram.share.handleractivity.StoryShareHandlerActivity"],
        ]);
        // the caller's bytes were pushed, and the bridge's own temp file is gone
        assert.deepEqual(readFileSync(path.join(h.tmp, `pushed-${name}`)), img);
        assert.ok(!existsSync(log[1][3]), "bridge temp file should be deleted");

        const before = h.log().length;
        const c = await h.call({ action: "cleanup_media", target: "instagram_story", mediaId: out.mediaId });
        assert.ok(!c.isError, JSON.stringify(c));
        assert.equal(JSON.parse(c.content[0].text!).mediaId, out.mediaId);
        assert.deepEqual(h.log().slice(before), [
          [...S, "shell", "content", "query", "--uri", MEDIA, "--projection", "_id:_display_name:relative_path", "--where", `_id=${out.mediaId}`],
          ...IG_PERMS.map((p) => [...S, "shell", "pm", "revoke", "com.instagram.android", p]),
          [...S, "shell", "content", "delete", "--uri", `${MEDIA}/${out.mediaId}`],
          [...S, "shell", "rm", "-f", `${DIR}/${name}`],
        ]);
      });
    });

    it("share_media to TikTok uses a PNG mime, its own component and one permission", async () => {
      await withBridge(async (h) => {
        const r = await h.call({ action: "share_media", target: "tiktok_share", imageBase64: makeFakePng(8, 8).toString("base64") });
        assert.ok(!r.isError, JSON.stringify(r));
        const flat = flatten(h);
        assert.ok(flat.some((l) => /^push .* \/sdcard\/Pictures\/tallylamp-share\/tl-[0-9a-f]{16}\.png$/.test(l)));
        assert.equal(flat.filter((l) => l.includes("pm grant")).length, 1);
        assert.ok(flat.includes("shell pm grant com.zhiliaoapp.musically android.permission.READ_MEDIA_IMAGES"));
        assert.ok(flat.some((l) => l.includes("-t image/png") && l.endsWith("-n com.zhiliaoapp.musically/com.ss.android.ugc.aweme.share.SystemShareActivity")));
      });
    });

    it("share_media removes the picture and the grants when am start fails", async () => {
      await withBridge(async (h) => {
        h.setState({ failAm: true });
        const r = await h.call({ action: "share_media", target: "instagram_story", imageBase64: Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]).toString("base64") });
        assert.equal(r.isError, true);
        assert.match(JSON.stringify(r), /am start failed/);
        const flat = flatten(h);
        const after = flat.slice(flat.findIndex((l) => l.startsWith("shell am start")) + 1);
        assert.equal(after.filter((l) => l.startsWith("shell pm revoke com.instagram.android")).length, 3);
        assert.ok(after.some((l) => l.startsWith(`shell content delete --uri ${MEDIA}/`)));
        assert.ok(after.some((l) => /^shell rm -f \/sdcard\/Pictures\/tallylamp-share\/tl-[0-9a-f]{16}\.jpg$/.test(l)));
        assert.deepEqual(h.state().files, {});
      });
    });

    it("share_media fails and cleans up when a permission grant errors", async () => {
      await withBridge(async (h) => {
        h.setState({ failGrant: true });
        const r = await h.call({ action: "share_media", target: "tiktok_share", imageBase64: Buffer.from([0xff, 0xd8, 0xff, 1]).toString("base64") });
        assert.equal(r.isError, true);
        assert.match(JSON.stringify(r), /pm grant/);
        const flat = flatten(h);
        assert.ok(!flat.some((l) => l.startsWith("shell am start")));
        assert.ok(flat.some((l) => l.startsWith("shell pm revoke com.zhiliaoapp.musically")));
        assert.deepEqual(h.state().files, {});
      });
    });

    it("cleanup_media refuses a row that is not ours and changes nothing", async () => {
      await withBridge(async (h) => {
        for (const [id, name, rel] of [
          ["77", "IMG_0001.jpg", "DCIM/Camera/"],
          ["78", "tl-0123456789abcdef.jpg", "DCIM/Camera/"],
          ["79", "tl-0123456789abcdef.jpg.evil", "Pictures/tallylamp-share/"],
        ]) {
          h.setState({ foreign: { id, name, rel } });
          const r = await h.call({ action: "cleanup_media", target: "instagram_story", mediaId: id });
          assert.equal(r.isError, true);
          assert.match(JSON.stringify(r), /refusing to delete/);
        }
        const flat = flatten(h);
        assert.equal(flat.filter((l) => l.startsWith("shell content query")).length, 3);
        assert.ok(!flat.some((l) => /pm revoke|content delete|rm -f/.test(l)));
      });
    });

    it("cleanup_media without mediaId only revokes", async () => {
      await withBridge(async (h) => {
        const r = await h.call({ action: "cleanup_media", target: "tiktok_share" });
        assert.ok(!r.isError, JSON.stringify(r));
        assert.deepEqual(h.log(), [[...S, "shell", "pm", "revoke", "com.zhiliaoapp.musically", "android.permission.READ_MEDIA_IMAGES"]]);
      });
    });

    it("rejects bad share requests before anything reaches adb", async () => {
      await withBridge(async (h) => {
        const gif = await h.call({ action: "share_media", target: "instagram_story", imageBase64: Buffer.from("GIF89a....").toString("base64") });
        assert.equal(gif.isError, true);
        assert.equal((await h.call({ action: "cleanup_media", target: "instagram_story", mediaId: "1; id" })).isError, true);
        assert.deepEqual(h.log(), []);
      });
    });
  });
});
