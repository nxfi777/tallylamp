// Linked browsers, end to end: the real extension loaded into a real Chrome, paired against a
// real local server, a real tab shared, and driven through the real chrome-devtools-mcp bridge.
//
// The unit suite stands a scripted peer in for chrome.debugger, which cannot tell you whether
// Chrome agrees. This can. It found that Chrome lets an extension debug its OWN pages, which
// the scripted peer had no way to know. Run it after touching extension/ or src/linked*.ts:
//
//   node scripts/linked-e2e.mjs            (CHROME_BIN overrides the browser path)
//
// Two sequential headless Chromes, the second with the "Extensions on chrome-extension:// URLs"
// flag on, both killed in finally. Needs a branded Chrome or Chromium, which is why it
// is not part of `npm test`.
import http from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import WebSocket from "ws";
const OUT = process.argv[2] ?? path.join(os.tmpdir(), "tallylamp-linked-e2e"); mkdirSync(OUT, { recursive: true }); const EXT = path.resolve("extension");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);
const pages = http.createServer((req, res) => { res.setHeader("content-type", "text/html");
  // A cross-site frame (localhost, not 127.0.0.1) that arrives three seconds after the page.
  if (req.url.includes("crosssite")) return res.end(`<title>Cross-site</title><h1>Hello from a real tab</h1><script>setTimeout(() => { const f = document.createElement("iframe"); f.src = "http://localhost:" + location.port + "/two"; document.body.append(f); }, 3000)</script>`);
  res.end(req.url.startsWith("/two") ? "<title>Second page</title><h1>Second</h1>" : "<title>Linked e2e page</title><h1 id=h>Hello from a real tab</h1><button onclick=\"document.getElementById('h').textContent='clicked'\">Press me</button><input type=file id=f>"); });
await new Promise((r) => pages.listen(0, "127.0.0.1", r)); const PP = pages.address().port;
const data = path.join(OUT, "e2e-data"); rmSync(data, { recursive: true, force: true }); mkdirSync(data, { recursive: true });
const PORT = 19000 + Math.floor(Math.random() * 900); const base = `http://127.0.0.1:${PORT}`;
const startService = () => spawn(process.execPath, ["--import", "tsx", "src/index.ts"], { env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1", ADMIN_SECRET: "e2e-secret-value-12345", TALLYLAMP_DATA_DIR: data, TALLYLAMP_FAKE_CHROME: "1", TALLYLAMP_PUBLIC_URL: base }, stdio: "ignore" });
let svc = startService();
const chromes = []; let failed = 0;
const timings = [];
const timed = async (surface, action, run) => {
  const start = performance.now(); let ok = false;
  try { const result = await run(); ok = !result?.err && result?.ok !== false; return result; }
  finally {
    timings.push({ surface, action, durationMs: performance.now() - start, ok });
    const file = path.join(OUT, "action-timings.json");
    writeFileSync(file + ".tmp", JSON.stringify({ measuredAt: new Date().toISOString(), note: "Real Chrome, real extension, local real service and MCP. Artificial sleeps outside each call are excluded; one/few observations per action, not percentiles. Expected permission denials are marked ok:false.", timings }, null, 2));
    renameSync(file + ".tmp", file);
  }
};
const check = (name, ok, detail = "") => { log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + String(detail).slice(0, 220).replace(/\s+/g, " ") : ""}`); if (!ok) failed++; };
/** One headless Chrome on a CDP pipe, killed in finally. Returns its `send`. */
const launch = (dir, flags = []) => {
  const profile = path.join(OUT, dir); rmSync(profile, { recursive: true, force: true });
  const chrome = spawn(process.env.CHROME_BIN ?? (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome"), ["--headless=new", "--remote-debugging-pipe", "--enable-unsafe-extension-debugging", `--user-data-dir=${profile}`, "--no-first-run", "--disable-gpu", ...flags, "about:blank"], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  chromes.push(chrome);
  let id = 0, buf = ""; const waits = new Map(); const heard = [];
  chrome.stdio[4].on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\0")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); if (m.id && waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); } else if (m.method) heard.push(m); } });
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const i = ++id;
    const timeout = setTimeout(() => { waits.delete(i); rej(new Error(`${method}: timed out after 90 seconds`)); }, 90_000);
    waits.set(i, (m) => { clearTimeout(timeout); m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result); });
    chrome.stdio[3].write(JSON.stringify({ id: i, method, params, sessionId }) + "\0");
  });
  return Object.assign(send, { heard });
};
/** Script in the extension's panel page, which can message its service worker. Opens one in a tab unless given another. */
const panelOf = async (send, extId, opened) => {
  const targetId = opened ?? (await send("Target.createTarget", { url: `chrome-extension://${extId}/panel.html` })).targetId;
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  await sleep(1200);
  const run = async (expr) => timed("extension", expr.match(/type:\s*["\']([^"\']+)/)?.[1] ?? "panel evaluation", async () => { const r = await send("Runtime.evaluate", { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true }, sessionId); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text); return r.result.value; });
  return Object.assign(run, { sessionId });
};
try {
  for (let i = 0; i < 60; i++) { try { await fetch(`${base}/api/v1/openapi.json`); break; } catch { await sleep(250); } }
  const login = await fetch(`${base}/api/v1/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret: "e2e-secret-value-12345" }) });
  const cookie = login.headers.get("set-cookie").split(";")[0]; const H = { "content-type": "application/json", cookie, origin: base };
  const agent = await (await fetch(`${base}/api/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "E2E agent" }) })).json();
  const agentId = agent.agent?.id ?? agent.id; const agentToken = agent.token;

  const send = launch("e2e-profile");
  const { id: extId } = await send("Extensions.loadUnpacked", { path: EXT });
  check("extension loads unpacked in real Chrome", Boolean(extId), extId);
  // Render the existing panel fixtures in this test Chrome; no extra browser is needed.
  const { targetId: demoTarget } = await send("Target.createTarget", { url: `chrome-extension://${extId}/panel.html?demo=shared-connecting` });
  const { sessionId: demoSession } = await send("Target.attachToTarget", { targetId: demoTarget, flatten: true });
  await sleep(500);
  for (const width of [375, 768, 1440]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false }, demoSession);
    const { result } = await send("Runtime.evaluate", { expression: "({text:document.body.innerText,overflow:document.documentElement.scrollWidth>innerWidth})", returnByValue: true }, demoSession);
    check(`reconnecting panel at ${width}px pauses the control claim without overflow`, /Reconnecting\./.test(result.value.text) && !/Your agent can see and control/.test(result.value.text) && !result.value.overflow, result.value.text);
    const { data: screenshot } = await send("Page.captureScreenshot", { format: "png" }, demoSession);
    writeFileSync(path.join(OUT, `panel-reconnecting-${width}.png`), Buffer.from(screenshot, "base64"));
  }
  await send("Target.closeTarget", { targetId: demoTarget });
  await send("Target.createTarget", { url: `http://127.0.0.1:${PP}/` });
  const inExt = await panelOf(send, extId);
  const state = () => inExt(`return (await chrome.runtime.sendMessage({type:"getState"})).state`);

  await inExt(`await chrome.runtime.sendMessage({type:"startPairing", server:"127.0.0.1:${PORT}"}); return 1`);
  let st = await state();
  check("popup -> worker: pairing started, code shown", st.link === "pairing" && /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(st.pairing?.userCode ?? ""), JSON.stringify(st.pairing?.userCode ?? st.error));
  const approve = await fetch(`${base}/api/v1/links/pair/${st.pairing.userCode}/approve`, { method: "POST", headers: H, body: JSON.stringify({ agentIds: [agentId], name: "E2E Chrome" }) });
  check("dashboard approves the code", approve.status === 201, approve.status);
  const { browserId: pairedBrowserId } = await approve.json();
  for (let i = 0; i < 20 && (st = await state()).link !== "online"; i++) await sleep(500);
  check("extension collects its token and connects", st.link === "online", `${st.link} ${st.error ?? ""}`);

  const tabId = await inExt(`const t=(await chrome.tabs.query({})).find(t=>t.url.startsWith("http://127.0.0.1:${PP}")); return t?.id`);
  const denied = await inExt(`const t=(await chrome.tabs.query({})).find(t=>t.url.startsWith("chrome-extension://")); return (await chrome.runtime.sendMessage({type:"shareTab", tabId:t.id, site:null}))`);
  check("sharing an extension page is refused with a human sentence", denied.ok === false, denied.error);
  await send("Target.createTarget", { url: `${base}/` }); await sleep(800);
  const dash = await inExt(`const t=(await chrome.tabs.query({})).find(t=>t.url.startsWith("${base}")); return (await chrome.runtime.sendMessage({type:"shareTab", tabId:t.id, site:null}))`);
  check("sharing the Tallylamp dashboard itself is refused", dash.ok === false && /Tallylamp dashboard/.test(dash.error), dash.error);
  const sharedRes = await inExt(`return await chrome.runtime.sendMessage({type:"shareTab", tabId:${tabId}, site:"127.0.0.1"})`);
  check("chrome.debugger attaches and the tab is shared", sharedRes.ok && sharedRes.state.shared.length === 1, sharedRes.error ?? JSON.stringify(sharedRes.state.shared));
  // The orange group is the tab strip's mark for what an agent can use, so it may only hold shared
  // tabs. Chrome files a tab that a shared page opens straight into the opener's group.
  const groupOf = (id) => inExt(`return (await chrome.tabs.get(${id})).groupId`);
  const sharedGroup = await groupOf(tabId);
  check("the shared tab joins the Tallylamp group", sharedGroup > -1, sharedGroup);
  await inExt(`await chrome.debugger.sendCommand({tabId:${tabId}}, "Runtime.evaluate", {expression:"window.open('/two?opened'); 1", userGesture:true}); return 1`);
  await sleep(1000);
  const opened = await inExt(`return (await chrome.tabs.query({})).find(t=>(t.url||t.pendingUrl||"").endsWith("?opened"))`);
  st = await state();
  check("a tab the shared page opens is moved out of the group, and is not shared", opened?.groupId === -1 && !st.shared.some((t) => t.tabId === opened.id) && (await groupOf(tabId)) === sharedGroup,
    JSON.stringify({ opened: opened && [opened.id, opened.groupId], opener: await groupOf(tabId), shared: st.shared.map((t) => t.tabId) }));
  if (opened) await inExt(`await chrome.tabs.remove(${opened.id}); return 1`);

  // A transient link failure must keep all existing debugger attachments and replay them to
  // the server. The user should not need Stop -> Share to make three tabs usable again.
  const extraTabs = await inExt(`const ids=[]; for (let i=0;i<2;i++) { const t=await chrome.tabs.create({url:"http://127.0.0.1:${PP}/two",active:false}); ids.push(t.id); } return ids`);
  await sleep(500);
  for (const id of extraTabs) await inExt(`return await chrome.runtime.sendMessage({type:"shareTab",tabId:${id},site:"127.0.0.1"})`);
  // Restart the local test server, preserving its database and pairing token.
  await new Promise((resolve) => { svc.once("exit", resolve); svc.kill("SIGTERM"); });
  st = await state();
  check("a dropped link pauses access but retains all three shared tabs", st.link === "offline" && st.shared.length === 3, `${st.link}, ${st.shared.length} tabs`);
  svc = startService();
  for (let i = 0; i < 40 && (st = await state()).link !== "online"; i++) await sleep(250);
  const reconnected = await (await fetch(`${base}/api/v1/browsers/${pairedBrowserId}`, { headers: H })).json();
  check("reconnect restores all three tabs on both sides without resharing", st.link === "online" && st.shared.length === 3 && reconnected.browser?.link?.sharedTabs.length === 3, `${st.link}, ${st.shared.length} local / ${reconnected.browser?.link?.sharedTabs.length} server tabs`);
  for (const id of extraTabs) await inExt(`return await chrome.runtime.sendMessage({type:"unshareTab",tabId:${id}})`);

  const rpc = (method, params, extra = {}) => fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${agentToken}`, accept: "application/json, text/event-stream", "content-type": "application/json", "MCP-Protocol-Version": "2025-11-25", ...extra }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(90_000) });
  const init = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
  const sess = { "MCP-Session-Id": init.headers.get("mcp-session-id") };
  const call = async (name, args = {}) => timed("mcp", name, async () => { const t = await (await rpc("tools/call", { name, arguments: args }, sess)).text(); const line = t.split("\n").find((l) => l.startsWith("data:")); const m = JSON.parse(line ? line.slice(5) : t); if (m.error) return { err: true, text: m.error.message }; const r = m.result; return { err: Boolean(r.isError), text: r.content.map((c) => c.text ?? `[${c.type}]`).join("\n") }; });
  const listed = JSON.parse((await call("tallylamp_list_browsers")).text); const b = (listed.browsers ?? listed).find((x) => x.kind === "linked");
  check("agent sees the linked browser, online, with its shared tab", b?.link?.online === true && b.link.sharedTabs.length === 1, JSON.stringify(b?.link));
  const used = await call("tallylamp_use_browser", { browserId: b.id }); check("tallylamp_use_browser binds (real Puppeteer connect through the shim)", !used.err, used.text);
  const lp = await call("list_pages"); check("list_pages shows the real tab", !lp.err && lp.text.includes(`127.0.0.1:${PP}`), lp.text);
  const snap = await call("take_snapshot", { pageId: 1 }); check("take_snapshot reads the real accessibility tree", !snap.err && /Hello from a real tab/.test(snap.text), snap.text);
  const uid = snap.text.match(/uid=(\S+)\s+button/)?.[1];
  const clicked = await call("click", { pageId: 1, uid }); check("click lands on the real button", !clicked.err, clicked.text);
  const ev = await call("evaluate_script", { pageId: 1, function: "() => document.getElementById('h').textContent" }); check("evaluate_script sees the click's effect", /clicked/.test(ev.text), ev.text);
  const shot = await call("take_screenshot", { pageId: 1 }); check("take_screenshot returns an image", !shot.err && /\[image\]/.test(shot.text), shot.text);
  // Somebody looking on in the dashboard must not cost the agent its clicks, or the person here theirs.
  const { ticket } = await (await fetch(`${base}/api/v1/browsers/${b.id}/viewer-ticket`, { method: "POST", headers: H, body: JSON.stringify({ mode: "watch" }) })).json();
  const watcher = new WebSocket(`${base.replace("http", "ws")}/api/v1/browsers/${b.id}/view?ticket=${encodeURIComponent(ticket)}&surface=tab`, { headers: { cookie, origin: base } });
  const pictures = await new Promise((r) => { watcher.on("message", (_, binary) => { if (binary) r(true); }); watcher.on("error", () => r(false)); setTimeout(r, 8_000, false); });
  await call("evaluate_script", { pageId: 1, function: "() => { document.getElementById('h').textContent = 'again'; }" });
  await call("click", { pageId: 1, uid });
  const watched = await call("evaluate_script", { pageId: 1, function: "() => document.getElementById('h').textContent" }); check("a click still lands while somebody watches in the dashboard", pictures && /clicked/.test(watched.text), `${pictures ? "" : "no picture arrived; "}${watched.text}`);
  watcher.close();
  // Files. Saving has to be a real download that leaves the panel where it is, and attaching has to
  // put the file in a page on a computer this server has no disk on.
  const downloads = path.join(OUT, "downloads"); rmSync(downloads, { recursive: true, force: true }); mkdirSync(downloads);
  await send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
  const until = async (what) => { for (let i = 0; i < 40; i++) { const v = await what(); if (v) return v; await sleep(250); } return null; };
  const sent = await call("tallylamp_send_file", { file: "report.txt", content: "written by the agent" }); check("the agent sends a file to the person's computer", !sent.err, sent.text);
  const asPerson = (expression, page) => send("Runtime.evaluate", { expression, userGesture: true, awaitPromise: true }, page.sessionId);
  const press = (key, page = inExt) => asPerson(`document.querySelector('[data-k^="${key}"]').click()`, page);
  // Saving is tried in the side panel itself, which is not a tab. Chrome opens it only on a person's press.
  const panels = async () => (await send("Target.getTargets")).targetInfos.filter((t) => t.url === `chrome-extension://${extId}/panel.html`).map((t) => t.targetId);
  const before = await panels();
  await asPerson("chrome.windows.getCurrent().then((w) => chrome.sidePanel.open({ windowId: w.id }))", inExt);
  const side = await panelOf(send, extId, await until(async () => (await panels()).find((t) => !before.includes(t))));
  check("the side panel opens, and is not a tab", await side("return !(await chrome.tabs.getCurrent())"));
  check("it offers the file", await until(() => side(`return /report\\.txt/.test(document.body.innerText) && /from E2E agent/.test(document.body.innerText)`)), await side("return document.body.innerText"));
  await press("save:", side);
  const savedFile = path.join(downloads, "report.txt");
  check("Save puts it with the downloads", await until(() => existsSync(savedFile)) && readFileSync(savedFile, "utf8") === "written by the agent");
  check("and the panel stays, with nothing waiting", await side(`return location.pathname === "/panel.html" && !document.querySelector('[data-k^="save:"]')`));
  await asPerson("window.close()", side).catch(() => undefined);
  const cv = path.join(OUT, "cv.txt"); writeFileSync(cv, "chosen by the person");
  await send("Page.enable", {}, inExt.sessionId); await send("Page.setInterceptFileChooserDialog", { enabled: true }, inExt.sessionId); await press("send-file");
  const chooser = await until(() => send.heard.find((m) => m.method === "Page.fileChooserOpened"));
  await send("DOM.setFileInputFiles", { files: [cv], backendNodeId: chooser.params.backendNodeId }, inExt.sessionId);
  check("the panel sends one the person picks", await until(() => inExt("return /Sent\\. Your agent can use it now/.test(document.body.innerText)")), await inExt("return document.body.innerText"));
  const got = await call("tallylamp_get_file", { file: "cv.txt", as: "content" }); check("the agent reads it", /chosen by the person/.test(got.text), got.text);
  const input = (await call("take_snapshot", { pageId: 1 })).text.match(/uid=(\S+) button "(?:Choose|No) [^"]*file/i)?.[1];
  const attached = await call("upload_file", { pageId: 1, uid: input, filePaths: ["cv.txt"] }); check("upload_file attaches it in the real page", !attached.err, attached.text);
  const inPage = await call("evaluate_script", { pageId: 1, function: "async () => { const [f] = document.getElementById('f').files; return f && f.name + ': ' + await f.text(); }" }); check("the page has the file", /cv\.txt: chosen by the person/.test(inPage.text), inPage.text);

  const nav = await call("navigate_page", { pageId: 1, url: `http://127.0.0.1:${PP}/two` }); check("navigate_page within the shared site works", !nav.err && /two/.test(nav.text), nav.text);
  const away = await call("navigate_page", { pageId: 1, url: "https://example.com/" }); check("navigating off the shared site is refused by the extension", /shared for 127\.0\.0\.1 only/.test(away.text), away.text);
  const np = await call("new_page", { url: `http://127.0.0.1:${PP}/two` }); check("new_page opens an agent tab in the person's browser", !np.err, np.text);
  st = await state(); check("the agent's tab is tracked as opened by agent", st.shared.some((t) => t.byAgent), JSON.stringify(st.shared.map((t) => [t.url, t.byAgent])));
  const agentTab = st.shared.find((t) => t.byAgent)?.tabId;
  check("and it stays in the Tallylamp group", agentTab !== undefined && (await groupOf(agentTab)) > -1, agentTab && await groupOf(agentTab));
  // Same hostname as the shared site, so only the server rule stands between the agent and it.
  const toDash = await call("navigate_page", { pageId: 1, url: `${base}/` }); check("navigate_page to the linked server's dashboard is refused", /Tallylamp dashboard/.test(toDash.text), toDash.text);
  await call("evaluate_script", { pageId: 1, function: `() => { location.href = ${JSON.stringify(base + "/")}; }` }); await sleep(1500);
  st = await state(); check("a script that walks a shared tab onto the dashboard gets it handed back", !st.shared.some((t) => t.tabId === tabId) && /dashboard/.test(st.notice ?? ""), `${st.notice} ${JSON.stringify(st.shared.map((t) => t.url))}`);

  await inExt(`await chrome.runtime.sendMessage({type:"stopAll"}); return 1`); await sleep(500);
  const after = await call("list_pages"); check("after Stop, the agent has no pages left", after.err || !after.text.includes(`127.0.0.1:${PP}`), after.text);
  const detached = await inExt(`return (await chrome.debugger.getTargets()).filter(t=>t.attached && t.tabId && !t.url.startsWith("chrome-extension://")).length`);
  check("after Stop, the debugger is detached from every tab", detached === 0, detached);

  // Another extension that frames every page, the way password managers do. Chrome refuses such
  // a tab with "Cannot access a chrome-extension:// URL of different extension".
  const makeFramer = (dir, text) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "E2E framer", version: "1", content_scripts: [{ matches: ["<all_urls>"], js: ["cs.js"] }], web_accessible_resources: [{ resources: ["f.html"], matches: ["<all_urls>"] }] }));
    writeFileSync(path.join(dir, "cs.js"), `const add = () => { const f = document.createElement("iframe"); f.src = chrome.runtime.getURL("f.html"); document.body.append(f); }; location.search.includes("late") ? setTimeout(add, 3000) : add();`);
    // It logs its text too: console output is what an agent's tools collect from every frame.
    writeFileSync(path.join(dir, "f.html"), `<p>${text}</p><script src="f.js"></script>`);
    writeFileSync(path.join(dir, "f.js"), `console.log(${JSON.stringify(text)});`);
    return dir;
  };
  const { id: framerId } = await send("Extensions.loadUnpacked", { path: makeFramer(path.join(OUT, "framer"), "framed") });
  const openTab = async (q) => { await send("Target.createTarget", { url: `http://127.0.0.1:${PP}/?${q}` }); await sleep(1000); return inExt(`return (await chrome.tabs.query({})).find(t=>t.url.endsWith("?${q}")).id`); };
  const framed = await inExt(`return await chrome.runtime.sendMessage({type:"shareTab", tabId:${await openTab("framed")}, site:null})`);
  check("a tab holding another extension's frame is refused, naming that extension", framed.ok === false && /Another extension/.test(framed.error) && framed.state.extensions?.id === framerId, `${framed.error} ${JSON.stringify(framed.state.extensions)}`);
  const late = await inExt(`return await chrome.runtime.sendMessage({type:"shareTab", tabId:${await openTab("late")}, site:null})`);
  check("a tab whose frame arrives later still shares at first", late.ok === true, late.error);
  await sleep(4500); st = await state();
  check("when the frame arrives, sharing stops with a notice that says why", !st.shared.length && /Another extension/.test(st.notice ?? "") && st.extensions?.id === framerId, `${st.notice} ${JSON.stringify(st.extensions)}`);

  // chrome://flags "Extensions on chrome-extension:// URLs" lifts that rule, so Chrome shares the
  // tab and the agent's auto-attach reaches into the other extension's frame. That frame stands
  // in for a password manager's menu here: its text must never reach the agent.
  // The first Chrome's checks are finished. Run the variants sequentially on shared machines.
  const firstChrome = chromes[0];
  await new Promise((resolve) => { firstChrome.once("exit", resolve); firstChrome.kill("SIGKILL"); });
  const send2 = launch("e2e-flagged", ["--extensions-on-extension-urls"]);
  const { id: ext2 } = await send2("Extensions.loadUnpacked", { path: EXT });
  const { id: vaultId } = await send2("Extensions.loadUnpacked", { path: makeFramer(path.join(OUT, "vault"), "Saved login: e2e-vault-secret") });
  const inExt2 = await panelOf(send2, ext2);
  const state2 = () => inExt2(`return (await chrome.runtime.sendMessage({type:"getState"})).state`);
  await inExt2(`await chrome.runtime.sendMessage({type:"startPairing", server:"127.0.0.1:${PORT}"}); return 1`);
  let st2 = await state2();
  await fetch(`${base}/api/v1/links/pair/${st2.pairing.userCode}/approve`, { method: "POST", headers: H, body: JSON.stringify({ agentIds: [agentId], name: "E2E flagged Chrome" }) });
  for (let i = 0; i < 20 && (st2 = await state2()).link !== "online"; i++) await sleep(500);
  const openTab2 = async (q) => { await send2("Target.createTarget", { url: `http://127.0.0.1:${PP}/?${q}` }); await sleep(1000); return inExt2(`return (await chrome.tabs.query({})).find(t=>t.url.endsWith("?${q}")).id`); };
  const vaulted = await inExt2(`return await chrome.runtime.sendMessage({type:"shareTab", tabId:${await openTab2("vault")}, site:null})`);
  check("with the flag on, Chrome lets a tab holding another extension's frame share", st2.link === "online" && vaulted.ok === true, `${st2.link} ${vaulted.error ?? ""}`);
  const listed2 = JSON.parse((await call("tallylamp_list_browsers")).text);
  const used2 = await call("tallylamp_use_browser", { browserId: (listed2.browsers ?? listed2).find((x) => x.kind === "linked" && x.name === "E2E flagged Chrome")?.id });
  const pageOf = async (q) => Number((await call("list_pages")).text.match(new RegExp(`^(\\d+):.*\\?${q}\\b`, "m"))?.[1]);
  const snap2 = await call("take_snapshot", { pageId: await pageOf("vault") });
  check("the agent still reads the page around the frame", !used2.err && !snap2.err && /Hello from a real tab/.test(snap2.text), used2.err ? used2.text : snap2.text);
  check("but not the text inside the other extension's frame", !/e2e-vault-secret/.test(snap2.text), snap2.text);
  // What the agent's tools print is up to them. Whether a debugger session is still inside the
  // other extension's frame is not: that session is the agent reading the frame.
  const inVault = async () => (await send2("Target.getTargets")).targetInfos.filter((t) => t.url.startsWith(`chrome-extension://${vaultId}/`) && t.attached).length;
  check("no debugger session is left inside the other extension's frame", (await inVault()) === 0, await inVault());
  st2 = await state2();
  check("the panel says a flag let the frame through, naming the extension", /flag/.test(st2.notice ?? "") && st2.extensions?.id === vaultId, `${st2.notice} ${JSON.stringify(st2.extensions)}`);
  // Chrome announces a frame that arrives after the agent attached before it has an address.
  const lateShare = await inExt2(`return await chrome.runtime.sendMessage({type:"shareTab", tabId:${await openTab2("late")}, site:null})`);
  await sleep(4500);
  const snap3 = await call("take_snapshot", { pageId: await pageOf("late") });
  check("a frame that arrives while the tab is shared is kept out too", lateShare.ok && (await inVault()) === 0, lateShare.error ?? await inVault());
  check("and the agent can still read that page", !snap3.err && /Hello from a real tab/.test(snap3.text) && !/e2e-vault-secret/.test(snap3.text), snap3.text);
  // Up to 0.8.3 any cross-site frame that loaded after the agent connected hung take_snapshot
  // for its full minute: the shim announced the frame to both of the bridge's page sessions.
  const crossShare = await inExt2(`return await chrome.runtime.sendMessage({type:"shareTab", tabId:${await openTab2("crosssite")}, site:null})`);
  await sleep(4500);
  const t0 = Date.now(); const snap4 = await call("take_snapshot", { pageId: await pageOf("crosssite") });
  check("a cross-site frame that loads after the agent connected is snapshotted, frame included", crossShare.ok && !snap4.err && /Second/.test(snap4.text) && Date.now() - t0 < 10_000, `${Date.now() - t0}ms ${snap4.text}`);
  // Reloading the extension (or updating it, or restarting Chrome) ends every share, but Chrome
  // keeps the tab group. What comes back up must not leave those tabs looking shared.
  const reloadTab = crossShare.state.shared.at(-1)?.tabId ?? -1;
  const reloadGroup = await inExt2(`return (await chrome.tabs.get(${reloadTab})).groupId`).catch(() => -1);
  check("before a Reload, the shared tab is in the Tallylamp group", reloadGroup > -1, reloadGroup);
  // Loading the same folder again is the Reload button. chrome.runtime.reload() would unload an
  // extension loaded this way for good.
  await send2("Extensions.loadUnpacked", { path: EXT });
  // A panel opened before the extension is back up is an error page with no chrome.tabs.
  let inExt3 = null;
  for (let i = 0; i < 10 && !inExt3; i++) {
    await sleep(1000);
    const panel = await panelOf(send2, ext2);
    if ((await panel(`return typeof chrome.tabs?.get`).catch(() => null)) === "function") inExt3 = panel;
  }
  const reloaded = inExt3 && await inExt3(`return (await chrome.runtime.sendMessage({type:"getState"})).state.shared.map((t) => t.tabId)`).catch(() => null);
  check("a Reload ends every share", Array.isArray(reloaded) && !reloaded.includes(reloadTab), JSON.stringify(reloaded));
  inExt3 ??= async () => { throw new Error("the extension did not come back after a Reload"); };
  // An error is an answer too, never a pass: the tab must still be open, and out of the group.
  const afterReload = async () => { try { return await inExt3(`const t = await chrome.tabs.get(${reloadTab}); return { groupId: t.groupId, inGroup: (await chrome.tabs.query({groupId:${reloadGroup}})).length }`); } catch (e) { return { error: String(e?.message ?? e) }; } };
  let left = await afterReload();
  for (let i = 0; i < 10 && !(left.groupId === -1 && left.inGroup === 0); i++) { await sleep(300); left = await afterReload(); }
  check("after a Reload, no unshared tab is left in the group", reloadGroup > -1 && left.groupId === -1 && left.inGroup === 0, JSON.stringify(left));
} catch (e) { check("script ran to completion", false, e.stack ?? e); }
finally { for (const c of chromes) c.kill("SIGKILL"); svc.kill("SIGTERM"); pages.close(); }
log(failed ? `\n${failed} FAILED` : "\nALL PASSED"); await sleep(300); process.exit(failed ? 1 : 0);
