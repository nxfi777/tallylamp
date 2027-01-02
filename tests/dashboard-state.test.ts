import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import assert from "node:assert/strict";
import test from "node:test";

const source = readFileSync(new URL("../dashboard/app.js", import.meta.url), "utf8");
function fn(name: string) {
  const marker = source.indexOf(`function ${name}(`);
  const start = source.slice(marker - 6, marker) === "async " ? marker - 6 : marker;
  assert.ok(start >= 0, name);
  return source.slice(start, source.indexOf("\n}", start) + 2);
}
const names = ["status", "browsers", "agents", "seeds", "requests", "workers", "gateways", "androidDevices"];
function state() {
  return { me: { type: "admin" }, browsers: [], agents: [], requests: [], status: null,
    data: Object.fromEntries(names.map(name => [name, { loading: false, error: "", loadedAt: null }])) } as any;
}
function node(tag: string, attrs = {}, ...children: any[]) {
  return { tag, attrs, children, append(...kids: any[]) { this.children.push(...kids); } };
}
function text(node: any): string { return typeof node === "string" ? node : node?.children?.map(text).join("") || ""; }
function deferred() {
  let resolve!: (value: any) => void;
  const promise = new Promise<any>(yes => { resolve = yes; });
  return { promise, resolve };
}
function loaders(current: any, api: any, extra = {}) {
  const code = source.slice(source.indexOf("const DATA_PATHS ="), source.indexOf("let busyTimer ="));
  return runInNewContext(`${code}; ({loadDataset,refresh,dataNotice})`, { state: current, api, h: node,
    flash: () => {}, ...extra });
}

test("failed datasets preserve known rows and report their age; cold failures never become empty data", async () => {
  const current = state();
  current.workers = [{ id: "known" }];
  current.data.workers.loadedAt = "2026-10-07T10:00:00Z";
  const loaded = loaders(current, async () => { throw new Error("upstream unavailable"); });
  await loaded.loadDataset("workers");
  assert.equal(current.workers[0].id, "known");
  assert.match(text(loaded.dataNotice("workers", "workers")), /last successful update/);
  await loaded.loadDataset("requests");
  assert.equal(current.data.requests.loadedAt, null);
  assert.match(text(loaded.dataNotice("requests", "access requests")), /Could not refresh access requests/);
});

test("authentication and useful datasets render while an unrelated request remains pending", async () => {
  const current = state(), workers = deferred(), seen: string[] = [];
  const loaded = loaders(current, (path: string) => path.endsWith("/me") ? Promise.resolve({ principal: { type: "admin" } })
    : path.endsWith("/workers") ? workers.promise : Promise.resolve({ [path.split("/").at(-1)!]: [] }));
  const refresh = loaded.refresh({ onAuthenticated: () => seen.push("authenticated"), onData: (name: string) => seen.push(name) });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(seen.includes("authenticated"));
  assert.ok(seen.includes("browsers"));
  assert.equal(seen.includes("workers"), false);
  workers.resolve({ workers: [] });
  assert.equal(await refresh, true);
});

test("concurrent dataset loads share a request and a successful retry clears its error", async () => {
  const current = state(), request = deferred();
  current.data.workers.error = "previous error";
  let calls = 0;
  const loaded = loaders(current, () => { calls++; return request.promise; });
  const first = loaded.loadDataset("workers"), second = loaded.loadDataset("workers");
  assert.equal(calls, 1);
  request.resolve({ workers: [] });
  await Promise.all([first, second]);
  assert.equal(current.data.workers.error, "");
  assert.ok(current.data.workers.loadedAt);
});

test("a failed authentication read only signs out after an authentication rejection", async () => {
  const current = state();
  assert.equal(await loaders(current, async () => { throw new Error("connection lost"); }).refresh(), null);
  assert.equal(current.me.type, "admin");
  assert.equal(await loaders(current, async () => { throw Object.assign(new Error("expired"), { status: 401 }); }).refresh(), false);
  assert.equal(current.me, null);
});

test("capacity never reports zero while its fleet is unknown and uses server occupancy", () => {
  const current = state();
  current.status = { maxBrowsers: 8, occupiedSlots: 3 };
  current.data.status.loadedAt = "known";
  const code = source.slice(source.indexOf("const LOCAL_SLOT_STATES ="), source.indexOf("/**\n * The kernel refused"));
  const meter = runInNewContext(`${code}; fleetMeter`, { state: current, h: node });
  assert.match(text(meter()), /Loading local capacity/);
  current.data.browsers.loadedAt = "known";
  assert.match(text(meter()), /3 of 8 local slots/);
  current.data.browsers.error = "unavailable";
  assert.match(text(meter()), /Local capacity unavailable/);
});

test("GET requests time out and mutations receive no automatic timeout or retry", async () => {
  let callback: () => void = () => {}, timerCalls = 0, cleared = 0, calls = 0;
  const api = runInNewContext(`${fn("api")}; api`, { AbortController,
    setTimeout: (cb: () => void, ms: number) => { assert.equal(ms, 10000); callback = cb; timerCalls++; return 1; },
    clearTimeout: () => { cleared++; }, fetch: (_: string, opts: any) => {
      calls++;
      if (opts.signal) return new Promise((_, no) => opts.signal.addEventListener("abort", () => no(new Error("aborted"))));
      return Promise.resolve({ status: 204 });
    } });
  const read = api("/api/v1/workers");
  callback();
  await assert.rejects(read, /took too long/);
  assert.equal(cleared, 1);
  assert.equal(await api("/api/v1/browsers", { method: "POST", body: {} }), null);
  assert.equal(timerCalls, 1);
  assert.equal(calls, 2);
});

test("success goes to a toast; an error holds the banner until a new navigation clears it", () => {
  const current = state();
  let renders = 0;
  const toasts: string[] = [];
  const page = { state: current, filled: null as null | (() => void),
    document: { querySelector: () => null }, history: { pushState() {} }, navigate: () => { renders++; },
    toast: (message: string) => toasts.push(message) };
  const actions = runInNewContext(`${fn("flash")}\n${fn("go")}; ({flash,go})`, page);
  actions.flash("Saved", true);
  assert.deepEqual(toasts, ["Saved"]);
  assert.equal(current.flash, "");
  actions.flash("Could not save");
  assert.equal(current.flash, "Could not save");
  assert.equal(current.flashSuccess, false);
  actions.go("/agents", { preserveFlash: true });
  assert.equal(current.flash, "Could not save");
  actions.go("/");
  assert.equal(current.flash, "");
  assert.equal(renders, 2);
  assert.deepEqual(toasts, ["Saved"]);
  // With a live view filling a phone's screen, nobody can see the banner behind it.
  page.filled = () => {};
  actions.flash("Chrome was not reachable");
  assert.deepEqual(toasts, ["Saved", "Chrome was not reachable"]);
  assert.equal(current.flash, "Chrome was not reachable", "and it is still there after leaving the view");
});

test("signing in stays on the page that was asked for; only the login page itself leads to the fleet", async () => {
  for (const [pathname, search, expected] of [
    ["/browsers/b1", "", "drawn in place"], ["/pair", "?code=7", "drawn in place"], ["/", "", "drawn in place"],
    ["/login", "", "sent to /"], ["/login", "?next=%2Foauth%2Fauthorize%3Fid%3D1", "/oauth/authorize?id=1"],
  ]) {
    const seen: string[] = [];
    let form: any;
    runInNewContext(`${fn("route")}; ${fn("loginView")}; loginView()`, {
      URLSearchParams, location: { pathname, search, set href(to: string) { seen.push(to); } },
      h: (tag: string, attrs: any, ...kids: any[]) => {
        const made = Object.assign(node(tag, attrs, ...kids), { focus() {} });
        if (tag === "form") form = Object.assign(made, { secret: { value: "s", focus() {} } });
        return made;
      },
      app: { replaceChildren() {} }, document: { title: "" }, lamp: () => "", api: async () => ({}),
      render: () => seen.push("drawn in place"), go: (to: string) => seen.push(`sent to ${to}`),
    });
    await form.attrs.onSubmit({ preventDefault() {} });
    assert.deepEqual(seen, [expected], pathname + search);
  }
});

for (const [viewer, file, name, start] of [
  ["the dashboard", "dashboard/app.js", "connectViewer", `connectViewer("b1", "watch", canvas, undefined, status, {})`],
  ["the guest page", "guest/assets/guest.js", "openViewer", `viewer = openViewer("watch")`],
]) test(`${viewer} draws the picture again when the device emptied its canvas`, async () => {
  const code = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const from = code.search(new RegExp(`(?:async )?function ${name}\\(`));
  const drawn: string[] = [];
  const on: Record<string, () => void> = {};
  const canvas: any = { width: 0, height: 0, style: {}, classList: { add() {}, remove() {} },
    addEventListener: (type: string, run: () => void) => { on[type] = run; },
    removeEventListener: (type: string) => { delete on[type]; },
    getContext: (_: string, options?: any) => {
      assert.ok(!options?.desynchronized, "Chrome does not say when such a canvas has lost its picture");
      return { drawImage: (bitmap: any) => drawn.push(bitmap.of) };
    } };
  let receive!: (event: any) => void;
  class WebSocket {
    readyState = 1;
    addEventListener(type: string, run: any) { if (type === "message") receive = run; }
    send() {}
    close() {}
  }
  const el = { stage: canvas, overlay: {}, tabs: { classList: { toggle() {} }, replaceChildren() {} } };
  const page = { canvas, el, WebSocket, viewer: null as any, fingers: false, overlay() {}, notify() {}, h: () => ({}), orb: () => "",
    status: { replaceChildren() {} }, api: async () => ({ ticket: "t", browserId: "b1" }),
    location: { protocol: "https:", host: "example.test" }, window: {},
    document: { visibilityState: "visible", addEventListener() {}, removeEventListener() {} },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, requestAnimationFrame: setImmediate,
    Blob: class { constructor(public parts: any[]) {} },
    createImageBitmap: async (blob: any) => ({ width: 4, height: 3, of: blob.parts[0].name, close() {} }) };
  const settled = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve)); };

  runInNewContext(`${code.slice(from, code.indexOf("\n}", from) + 2)}; ${start}`, page);
  on.contextrestored();
  await settled();
  assert.deepEqual(drawn, [], "nothing came yet, so there is nothing to draw");
  receive({ data: { name: "first" } });
  await settled();
  on.contextrestored();
  await settled();
  assert.deepEqual(drawn, ["first", "first"]);
  receive({ data: { name: "second" } });
  on.contextrestored();
  await settled();
  assert.deepEqual(drawn.slice(2), ["second"], "one on its way is newer than the one on screen");
  page.viewer.cancel?.();
  page.viewer.stop?.();
  assert.equal(on.contextrestored, undefined, "a viewer that is gone draws nothing into the next one");
});
