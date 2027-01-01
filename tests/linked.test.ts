import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { startTestServer, json, type TestCtx } from "./helpers.js";
import { createAgent, DEFAULT_AGENT_SCOPES } from "../src/auth.js";
import { CdpClient, browserWsUrl, listPages } from "../src/cdp.js";
import { resetRateLimits } from "../src/rate-limit.js";
import { getDb, resetDbForTests } from "../src/db.js";
import { dbPath } from "../src/config.js";
import { linkedAccess } from "../src/linked.js";
import { hub } from "../src/events.js";
import { candidates, requestBrowser } from "../src/lending.js";
import { allocatePort } from "../src/chrome.js";
import { startWorker, type WorkerState } from "../src/worker.js";
import { callFileTool, uploadPaths } from "../src/mcp-files.js";
import { connectStorage, disconnectStorage } from "../src/storage.js";
import { BUCKET_KEYS, fakeBucket } from "./stores.js";

let ctx: TestCtx;

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  json(`${ctx.url}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

type Call = { method: string; params: Record<string, unknown> };

/**
 * A scripted stand-in for the extension. It answers the way chrome.debugger would for the
 * handful of methods Puppeteer needs to believe a page exists, and records every call, so a
 * test can assert on what the server actually asked the person's browser to do.
 */
class FakeExtension {
  readonly calls: Call[] = [];
  /** A test can execute a command but withhold its reply to model uncertain delivery. */
  intercept?: (call: Call) => boolean;
  readonly tabs = new Map<number, { targetId: string; url: string; title: string }>();
  closed: Promise<number>;
  /** What the server told it without being asked, newest last. */
  readonly told: Array<Record<string, any>> = [];
  /** The call being handled, for an `intercept` that answers it itself. */
  lastId = 0;
  private nextTab = 100;
  private asked = 0;

  private constructor(private readonly ws: WebSocket) {
    this.closed = new Promise((r) => ws.once("close", (code) => r(code)));
    ws.on("message", (raw) => this.onMessage(JSON.parse(String(raw))));
  }

  static async connect(token: string, tabs: Array<[number, string, string]> = [], about: Record<string, unknown> = {}): Promise<FakeExtension> {
    const ws = new WebSocket(`${ctx.url.replace("http", "ws")}/api/v1/links/connect`);
    await new Promise<void>((resolve, reject) => ws.once("open", () => resolve()).once("error", reject));
    const ext = new FakeExtension(ws);
    for (const [tabId, url, title] of tabs) ext.tabs.set(tabId, { targetId: `TARGET${tabId}`, url, title });
    const welcomed = new Promise<boolean>((resolve) => {
      ws.on("message", (raw) => JSON.parse(String(raw)).event === "welcome" && resolve(true));
      ws.once("close", () => resolve(false));
    });
    ws.send(JSON.stringify({ event: "hello", token, product: "Chrome/140.0.0.0", userAgent: "Mozilla/5.0 Test", ...about, tabs: [...ext.tabs].map(([tabId, t]) => ext.wire(tabId, t)) }));
    if (!(await welcomed)) throw new Error("rejected");
    return ext;
  }

  private wire(tabId: number, t: { targetId: string; url: string; title: string }) {
    return { tabId, info: { targetId: t.targetId, type: "page", url: t.url, title: t.title, browserContextId: "CTX" } };
  }

  emit(msg: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(msg));
  }

  share(tabId: number, url: string, title: string): void {
    const t = { targetId: `TARGET${tabId}`, url, title };
    this.tabs.set(tabId, t);
    this.emit({ event: "tab.shared", tab: this.wire(tabId, t) });
  }

  unshare(tabId: number, reason = "stopped by the person"): void {
    this.tabs.delete(tabId);
    this.emit({ event: "tab.unshared", tabId, reason });
  }

  close(): void {
    this.ws.close();
  }

  /** The person pressing something in the panel that needs the server. */
  async ask(method: string, params: Record<string, unknown>): Promise<any> {
    const ask = ++this.asked;
    this.emit({ ask, method, params });
    for (let i = 0; i < 100; i++) {
      const answer = this.told.find((m) => m.event === "answer" && m.ask === ask);
      if (answer?.error) throw new Error(answer.error);
      if (answer) return answer.result;
      await sleep(10);
    }
    throw new Error("no answer");
  }

  /** The names of the files it was last told are waiting. */
  async waiting(): Promise<string[]> {
    await sleep(30);
    return this.told.filter((m) => m.event === "files").at(-1)?.waiting.map((f: { name: string }) => f.name);
  }

  private onMessage(msg: { id?: number; method?: string; params?: Record<string, unknown>; event?: string }): void {
    if (msg.event) this.told.push(msg);
    if (typeof msg.id !== "number" || !msg.method) return;
    const params = msg.params ?? {};
    this.lastId = msg.id;
    const call = { method: msg.method === "cdp" ? `cdp:${String(params.method)}` : msg.method, params };
    this.calls.push(call);
    if (this.intercept?.(call)) return;
    const reply = (result: unknown) => this.emit({ id: msg.id, result });
    if (msg.method === "tabs.create") {
      const tabId = this.nextTab++;
      // Shared BEFORE the reply: the server resolves the new target from its tab map.
      this.share(tabId, String(params.url), "New tab");
      return reply({ tabId });
    }
    if (msg.method === "tabs.close") {
      this.unshare(Number(params.tabId), "closed");
      return reply({});
    }
    if (msg.method === "unshare.all") {
      for (const tabId of [...this.tabs.keys()]) this.unshare(tabId, String(params.reason));
      return reply({});
    }
    if (msg.method === "window.get") return reply({ windowId: 7, bounds: { left: 0, top: 0, width: 1280, height: 800, windowState: "normal" } });
    if (msg.method !== "cdp") return this.emit({ id: msg.id, error: `unknown method ${msg.method}` });
    const tab = this.tabs.get(Number(params.tabId));
    if (!tab) return this.emit({ id: msg.id, error: "tab is not shared" });
    const frame = { id: tab.targetId, loaderId: "L1", url: tab.url, domainAndRegistry: "", securityOrigin: new URL(tab.url).origin, mimeType: "text/html", secureContextType: "Secure", crossOriginIsolatedContextType: "NotIsolated", gatedAPIFeatures: [] };
    switch (params.method) {
      case "Page.getFrameTree":
        return reply({ frameTree: { frame } });
      case "Page.addScriptToEvaluateOnNewDocument":
        return reply({ identifier: "1" });
      case "Page.createIsolatedWorld":
        return reply({ executionContextId: 2 });
      case "Page.getNavigationHistory":
        return reply({ currentIndex: 0, entries: [{ id: 1, url: tab.url, userTypedURL: tab.url, title: tab.title, transitionType: "typed" }] });
      case "Page.captureScreenshot":
        return reply({ data: Buffer.from("jpeg-bytes").toString("base64") });
      case "Target.getTargetInfo":
        return reply({ targetInfo: { targetId: tab.targetId, type: "page", url: tab.url, title: tab.title, attached: true } });
      default:
        return reply({});
    }
  }
}

async function pair(access: { agentIds?: string[]; anyAgent?: boolean } = {}, name = "Work laptop"): Promise<{ token: string; browserId: string; userCode: string }> {
  // Starting a pairing is limited to a burst of five per address, and this file is one address.
  resetRateLimits();
  const started = await post("/api/v1/links/pair", { deviceName: name });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const { deviceCode, userCode } = started.body as { deviceCode: string; userCode: string };
  const approved = await post(`/api/v1/links/pair/${userCode}/approve`, access, { Cookie: ctx.cookie, Origin: ctx.url });
  assert.equal(approved.status, 201, JSON.stringify(approved.body));
  const polled = await post("/api/v1/links/pair/poll", { deviceCode });
  const body = polled.body as { state: string; token: string; browserId: string };
  assert.equal(body.state, "approved");
  return { token: body.token, browserId: body.browserId, userCode };
}

const view = async (id: string) =>
  ((await json(`${ctx.url}/api/v1/browsers/${id}`, { headers: { Cookie: ctx.cookie } })).body as { browser: Record<string, any> }).browser;

describe("linked browsers", () => {
  before(async () => { ctx = await startTestServer(); });
  after(async () => ctx.close());

  it("pairs by device flow: the code opens nothing, approval is admin-only, the token is collected once", async () => {
    const started = await post("/api/v1/links/pair", { deviceName: "Rafael's Brave" });
    assert.equal(started.headers.get("access-control-allow-origin"), "*");
    const { deviceCode, userCode } = started.body as { deviceCode: string; userCode: string };
    assert.match(userCode, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);

    assert.deepEqual((await post("/api/v1/links/pair/poll", { deviceCode })).body, { state: "pending" });
    // The user code is what gets read aloud and typed. It must not work as the device secret.
    assert.deepEqual((await post("/api/v1/links/pair/poll", { deviceCode: userCode })).body, { state: "expired" });

    assert.equal((await post(`/api/v1/links/pair/${userCode}/approve`, {})).status, 401);
    const asAgent = await post(`/api/v1/links/pair/${userCode}/approve`, {}, { Authorization: `Bearer ${ctx.agentToken}` });
    assert.equal(asAgent.status, 403);

    // Typed sloppily, as people do.
    const sloppy = userCode.toLowerCase().replace("-", " ");
    const seen = await json(`${ctx.url}/api/v1/links/pair/${encodeURIComponent(sloppy)}`, { headers: { Cookie: ctx.cookie } });
    assert.equal((seen.body as { pairing: { deviceName: string } }).pairing.deviceName, "Rafael's Brave");

    const approved = await post(`/api/v1/links/pair/${userCode}/approve`, {}, { Cookie: ctx.cookie, Origin: ctx.url });
    assert.equal(approved.status, 201);
    assert.equal((await post(`/api/v1/links/pair/${userCode}/approve`, {}, { Cookie: ctx.cookie, Origin: ctx.url })).status, 409);

    const first = (await post("/api/v1/links/pair/poll", { deviceCode })).body as { state: string; token: string };
    assert.equal(first.state, "approved");
    assert.match(first.token, /^tl_ln_/);
    assert.deepEqual((await post("/api/v1/links/pair/poll", { deviceCode })).body, { state: "expired" });
    // A link token is for the link socket and nothing else.
    assert.equal((await json(`${ctx.url}/api/v1/browsers`, { headers: { Authorization: `Bearer ${first.token}` } })).status, 401);
  });

  it("a denied pairing tells the extension so", async () => {
    const { deviceCode, userCode } = (await post("/api/v1/links/pair", {})).body as { deviceCode: string; userCode: string };
    await post(`/api/v1/links/pair/${userCode}/deny`, {}, { Cookie: ctx.cookie, Origin: ctx.url });
    assert.deepEqual((await post("/api/v1/links/pair/poll", { deviceCode })).body, { state: "denied" });
  });

  it("is offline, not crashed, until its extension dials in; then shows what is shared", async () => {
    const { token, browserId } = await pair();
    let b = await view(browserId);
    assert.equal(b.kind, "linked");
    assert.equal(b.link.online, false);
    await assert.rejects(ctx.browsers.ensureRunning(browserId), /linked browser and it is offline.*Tallylamp extension/);
    assert.equal((await view(browserId)).status, "stopped");

    await assert.rejects(FakeExtension.connect("tl_ln_not-a-real-token"), /rejected/);

    const ext = await FakeExtension.connect(token, [[1, "https://example.test/inbox", "Inbox"]]);
    b = await view(browserId);
    assert.equal(b.link.online, true);
    assert.deepEqual(b.link.sharedTabs, [{ url: "https://example.test/inbox", title: "Inbox" }]);
    assert.equal(JSON.stringify(b).includes("token"), false, "the link view must never carry token material");

    const rt = await ctx.browsers.ensureRunning(browserId);
    const pages = await listPages(rt.cdpUrl);
    assert.deepEqual(pages.map((p) => [p.url, p.webSocketDebuggerUrl]), [["https://example.test/inbox", undefined]]);

    ext.close();
    await ext.closed;
    await sleep(50);
    b = await view(browserId);
    assert.equal(b.status, "stopped");
    assert.equal(b.link.online, false);
  });

  it("refuses what needs a Chrome it launched, and does not count against the fleet cap", async () => {
    const { token, browserId } = await pair();
    const admin = { type: "admin", id: "admin", name: "Administrator", scopes: ["*"] } as const;
    for (const attempt of [
      () => ctx.browsers.setLendable(browserId, true, admin),
      () => ctx.browsers.updateProxy(browserId, { server: "http://proxy.test:8080" }, admin),
      () => ctx.browsers.updateExtensions(browserId, true, admin),
    ]) assert.throws(attempt, /not available on a linked browser/);
    await assert.rejects(ctx.browsers.saveProfile(browserId, admin), /not available on a linked browser/);
    const tunnel = await post(`/api/v1/browsers/${browserId}/tunnels`, { port: 3000 }, { Cookie: ctx.cookie, Origin: ctx.url });
    assert.match(JSON.stringify(tunnel.body), /not available on a linked browser/);

    const ext = await FakeExtension.connect(token, [[1, "https://example.test/", "Example"]]);
    await ctx.browsers.ensureRunning(browserId);
    const managed = [];
    // TALLYLAMP_MAX_BROWSERS is 4 in the harness. All four still start beside the linked one.
    for (let i = 0; i < 4; i++) {
      const row = (await ctx.browsers.create({ principal: admin, via: "dashboard", name: `managed-${i}` }));
      await ctx.browsers.ensureRunning(row.id);
      managed.push(row.id);
    }
    for (const id of managed) await ctx.browsers.destroy(id, admin);
    ext.close();
    await ext.closed;
  });

  it("is never stopped for being idle: the person ends a share, not the clock", async () => {
    const { token, browserId } = await pair();
    const ext = await FakeExtension.connect(token, [[1, "https://example.test/", "Example"]]);
    await ctx.browsers.ensureRunning(browserId);
    // Last used an hour ago, past every idle limit. (A limit of 0 turns the reaper off, so 1 s.)
    getDb().prepare(`UPDATE browsers SET last_activity_at = ? WHERE id = ?`).run(new Date(Date.now() - 3_600_000).toISOString(), browserId);
    process.env.TALLYLAMP_IDLE_TTL_SEC = "1";
    try {
      await ctx.browsers.reapIdle();
      assert.equal((await view(browserId)).status, "running");
      assert.equal(ext.calls.some((c) => c.method === "unshare.all"), false, "an idle sweep must not hand back the person's tabs");
      assert.equal(ext.tabs.size, 1);
    } finally {
      delete process.env.TALLYLAMP_IDLE_TTL_SEC;
    }
    ext.close();
    await ext.closed;
  });

  it("gives each CDP client its own session on one shared attachment, and tears down on unshare", async () => {
    const { token, browserId } = await pair();
    const ext = await FakeExtension.connect(token, [[1, "https://example.test/a", "A"]]);
    const rt = await ctx.browsers.ensureRunning(browserId);
    const wsUrl = await browserWsUrl(rt.cdpUrl);

    const open = async () => {
      const events: Array<{ method: string; sessionId?: string; params: Record<string, unknown> }> = [];
      const cdp = new CdpClient(wsUrl);
      cdp.onEvent = (method, params, sessionId) => events.push({ method, params, sessionId });
      await cdp.connect();
      return { cdp, events };
    };
    const a = await open();
    const b = await open();

    // The viewer's path: no `tab` targets unless a filter asks for them.
    const { targetInfos } = (await a.cdp.send("Target.getTargets")) as { targetInfos: Array<{ type: string; targetId: string }> };
    assert.deepEqual(targetInfos.map((t) => [t.type, t.targetId]), [["page", "TARGET1"]]);
    const sa = ((await a.cdp.send("Target.attachToTarget", { targetId: "TARGET1", flatten: true })) as { sessionId: string }).sessionId;
    const sb = ((await b.cdp.send("Target.attachToTarget", { targetId: "TARGET1", flatten: true })) as { sessionId: string }).sessionId;
    assert.notEqual(sa, sb);

    await a.cdp.send("Page.enable", {}, sa);
    assert.deepEqual(ext.calls.at(-1), { method: "cdp:Page.enable", params: { tabId: 1, method: "Page.enable", params: {} } });

    ext.emit({ event: "cdp", tabId: 1, method: "Page.loadEventFired", params: { timestamp: 1 } });
    // A frame that arrived for a tab nobody shared is dropped, not routed.
    ext.emit({ event: "cdp", tabId: 999, method: "Page.loadEventFired", params: { timestamp: 2 } });
    await sleep(50);
    assert.deepEqual(a.events.filter((e) => e.method === "Page.loadEventFired").map((e) => e.sessionId), [sa]);
    assert.deepEqual(b.events.filter((e) => e.method === "Page.loadEventFired").map((e) => e.sessionId), [sb]);

    // A person's own window: never closed, never resized, on the agent's say-so.
    await assert.rejects(a.cdp.send("Browser.close"), /not available on a linked browser/);
    await assert.rejects(a.cdp.send("Browser.setWindowBounds", { windowId: 7, bounds: { width: 400 } }, sa), /Use emulate/);
    assert.equal(((await a.cdp.send("Browser.getWindowForTarget", {}, sa)) as { windowId: number }).windowId, 7);
    assert.equal(ext.calls.some((c) => c.method.startsWith("cdp:Browser.")), false);

    ext.unshare(1);
    await sleep(50);
    assert.deepEqual(a.events.filter((e) => e.method === "Target.detachedFromTarget").map((e) => e.params.sessionId), [sa]);
    await assert.rejects(a.cdp.send("Page.reload", {}, sa), /no session with that id/);
    await assert.rejects(a.cdp.send("Target.attachToTarget", { targetId: "TARGET1" }), /not shared with Tallylamp/);

    await a.cdp.close();
    await b.cdp.close();
    ext.close();
    await ext.closed;
  });

  it("announces a child frame once per client, to the session that asked for children", async () => {
    // chrome-devtools-mcp keeps a second session on every page. Puppeteer keys a child by its
    // session id alone, so a frame announced under both replaced the session object its frame
    // was bound to, and the next snapshot waited on the old one until it timed out.
    const { token, browserId } = await pair();
    const ext = await FakeExtension.connect(token, [[1, "https://example.test/a", "A"]]);
    const rt = await ctx.browsers.ensureRunning(browserId);
    const events: Array<{ method: string; sessionId?: string; params: Record<string, unknown> }> = [];
    const cdp = new CdpClient(await browserWsUrl(rt.cdpUrl));
    cdp.onEvent = (method, params, sessionId) => events.push({ method, params, sessionId });
    await cdp.connect();
    const main = ((await cdp.send("Target.attachToTarget", { targetId: "TARGET1", flatten: true })) as { sessionId: string }).sessionId;
    const extra = ((await cdp.send("Target.attachToTarget", { targetId: "TARGET1", flatten: true })) as { sessionId: string }).sessionId;
    await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, main);

    const child = { sessionId: "CHILD1", targetInfo: { targetId: "FRAME1", type: "iframe", url: "" }, waitingForDebugger: true };
    ext.emit({ event: "cdp", tabId: 1, method: "Target.attachedToTarget", params: child });
    ext.emit({ event: "cdp", tabId: 1, sessionId: "CHILD1", method: "Page.frameNavigated", params: { frame: { id: "FRAME1", url: "https://pay.example.test/" } } });
    ext.emit({ event: "cdp", tabId: 1, method: "Page.loadEventFired", params: { timestamp: 1 } });
    ext.emit({ event: "cdp", tabId: 1, method: "Target.detachedFromTarget", params: { sessionId: "CHILD1", targetId: "FRAME1" } });
    await sleep(50);
    // Target.* events here are about the child, not the two page sessions announced above.
    const on = (method: string) => events.filter((e) => e.method === method && (!method.startsWith("Target.") || String(e.params.sessionId).startsWith("CHILD"))).map((e) => e.sessionId);
    assert.deepEqual(on("Target.attachedToTarget"), [main]);
    assert.deepEqual(on("Page.frameNavigated"), ["CHILD1"]);
    assert.deepEqual(on("Target.detachedFromTarget"), [main]);
    // Everything else on the page still reaches both sessions, as it did.
    assert.deepEqual(on("Page.loadEventFired").sort(), [main, extra].sort());

    // A session asking later, while another on the same client already has the children, is
    // not handed them a second time.
    ext.emit({ event: "cdp", tabId: 1, method: "Target.attachedToTarget", params: { ...child, sessionId: "CHILD2", targetInfo: { ...child.targetInfo, targetId: "FRAME2" } } });
    await sleep(50);
    await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, extra);
    await sleep(50);
    assert.deepEqual(on("Target.attachedToTarget"), [main, main]);

    await cdp.close();
    ext.close();
    await ext.closed;
  });

  it("announces the page a shared tab is showing once per change, not once per poll", async () => {
    const { token, browserId } = await pair();
    const ext = await FakeExtension.connect(token, [[1, "https://example.test/a", "A"]]);
    const seen: string[] = [];
    const onEvent = (ev: { type: string; browserId?: string; payload: { url?: string } }) => {
      if (ev.type === "browser.url_changed" && ev.browserId === browserId) seen.push(String(ev.payload.url));
    };
    hub.on("event", onEvent);
    try {
      await ctx.browsers.ensureRunning(browserId);
      for (let i = 0; i < 3; i++) await ctx.browsers.refreshPageInfo(browserId);
      await sleep(50);
      // Starting reports the page once. Polling it again while nothing moved reports nothing.
      assert.deepEqual(seen, ["https://example.test/a"]);
      ext.emit({ event: "tab.updated", tabId: 1, url: "https://example.test/b", title: "B" });
      await sleep(50);
      for (let i = 0; i < 3; i++) await ctx.browsers.refreshPageInfo(browserId);
      assert.deepEqual(seen, ["https://example.test/a", "https://example.test/b"]);
      const row = getDb().prepare("SELECT current_url FROM browsers WHERE id = ?").get(browserId) as { current_url: string };
      assert.equal(row.current_url, "https://example.test/b");
    } finally {
      hub.off("event", onEvent);
    }
    ext.close();
    await ext.closed;
  });

  it("turns off a domain when the last client using it has gone, and not before", async () => {
    const { token, browserId } = await pair();
    const ext = await FakeExtension.connect(token, [[1, "https://example.test/a", "A"]]);
    const rt = await ctx.browsers.ensureRunning(browserId);
    const wsUrl = await browserWsUrl(rt.cdpUrl);

    const open = async () => {
      const cdp = new CdpClient(wsUrl);
      await cdp.connect();
      const sid = ((await cdp.send("Target.attachToTarget", { targetId: "TARGET1", flatten: true })) as { sessionId: string }).sessionId;
      return { cdp, sid };
    };
    const a = await open();
    const b = await open();

    await a.cdp.send("Network.enable", {}, a.sid);
    await a.cdp.send("Page.enable", {}, a.sid);
    await a.cdp.send("Runtime.enable", {}, a.sid);
    await a.cdp.send("Runtime.disable", {}, a.sid);
    await b.cdp.send("Network.enable", {}, b.sid);
    const disables = () => ext.calls.filter((c) => c.method.endsWith(".disable")).map((c) => c.method);
    assert.deepEqual(disables(), ["cdp:Runtime.disable"]);

    // The debugger attachment is shared, so only what this client alone had on goes off. Taking
    // Network with it would take the other client's events too.
    await a.cdp.close();
    await sleep(50);
    assert.deepEqual(disables(), ["cdp:Runtime.disable", "cdp:Page.disable"]);

    await b.cdp.close();
    await sleep(50);
    // Runtime is not turned off twice: the client that enabled it had already disabled it.
    assert.deepEqual(disables(), ["cdp:Runtime.disable", "cdp:Page.disable", "cdp:Network.disable"]);

    ext.close();
    await ext.closed;
  });

  /** One more CDP client on tab 1, with a readable log of the scripting and debugger events it got. */
  const joinTab = async (browserId: string) => {
    const rt = await ctx.browsers.ensureRunning(browserId);
    const heard: string[] = [];
    const cdp = new CdpClient(await browserWsUrl(rt.cdpUrl));
    cdp.onEvent = (method, params, sessionId) => {
      const p = params as { context?: { id: number }; args?: Array<{ value: string }>; url?: string; sourceMapURL?: string; sessionId?: string };
      const where = sessionId === "CHILD1" ? "in the frame, " : "";
      if (method === "Runtime.executionContextCreated") heard.push(`${where}context ${p.context!.id}`);
      if (method === "Runtime.consoleAPICalled") heard.push(`${where}says ${p.args![0]!.value}`);
      if (method === "Debugger.scriptParsed") heard.push(`script ${p.url}${p.sourceMapURL ? ` with ${p.sourceMapURL}` : ""}`);
      if (method === "Target.attachedToTarget" && p.sessionId === "CHILD1") heard.push("a frame");
    };
    await cdp.connect();
    const sid = ((await cdp.send("Target.attachToTarget", { targetId: "TARGET1", flatten: true })) as { sessionId: string }).sessionId;
    return { cdp, sid, heard: () => heard.splice(0) };
  };
  const context = (id: number) => ({ context: { id, uniqueId: `u${id}`, origin: "https://example.test", name: "" } });
  const says = (value: string) => ({ type: "log", args: [{ type: "string", value }], executionContextId: 1 });
  let scripts = 0;
  const script = (url: string, sourceMapURL = "") => ({ scriptId: String(++scripts), url, sourceMapURL, stackTrace: { callFrames: [] } });

  it("tells a second client on a tab what the page already had, once", async () => {
    // Chrome says these once per attachment, and every client is behind the same one. The second
    // agent on a tab could read it, but its clicks waited for a context it had never heard of,
    // and an error on the page reached it without a stack trace.
    const { token, browserId } = await pair();
    const ext = await FakeExtension.connect(token, [[1, "https://example.test/a", "A"]]);
    const emit = async (...events: Array<[method: string, params: Record<string, unknown>]>) => {
      for (const [method, params] of events) ext.emit({ event: "cdp", tabId: 1, method, params });
      await sleep(50);
    };
    const a = await joinTab(browserId), b = await joinTab(browserId);
    for (const domain of ["Runtime", "Debugger"]) await a.cdp.send(`${domain}.enable`, {}, a.sid);
    await emit(["Runtime.executionContextCreated", context(1)], ["Runtime.executionContextCreated", context(2)],
      ["Runtime.executionContextDestroyed", { executionContextId: 2 }],
      ["Debugger.scriptParsed", script("app.js", "app.js.map")], ["Debugger.scriptParsed", script("dev.js", `data:${"x".repeat(5000)}`)],
      ["Debugger.scriptParsed", script("pptr:evaluate")], ["Debugger.scriptParsed", script("")]);
    assert.equal(a.heard().length, 6, "the first hears all of it as it happens");
    assert.deepEqual(b.heard(), [], "it has turned nothing on");

    await b.cdp.send("Runtime.enable", {}, b.sid);
    assert.deepEqual(b.heard(), ["context 1"], "what is still there, before the reply");
    await b.cdp.send("Debugger.enable", {}, b.sid);
    assert.deepEqual(b.heard(), ["script app.js with app.js.map", "script dev.js"], "the page's own, without a map of any size");
    await b.cdp.send("Runtime.enable", {}, b.sid);
    await emit(["Runtime.consoleAPICalled", says("late")]);
    assert.deepEqual([a.heard(), b.heard()], [["says late"], ["says late"]], "nothing twice, to either");

    // A new document. What the old one had went with it.
    await emit(["Runtime.executionContextsCleared", {}], ["Runtime.executionContextCreated", context(3)], ["Debugger.scriptParsed", script("next.js")]);
    a.heard(); b.heard();
    const c = await joinTab(browserId);
    for (const domain of ["Runtime", "Debugger"]) await c.cdp.send(`${domain}.enable`, {}, c.sid);
    assert.deepEqual(c.heard(), ["context 3", "script next.js"]);

    // One client turning a domain off must not silence the others.
    await a.cdp.send("Runtime.disable", {}, a.sid);
    await emit(["Runtime.consoleAPICalled", says("still here")]);
    assert.deepEqual([a.heard(), b.heard(), c.heard()], [[], ["says still here"], ["says still here"]]);
    assert.equal(ext.calls.some((call) => call.method === "cdp:Runtime.disable"), false);

    for (const client of [a, b, c]) await client.cdp.close();
    ext.close();
    await ext.closed;
  });

  it("passes on the frames a page already has, which Chrome announces before it answers", async () => {
    const { token, browserId } = await pair();
    const ext = await FakeExtension.connect(token, [[1, "https://example.test/a", "A"]]);
    const frame = { sessionId: "CHILD1", targetInfo: { targetId: "FRAME1", type: "iframe", url: "https://pay.example.test/" }, waitingForDebugger: false };
    ext.intercept = (call) => {
      if (call.method === "cdp:Target.setAutoAttach") ext.emit({ event: "cdp", tabId: 1, method: "Target.attachedToTarget", params: frame });
      return false;
    };
    const attach = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
    const a = await joinTab(browserId), b = await joinTab(browserId);
    await a.cdp.send("Target.setAutoAttach", attach, a.sid);
    assert.deepEqual(a.heard(), ["a frame"]);
    assert.deepEqual(b.heard(), []);

    // The second client gets the frame when it asks, and the frame's contexts like the page's.
    await b.cdp.send("Target.setAutoAttach", attach, b.sid);
    await a.cdp.send("Runtime.enable", {}, "CHILD1");
    ext.emit({ event: "cdp", tabId: 1, sessionId: "CHILD1", method: "Runtime.executionContextCreated", params: context(5) });
    await sleep(50);
    await b.cdp.send("Runtime.enable", {}, "CHILD1");
    assert.deepEqual([a.heard(), b.heard()], [["in the frame, context 5"], ["a frame", "in the frame, context 5"]]);

    // It stays attached until nobody wants the page's frames any more.
    const stops = () => ext.calls.filter((c) => c.method === "cdp:Target.setAutoAttach" && (c.params.params as { autoAttach: boolean }).autoAttach === false).length;
    await a.cdp.close();
    await sleep(50);
    assert.equal(stops(), 0);
    await b.cdp.close();
    await sleep(50);
    assert.equal(stops(), 1);
    ext.close();
    await ext.closed;
  });

  it("drives a shared tab through the real chrome-devtools-mcp bridge", async () => {
    const owner = createAgent({ name: "Linked driver", scopes: [...DEFAULT_AGENT_SCOPES], maxBrowsers: 1 });
    const { token, browserId } = await pair({ agentIds: [owner.agent.id] }, "Driver's Chrome");
    const ext = await FakeExtension.connect(token, [[1, "https://example.test/dashboard", "Dashboard"]]);

    const rpc = (method: string, params: unknown, extra: Record<string, string> = {}) =>
      json(`${ctx.url}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${owner.token}`, Accept: "application/json, text/event-stream", "Content-Type": "application/json", "MCP-Protocol-Version": "2025-11-25", ...extra },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
    const init = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "linked-test", version: "1" } });
    const session = { "MCP-Session-Id": init.headers.get("mcp-session-id")! };
    const call = async (name: string, args = {}) => {
      const res = await rpc("tools/call", { name, arguments: args }, session);
      const line = String(res.body).split("\n").find((l) => l.trim().startsWith("data:"));
      const result = (typeof res.body === "object" && res.body ? (res.body as any).result : JSON.parse(line!.trim().slice(5)).result) as { isError?: boolean; content: Array<{ text: string }> };
      return { isError: Boolean(result.isError), text: result.content.map((c) => c.text).join("\n") };
    };

    const listed = await call("tallylamp_list_browsers");
    assert.match(listed.text, /Driver's Chrome/);
    assert.match(listed.text, /"kind":\s*"linked"/);

    const used = await call("tallylamp_use_browser", { browserId });
    assert.equal(used.isError, false, used.text);

    // Puppeteer's connect() has to complete against the shim for this to return at all: it
    // blocks until every announced target is attached, which is the tab -> page handshake.
    const pages = await call("list_pages");
    assert.equal(pages.isError, false, pages.text);
    assert.match(pages.text, /example\.test\/dashboard/);
    assert.ok(ext.calls.some((c) => c.method === "cdp:Page.getFrameTree"), "Puppeteer never reached the page session");

    // Puppeteer opens about:blank and then navigates. The scripted peer fires no load events,
    // so the tool itself reports a navigation timeout; what matters here is what the person's
    // browser was asked to do, and that the new tab was shared and driven, not the old one.
    const opened = await call("new_page", { url: "https://example.test/new", timeout: 1500 });
    assert.ok(ext.calls.some((c) => c.method === "tabs.create"), opened.text);
    const navigated = ext.calls.find((c) => c.method === "cdp:Page.navigate");
    assert.equal(navigated?.params.tabId, 100, opened.text);
    assert.equal((navigated?.params.params as { url: string }).url, "https://example.test/new");

    // Stopping from Tallylamp hands every tab back, so Chrome's debugging bar comes down.
    await call("tallylamp_stop_browser", { browserId });
    assert.ok(ext.calls.some((c) => c.method === "unshare.all"));
    assert.equal(ext.tabs.size, 0);
    ext.close();
    await ext.closed;
  });

  it("offloads linked sessions independently and recovers worker loss without replaying a mutation", { timeout: 45_000 }, async () => {
    const admin = { type: "admin", id: "admin", name: "Administrator", scopes: ["*"] } as const;
    const dataDir = mkdtempSync(path.join(os.tmpdir(), "tallylamp-linked-worker-"));
    const port = await allocatePort();
    const workerUrl = `http://127.0.0.1:${port}`;
    let worker: Awaited<ReturnType<typeof startWorker>> | undefined;
    let workerClosed = false;
    let ext: FakeExtension | undefined;
    const sessions: Array<{ close(): Promise<void> }> = [];
    const oldPlacement = process.env.TALLYLAMP_PLACEMENT;
    process.env.TALLYLAMP_PLACEMENT = "overflow";
    const waitFor = async (check: () => Promise<boolean>) => {
      for (let n = 0; n < 240; n++) {
        if (await check()) return;
        await sleep(25);
      }
      assert.fail("linked worker did not reach the expected state");
    };
    try {
      worker = await startWorker({
        dataDir, host: "127.0.0.1", port, selfUrl: workerUrl, name: "linked-control-worker",
        join: ctx.browsers.workers.createJoinToken(admin).token,
      });
      await ctx.browsers.workers.poll();
      const state = async () => (await (await fetch(`${workerUrl}/worker/v1/state`, {
        headers: { Authorization: `Bearer ${worker!.identity.secret}` },
      })).json()) as WorkerState;
      const first = createAgent({ name: "First linked worker session", scopes: [...DEFAULT_AGENT_SCOPES] });
      const { token, browserId } = await pair({ agentIds: [first.agent.id] }, "Offloaded laptop");
      ext = await FakeExtension.connect(token, [
        [1, "https://example.test/first", "First"],
        [2, "https://example.test/second", "Second"],
      ]);
      const open = async (agentToken: string) => {
        const rpc = (method: string, params: unknown, extra: Record<string, string> = {}) =>
          json(`${ctx.url}/mcp`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${agentToken}`, Accept: "application/json, text/event-stream",
              "Content-Type": "application/json", "MCP-Protocol-Version": "2025-11-25", ...extra,
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          });
        const init = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "linked-worker", version: "1" } });
        const headers = { "MCP-Session-Id": init.headers.get("mcp-session-id")! };
        const session = {
          async call(name: string, args: Record<string, unknown> = {}) {
            const response = await rpc("tools/call", { name, arguments: args }, headers);
            const line = String(response.body).split("\n").find((value) => value.trim().startsWith("data:"));
            const message = typeof response.body === "object" && response.body ? response.body : JSON.parse(line!.trim().slice(5));
            const result = (message as any).result;
            return {
              isError: Boolean((message as any).error || result?.isError),
              text: result ? (result.content ?? []).map((item: { text?: string }) => item.text ?? "").join("\n") : JSON.stringify(message),
            };
          },
          async close() {
            await json(`${ctx.url}/mcp`, { method: "DELETE", headers: { Authorization: `Bearer ${agentToken}`, ...headers } });
          },
        };
        sessions.push(session);
        return session;
      };
      const a = await open(first.token);
      const b = await open(first.token);
      for (const session of [a, b]) {
        const bound = await session.call("tallylamp_use_browser", { browserId });
        assert.equal(bound.isError, false, bound.text);
      }
      assert.equal(ctx.browsers.row(browserId).worker_id, null, "the worker never owns the person's Chrome or profile");
      assert.equal((await state()).browsers.length, 0);
      assert.equal((await state()).linkedBridges?.length, 2, "each session has its own worker bridge");
      const pages = (await a.call("list_pages")).text;
      const firstPage = Number(/(\d+): https:\/\/example\.test\/first/.exec(pages)?.[1]);
      const secondPage = Number(/(\d+): https:\/\/example\.test\/second/.exec(pages)?.[1]);
      assert.ok(Number.isFinite(firstPage) && Number.isFinite(secondPage), pages);
      assert.equal((await a.call("select_page", { pageId: firstPage })).isError, false);
      assert.equal((await b.call("select_page", { pageId: secondPage })).isError, false);
      assert.match((await a.call("list_pages")).text, /\d+: https:\/\/example\.test\/first \[selected\]/);
      assert.match((await b.call("list_pages")).text, /\d+: https:\/\/example\.test\/second \[selected\]/);

      const cut = await json(`${ctx.url}/api/v1/browsers/${browserId}/access`, {
        method: "PUT", headers: { "Content-Type": "application/json", Cookie: ctx.cookie, Origin: ctx.url },
        body: JSON.stringify({ agentIds: [] }),
      });
      assert.equal(cut.status, 200);
      await waitFor(async () => (await state()).linkedBridges?.length === 0);
      assert.equal((await b.call("list_pages")).isError, true, "revoked session cannot restore a remote bridge");
      const restored = await json(`${ctx.url}/api/v1/browsers/${browserId}/access`, {
        method: "PUT", headers: { "Content-Type": "application/json", Cookie: ctx.cookie, Origin: ctx.url },
        body: JSON.stringify({ agentIds: [first.agent.id] }),
      });
      assert.equal(restored.status, 200);
      assert.equal((await a.call("tallylamp_use_browser", { browserId })).isError, false, "restored access can create a remote bridge");
      assert.equal((await state()).linkedBridges?.length, 1);

      const navigated = "https://example.test/changed-once";
      ext.intercept = (call) => {
        if (call.method !== "cdp:Page.navigate") return false;
        // The browser applied this operation, but the worker will disappear before its reply.
        ext!.tabs.get(Number(call.params.tabId))!.url = String((call.params.params as { url: string }).url);
        return true;
      };
      let changedResult: { isError: boolean; text: string } | undefined;
      const changed = a.call("navigate_page", { pageId: secondPage, url: navigated, timeout: 5000 }).then((result) => { changedResult = result; return result; });
      await waitFor(async () => Boolean(changedResult) || ext!.calls.some((call) => call.method === "cdp:Page.navigate"));
      assert.ok(ext.calls.some((call) => call.method === "cdp:Page.navigate"), changedResult?.text ?? "navigation never reached the extension");
      await worker.close();
      workerClosed = true;
      assert.equal((await changed).isError, true, "the uncertain tool call must fail, not silently execute again");
      await ctx.browsers.workers.poll();
      const after = await view(browserId);
      assert.equal(after.link.online, true, "the extension stays connected when its control worker stops");
      assert.equal(ext.tabs.size, 2, "worker loss must not unshare the person's tabs");
      const recovered = await a.call("list_pages");
      assert.equal(recovered.isError, false, recovered.text);
      assert.equal(ext.calls.filter((call) => call.method === "cdp:Page.navigate").length, 1, "recovery does not replay the uncertain mutation");
      assert.equal(ctx.browsers.row(browserId).worker_id, null);
    } finally {
      for (const session of sessions) await session.close();
      if (ext) { ext.close(); await ext.closed; }
      if (worker) {
        if (!workerClosed) await worker.close();
        ctx.browsers.workers.remove(worker.identity.workerId, admin);
      }
      rmSync(dataDir, { recursive: true, force: true });
      if (oldPlacement === undefined) delete process.env.TALLYLAMP_PLACEMENT;
      else process.env.TALLYLAMP_PLACEMENT = oldPlacement;
    }
  });

  it("lets only the ticked agents in, any agent when chosen, and never lets an agent lend it or change the list", async () => {
    const withBorrow = [...DEFAULT_AGENT_SCOPES, "browser:borrow", "browser:lend"];
    const a = createAgent({ name: "Ticked", scopes: withBorrow });
    const b = createAgent({ name: "Also ticked" });
    const c = createAgent({ name: "Not ticked", scopes: withBorrow });
    const { browserId } = await pair({ agentIds: [a.agent.id, b.agent.id] });
    const row = () => ctx.browsers.row(browserId);
    // Owned by the administrator: the agents are on a list beside it, not its owners.
    assert.equal(row().owner_type, "admin");
    ctx.browsers.assertAccess(a.agent, row(), "control");
    ctx.browsers.assertAccess(b.agent, row(), "read");
    assert.throws(() => ctx.browsers.assertAccess(c.agent, row(), "control"), /has not been shared with this agent/);
    assert.throws(() => ctx.browsers.assertAccess(a.agent, row(), "delete"), /only the administrator can delete/);
    assert.ok(ctx.browsers.listVisible(a.agent).some((r) => r.id === browserId));
    assert.ok(!ctx.browsers.listVisible(c.agent).some((r) => r.id === browserId));

    // Nobody lends a person's own browser: not by asking, not as a candidate, not by answering.
    const asked = requestBrowser(ctx.browsers, c.agent, { browserId });
    assert.equal(asked.state, "unavailable");
    assert.match((asked as { reason: string }).reason, /person's own browser/);
    assert.ok(!candidates(ctx.browsers, c.agent).some((r) => r.id === browserId));

    const put = (body: unknown, headers: Record<string, string>) =>
      json(`${ctx.url}/api/v1/browsers/${browserId}/access`, { method: "PUT", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
    const admin = { Cookie: ctx.cookie, Origin: ctx.url };
    assert.equal((await put({ anyAgent: true }, { Authorization: `Bearer ${a.token}` })).status, 403, "an agent cannot widen its own access");

    const any = await put({ anyAgent: true }, admin);
    assert.deepEqual((any.body as { access: unknown }).access, { anyAgent: true, agentIds: [] });
    ctx.browsers.assertAccess(c.agent, row(), "control");
    // Any agent includes agents that did not exist when it was chosen.
    const later = createAgent({ name: "Connected later" });
    assert.ok(ctx.browsers.listVisible(later.agent).some((r) => r.id === browserId));

    await put({ agentIds: [b.agent.id] }, admin);
    assert.throws(() => ctx.browsers.assertAccess(a.agent, row(), "control"), /has not been shared/);
    ctx.browsers.assertAccess(b.agent, row(), "control");
    assert.equal((await put({ agentIds: ["agt_does_not_exist"] }, admin)).status, 404);
    assert.deepEqual(linkedAccess(browserId), { anyAgent: false, agentIds: [b.agent.id] }, "a refused change leaves the list as it was");
  });

  it("moves a 0.6.0 linked browser from its agent owner to the administrator, keeping that agent's access", async () => {
    const legacy = createAgent({ name: "Picked in 0.6.0" });
    const { browserId } = await pair();
    getDb().prepare(`UPDATE browsers SET owner_type = 'agent', owner_id = ? WHERE id = ?`).run(legacy.agent.id, browserId);
    getDb().prepare(`DELETE FROM linked_access WHERE browser_id = ?`).run(browserId);
    resetDbForTests(dbPath());
    assert.equal(ctx.browsers.row(browserId).owner_type, "admin");
    assert.deepEqual(linkedAccess(browserId), { anyAgent: false, agentIds: [legacy.agent.id] });
    ctx.browsers.assertAccess(legacy.agent, ctx.browsers.row(browserId), "control");
  });

  it("cuts a live MCP session when its agent is taken off the list", async () => {
    const agent = createAgent({ name: "About to lose it", scopes: [...DEFAULT_AGENT_SCOPES] });
    const { token, browserId } = await pair({ agentIds: [agent.agent.id] }, "Revocable");
    const ext = await FakeExtension.connect(token, [[1, "https://example.test/", "Example"]]);
    const rpc = (method: string, params: unknown, extra: Record<string, string> = {}) =>
      json(`${ctx.url}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${agent.token}`, Accept: "application/json, text/event-stream", "Content-Type": "application/json", "MCP-Protocol-Version": "2025-11-25", ...extra },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
    const init = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "linked-revoke", version: "1" } });
    const session = { "MCP-Session-Id": init.headers.get("mcp-session-id")! };
    const call = async (name: string, args = {}) => {
      const res = await rpc("tools/call", { name, arguments: args }, session);
      const line = String(res.body).split("\n").find((l) => l.trim().startsWith("data:"));
      const result = (typeof res.body === "object" && res.body ? (res.body as any).result : JSON.parse(line!.trim().slice(5)).result) as { isError?: boolean; content: Array<{ text: string }> };
      return { isError: Boolean(result.isError), text: result.content.map((c) => c.text).join("\n") };
    };
    assert.equal((await call("tallylamp_use_browser", { browserId })).isError, false);
    assert.equal((await call("list_pages")).isError, false);

    const cut = await json(`${ctx.url}/api/v1/browsers/${browserId}/access`, {
      method: "PUT", headers: { "Content-Type": "application/json", Cookie: ctx.cookie, Origin: ctx.url }, body: JSON.stringify({ agentIds: [] }),
    });
    assert.equal(cut.status, 200);
    const after = await call("list_pages");
    assert.equal(after.isError, true, after.text);
    assert.match(after.text, /unauthorized.*not been shared/);
    assert.equal(ctx.browsers.publicView(ctx.browsers.row(browserId)).mcpAttached, 0);
    ext.close();
    await ext.closed;
  });

  it("passes files between a linked browser and whoever may use it, which the person saves or waves away", async () => {
    const mine = createAgent({ name: "Scout" });
    const other = createAgent({ name: "Not ticked" });
    const { token, browserId } = await pair({ agentIds: [mine.agent.id] });
    const say = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(((await callFileTool(ctx.browsers, mine.agent, name, args, browserId)).content as Array<{ text: string }>)[0]!.text);
    const files = async () => ((await json(`${ctx.url}/api/v1/browsers/${browserId}/files`, { headers: { Cookie: ctx.cookie } })).body as { files: Array<Record<string, any>> }).files;
    await assert.rejects(callFileTool(ctx.browsers, other.agent, "tallylamp_list_files", {}, browserId), /has not been shared with this agent/);

    // Sent while the person's browser is away: it waits.
    await say("tallylamp_send_file", { file: "report.pdf", content: "the report" });
    await say("tallylamp_send_file", { file: "extra.txt", content: "extra" });
    // Two small ones can arrive within one millisecond, and the later one is still the newer.
    getDb().prepare(`UPDATE shared_files SET ready_at = ? WHERE browser_id = ?`).run(new Date().toISOString(), browserId);
    assert.deepEqual((await files()).map((f) => [f.name, f.size, f.delivery, f.from]), [
      ["extra.txt", 5, "waiting", { type: "agent", name: "Scout" }], ["report.pdf", 10, "waiting", { type: "agent", name: "Scout" }],
    ]);

    // An extension from before this is not sent what it would not understand.
    const old = await FakeExtension.connect(token);
    assert.equal((await view(browserId)).link.takesFiles, false);
    await sleep(50);
    assert.deepEqual(old.told.map((m) => m.event), ["welcome"]);
    old.close();
    await old.closed;

    const ext = await FakeExtension.connect(token, [], { files: true });
    assert.equal((await view(browserId)).link.takesFiles, true);
    assert.deepEqual(await ext.waiting(), ["extra.txt", "report.pdf"]);
    const [extra, report] = ext.told.find((m) => m.event === "files")!.waiting;
    assert.deepEqual(report, { id: report.id, name: "report.pdf", size: 10, from: "Scout" });

    // Saving gives an address the browser can download from with nobody signed in.
    // A path, because the person may have linked to another name than the public one.
    const { url } = await ext.ask("files.save", { id: report.id });
    assert.match(url, /^\/f\/[\w-]+\/report\.pdf$/);
    const saved = await fetch(ctx.url + url, { headers: { Accept: "text/html" } });
    assert.match(saved.headers.get("content-disposition")!, /^attachment; filename="report\.pdf"/);
    assert.equal(await saved.text(), "the report");
    await ext.ask("files.dismiss", { id: extra.id });
    assert.deepEqual(await ext.waiting(), []);
    assert.deepEqual((await files()).map((f) => [f.name, f.delivery]), [["extra.txt", "dismissed"], ["report.pdf", "saved"]]);
    await assert.rejects(ext.ask("files.save", { id: "0123456789abcdef" }), /that file is no longer here/);
    await assert.rejects(ext.ask("files.list", { id: report.id }), /unknown request/);

    // And the other way: the person sends one, and the agent reads it.
    const up = await ext.ask("files.send", { name: "C:\\scans\\receipt.txt", size: 6 });
    assert.deepEqual([up.name, up.direct], ["receipt.txt", null]);
    assert.equal(((await json(ctx.url + up.url, { method: "PUT", body: "paid 5" })).body as { done: boolean }).done, true);
    assert.deepEqual(await ext.waiting(), [], "their own file is not offered back to them");
    const listed = (await say("tallylamp_list_files", {})).files;
    assert.deepEqual([listed[0].name, listed[0].from, "delivery" in listed[0]], ["receipt.txt", { type: "computer", name: "Work laptop" }, false]);
    const read = await callFileTool(ctx.browsers, mine.agent, "tallylamp_get_file", { file: "receipt.txt", as: "content" }, browserId);
    assert.deepEqual(read.content, [{ type: "text", text: "paid 5" }]);

    // A week later it is all gone by itself.
    getDb().prepare(`UPDATE shared_files SET expires_at = ? WHERE browser_id = ?`).run(new Date(Date.now() - 1000).toISOString(), browserId);
    await ctx.browsers.files.sweep(true);
    assert.deepEqual(await files(), []);
    assert.equal((await fetch(ctx.url + url)).status, 404);
    ext.close();
    await ext.closed;
  });

  it("sends files for a linked browser straight to a connected bucket and back, never through here", async () => {
    const admin = { type: "admin", id: "admin", name: "Administrator", scopes: ["*"] } as const;
    const bucket = await fakeBucket();
    const leave = () => ctx.browsers.files.leaveStorage();
    await connectStorage(admin, { ...BUCKET_KEYS, endpoint: bucket.url }, leave);
    const { token, browserId } = await pair();
    const ext = await FakeExtension.connect(token, [], { files: true });
    try {
      const up = ctx.browsers.files.send(admin, browserId, { name: "film.mp4", size: 6 });
      const done = () => json(`${up.url}/done`, { method: "POST" });
      assert.ok(up.direct!.startsWith(`${bucket.url}/files/tallylamp/${up.id}/film.mp4?`), up.direct!);
      assert.equal((await done()).status, 409, "saying so does not make it so");
      assert.equal((await fetch(up.direct!, { method: "PUT", body: "frames" })).status, 200);
      assert.equal(((await done()).body as { done: boolean }).done, true);
      assert.deepEqual(await ext.waiting(), ["film.mp4"]);
      const { url } = await ext.ask("files.save", { id: up.id });
      assert.ok(url.startsWith(bucket.url), url);
      assert.equal(await (await fetch(url)).text(), "frames");
      // A link to it goes to the same object: there is nothing to copy.
      const link = await ctx.browsers.files.link(admin, browserId, up.id);
      const sent = await fetch(link.link.url, { redirect: "manual" });
      assert.equal(sent.status, 302);
      assert.ok(sent.headers.get("location")!.startsWith(`${bucket.url}/files/tallylamp/${up.id}/`));
      assert.equal(bucket.objects.size, 1);

      // A page that is not let in by the bucket sends the same file through here instead.
      const around = ctx.browsers.files.send(admin, browserId, { name: "small.txt", size: 2 });
      assert.equal(((await json(around.url, { method: "PUT", body: "ok" })).body as { done: boolean }).done, true);
      assert.deepEqual(await ext.waiting(), ["small.txt"]);

      await ctx.browsers.files.remove(admin, browserId, up.id);
      await ctx.browsers.files.sweep(true);
      assert.equal(bucket.objects.size, 0);
    } finally {
      await disconnectStorage(admin, leave);
      await bucket.close();
      ext.close();
      await ext.closed;
    }
  });

  it("puts a file that was sent to a linked browser in a page, without touching that computer's disk", async () => {
    const mine = createAgent({ name: "Filler" });
    const { token, browserId } = await pair({ agentIds: [mine.agent.id] });
    const ext = await FakeExtension.connect(token, [[1, "https://example.test/form", "Form"]], { files: true });
    // The page: what the server asks it to run is run here, on an input like the one it names.
    class DataTransfer { files: File[] = []; items = { add: (f: File) => this.files.push(f) }; }
    const input = { type: "file", files: [] as File[], multiple: false, seen: [] as string[], dispatchEvent(e: Event) { this.seen.push(e.type); } };
    const objects = new Map<string, unknown>([["INPUT", input]]);
    const wire = (v: { value?: unknown; objectId?: string }) => (v.objectId ? objects.get(v.objectId) : v.value);
    ext.intercept = ({ method, params }) => {
      const p = params.params as Record<string, any>;
      const answer = (result: unknown) => { ext.emit({ id: ext.lastId, result }); return true; };
      if (method === "cdp:DOM.resolveNode") return answer({ object: { objectId: p.backendNodeId === 7 ? "INPUT" : "OTHER" } });
      if (method === "cdp:Runtime.releaseObject") objects.delete(p.objectId);
      if (method !== "cdp:Runtime.callFunctionOn") return false;
      try {
        const fn = new Function("DataTransfer", `return (${p.functionDeclaration})`)(DataTransfer) as (...args: unknown[]) => unknown;
        const out = fn.apply(objects.get(p.objectId), p.arguments.map(wire));
        if (p.returnByValue) return answer({ result: { value: out } });
        objects.set("HELD", out);
        return answer({ result: { objectId: "HELD" } });
      } catch (e) {
        return answer({ result: {}, exceptionDetails: { text: "Uncaught", exception: { description: `${(e as Error).name}: ${(e as Error).message}\n    at page` } } });
      }
    };
    const big = Buffer.alloc(4_000_000, "0123456789");
    await ctx.browsers.files.add(mine.agent, browserId, "photo.jpg", big);
    await ctx.browsers.files.add(mine.agent, browserId, "second.txt", Buffer.from("2"));
    const { paths } = await uploadPaths(ctx.browsers, mine.agent, ctx.browsers.row(browserId), ["photo.jpg", "second.txt"]) as { paths: string[] };
    assert.ok(paths.every((p) => p.startsWith(realpathSync(os.tmpdir()))), "under the temp directory, which is all the bridge takes");

    const rt = await ctx.browsers.ensureRunning(browserId);
    const cdp = new CdpClient(await browserWsUrl(rt.cdpUrl));
    await cdp.connect();
    const { sessionId } = (await cdp.send("Target.attachToTarget", { targetId: "TARGET1", flatten: true })) as { sessionId: string };
    await cdp.send("DOM.setFileInputFiles", { files: [paths[0]], backendNodeId: 7 }, sessionId);
    assert.deepEqual([input.files.length, input.files[0]!.name, input.files[0]!.type], [1, "photo.jpg", "image/jpeg"]);
    assert.ok(Buffer.from(await input.files[0]!.arrayBuffer()).equals(big), "every byte of it, in order");
    assert.deepEqual(input.seen, ["input", "change"]);
    const pieces = ext.calls.filter((c) => c.method === "cdp:Runtime.callFunctionOn").map((c) => JSON.stringify(c.params).length);
    assert.ok(pieces.length >= 5 && Math.max(...pieces) < 2_200_000, `in pieces: ${pieces}`);
    assert.deepEqual(ext.calls.filter((c) => c.params.attached).length, 1, "the panel counts one file, not every piece");
    assert.equal(objects.has("HELD"), false, "nothing is left behind in the page");

    // The page's own rules still hold, and are what the agent is told.
    objects.set("INPUT", input);
    await assert.rejects(cdp.send("DOM.setFileInputFiles", { files: paths, backendNodeId: 7 }, sessionId), /Non-multiple file input can only accept single file/);
    objects.set("OTHER", { type: "text" });
    await assert.rejects(cdp.send("DOM.setFileInputFiles", { files: [paths[1]], backendNodeId: 8 }, sessionId), /Node is not a file input element/);
    // A path on that computer is still for the extension to refuse.
    await cdp.send("DOM.setFileInputFiles", { files: ["/Users/someone/taxes.pdf"], backendNodeId: 7 }, sessionId);
    assert.deepEqual((ext.calls.at(-1)!.params.params as { files: string[] }).files, ["/Users/someone/taxes.pdf"]);
    await cdp.close();
    ext.close();
    await ext.closed;
  });

  it("revoking the link, or deleting the browser, cuts the socket and kills the token", async () => {
    const { token, browserId } = await pair();
    const ext = await FakeExtension.connect(token);
    const revoked = await json(`${ctx.url}/api/v1/browsers/${browserId}/link`, { method: "DELETE", headers: { Cookie: ctx.cookie, Origin: ctx.url } });
    assert.equal(revoked.status, 200);
    await ext.closed;
    await assert.rejects(FakeExtension.connect(token), /rejected/);
    assert.equal((await view(browserId)).link, null);

    const second = await pair();
    const ext2 = await FakeExtension.connect(second.token);
    await json(`${ctx.url}/api/v1/browsers/${second.browserId}`, { method: "DELETE", headers: { Cookie: ctx.cookie, Origin: ctx.url } });
    await ext2.closed;
    await assert.rejects(FakeExtension.connect(second.token), /rejected/);
  });
});
