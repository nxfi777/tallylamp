import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { BrowserRow } from "../src/browsers.js";
import { adminPrincipal, createAgent, createConnectorAgent, DEFAULT_AGENT_SCOPES, issueCredential, updateAgent } from "../src/auth.js";
import { grantsFor, letIn, request, requestBrowser, revokeGrant } from "../src/lending.js";
import { McpGateway } from "../src/mcp.js";
import { ago, called, TAB_HOLD_MS, TabSharing, type AgentSession } from "../src/tab-sharing.js";
import { stopDesktopCapture } from "../src/desktop-capture.js";
import { getDb } from "../src/db.js";
import { fakeCdpCalls, resetFakeCdp } from "../src/fake-chrome.js";
import { startTestServer, json, type TestCtx } from "./helpers.js";

const MIN = 60_000;

describe("who has which tab", () => {
  /** A chat in an app a person signed in, and a connection of a program with an agent token. */
  const session = (id: string, agent = id, openedAt = 0): AgentSession => ({ id, openedAt, principal: { type: "agent", id: agent, name: `${agent} (connector)`, labels: { kind: "connector" } } });
  const program = (id: string, agent = "bot", openedAt = 0): AgentSession => ({ id, openedAt, principal: { type: "agent", id: agent, name: agent, labels: {} } });
  const setup = (...sessions: AgentSession[]) => {
    const tabs = new TabSharing();
    return { tabs, seats: sessions.map((s) => Object.assign(tabs.join("B", s, 0), { acts: true })) };
  };

  it("gives a tab to the first to act in it, until it has been left alone for three minutes", () => {
    const claude = session("claude"), codex = session("codex");
    const { tabs, seats: [a, b] } = setup(claude, codex);
    assert.equal(tabs.take("B", "T1", a!, 0), null);
    assert.equal(tabs.take("B", "T1", b!, TAB_HOLD_MS - 1), a);
    assert.equal(tabs.take("B", "T2", b!, 0), null, "any other tab is free");
    assert.equal(tabs.take("B", "T1", b!, TAB_HOLD_MS), null);
    // It changed hands, so the first one cannot get it back by looking at it.
    tabs.look("T1", a!, TAB_HOLD_MS + 1);
    assert.equal(tabs.take("B", "T1", a!, TAB_HOLD_MS + 2), b);
  });

  it("never gives a tab to somebody for looking, but keeps it for its owner", () => {
    const { tabs, seats: [a, b] } = setup(session("claude"), session("codex"));
    tabs.look("T1", b!, 0);
    assert.equal(tabs.take("B", "T1", a!, 1), null);
    tabs.look("T1", a!, 2 * MIN);
    assert.equal(tabs.take("B", "T1", b!, 4 * MIN), a, "the owner was still reading it");
  });

  it("counts the three minutes from when a long call ends", () => {
    const { tabs, seats: [a, b] } = setup(session("claude"), session("codex"));
    tabs.take("B", "T1", a!, 0);
    tabs.done("T1", a!, 2 * MIN);
    assert.equal(tabs.take("B", "T1", b!, 4 * MIN), a);
    assert.equal(tabs.take("B", "T1", b!, 5 * MIN), null);
  });

  it("does not hold a chat that reconnected to what its own lost session had", () => {
    const { tabs, seats: [lost] } = setup(session("one", "claude"));
    tabs.take("B", "T1", lost!, 1_000);
    const back = Object.assign(tabs.join("B", session("two", "claude", 2_000), 2_000), { acts: true });
    assert.deepEqual(tabs.others("B", back.session, 2_001), []);
    assert.equal(tabs.take("B", "T1", back, 2_001), null);
  });

  it("keeps two chats in one app apart while both are calling", () => {
    const one = session("one", "claude"), two = session("two", "claude", 2_000);
    const { tabs, seats: [a, b] } = setup(one, two);
    a!.calledAt = a!.seenAt = 3_000;
    assert.equal(tabs.take("B", "T1", a!, 3_000), null);
    assert.equal(tabs.take("B", "T1", b!, 3_001), a);
    assert.equal(tabs.mark("B", "T1", two, 3_001), "in use by another session of yours");
  });

  it("takes all the connections of one program for one agent", () => {
    const reader = program("reader"), filler = program("filler", "bot", 1);
    const { tabs, seats: [a, b, c] } = setup(reader, filler, session("claude"));
    // They take turns in one tab, and neither is told of the other or kept waiting.
    for (const [seat, at] of [[a, 10], [b, 20], [a, 30], [b, 40]] as const) {
      assert.equal(tabs.take("B", "T1", seat!, at), null);
      tabs.done("T1", seat!, at);
      assert.equal(tabs.mark("B", "T1", reader, at), null);
      assert.equal(tabs.mark("B", "T1", filler, at), null);
    }
    const only = (me: AgentSession) => tabs.others("B", me, 41).map((s) => s.session.id);
    assert.deepEqual([only(reader), only(filler)], [["claude"], ["claude"]]);
    assert.deepEqual(only(c!.session), ["filler"], "to anybody else it is one agent, last seen on the connection it used last");

    // The tab is the program's: reading it on either connection keeps it, and one leaving does not free it.
    assert.equal(tabs.take("B", "T1", c!, 50), b);
    tabs.look("T1", a!, 2 * MIN);
    tabs.leave("B", b!);
    assert.equal(tabs.take("B", "T1", c!, 4 * MIN), a);
    tabs.leave("B", a!);
    assert.equal(tabs.take("B", "T1", c!, 4 * MIN), null);

    // And it is one agent when it comes to tabs that somebody else has.
    const back = Object.assign(tabs.join("B", program("back", "bot", 4 * MIN), 4 * MIN), { acts: true });
    assert.equal(tabs.take("B", "T1", back, 4 * MIN + 1), c);
  });

  it("counts neither a reader nor an agent whose access was taken back", () => {
    let allowed = true;
    const tabs = new TabSharing(() => allowed);
    const me = session("claude"), other = tabs.join("B", session("codex"), 0);
    tabs.join("B", me, 0);
    assert.deepEqual(tabs.others("B", me, 1), [], "it has only read");
    other.acts = true;
    assert.deepEqual(tabs.others("B", me, 1), [other]);
    allowed = false;
    assert.deepEqual(tabs.others("B", me, 1), []);
  });

  it("frees a session's tabs when it leaves, and forgets one that went quiet", () => {
    const { tabs, seats: [a, b] } = setup(session("claude"), session("codex"));
    tabs.take("B", "T1", a!, 0);
    assert.equal(tabs.mark("B", "T1", b!.session, 1), "in use by claude");
    assert.equal(tabs.mark("B", "T1", b!.session, 5 * MIN), "last used by claude 5 min ago");
    assert.deepEqual(tabs.others("B", b!.session, 5 * MIN), []);
    tabs.leave("B", a!);
    assert.equal(tabs.mark("B", "T1", b!.session, 1), null);
    assert.equal(tabs.take("B", "T1", b!, 1), null);
  });

  it("tells each session about another once", () => {
    const { tabs, seats: [a, b] } = setup(session("claude"), session("codex"));
    assert.deepEqual(tabs.meet("B", a!, 1), [b]);
    assert.deepEqual(tabs.meet("B", a!, 2), []);
    assert.deepEqual(tabs.meet("B", b!, 3), [a]);
  });

  it("does not introduce an agent again each time it reconnects", () => {
    const { tabs, seats: [a] } = setup(session("claude"));
    const next = (s: AgentSession, at: number) => Object.assign(tabs.join("B", s, at), { acts: true });
    for (const make of [program, session]) {
      const first = next(make("1", make.name, 1), 1);
      assert.deepEqual(tabs.meet("B", a!, 2), [first]);
      tabs.leave("B", first);
      next(make("2", make.name, 3), 3);
      assert.deepEqual(tabs.meet("B", a!, 4), []);
    }
  });

  it("knows when somebody else changed which tab is in front since the window was last looked at", () => {
    const claude = session("claude"), codex = session("codex");
    const { tabs } = setup(claude, codex);
    assert.equal(tabs.blindTo("B", claude), null, "nobody has moved anything");
    tabs.looked("B", claude, 10);
    tabs.changedFront("B", codex, 20);
    assert.equal(tabs.blindTo("B", claude), codex);
    assert.equal(tabs.blindTo("B", codex), null, "its own change is no surprise to it");
    tabs.looked("B", claude, 30);
    assert.equal(tabs.blindTo("B", claude), null);

    // What one connection of a program has seen or done is no surprise to its others.
    const [one, two] = [program("one"), program("two")];
    const seats = [one, two].map((s) => tabs.join("B", s, 40));
    assert.equal(tabs.blindTo("B", two), codex);
    tabs.looked("B", one, 50);
    assert.equal(tabs.blindTo("B", two), null);
    tabs.changedFront("B", one, 60);
    assert.equal(tabs.blindTo("B", two), null);
    assert.equal(tabs.blindTo("B", claude), one);
    tabs.changedFront("B", codex, 61);
    tabs.looked("B", one, 62);
    tabs.leave("B", seats[0]!);
    assert.equal(tabs.blindTo("B", two), null, "it is still here on the other one");
    tabs.leave("B", seats[1]!);
    assert.equal(tabs.blindTo("B", two), codex, "it has gone, and what it had seen with it");
  });

  it("names agents and ages the way a person would", () => {
    assert.equal(called(session("codex"), session("claude")), "codex");
    assert.equal(called(session("two", "claude"), session("one", "claude")), "another session of yours");
    assert.deepEqual([ago(4_400), ago(89_000), ago(150_000)], ["4 s ago", "89 s ago", "3 min ago"]);
  });
});

type Page = { id: number; url: string; selected: boolean; note?: string };
type Result = { isError?: boolean; content: Array<{ text?: string }>; structuredContent?: { pages?: Page[]; tallylamp?: string[] } };
type Binding = { firstAnswer?: Promise<unknown>; child?: { client: Client } };
type Gateway = { startBinding(session: { id: string }, binding: Binding, row: BrowserRow): Promise<void> };
const text = (result: Result) => result.content.map((item) => item.text ?? "").join("\n");
const ok = (result: Result) => { assert.ok(!result.isError, text(result)); return result; };
const refused = (result: Result, code: string) => {
  assert.equal(result.isError, true, text(result));
  const { error } = JSON.parse(result.content[0]!.text!) as { error: { code: string; message: string; retryable: boolean } };
  assert.equal(error.code, code, text(result));
  return error;
};

describe("two agents in one browser", { timeout: 20_000 }, () => {
  let ctx: TestCtx;
  /** An app a person signed in, so each of its connections is a chat. Codex has an agent token. */
  let claude: ReturnType<typeof createAgent>;
  let codex: ReturnType<typeof createAgent>;
  let browserId: string;
  /** The one Chrome behind every bridge: its tabs in the order they opened. */
  let chrome: string[];
  let calls: Array<{ who: string; name: string; args: Record<string, unknown> }>;
  let onCall: (who: string, name: string) => Promise<void>;
  let canNameTabs: boolean | "busy";
  /** Whether a new bridge has had its first answer from Chrome, which every call waits for. */
  let answersAtOnce: boolean;
  let requestId = 0;
  const names = new Map<string, string>();

  const rpc = async (token: string, method: string, params: unknown, sid?: string) => {
    const response = await json(`${ctx.url}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json, text/event-stream", "Content-Type": "application/json", ...(sid ? { "MCP-Session-Id": sid } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const envelope = typeof response.body === "string" ? JSON.parse(response.body.split("\n").find((line) => line.startsWith("data:"))!.slice(5)) : response.body;
    assert.ok(!envelope.error, JSON.stringify(envelope));
    return { result: envelope.result as Result, sid: response.headers.get("mcp-session-id")! };
  };
  /** One MCP connection: call tools on it, or end it. */
  const connect = async (agent: ReturnType<typeof createAgent>, label: string) => {
    const { sid } = await rpc(agent.token, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: label, version: "1" } });
    names.set(sid, label);
    return {
      call: async (name: string, args: Record<string, unknown> = {}) => (await rpc(agent.token, "tools/call", { name, arguments: args }, sid)).result,
      leave: () => ctx.mcp.close(sid),
    };
  };
  type Conn = Awaited<ReturnType<typeof connect>>;
  const bind = async (c: Conn) => ok(await c.call("tallylamp_use_browser", { browserId }));
  const ran = (who: string) => calls.filter((c) => c.who === who).map((c) => c.name);

  beforeEach(async () => {
    ctx = await startTestServer();
    const app = createConnectorAgent({ name: "Claude (connector)", scopes: [...DEFAULT_AGENT_SCOPES, "seed:write"], labels: { kind: "connector" } });
    claude = { agent: app, token: issueCredential("agent", app.id) };
    codex = createAgent({ name: "Codex" });
    browserId = (await ctx.browsers.create({ principal: claude.agent, via: "mcp", name: "Shared" })).id;
    letIn(ctx.browsers, adminPrincipal(), browserId, codex.agent.id, "control");
    chrome = ["T1"]; calls = []; onCall = async () => {}; canNameTabs = true; answersAtOnce = true;
    const gateway = ctx.mcp as unknown as Gateway;
    const start = gateway.startBinding.bind(ctx.mcp);
    let first = 1;
    gateway.startBinding = async (session, binding, row) => {
      await start(session, binding, row);
      if (answersAtOnce) binding.firstAnswer = Promise.resolve();
      const who = names.get(session.id)!;
      // Every bridge numbers the pages for itself, in the order it met them. Ten apart here, so
      // a number that crossed from one connection to another could not pass by luck.
      const numbers = new Map<string, number>();
      let next = first;
      first += 10;
      let selected = chrome[0]!;
      const pages = () => chrome.map((tab) => {
        if (!numbers.has(tab)) numbers.set(tab, next++);
        return { id: numbers.get(tab)!, url: `https://example.test/${tab}`, selected: tab === selected };
      });
      const listed = () => ({
        content: [{ type: "text", text: `## Pages\n${pages().map((p) => `${p.id}: Page (${p.url})${p.selected ? " [selected]" : ""}`).join("\n")}` }],
        structuredContent: { pages: pages() },
      });
      pages();
      binding.child = { client: {
        close: async () => {},
        callTool: async ({ name, arguments: args = {} }: { name: string; arguments?: Record<string, unknown> }) => {
          const tab = [...numbers].find(([, id]) => id === args.pageId)?.[0];
          if (name === "get_tab_id") {
            if (canNameTabs === "busy") throw new McpError(ErrorCode.RequestTimeout, "Request timed out");
            if (!canNameTabs || !tab) throw new Error("unknown tool");
            return { content: [], structuredContent: { tabId: tab } };
          }
          calls.push({ who, name, args });
          await onCall(who, name);
          if (name === "new_page") chrome.push((selected = `T${chrome.length + 1}`));
          if (name === "close_page" && tab) chrome.splice(chrome.indexOf(tab), 1);
          return ["list_pages", "new_page", "close_page"].includes(name) ? listed() : { content: [{ type: "text", text: `${name} ran` }] };
        },
      } as unknown as Client };
    };
  });
  afterEach(async () => { await ctx.close(); });

  it("lets both act at the same moment, each in its own tab, and tells each about the other once", async () => {
    const a = await connect(claude, "claude"), b = await connect(codex, "codex");
    await bind(a);
    const joined = await bind(b);
    assert.match(text(joined), /\[tallylamp\] Claude is also working in this browser\..*open one with new_page/);

    const opened = ok(await b.call("new_page", { url: "https://example.test/" }));
    const own = opened.structuredContent!.pages!.find((p) => p.selected)!.id;
    assert.doesNotMatch(text(opened), /also working/, "said once, not on every result");
    // Both calls have to be inside their bridges before either may finish.
    let inside = 0, release!: () => void;
    const together = new Promise<void>((resolve) => { release = resolve; });
    onCall = async (_who, name) => { if (name === "click") { if (++inside === 2) release(); await together; } };
    const [one, two] = await Promise.all([a.call("click", { pageId: 1, uid: "1_1" }), b.call("click", { pageId: own, uid: "1_1" })]);
    ok(one!); ok(two!);
    assert.match(text(one!), /Codex is also working in this browser/);
    assert.equal(ctx.browsers.controlState(browserId).controllerId, claude.agent.id, "one lease, held by whoever took it first");
  });

  it("keeps an agent out of a tab another is using, by name, and lets it read there", async () => {
    const a = await connect(claude, "claude"), b = await connect(codex, "codex");
    await bind(a); await bind(b);
    ok(await a.call("click", { pageId: 1, uid: "1_1" }));

    const listed = ok(await b.call("list_pages"));
    const theirs = listed.structuredContent!.pages![0]!;
    assert.equal(theirs.id, 11, "the same tab has another number here");
    assert.equal(theirs.note, "in use by Claude");
    assert.match(text(listed), /^11: .*\[in use by Claude\]$/m);

    const error = refused(await b.call("click", { pageId: 11, uid: "1_1" }), "tab_in_use");
    assert.match(error.message, /Page 11 is in use by Claude, last active \d+ s ago, so click was not run\..*new_page/);
    assert.equal(error.retryable, false, "trying again would not help: it needs a tab of its own");
    for (const name of ["navigate_page", "evaluate_script", "close_page", "performance_start_trace", "lighthouse_audit"]) refused(await b.call(name, { pageId: 11 }), "tab_in_use");
    ok(await b.call("take_snapshot", { pageId: 11 }));
    ok(await b.call("select_page", { pageId: 11 }));
    assert.deepEqual(ran("codex"), ["list_pages", "take_snapshot", "select_page"], "nothing refused reached Chrome");

    // It has the tab for as long as it works there, and no longer than it is here.
    await a.leave();
    ok(await b.call("click", { pageId: 11, uid: "1_1" }));
  });

  it("opens a tab behind the others only while somebody else is working", async () => {
    const a = await connect(claude, "claude");
    await bind(a);
    ok(await a.call("new_page", { url: "https://example.test/" }));
    assert.equal("background" in calls.at(-1)!.args, false);
    const b = await connect(codex, "codex");
    await bind(b);
    ok(await b.call("new_page", { url: "https://example.test/" }));
    assert.equal(calls.at(-1)!.args.background, true);
    ok(await b.call("new_page", { url: "https://example.test/", background: false }));
    assert.equal(calls.at(-1)!.args.background, false, "an agent that asks for the front gets it");
  });

  it("refuses what would take the browser from under the other agent, until that agent is gone", async () => {
    const a = await connect(claude, "claude"), b = await connect(codex, "codex");
    await bind(a); await bind(b);
    const own = ok(await b.call("new_page")).structuredContent!.pages!.find((p) => p.selected)!.id;
    ok(await b.call("click", { pageId: own, uid: "1_1" }));
    for (const name of ["tallylamp_stop_browser", "tallylamp_delete_browser", "tallylamp_save_profile", "tallylamp_update_profile"]) {
      assert.match(refused(await a.call(name, { browserId }), "others_at_work").message, /Codex is also working in this browser/, name);
    }
    assert.match(refused(await a.call("resize_page", { pageId: 1, width: 400, height: 800 }), "others_at_work").message, /emulate/);
    assert.ok(ctx.browsers.runtime(browserId), "still running");
    ok(await a.call("emulate", { pageId: 1, viewport: "400x800x1" }));

    // Revoking is how an owner ends it, and takes effect without waiting for the other to call.
    revokeGrant(ctx.browsers, browserId, codex.agent.id, adminPrincipal());
    assert.equal((await b.call("click", { pageId: own, uid: "1_1" })).isError, true);
    ok(await a.call("tallylamp_stop_browser", { browserId }));
  });

  it("pauses both while a person has control", async () => {
    const a = await connect(claude, "claude"), b = await connect(codex, "codex");
    await bind(a); await bind(b);
    ok(await a.call("click", { pageId: 1, uid: "1_1" }));
    const own = ok(await b.call("new_page")).structuredContent!.pages!.find((p) => p.selected)!.id;
    ctx.browsers.acquireControl(browserId, "human", "operator", { force: true });
    refused(await a.call("click", { pageId: 1, uid: "1_1" }), "human_controlling_browser");
    refused(await b.call("click", { pageId: own, uid: "1_1" }), "human_controlling_browser");
    ctx.browsers.releaseControl(browserId);
    ok(await a.call("click", { pageId: 1, uid: "1_1" }));
    ok(await b.call("click", { pageId: own, uid: "1_1" }));
  });

  it("neither counts nor bothers an agent that may only read", async () => {
    letIn(ctx.browsers, adminPrincipal(), browserId, codex.agent.id, "read");
    const a = await connect(claude, "claude"), b = await connect(codex, "codex");
    await bind(a);
    assert.doesNotMatch(text(await bind(b)), /also working/);
    ok(await b.call("take_snapshot", { pageId: 11 }));
    assert.doesNotMatch(text(ok(await a.call("click", { pageId: 1, uid: "1_1" }))), /also working/);
    for (const name of ["performance_start_trace", "lighthouse_audit"]) refused(await b.call(name, { pageId: 11 }), "grant_level_insufficient");
    ok(await a.call("tallylamp_stop_browser", { browserId }));
  });

  it("keeps two chats in one app apart, and lets one that reconnected carry on", async () => {
    const one = await connect(claude, "one"), two = await connect(claude, "two");
    await bind(one); await bind(two);
    ok(await one.call("click", { pageId: 1, uid: "1_1" }));
    assert.match(refused(await two.call("click", { pageId: 11, uid: "1_1" }), "tab_in_use").message, /another session of yours/);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const back = await connect(claude, "back");
    await bind(back);
    ok(await back.call("click", { pageId: 21, uid: "1_1" }));
  });

  it("never comes between the connections of one program, and keeps others out of its tab", async () => {
    browserId = (await ctx.browsers.create({ principal: codex.agent, via: "mcp", name: "Codex's own" })).id;
    letIn(ctx.browsers, adminPrincipal(), browserId, claude.agent.id, "control");
    // One connection reads a page and another fills it in, in the same tab and by turns.
    const reader = await connect(codex, "reader"), filler = await connect(codex, "filler");
    const said: Result[] = [];
    const does = async (c: Conn, name: string, args?: Record<string, unknown>) => { said.push(ok(await c.call(name, args))); return said.at(-1)!; };
    await does(reader, "tallylamp_use_browser", { browserId }); await does(filler, "tallylamp_use_browser", { browserId });
    for (let turn = 0; turn < 2; turn++) {
      await does(reader, "navigate_page", { pageId: 1, url: "https://example.test/" });
      await does(reader, "evaluate_script", { pageId: 1, function: "() => 1" });
      await does(filler, "list_pages");
      await does(filler, "evaluate_script", { pageId: 11, function: "() => 1" });
      await does(filler, "type_text", { pageId: 11, text: "1" });
    }
    await does(filler, "resize_page", { pageId: 11, width: 400, height: 800 });
    await does(filler, "new_page", { url: "https://example.test/" });
    assert.equal("background" in calls.at(-1)!.args, false, "in front, as for an agent alone");
    await does(reader, "list_pages");
    await does(reader, "tallylamp_list_browsers");
    for (const result of said) {
      assert.doesNotMatch(text(result), /\[tallylamp\]|in use|last used|othersAtWork/);
      assert.ok(!result.structuredContent?.pages?.some((page) => page.note));
    }

    // To everybody else they are one agent, and either of them keeps its tab.
    const a = await connect(claude, "claude");
    assert.match(text(await bind(a)), /\[tallylamp\] Codex is also working/);
    assert.match(refused(await a.call("click", { pageId: 21, uid: "1_1" }), "tab_in_use").message, /in use by Codex/);
    await filler.leave();
    refused(await a.call("click", { pageId: 21, uid: "1_1" }), "tab_in_use");
    await a.leave();

    // Nor does one of them keep the other from stopping their browser.
    const again = await connect(codex, "again");
    await bind(again);
    ok(await again.call("click", { pageId: 31, uid: "1_1" }));
    ok(await reader.call("tallylamp_stop_browser", { browserId }));
    assert.equal(ctx.browsers.runtime(browserId), undefined);
  });

  it("goes on without the guard on a worker whose bridge cannot name its tabs yet", async () => {
    canNameTabs = false;
    const a = await connect(claude, "claude"), b = await connect(codex, "codex");
    await bind(a); await bind(b);
    ok(await a.call("click", { pageId: 1, uid: "1_1" }));
    ok(await b.call("click", { pageId: 11, uid: "1_1" }));
    ok(await b.call("list_pages"));

    // Too busy to say is another matter: it could be the other agent's tab.
    canNameTabs = "busy";
    const error = refused(await b.call("fill", { pageId: 11, uid: "1_1", value: "x" }), "browser_unavailable");
    assert.match(error.message, /still running in this browser, so fill was not run/);
    assert.deepEqual(ran("codex"), ["click", "list_pages"]);
    ok(await b.call("list_pages"));
  });

  it("sends nothing to a browser that has not answered yet, says what holds it up, and carries on after", async () => {
    const patience = (McpGateway as unknown as { PATIENCE_MS: { first: number; again: number } }).PATIENCE_MS;
    const usual = { ...patience };
    Object.assign(patience, { first: 60, again: 20 });
    try {
      const a = await connect(claude, "claude"), b = await connect(codex, "codex");
      await bind(a);
      ok(await a.call("click", { pageId: 1, uid: "1_1" }));

      // Claude's page is stuck on its site or has a dialog open, and only now does Codex connect.
      answersAtOnce = false;
      let settle!: () => void;
      const stuck = new Promise<void>((resolve) => { settle = resolve; });
      onCall = async (who) => { if (who === "codex") await stuck; };
      await bind(b);
      for (let i = 0; i < 2; i++) {
        const error = refused(await b.call("new_page", { url: "https://example.test/" }), "browser_unavailable");
        assert.match(error.message, /new_page was not run\. A page that is still waiting for its site, or has an alert/);
        assert.equal(error.retryable, true);
      }
      ok(await a.call("click", { pageId: 1, uid: "1_1" }));

      settle();
      ok(await b.call("list_pages"));
      assert.deepEqual(ran("codex"), ["list_pages", "list_pages"], "asked once, and what was refused did not run after all");
      assert.deepEqual(chrome, ["T1"]);
    } finally {
      Object.assign(patience, usual);
    }
  });

  it("lists who else is at work, for an agent choosing a browser", async () => {
    const a = await connect(claude, "claude"), b = await connect(codex, "codex");
    await bind(a);
    const seen = JSON.parse(text(ok(await b.call("tallylamp_list_browsers")))) as Array<{ id: string; othersAtWork?: string[] }>;
    assert.deepEqual(seen.find((row) => row.id === browserId)!.othersAtWork, ["Claude"]);
    const mine = JSON.parse(text(ok(await a.call("tallylamp_list_browsers"))).split("\n[tallylamp]")[0]!) as Array<{ othersAtWork?: string[] }>;
    assert.equal(mine[0]!.othersAtWork, undefined);
  });

  it("has an agent look again before native input, once somebody else has changed what is in front", async () => {
    const a = await connect(claude, "claude"), b = await connect(codex, "codex");
    await bind(a); await bind(b);
    // The permission alone. Granting it properly wants a real display.
    getDb().prepare(`UPDATE browsers SET agent_desktop_enabled = 1 WHERE id = ?`).run(browserId);
    const process = () => Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill: () => true });
    const screen = process();
    const frames = setInterval(() => screen.stdout.emit("data", Buffer.from([255, 216, 1, 255, 217])), 5);
    let pressed = 0;
    Object.assign(ctx.browsers.runtime(browserId)!, { display: ":99", desktopSpawn: ((bin: string, args: string[]) => {
      if (bin === "ffmpeg") return screen;
      if (args[0] === "key") pressed++;
      const input = process();
      setImmediate(() => input.emit("close", 0));
      return input;
    }) as unknown as typeof spawn });
    const look = async (c: Conn) => ok(await c.call("tallylamp_desktop_screenshot", { browserId }));
    const press = (c: Conn) => c.call("tallylamp_desktop_action", { browserId, action: "key", keys: ["Enter"] });
    try {
      await look(a);
      ok(await press(a));
      const own = ok(await b.call("new_page")).structuredContent!.pages!.find((p) => p.selected)!.id;
      ok(await press(a)); // It opened behind, so nothing in front has changed.
      ok(await b.call("select_page", { pageId: own, bringToFront: true }));
      assert.match(refused(await press(a), "others_at_work").message, /^Codex changed what is in front.*Take a new screenshot/);
      assert.equal(pressed, 2, "the refused key never reached the screen");
      await look(a);
      ok(await press(a));

      // Native input moves things too, so two connections of the owner take turns looking.
      const again = await connect(claude, "again");
      await bind(again);
      refused(await press(again), "others_at_work");
      await look(again);
      ok(await press(again));
      assert.match(refused(await press(a), "others_at_work").message, /^another session of yours changed/);
    } finally {
      clearInterval(frames);
      stopDesktopCapture(browserId);
    }
  });

  it("gives each agent a recording of its own", async () => {
    const a = await connect(claude, "claude"), b = await connect(codex, "codex");
    await bind(a); await bind(b);
    resetFakeCdp();
    assert.match(text(await b.call("tallylamp_screencast_start")), /say which page to record: pass your pageId/, "never the other agent's page by accident");
    ok(await a.call("tallylamp_screencast_start", { targetId: "t1", armSeconds: 5 }));
    ok(await b.call("tallylamp_screencast_start", { targetId: "t2", armSeconds: 5 }));
    assert.equal(fakeCdpCalls.filter((c) => c.method === "Page.startScreencast").length, 2);
    assert.match(text(await a.call("tallylamp_screencast_start", { targetId: "t1" })), /already running/);
    ok(await a.call("tallylamp_screencast_stop"));
    assert.match(text(await a.call("tallylamp_screencast_stop")), /no recording is running in this browser that you started/);

    // Codex is a program: it may collect its recording on another connection, even after the first
    // has gone. A chat's recording is nobody else's, and goes with the chat.
    ok(await a.call("tallylamp_screencast_start", { targetId: "t1", armSeconds: 5 }));
    await a.leave(); await b.leave();
    const c = await connect(claude, "claude 2"), d = await connect(codex, "codex 2");
    await bind(c); await bind(d);
    assert.match(text(await c.call("tallylamp_screencast_stop")), /that you started/);
    ok(await d.call("tallylamp_screencast_stop"));
    assert.match(text(await d.call("tallylamp_screencast_stop")), /no recording is running in this browser;/);
  });
});

describe("letting an agent in from the dashboard", { timeout: 20_000 }, () => {
  let ctx: TestCtx;
  beforeEach(async () => { ctx = await startTestServer(); });
  afterEach(async () => { await ctx.close(); });
  const put = (browserId: string, agentId: string, body: unknown, headers: Record<string, string> = { Cookie: ctx.cookie, Origin: ctx.url }) =>
    json(`${ctx.url}/api/v1/browsers/${browserId}/grants/${agentId}`, { method: "PUT", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

  it("gives access until it is revoked, and answers what the agent had already asked", async () => {
    const guest = createAgent({ name: "Codex" });
    const browserId = (await ctx.browsers.create({ principal: adminPrincipal(), via: "dashboard" })).id;
    assert.deepEqual(ctx.browsers.listVisible(guest.agent), []);
    const asked = requestBrowser(ctx.browsers, guest.agent, { browserId, access: "control", reason: "work beside you" });
    assert.equal(asked.state, "pending");

    const given = await put(browserId, guest.agent.id, {});
    assert.equal(given.status, 200, JSON.stringify(given.body));
    assert.deepEqual((given.body as { browser: { lentTo: unknown[] } }).browser.lentTo.map((g) => { const { grantId: _id, ...rest } = g as Record<string, unknown>; return rest; }),
      [{ granteeId: guest.agent.id, access: "control", expiresAt: null, grantedBy: "admin" }]);
    assert.deepEqual(ctx.browsers.listVisible(guest.agent).map((row) => row.id), [browserId]);
    assert.equal(request((asked as { requestId: string }).requestId).state, "granted");

    // Giving it again changes the level. There is never a second grant to revoke.
    assert.equal((await put(browserId, guest.agent.id, { access: "read" })).status, 200);
    assert.deepEqual(grantsFor(browserId).map((g) => g.access), ["read"]);
    const gone = await json(`${ctx.url}/api/v1/browsers/${browserId}/grants/${guest.agent.id}`, { method: "DELETE", headers: { Cookie: ctx.cookie, Origin: ctx.url } });
    assert.equal(gone.status, 200);
    assert.deepEqual(ctx.browsers.listVisible(guest.agent), []);
  });

  it("is the administrator's alone, and refuses what would mean nothing", async () => {
    const owner = createAgent({ name: "Claude" }), other = createAgent({ name: "Codex" });
    const browserId = (await ctx.browsers.create({ principal: owner.agent, via: "mcp" })).id;
    assert.equal((await put(browserId, other.agent.id, {}, { Authorization: `Bearer ${owner.token}` })).status, 403, "an owner lends by answering a request, with its own scope");
    assert.throws(() => letIn(ctx.browsers, owner.agent, browserId, other.agent.id, "control"), /only the administrator/);
    assert.equal((await put(browserId, owner.agent.id, {})).status, 409);
    assert.equal((await put(browserId, "agt_missing", {})).status, 404);
    assert.equal((await put(browserId, other.agent.id, { access: "everything" })).status, 400);
    updateAgent(other.agent.id, { enabled: false });
    assert.match(JSON.stringify((await put(browserId, other.agent.id, {})).body), /disabled/);
    assert.deepEqual(grantsFor(browserId), []);
  });
});
