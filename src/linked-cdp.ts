import http from "node:http";
import { randomBytes } from "node:crypto";
import type { EventEmitter } from "node:events";
import type { Readable } from "node:stream";
import { WebSocketServer, WebSocket } from "ws";
import type { ChromeRuntime } from "./chrome.js";
import { log } from "./log.js";

/**
 * A loopback CDP endpoint in front of a linked browser.
 *
 * Everything in this process that drives a browser -- the chrome-devtools-mcp bridge, the
 * viewer, thumbnails, the page poll -- asks for nothing more than an HTTP CDP URL. So a
 * linked browser is made to look like one. The shim listens on 127.0.0.1, answers
 * /json/version and /json/list, and speaks browser-level CDP on its socket. Behind it is
 * the extension, which can only do `chrome.debugger.sendCommand` on tabs a person has
 * shared, so the browser-level half of the protocol has to be invented here.
 *
 * What is invented, and why:
 *
 *  - Puppeteer does not attach to pages at the root. It asks for `tab` targets, attaches to
 *    those, and auto-attaches again on the tab session to reach the page. chrome.debugger
 *    has no tab target, so each shared tab gets a synthetic one ("tab-<tabId>") wrapped
 *    round the REAL page target. The page's targetId is real because the main frame's id is
 *    the same string and Puppeteer joins the two.
 *  - Top-level session ids are synthetic and per client. The extension holds one debugger
 *    attachment per tab however many clients are looking at it, so two clients cannot both
 *    own "the" session. Child sessions (OOPIFs, workers) keep their real ids and are shared.
 *  - What Chrome keeps per session is therefore kept here: which domains each session turned
 *    on, and the scripting contexts and scripts a page already had when a later session asks
 *    for them. Without the contexts the second agent on a tab could read the page but every
 *    click and script timed out; without the scripts its errors came without a stack trace.
 *  - A target is only ever announced once the extension has already attached to it.
 *    Puppeteer's connect() blocks until every announced target is attached or filtered, so
 *    announcing a tab that then refuses the debugger (chrome://, the Web Store) would hang
 *    every client forever.
 *  - DOM.setFileInputFiles names files on the browser's own disk, which the extension refuses
 *    and should. A file that was sent to this browser is on this side, so its contents go to
 *    the page in pieces and the page's file input is given a file made from them.
 */

export type TargetInfo = {
  targetId: string;
  type: string;
  title: string;
  url: string;
  attached?: boolean;
  browserContextId?: string;
  canAccessOpener?: boolean;
};

export type LinkedTab = { tabId: number; info: TargetInfo };

/**
 * What the shim needs from the far end. An interface rather than the socket class so a test
 * can stand a scripted peer in for the extension.
 *
 * Emits: "shared" (tab), "updated" (tab), "unshared" (tabId, reason),
 * "cdp" (tabId, sessionId | undefined, method, params), "close".
 */
export interface LinkPeer extends EventEmitter {
  readonly product: string;
  readonly userAgent: string;
  tabs(): ReadonlyMap<number, LinkedTab>;
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
}

/** A file that was sent to this browser, as a page gets it. */
export type Attachment = { name: string; type: string; open: () => Promise<Readable> };

type CdpRequest = { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
/** `children`: this session asked for auto-attach, so the tab's child frames are announced to it. */
type Session = { tabId: number; level: "tab" | "page"; parent?: string; children?: boolean };
type ChildAttach = { envelope?: string; params: Record<string, unknown> };
/** The domains one session turned on. `child` is set when that was inside a frame or worker. */
type Switches = { tabId: number; child?: string; on: Set<string> };
/** What a page has, as Chrome announced it: it says each of these once per attachment. */
type Announced = { contexts: Map<unknown, Record<string, unknown>>; scripts: Map<unknown, Record<string, unknown>> };

/**
 * Domains whose events go only to the sessions that turned them on, as in Chrome. The rest are
 * passed to every session on the tab: Page and Target say things nobody has to ask for.
 */
const ASKED_FOR = new Set(["Runtime", "Log", "Audits", "Network", "Debugger"]);
/** Per attachment. More scripts than nearly any page has, for one that keeps adding them. */
const SCRIPTS_MAX = 2000;
/** An inline source map is the map itself, up to megabytes. Without it a trace names the served file. */
const SOURCE_MAP_URL_MAX = 4096;

/** How much of a file goes to the page in one call. It travels as base64, a third larger. */
const ATTACH_BYTES = 1_572_864;
const ATTACH_HOLD = "function () { return []; }";
const ATTACH_PART = `function (i, b64) {
  const raw = atob(b64);
  const part = new Uint8Array(raw.length);
  for (let n = 0; n < raw.length; n++) part[n] = raw.charCodeAt(n);
  (this[i] ??= []).push(part);
}`;
/** What Chrome does when a person picks files, as near as a page can tell. */
const ATTACH_DONE = `function (held, about) {
  if (this.type !== "file" || !("files" in this)) throw new Error("Node is not a file input element");
  if (about.length > 1 && !this.multiple) throw new Error("Non-multiple file input can only accept single file");
  const picked = new DataTransfer();
  about.forEach((f, i) => picked.items.add(new File(held[i] ?? [], f.name, { type: f.type })));
  this.files = picked.files;
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
}`;

const tabTargetId = (tabId: number) => `tab-${tabId}`;

/** Refusals carry a sentence, because the agent reads them and has to decide what to do next. */
class Refused extends Error {}

/**
 * TALLYLAMP_LINK_TRACE=1 logs every CDP method crossing the shim. When a client hangs in
 * connect() the question is always "which message is it waiting for", and this answers it.
 */
const trace = process.env.TALLYLAMP_LINK_TRACE === "1"
  ? (dir: string, msg: Record<string, unknown>) =>
      log.info(`link-cdp ${dir}`, { id: msg.id, method: msg.method, sessionId: msg.sessionId, error: (msg.error as { message?: string } | undefined)?.message, target: ((msg.params as any)?.targetInfo as TargetInfo | undefined)?.type })
  : undefined;

/** One CDP client socket: the bridge child, a viewer, a thumbnail grab. */
class Front {
  discover = false;
  wantsTabs = false;
  autoAttach: "off" | "tabs" | "pages" = "off";
  readonly sessions = new Map<string, Session>();
  /** By session: a page session of this client's, a child session of the tab's, or `root-<tabId>`. */
  readonly switches = new Map<string, Switches>();

  constructor(private readonly ws: WebSocket) {}

  send(msg: Record<string, unknown>): void {
    trace?.("->", msg);
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  open(tabId: number, level: Session["level"], parent?: string): string {
    const id = randomBytes(16).toString("hex").toUpperCase();
    this.sessions.set(id, { tabId, level, parent });
    return id;
  }

  find(tabId: number, level: Session["level"]): string | undefined {
    for (const [id, s] of this.sessions) if (s.tabId === tabId && s.level === level) return id;
    return undefined;
  }

  pageSessions(tabId: number): string[] {
    return [...this.sessions].filter(([, s]) => s.tabId === tabId && s.level === "page").map(([id]) => id);
  }

  /** The one session on this tab that the tab's child frames are announced to, if any. */
  childOwner(tabId: number): string | undefined {
    for (const [id, s] of this.sessions) if (s.tabId === tabId && s.level === "page" && s.children) return id;
    return undefined;
  }

  switchesOf(session: string, tabId: number, child?: string): Set<string> {
    let s = this.switches.get(session);
    if (!s) this.switches.set(session, (s = { tabId, child, on: new Set() }));
    return s.on;
  }

  /** Whether Chrome would send this event to this session. */
  hears(session: string, method: string): boolean {
    const domain = method.slice(0, method.indexOf("."));
    // A binding answers whoever added it, and adding one does not need Runtime turned on.
    if (!ASKED_FOR.has(domain) || method === "Runtime.bindingCalled") return true;
    return this.switches.get(session)?.on.has(domain) ?? false;
  }
}

export function startLinkedRuntime(
  peer: LinkPeer,
  /** `attachment`: the file a path stands for, or null when it is only a path (files.ts). */
  opts: { attachment?: (path: string) => Promise<Attachment | null> } = {},
): Promise<{ runtime: ChromeRuntime; close: () => Promise<void> }> {
  const fronts = new Set<Front>();
  // Real child session id -> the tab whose debugger attachment it lives under.
  const childTab = new Map<string, number>();
  // What a client that auto-attaches late has missed. Chrome replays existing children to
  // each session that asks; one shared attachment cannot, so the replay is done from here.
  const children = new Map<number, Map<string, ChildAttach>>();
  const autoAttached = new Set<number>();
  // By attachment: a tab, or one child session in it. See `remember`.
  const announced = new Map<string, Announced>();
  let closed = false;
  let wsUrl = "";

  const pageInfo = (tab: LinkedTab): TargetInfo => ({ canAccessOpener: false, ...tab.info, type: "page", attached: true });
  const tabInfo = (tab: LinkedTab): TargetInfo => ({
    targetId: tabTargetId(tab.tabId),
    type: "tab",
    title: tab.info.title,
    url: tab.info.url,
    attached: true,
    canAccessOpener: false,
    browserContextId: tab.info.browserContextId,
  });

  const lineOf = (tabId: number, child?: string): string => child ?? tabTargetId(tabId);

  /** Whether any session of any client has this domain on, on this attachment. */
  const inUse = (tabId: number, child: string | undefined, domain: string): boolean => {
    for (const f of fronts) {
      for (const s of f.switches.values()) if (s.tabId === tabId && s.child === child && s.on.has(domain)) return true;
    }
    return false;
  };

  /** Keep what Chrome would tell a session of its own that turned Runtime or Debugger on later. */
  const remember = (tabId: number, child: string | undefined, method: string, params: Record<string, unknown>): void => {
    const line = lineOf(tabId, child);
    // A new document: the last one's contexts and scripts went with it.
    if (method === "Runtime.executionContextsCleared") return void announced.delete(line);
    if (method === "Runtime.executionContextDestroyed") return void announced.get(line)?.contexts.delete(params.executionContextId);
    if (method !== "Runtime.executionContextCreated" && method !== "Debugger.scriptParsed") return;
    let known = announced.get(line);
    if (!known) announced.set(line, (known = { contexts: new Map(), scripts: new Map() }));
    if (method === "Runtime.executionContextCreated") {
      known.contexts.set((params.context as { id?: unknown } | undefined)?.id, params);
      return;
    }
    // The page's own. Every call an agent makes adds a few more, unnamed or named by Puppeteer.
    if (!params.url || String(params.url).startsWith("pptr:")) return;
    const { stackTrace: _addedBy, ...script } = params;
    if (String(script.sourceMapURL ?? "").length > SOURCE_MAP_URL_MAX) script.sourceMapURL = "";
    known.scripts.set(params.scriptId, script);
    if (known.scripts.size > SCRIPTS_MAX) known.scripts.delete(known.scripts.keys().next().value);
  };

  const forget = (tabId: number, child: string | undefined, domain: string): void => {
    const known = announced.get(lineOf(tabId, child));
    if (domain === "Runtime") known?.contexts.clear();
    if (domain === "Debugger") known?.scripts.clear();
  };

  const repeat = (front: Front, session: string, tabId: number, child: string | undefined, domain: string): void => {
    const known = announced.get(lineOf(tabId, child));
    const say = (method: string, all?: Map<unknown, Record<string, unknown>>) => {
      for (const params of all?.values() ?? []) front.send({ method, params, sessionId: session });
    };
    if (domain === "Runtime") say("Runtime.executionContextCreated", known?.contexts);
    if (domain === "Debugger") say("Debugger.scriptParsed", known?.scripts);
  };

  type Run = (method: string, params: Record<string, unknown>, attached?: string) => Promise<Record<string, any>>;

  /** The files these paths stand for, or null when any of them is a path on the person's computer. */
  const standIns = async (paths: unknown): Promise<Attachment[] | null> => {
    const found: Attachment[] = [];
    for (const p of Array.isArray(paths) ? paths : []) {
      const file = await opts.attachment?.(String(p));
      if (!file) return null;
      found.push(file);
    }
    return found.length ? found : null;
  };

  /** Hand files to a page's file input. One piece at a time, so a large one is never all in memory here. */
  const attachFiles = async (run: Run, at: Record<string, unknown>, files: Attachment[]): Promise<void> => {
    const on = async (objectId: unknown, functionDeclaration: string, args: unknown[], more: Record<string, unknown> = {}, attached?: string) => {
      const res = await run("Runtime.callFunctionOn", { objectId, functionDeclaration, arguments: args, ...more }, attached);
      const thrown = res.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
      if (thrown) throw new Refused((thrown.exception?.description ?? thrown.text ?? "the page refused the file").split("\n")[0]!.replace(/^Error: /, ""));
      return res.result as { objectId?: string };
    };
    const { backendNodeId, nodeId } = at;
    const input = at.objectId ?? (await run("DOM.resolveNode", backendNodeId === undefined ? { nodeId } : { backendNodeId })).object?.objectId;
    const held = (await on(input, ATTACH_HOLD, [])).objectId;
    try {
      for (const [i, file] of files.entries()) {
        let parts: Buffer[] = [];
        let size = 0;
        const flush = async () => {
          const all = Buffer.concat(parts);
          for (let n = 0; n < all.length; n += ATTACH_BYTES) {
            await on(held, ATTACH_PART, [{ value: i }, { value: all.subarray(n, n + ATTACH_BYTES).toString("base64") }], { returnByValue: true });
          }
          parts = [];
          size = 0;
        };
        for await (const part of await file.open()) {
          parts.push(part as Buffer);
          size += (part as Buffer).length;
          if (size >= ATTACH_BYTES) await flush();
        }
        await flush();
      }
      await on(input, ATTACH_DONE, [{ objectId: held }, { value: files.map(({ name, type }) => ({ name, type })) }], { returnByValue: true, userGesture: true }, files[0]!.name);
    } finally {
      for (const objectId of at.objectId ? [held] : [held, input]) void run("Runtime.releaseObject", { objectId }).catch(() => undefined);
    }
  };

  /**
   * Send a command down a tab's one attachment, keeping the domain switches per session.
   *
   * `X.enable` always goes through, since its parameters may differ, but Chrome only reports
   * what already exists the first time. A later session gets that from here. `X.disable` goes
   * through only when no other session still has the domain on.
   */
  async function command(front: Front, session: string, tabId: number, child: string | undefined, msg: CdpRequest): Promise<unknown> {
    const run: Run = (method, params, attached) =>
      peer.call("cdp", { tabId, ...(child ? { sessionId: child } : {}), method, params, ...(attached ? { attached } : {}) }) as Promise<Record<string, any>>;
    const send = () => run(msg.method, msg.params ?? {});
    if (msg.method === "DOM.setFileInputFiles") {
      const files = await standIns(msg.params?.files);
      if (files) {
        await attachFiles(run, msg.params!, files);
        return {};
      }
    }
    const [domain, verb] = msg.method.split(".") as [string, string];
    if (verb === "enable") {
      const on = front.switchesOf(session, tabId, child);
      if (on.has(domain)) return send();
      // Repeated in the same turn as the switch goes on, so nothing falls between the two and
      // nothing is said twice: from here on this session hears events as they arrive.
      if (inUse(tabId, child, domain)) repeat(front, session, tabId, child, domain);
      else forget(tabId, child, domain);
      on.add(domain);
      try {
        return await send();
      } catch (e) {
        on.delete(domain);
        throw e;
      }
    }
    if (verb === "disable") {
      front.switches.get(session)?.on.delete(domain);
      if (inUse(tabId, child, domain)) return {};
      forget(tabId, child, domain);
    }
    return send();
  }

  /** Nobody waits for these: the usual reason to send one is that the far end is already going. */
  const tidy = (tabId: number, child: string | undefined, method: string, params: Record<string, unknown> = {}): void => {
    if (!closed) void peer.call("cdp", { tabId, ...(child ? { sessionId: child } : {}), method, params }).catch(() => undefined);
  };

  /**
   * Sessions of a client have ended. Turn off what only they were using.
   *
   * Nothing Chrome does when a client's socket dies turns these off: the attachment is still
   * there and so is the domain. Left alone, a tab whose agent finished an hour ago keeps
   * pushing Network and Page events up the link for nobody, and a left-behind Fetch.enable
   * holds every request in that tab waiting on a handler that has gone. Stopping the browser
   * does not come through here: that hands every tab back, and the domains go with it.
   */
  const release = (front: Front, ended: string[]): void => {
    const gone = ended.map((id) => front.switches.get(id)).filter((s): s is Switches => Boolean(s));
    for (const id of ended) front.switches.delete(id);
    // Before the domains, because a child session's switches go when its parent stops attaching.
    const wantsChildren = (tabId: number) => [...fronts].some((f) => f.childOwner(tabId));
    const orphaned = [...autoAttached].filter((tabId) => !wantsChildren(tabId));
    for (const s of gone) {
      for (const domain of s.on) {
        if (inUse(s.tabId, s.child, domain)) continue;
        forget(s.tabId, s.child, domain);
        if (!s.child || !orphaned.includes(s.tabId)) tidy(s.tabId, s.child, `${domain}.disable`);
      }
    }
    for (const tabId of orphaned) {
      autoAttached.delete(tabId);
      tidy(tabId, undefined, "Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true });
    }
  };

  const byTarget = (targetId: unknown): LinkedTab | undefined => {
    for (const tab of peer.tabs().values()) {
      if (tab.info.targetId === targetId || tabTargetId(tab.tabId) === targetId) return tab;
    }
    return undefined;
  };

  const needTab = (targetId: unknown): LinkedTab => {
    const tab = targetId === undefined ? peer.tabs().values().next().value : byTarget(targetId);
    if (!tab) {
      throw new Refused(
        targetId === undefined
          ? "no tab is shared with Tallylamp; ask the person at this browser to share one from the extension"
          : "that tab is not shared with Tallylamp",
      );
    }
    return tab;
  };

  const announce = (front: Front, tab: LinkedTab): void => {
    if (front.discover) {
      if (front.wantsTabs) front.send({ method: "Target.targetCreated", params: { targetInfo: tabInfo(tab) } });
      front.send({ method: "Target.targetCreated", params: { targetInfo: pageInfo(tab) } });
    }
    attachRoot(front, tab);
  };

  const attachRoot = (front: Front, tab: LinkedTab): void => {
    if (front.autoAttach === "off") return;
    const level = front.autoAttach === "tabs" ? "tab" : "page";
    if (front.find(tab.tabId, level)) return;
    const sessionId = front.open(tab.tabId, level);
    front.send({
      method: "Target.attachedToTarget",
      params: { sessionId, targetInfo: level === "tab" ? tabInfo(tab) : pageInfo(tab), waitingForDebugger: false },
    });
  };

  const onShared = (tab: LinkedTab) => fronts.forEach((f) => announce(f, tab));

  const onUpdated = (tab: LinkedTab) => {
    for (const f of fronts) {
      if (!f.discover) continue;
      if (f.wantsTabs) f.send({ method: "Target.targetInfoChanged", params: { targetInfo: tabInfo(tab) } });
      f.send({ method: "Target.targetInfoChanged", params: { targetInfo: pageInfo(tab) } });
    }
  };

  const onUnshared = (tabId: number, _reason: string, info?: TargetInfo) => {
    for (const [sid, t] of childTab) {
      if (t !== tabId) continue;
      childTab.delete(sid);
      announced.delete(sid);
    }
    children.delete(tabId);
    autoAttached.delete(tabId);
    announced.delete(lineOf(tabId));
    for (const f of fronts) {
      for (const [sid, s] of f.switches) if (s.tabId === tabId) f.switches.delete(sid);
      // Pages before tabs: a page session hangs off its tab session, and Puppeteer walks the
      // same order when it tears a target down.
      for (const level of ["page", "tab"] as const) {
        for (const [sid, s] of [...f.sessions]) {
          if (s.tabId !== tabId || s.level !== level) continue;
          f.sessions.delete(sid);
          const targetId = level === "tab" ? tabTargetId(tabId) : info?.targetId;
          f.send({ method: "Target.detachedFromTarget", params: { sessionId: sid, targetId }, ...(s.parent ? { sessionId: s.parent } : {}) });
        }
      }
      if (!f.discover) continue;
      if (info) f.send({ method: "Target.targetDestroyed", params: { targetId: info.targetId } });
      if (f.wantsTabs) f.send({ method: "Target.targetDestroyed", params: { targetId: tabTargetId(tabId) } });
    }
  };

  const onCdp = (tabId: number, sessionId: string | undefined, method: string, params: Record<string, unknown>) => {
    if (method === "Target.attachedToTarget" && typeof params.sessionId === "string") {
      childTab.set(params.sessionId, tabId);
      let known = children.get(tabId);
      if (!known) children.set(tabId, (known = new Map()));
      known.set(params.sessionId, { envelope: sessionId, params });
    } else if (method === "Target.detachedFromTarget" && typeof params.sessionId === "string") {
      childTab.delete(params.sessionId);
      children.get(tabId)?.delete(params.sessionId);
      announced.delete(params.sessionId);
      for (const f of fronts) f.switches.delete(params.sessionId);
    }
    remember(tabId, sessionId, method, params);
    // A child comes and goes under one session per client: the one that asked for children.
    // Puppeteer keys a child by its session id alone, so a frame announced under a second
    // parent replaced the session object that frame was bound to, and whatever it waited for
    // next never came. chrome-devtools-mcp holds two sessions on every page, so any cross-site
    // frame that loaded after it connected hung the next snapshot until it timed out.
    const lifecycle = !sessionId && (method === "Target.attachedToTarget" || method === "Target.detachedFromTarget");
    for (const f of fronts) {
      const pages = f.pageSessions(tabId);
      if (!pages.length) continue;
      // A child session's events belong to the tab, not to any one synthetic session, so a
      // client holding two sessions on the tab still hears them once.
      if (sessionId) {
        if (f.hears(sessionId, method)) f.send({ method, params, sessionId });
      } else if (lifecycle) {
        const owner = f.childOwner(tabId);
        if (owner) f.send({ method, params, sessionId: owner });
      } else for (const sid of pages) if (f.hears(sid, method)) f.send({ method, params, sessionId: sid });
    }
  };

  peer.on("shared", onShared);
  peer.on("updated", onUpdated);
  peer.on("unshared", onUnshared);
  peer.on("cdp", onCdp);

  async function root(front: Front, msg: CdpRequest): Promise<unknown> {
    const p = msg.params ?? {};
    switch (msg.method) {
      case "Browser.getVersion":
        return { protocolVersion: "1.3", product: peer.product, revision: "", userAgent: peer.userAgent, jsVersion: "" };
      case "Browser.setDownloadBehavior":
        return {};
      case "Target.getBrowserContexts":
        return { browserContextIds: [] };
      case "Target.setDiscoverTargets":
        front.discover = p.discover !== false;
        // Chrome leaves `tab` targets out unless a filter asks for them, and the viewer's
        // page picker would trip over a type it has never seen.
        front.wantsTabs = JSON.stringify(p.filter ?? "").includes('"tab"');
        if (front.discover) {
          for (const tab of peer.tabs().values()) {
            if (front.wantsTabs) front.send({ method: "Target.targetCreated", params: { targetInfo: tabInfo(tab) } });
            front.send({ method: "Target.targetCreated", params: { targetInfo: pageInfo(tab) } });
          }
        }
        return {};
      case "Target.setAutoAttach":
        front.autoAttach = p.autoAttach === false ? "off" : JSON.stringify(p.filter ?? "").includes('"tab"') || front.wantsTabs ? "tabs" : "pages";
        for (const tab of peer.tabs().values()) attachRoot(front, tab);
        return {};
      case "Target.getTargets":
        return { targetInfos: [...peer.tabs().values()].map(pageInfo) };
      case "Target.getTargetInfo":
        return { targetInfo: pageInfo(needTab(p.targetId)) };
      case "Target.attachToTarget": {
        const tab = needTab(p.targetId);
        const sessionId = front.open(tab.tabId, "page");
        // The event first: Puppeteer builds its session object from the event and looks it
        // up by the id in the reply.
        front.send({ method: "Target.attachedToTarget", params: { sessionId, targetInfo: pageInfo(tab), waitingForDebugger: false } });
        return { sessionId };
      }
      case "Target.detachFromTarget":
        return detach(front, String(p.sessionId ?? ""));
      case "Target.createTarget": {
        const made = (await peer.call("tabs.create", { url: typeof p.url === "string" ? p.url : "about:blank" })) as { tabId: number };
        const tab = peer.tabs().get(made.tabId);
        if (!tab) throw new Refused("the new tab closed before it could be shared");
        return { targetId: tab.info.targetId };
      }
      case "Target.closeTarget":
        await peer.call("tabs.close", { tabId: needTab(p.targetId).tabId });
        return { success: true };
      case "Target.activateTarget":
        await peer.call("tabs.activate", { tabId: needTab(p.targetId).tabId });
        return {};
      default:
        return browserLevel(front, msg, needTab(undefined));
    }
  }

  /**
   * chrome.debugger exposes no Browser domain at all, and the three things below are the
   * ones a client actually reaches for. Closing, crashing or resizing is refused rather than
   * faked: this is a person's own window, not one launched for the agent.
   */
  async function browserLevel(front: Front, msg: CdpRequest, tab: LinkedTab): Promise<unknown> {
    const p = msg.params ?? {};
    if (msg.method === "Browser.getWindowForTarget") return peer.call("window.get", { tabId: byTarget(p.targetId)?.tabId ?? tab.tabId });
    if (msg.method === "Browser.getWindowBounds") return peer.call("window.get", { windowId: p.windowId });
    if (msg.method.startsWith("Browser.") || msg.method === "Target.createBrowserContext" || msg.method === "Target.disposeBrowserContext") {
      throw new Refused(`${msg.method} is not available on a linked browser; it is a person's own window. Use emulate to change the viewport.`);
    }
    return command(front, `root-${tab.tabId}`, tab.tabId, undefined, msg);
  }

  function detach(front: Front, sessionId: string): Record<string, never> {
    const s = front.sessions.get(sessionId);
    if (!s) throw new Refused("no session with that id");
    front.sessions.delete(sessionId);
    release(front, [sessionId]);
    const tab = peer.tabs().get(s.tabId);
    const targetId = s.level === "tab" ? tabTargetId(s.tabId) : tab?.info.targetId;
    front.send({ method: "Target.detachedFromTarget", params: { sessionId, targetId }, ...(s.parent ? { sessionId: s.parent } : {}) });
    return {};
  }

  async function inSession(front: Front, msg: CdpRequest, sessionId: string): Promise<unknown> {
    const p = msg.params ?? {};
    const s = front.sessions.get(sessionId);
    if (!s) {
      const tabId = childTab.get(sessionId);
      if (tabId === undefined || !front.pageSessions(tabId).length) throw new Refused("no session with that id");
      return command(front, sessionId, tabId, sessionId, msg);
    }
    const tab = peer.tabs().get(s.tabId);
    if (!tab) throw new Refused("that tab is no longer shared");
    if (s.level === "tab") {
      // The synthetic tab has exactly one job: hand over the page underneath it.
      if (msg.method === "Target.setAutoAttach" && p.autoAttach !== false && !front.pageSessions(s.tabId).some((id) => front.sessions.get(id)?.parent === sessionId)) {
        const page = front.open(s.tabId, "page", sessionId);
        front.send({
          method: "Target.attachedToTarget",
          params: { sessionId: page, targetInfo: pageInfo(tab), waitingForDebugger: false },
          sessionId,
        });
      }
      return {};
    }
    if (msg.method.startsWith("Browser.")) return browserLevel(front, msg, tab);
    if (msg.method === "Target.detachFromTarget" && typeof p.sessionId === "string" && front.sessions.has(p.sessionId)) {
      return detach(front, p.sessionId);
    }
    if (msg.method === "Target.setAutoAttach") return setAutoAttach(front, s, sessionId, msg);
    return command(front, sessionId, s.tabId, undefined, msg);
  }

  async function setAutoAttach(front: Front, s: Session, sessionId: string, msg: CdpRequest): Promise<unknown> {
    const { tabId } = s;
    if (msg.params?.autoAttach === false) {
      s.children = false;
      if ([...fronts].some((f) => f.childOwner(tabId))) return {};
      autoAttached.delete(tabId);
      return command(front, sessionId, tabId, undefined, msg);
    }
    if (autoAttached.has(tabId)) {
      // Another session on this client already has the children; a second copy of each is
      // exactly what the announcement above avoids.
      if (front.childOwner(tabId)) return {};
      s.children = true;
      for (const c of children.get(tabId)?.values() ?? []) {
        front.send({ method: "Target.attachedToTarget", params: { ...c.params, waitingForDebugger: false }, sessionId: c.envelope ?? sessionId });
      }
      return {};
    }
    // Marked before it is sent. Chrome announces the frames a page already has ahead of the
    // reply, and an announcement with nobody marked to hear it is lost.
    s.children = true;
    autoAttached.add(tabId);
    try {
      return await command(front, sessionId, tabId, undefined, msg);
    } catch (e) {
      s.children = false;
      autoAttached.delete(tabId);
      throw e;
    }
  }

  const server = http.createServer((req, res) => {
    const json = (body: unknown) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(body));
    };
    if (req.url === "/json/version") {
      return json({ Browser: peer.product, "Protocol-Version": "1.3", "User-Agent": peer.userAgent, webSocketDebuggerUrl: wsUrl });
    }
    if (req.url === "/json/list" || req.url === "/json") {
      // No per-page socket URL, on purpose. The site detector dials those to probe for a
      // login, and quietly inspecting somebody's own tabs is not something they agreed to by
      // sharing one with an agent.
      return json([...peer.tabs().values()].map((t) => ({ id: t.info.targetId, type: "page", url: t.info.url, title: t.info.title })));
    }
    res.statusCode = 404;
    res.end();
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      const front = new Front(ws);
      fronts.add(front);
      const gone = () => {
        if (fronts.delete(front)) release(front, [...front.switches.keys()]);
      };
      ws.on("close", gone);
      ws.on("error", gone);
      ws.on("message", (raw) => {
        let msg: CdpRequest;
        try {
          msg = JSON.parse(String(raw)) as CdpRequest;
        } catch {
          return;
        }
        if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
        trace?.("<-", msg as unknown as Record<string, unknown>);
        const reply = msg.sessionId ? { id: msg.id, sessionId: msg.sessionId } : { id: msg.id };
        (msg.sessionId ? inSession(front, msg, msg.sessionId) : root(front, msg)).then(
          (result) => front.send({ ...reply, result: result ?? {} }),
          (e: Error) => front.send({ ...reply, error: { code: e instanceof Refused ? -32000 : -32603, message: e.message } }),
        );
      });
    });
  });

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    peer.off("shared", onShared);
    peer.off("updated", onUpdated);
    peer.off("unshared", onUnshared);
    peer.off("cdp", onCdp);
    for (const c of wss.clients) c.terminate();
    wss.close();
    await new Promise<void>((r) => {
      server.closeAllConnections?.();
      server.close(() => r());
      setTimeout(r, 500).unref();
    });
  };
  peer.once("close", () => void close());

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      wsUrl = `ws://127.0.0.1:${port}/devtools/browser/linked`;
      log.info("linked browser endpoint up", { port, tabs: peer.tabs().size });
      const runtime: ChromeRuntime = {
        display: null,
        cdpPort: port,
        cdpUrl: `http://127.0.0.1:${port}`,
        // There is no process. Liveness is the link: once it drops, this reads as exited, so
        // anything that still holds the runtime stops trusting it.
        chrome: {
          pid: undefined,
          get exitCode() {
            return closed ? 0 : null;
          },
          unref() {},
          kill() {
            return false;
          },
        } as unknown as ChromeRuntime["chrome"],
        sandboxStatus: "unknown",
        gpuStatus: "unknown",
        profileDir: "",
        downloadDir: "",
        screen: { width: 0, height: 0 },
      };
      resolve({ runtime, close });
    });
  });
}
