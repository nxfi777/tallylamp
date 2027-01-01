// Files in and out of a hosted browser, end to end: a real server, a real hosted Chrome, and the
// real dashboard in a second Chrome with a person's hands on it.
//
// The unit suite stands a fake in for Chrome, and a fake saves a download wherever it is told to.
// The real one did not: until this script, a page's downloads landed in a folder nobody read.
// Run it after touching src/files*.ts, src/folder.ts, src/chrome.ts or the picker in src/viewer.ts:
//
//   node scripts/files-e2e.mjs [output dir]            (CHROME_BIN overrides the browser path)
//
// Both Chromes are headless and killed in finally. Needs a branded Chrome or Chromium, which is
// why it is not part of `npm test`.
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const OUT = process.argv[2] ?? path.join(os.tmpdir(), "tallylamp-files-e2e");
mkdirSync(OUT, { recursive: true });
const CHROME = process.env.CHROME_BIN ?? (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail && !ok ? `  — ${String(detail).slice(0, 400).replace(/\s+/g, " ")}` : ""}`);
  if (!ok) failed++;
};
/** A step the rest stands on: without it every later wait would only run to its limit. */
const need = (name, ok, detail) => { check(name, ok, detail); if (!ok) throw new Error(`stopped at: ${name}`); };
/** Ask until the answer is truthy. The last answer otherwise, for the failure's own line. */
const until = async (ask, ms = 8_000) => {
  const end = Date.now() + ms;
  let last;
  do {
    last = await Promise.resolve(ask()).catch((e) => void (last = e));
    if (last) return last;
    await sleep(150);
  } while (Date.now() < end);
  return last;
};

// --- the website: two inputs, a download, a slow download, and an input in another site's frame ---
const report = randomBytes(300_000);
const slow = randomBytes(900_000);
const got = [];
const reader = (name) => `<script>document.querySelector("input[name=${name}]").addEventListener("change", async (e) => {
  for (const f of e.target.files) await fetch("/got?" + new URLSearchParams({ input: "${name}", name: f.name }), { method: "POST", body: f }); });</script>`;
const band = "display:block;box-sizing:border-box;width:100vw;height:20vh;margin:0;border:0;padding:0";
const site = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/got") {
    const parts = [];
    for await (const d of req) parts.push(d);
    const body = Buffer.concat(parts);
    got.push({ input: url.searchParams.get("input"), name: url.searchParams.get("name"), size: body.length, sha: sha(body) });
    return void res.end();
  }
  if (url.pathname === "/report.csv") {
    res.writeHead(200, { "content-type": "text/csv", "content-disposition": "attachment", "content-length": report.length });
    return void res.end(report);
  }
  if (url.pathname === "/slow.bin") {
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": slow.length });
    res.write(slow.subarray(0, 400_000));
    return void setTimeout(() => res.end(slow.subarray(400_000)), 4_000);
  }
  res.setHeader("content-type", "text/html");
  if (url.pathname === "/frame") return void res.end(`<body style="margin:0"><input type=file name=framed style="${band};height:100vh">${reader("framed")}`);
  res.end(`<!doctype html><title>Files e2e page</title><body style="margin:0;overflow:hidden">
    <input type=file name=one aria-label="One file" style="${band}">
    <input type=file name=many multiple accept=".csv,.txt" aria-label="Many files" style="${band}">
    <a href="/report.csv" style="${band}">Download the report</a>
    <a href="/slow.bin" download style="${band}">Download slowly</a>
    <iframe src="http://localhost:${site.address().port}/frame" style="${band}"></iframe>
    ${reader("one")}${reader("many")}`);
});
// Both names for this computer, since the frame has to come from another site than the page.
await new Promise((r) => site.listen(0, r));
const SITE = `http://127.0.0.1:${site.address().port}/`;
const ROW = { one: 0.1, many: 0.3, report: 0.5, slow: 0.7, framed: 0.9 };

// --- the server, with a real Chrome behind it that opens no window and asks for no keychain ---
const data = path.join(OUT, "data");
rmSync(data, { recursive: true, force: true });
mkdirSync(data, { recursive: true });
const headless = path.join(OUT, "chrome.sh");
writeFileSync(headless, `#!/bin/sh\nexec "${CHROME}" --headless=new --use-mock-keychain --password-store=basic "$@"\n`);
chmodSync(headless, 0o755);
const PORT = 19_000 + Math.floor(Math.random() * 900);
const base = `http://127.0.0.1:${PORT}`;
const SECRET = "e2e-secret-value-12345";
let said = "";
const svc = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
  env: {
    ...process.env, PORT: String(PORT), HOST: "127.0.0.1", ADMIN_SECRET: SECRET, TALLYLAMP_DATA_DIR: data, TALLYLAMP_PUBLIC_URL: base,
    TALLYLAMP_CHROME_BIN: headless, TALLYLAMP_XVFB: "0", TALLYLAMP_ALLOW_PRIVATE_NETWORK: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
for (const s of [svc.stdout, svc.stderr]) s.on("data", (d) => { said = (said + d).slice(-4_000); });

// --- the person: a dashboard in a Chrome of its own ---
let eyes;
const person = () => {
  const profile = path.join(OUT, "dashboard-profile");
  rmSync(profile, { recursive: true, force: true });
  eyes = spawn(CHROME, ["--headless=new", "--remote-debugging-pipe", `--user-data-dir=${profile}`, "--no-first-run", "--use-mock-keychain", "--password-store=basic", "about:blank"],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const waits = new Map();
  const heard = [];
  let id = 0;
  let buf = "";
  eyes.stdio[4].on("data", (d) => {
    buf += d;
    for (let i; (i = buf.indexOf("\0")) >= 0; buf = buf.slice(i + 1)) {
      const m = JSON.parse(buf.slice(0, i));
      if (m.id) { waits.get(m.id)?.(m); waits.delete(m.id); } else heard.push(m);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const mine = ++id;
    const late = setTimeout(() => { waits.delete(mine); reject(new Error(`${method}: no answer in 60 seconds`)); }, 60_000);
    waits.set(mine, (m) => { clearTimeout(late); m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result); });
    eyes.stdio[3].write(JSON.stringify({ id: mine, method, params, sessionId }) + "\0");
  });
  return Object.assign(send, { heard });
};

try {
  const up = await until(() => fetch(`${base}/api/v1/openapi.json`).then((r) => r.ok), 30_000);
  need("the server starts", up === true, said);
  const login = await fetch(`${base}/api/v1/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret: SECRET }) });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const H = { "content-type": "application/json", cookie, origin: base };
  const api = async (p, method = "GET", body) => (await fetch(`${base}/api/v1${p}`, { method, headers: H, body: body && JSON.stringify(body) })).json();

  // The agent opens the page; the person takes over from there.
  const { token } = await api("/agents", "POST", { name: "E2E agent" });
  const rpc = (method, params, extra = {}) => fetch(`${base}/mcp`, {
    method: "POST", signal: AbortSignal.timeout(90_000), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", "content-type": "application/json", "MCP-Protocol-Version": "2025-11-25", ...extra },
  });
  const init = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
  const session = { "MCP-Session-Id": init.headers.get("mcp-session-id") };
  const call = async (name, args = {}) => {
    const text = await (await rpc("tools/call", { name, arguments: args }, session)).text();
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    const m = JSON.parse(line ? line.slice(5) : text);
    return m.error ? { err: true, text: m.error.message } : { err: Boolean(m.result.isError), text: m.result.content.map((c) => c.text ?? "").join("\n") };
  };
  const made = await call("tallylamp_create_browser", { name: "Files e2e" });
  const B = (await api("/browsers")).browsers[0].id;
  const pageId = Number(/^(\d+):/m.exec((await call("list_pages")).text)?.[1]);
  const opened = await call("navigate_page", { pageId, type: "url", url: SITE });
  need("a hosted Chrome opens the page", !made.err && !opened.err, `${made.text} ${opened.text} ${said}`);
  const files = async () => (await api(`/browsers/${B}/files`)).files;
  const landed = (name) => until(async () => (await files()).find((f) => f.name === name && !f.partial));

  const dash = person();
  const { targetId } = await dash("Target.createTarget", { url: "about:blank" });
  const { sessionId: S } = await dash("Target.attachToTarget", { targetId, flatten: true });
  await dash("Page.enable", {}, S); await dash("Runtime.enable", {}, S); await dash("DOM.enable", {}, S);
  await dash("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1100, deviceScaleFactor: 1, mobile: false }, S);
  await dash("Emulation.setFocusEmulationEnabled", { enabled: true }, S);
  const [name, value] = cookie.split("=");
  await dash("Network.setCookie", { name, value, url: base }, S);
  const js = async (expression) => {
    const r = await dash("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true }, S);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  /** Press the button that reads like this, in the dialog when there is one. */
  const press = (label, inside = "document") => until(() => js(`(() => { const b = [...(${inside} ?? document).querySelectorAll("button, a.btn, [role=tab]")].find((x) => x.offsetParent && x.textContent.trim().startsWith(${JSON.stringify(label)})); b?.click(); return Boolean(b); })()`));
  const reads = (words, ms) => until(() => js(`document.body.innerText.includes(${JSON.stringify(words)})`), ms);
  const shot = async (file) => writeFileSync(path.join(OUT, `${file}.png`), Buffer.from((await dash("Page.captureScreenshot", { format: "png" }, S)).data, "base64"));
  /** Click the live picture, this far down the page. */
  const clickPage = async (down) => {
    const r = await js(`(() => { const r = document.querySelector(".stage canvas").getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
    const at = { x: r.x + r.w * 0.5, y: r.y + r.h * down, button: "left", clickCount: 1 };
    await dash("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y }, S);
    await dash("Input.dispatchMouseEvent", { type: "mousePressed", ...at }, S);
    await dash("Input.dispatchMouseEvent", { type: "mouseReleased", ...at }, S);
  };
  /** What the person picks from their own computer once "Choose from this computer" is pressed. */
  const pick = async (names) => {
    await dash("Page.setInterceptFileChooserDialog", { enabled: true }, S);
    dash.heard.length = 0;
    await press("Choose from this computer");
    const ask = await until(() => dash.heard.find((e) => e.method === "Page.fileChooserOpened"));
    await dash("DOM.setFileInputFiles", { files: names, backendNodeId: ask.params.backendNodeId }, S);
  };
  const mine = (file, size) => { const at = path.join(OUT, file); const bytes = randomBytes(size); writeFileSync(at, bytes); return { at, name: file, size, sha: sha(bytes) }; };
  const reached = (input, f) => until(() => got.find((g) => g.input === input && g.name === f.name && g.size === f.size && g.sha === f.sha));

  await dash("Page.navigate", { url: `${base}/browsers/${B}` }, S);
  need("the person takes control", await press("Take control") === true && await until(() => js(`document.querySelector(".stage canvas")?.width > 300 && document.querySelector(".stage-status")?.hidden !== false && !document.body.innerText.includes("Connecting to the live browser")`)) === true);
  await sleep(1_500);

  // 1. A file from the person's computer, through the page's own button.
  const cv = mine("cv with spaces, é and 漢字.pdf", 250_000);
  await clickPage(ROW.one);
  const asked = await reads("This page is asking for a file");
  await shot("1-asked");
  need("clicking the page's file button asks in the dashboard", asked === true, await js("document.body.innerText"));
  await pick([cv.at]);
  need("the page gets the file, byte for byte", Boolean(await reached("one", cv)), JSON.stringify(got));

  // 2. Several at once, where the page takes only some kinds.
  const [a, b] = [mine("a.csv", 4_000), mine("b.txt", 5_000)];
  await clickPage(ROW.many);
  const askedMany = await reads("This page is asking for files");
  check("a page that takes several asks for several, and says which kinds", askedMany === true && /\.csv/.test(await js("document.querySelector('.modal-box')?.innerText ?? ''")) );
  if (askedMany === true) {
    await pick([a.at, b.at]);
    check("the page gets both", Boolean(await reached("many", a)) && Boolean(await reached("many", b)), JSON.stringify(got));
  }

  // 3. From a frame of another site, choosing a file that is already in the browser.
  await clickPage(ROW.framed);
  const askedFrame = await reads("This page is asking for a file");
  check("a file button inside another site's frame asks too", askedFrame === true);
  if (askedFrame === true) {
    await press("cv with spaces", `document.querySelector(".modal-box")`);
    check("a file already in the browser goes to the page without a second upload", Boolean(await reached("framed", cv)), JSON.stringify(got));
  }

  // 4. A download, from the page to the person.
  await clickPage(ROW.report);
  const kept = await landed("report.csv");
  need("a page's download lands in the browser's files", kept?.size === report.length && kept.from?.type === "page", `${JSON.stringify(kept)} ${JSON.stringify(existsSync(path.join(data, "profiles")) ? readdirSync(path.join(data, "profiles")) : [])}`);
  check("the person is told while they have control", await reads("report.csv downloaded") === true);
  await shot("2-downloaded");
  await press("Show");
  const row = `[...document.querySelectorAll(".files .file, .file")].find((x) => x.innerText.includes("report.csv"))`;
  check("Show opens the file in the Files tab", await until(() => js(`Boolean(${row}?.offsetParent)`)) === true);
  const href = await js(`${row}?.querySelector("a[href]")?.href ?? ""`);
  const down = href ? Buffer.from(await (await fetch(href, { headers: { cookie } })).arrayBuffer()) : Buffer.alloc(0);
  check("Download gives the same bytes back", sha(down) === sha(report), `${href} ${down.length}`);

  // 5. A link, for somebody with no account here.
  await press("Get link", row);
  const link = await until(() => js(`document.querySelector(".link-row input")?.value ?? ""`));
  // A browser is shown a page; anything else that follows the link gets the file itself.
  const page = await fetch(link, { headers: { accept: "text/html" } });
  const html = await page.text();
  const from = /<a class="get" href="([^"]+)"/.exec(html)?.[1];
  const shared = from ? Buffer.from(await (await fetch(new URL(from.replace(/&amp;/g, "&"), link), { headers: { accept: "text/html" } })).arrayBuffer()) : Buffer.alloc(0);
  check("the link shows a page that names the file", page.status === 200 && html.includes("report.csv"), `${link} ${page.status}`);
  check("and downloads the same bytes, signed out", sha(shared) === sha(report), `${from} ${shared.length}`);
  await shot("3-link");
  await press("Turn off link", `document.querySelector(".modal-box")`);
  check("turned off, it is dead", (await until(async () => (await fetch(link)).status === 404)) === true);

  // 6. A download that takes its time is shown as one, then under its own name.
  await js(`[...document.querySelectorAll("[role=tab]")].find((x) => x.textContent.trim().startsWith("Live"))?.click()`);
  await sleep(800);
  await clickPage(ROW.slow);
  check("a download on its way is listed as on its way", Boolean(await until(async () => (await files()).find((f) => f.partial === "downloading"), 5_000)), JSON.stringify(await files()));
  check("and ends up whole, under its own name", (await landed("slow.bin"))?.size === slow.length && !(await files()).some((f) => f.partial), JSON.stringify(await files()));

  // 7. The agent's turn: what the person sent is there for it by name.
  await press("Return to agent");
  const list = await call("tallylamp_list_files");
  check("the agent sees the same files", !list.err && list.text.includes("report.csv") && list.text.includes("a.csv"), list.text);
  const look = await call("take_snapshot", { pageId });
  const uid = /uid=(\S+) [^\n]*One file/.exec(look.text)?.[1];
  const sent = await call("upload_file", { pageId, uid, filePaths: ["b.txt"] });
  check("the agent hands a file to the page by its name", !sent.err && Boolean(await reached("one", b)), `${uid} ${sent.text}`);
  const link2 = /uid=(\S+) link "Download the report"/.exec(look.text)?.[1];
  // The dashboard is still watching, which must not cost the agent its click.
  const again = await call("click", { pageId, uid: link2 });
  check("the agent's click downloads it again, next to the first copy", Boolean(await landed("report (1).csv")), `${link2} ${again.text} ${JSON.stringify((await files()).map((f) => f.name))}`);
  const read = await call("tallylamp_get_file", { file: "report (1).csv" });
  check("the agent can fetch it", !read.err, read.text);

  // 8. Gone means gone, and a stopped browser keeps the rest.
  await api(`/browsers/${B}/files/${encodeURIComponent("report (1).csv")}`, "DELETE");
  await api(`/browsers/${B}/stop`, "POST", {});
  const left = (await files()).map((f) => f.name);
  check("a deleted file is gone and a stopped browser still has the others", !left.includes("report (1).csv") && left.includes("report.csv") && left.includes("slow.bin"), JSON.stringify(left));
  const errors = dash.heard.filter((e) => e.method === "Runtime.exceptionThrown").map((e) => e.params.exceptionDetails.exception?.description);
  check("the dashboard threw nothing", !errors.length, errors.join(" | "));
} catch (e) {
  check("the script ran to its end", false, e.stack ?? e);
} finally {
  eyes?.kill("SIGKILL");
  svc.kill("SIGTERM");
  site.close();
  site.closeAllConnections();
  await Promise.race([new Promise((r) => svc.once("exit", r)), sleep(8_000)]);
}
console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
