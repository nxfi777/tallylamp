import { strict as assert } from "node:assert";
import { test } from "node:test";
import { deferred, harness, type Element } from "./dashboard-dom.js";

const event = () => ({ preventDefault() {} });
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
const forms = ["openModal", "askFor", "holdButton"];

test("pending forms cannot be dismissed and retain their committed result", async () => {
  const request = deferred();
  const env = harness(forms);
  const answer = env.askFor("Create agent", [{ name: "name", label: "Name" }], "Create agent", () => request.promise);
  const form = env.document.body.querySelector("form");
  form.querySelector("input").value = "Keep this name";
  const submitting = form.events.submit(event());
  const cancel = form.querySelector('button[type="button"]');
  assert.equal(cancel.disabled, true);
  // The pressed button holds an orb beside what it is doing, and stays marked busy.
  const submitButton = form.querySelector('button[type="submit"]');
  assert.equal(submitButton.attrs["aria-busy"], "true");
  assert.ok(submitButton.querySelector(".orb"), "the pressed button shows an orb");
  assert.equal(submitButton.textContent, "Creating…");
  cancel.events.click();
  env.key("Escape");
  const backdrop = env.document.body.querySelector(".modal");
  backdrop.events.mousedown({ target: backdrop });
  assert.equal(backdrop.isConnected, true);
  assert.equal(env.app.attrs.inert, "");
  assert.equal(env.document.body.querySelector(".modal-box").attrs["aria-busy"], "true");
  env.key("Tab");
  assert.equal(env.document.activeElement, env.document.body.querySelector(".modal-box"));
  request.resolve();
  await submitting;
  assert.equal((await answer).name, "Keep this name");
  assert.equal(env.document.body.querySelector(".modal"), null);
  assert.equal(env.app.attrs.inert, undefined);
});

test("a failed form retains fields and restores retry and cancellation", async () => {
  const env = harness(forms);
  const answer = env.askFor("Edit", [{ name: "name", label: "Name" }], "Save", async () => { throw new Error("Try again"); });
  const form = env.document.body.querySelector("form");
  form.querySelector("input").value = "Unsaved input";
  await form.events.submit(event());
  assert.equal(form.querySelector("input").value, "Unsaved input");
  const submitButton = form.querySelector('button[type="submit"]');
  assert.equal(submitButton.disabled, false);
  assert.equal(submitButton.attrs["aria-busy"], undefined);
  assert.equal(submitButton.querySelector(".orb"), null);
  assert.equal(submitButton.textContent, "Save");
  assert.equal(form.querySelector('button[type="button"]').disabled, false);
  assert.equal(form.querySelector(".err").textContent, "Try again");
  env.key("Escape");
  assert.equal(await answer, null);
});

test("advanced fields stay collapsed, retain values and reveal themselves for native validation", async () => {
  const env = harness(forms);
  const answer = env.askFor("Create", [
    { name: "name", label: "Name", value: "Browser" },
    { name: "proxy", label: "Proxy", value: "http://proxy.test", required: true, advanced: true },
  ], "Create");
  const form = env.document.body.querySelector("form");
  const details = form.querySelector("details");
  const proxy = form.querySelector('input[name="proxy"]');
  assert.equal(details.open, false);
  assert.equal(details.querySelector("summary").textContent, "Advanced settings");
  assert.equal(env.document.activeElement, form.querySelector('input[name="name"]'));
  form.events.invalid({ target: proxy });
  assert.equal(details.open, true, "invalid event opens details before native focus happens");
  assert.equal(proxy.value, "http://proxy.test");
  details.open = false;
  await form.events.submit(event());
  assert.equal((await answer).proxy, "http://proxy.test", "collapsed controls remain part of the form result");
});

test("a form containing only advanced fields focuses the disclosure instead of a hidden input", async () => {
  const env = harness(forms);
  const answer = env.askFor("Advanced", [{ name: "proxy", label: "Proxy", advanced: true }], "Save");
  assert.equal(env.document.activeElement.tag, "summary");
  env.key("Escape");
  assert.equal(await answer, null);
});

test("one-time result dialogs require explicit acknowledgement", () => {
  let acknowledgements = 0;
  const env = harness(["openModal"]);
  const modal = env.openModal("Token", () => [], () => acknowledgements++, { dismissible: false });
  env.key("Escape");
  const backdrop = env.document.body.querySelector(".modal");
  backdrop.events.mousedown({ target: backdrop });
  assert.equal(acknowledgements, 0);
  modal.close();
  modal.close();
  assert.equal(acknowledgements, 1);
});

for (const action of ["editBrowser", "addSite"]) {
  test(`${action} saves inside the dialog and preserves input on rejection`, async () => {
    const calls: any[] = [];
    const env = harness([...forms, "currentOrigin", action], {
      api: async (path: string, options: any) => { calls.push({ path, options }); throw new Error("Service unavailable"); },
      act: async (work: any) => work(), refresh: async () => {}, render: () => {}, flash: () => {}, URL,
    });
    const actionDone = env[action]({ id: "b1", name: "Before", url: "https://a.test", metadata: { project: "Old" } });
    const form = env.document.body.querySelector("form");
    form.querySelector('input[name="name"]').value = "After";
    await form.events.submit(event());
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.body.name, "After");
    assert.equal(form.querySelector('input[name="name"]').value, "After");
    assert.match(form.querySelector(".err").textContent, /Service unavailable/);
    assert.equal(form.isConnected, true);
    env.key("Escape");
    await actionDone;
  });
}

test("failed sign-out retains the session and retry only navigates after confirmation", async () => {
  const routes: string[] = [];
  let fail = true;
  const env = harness([...forms, "logout"], {
    api: async () => { if (fail) throw new Error("Offline"); },
    go: (path: string) => routes.push(path), flash: () => {},
  });
  const loggingOut = env.logout();
  await flush();
  assert.equal(env.state.me.id, "operator");
  assert.deepEqual(routes, []);
  const form = env.document.body.querySelector("form");
  await form.events.submit(event());
  assert.match(form.querySelector(".err").textContent, /Offline/);
  assert.equal(env.state.me.id, "operator");
  assert.deepEqual(routes, []);
  fail = false;
  await form.events.submit(event());
  await loggingOut;
  assert.equal(env.state.me, null);
  assert.deepEqual(routes, ["/login"]);
});

test("dismissing failed sign-out retains the current page and permits another attempt", async () => {
  const routes: string[] = [];
  const env = harness([...forms, "logout"], {
    api: async () => { throw new Error("Offline"); },
    go: (path: string) => routes.push(path), flash: () => {},
  });
  const loggingOut = env.logout();
  await flush();
  env.key("Escape");
  await loggingOut;
  assert.equal(env.state.me.id, "operator");
  assert.equal(env.state.signingOut, false);
  assert.deepEqual(routes, []);
});

test("adding an agent offers the ones it would change something for, and gives the access chosen", async () => {
  const calls: unknown[] = [];
  const said: string[] = [];
  const env = harness([...forms, "agentsByUse", "letAgentIn"], {
    state: { agents: [
      { id: "owner", name: "Claude", enabled: true, createdAt: "1" },
      { id: "inside", name: "Codex", enabled: true, createdAt: "1" },
      { id: "reader", name: "Cursor", enabled: true, createdAt: "1", lastSeenAt: "2026-01-01" },
      { id: "off", name: "Retired", enabled: false, createdAt: "1" },
      { id: "recent", name: "Gemini", enabled: true, createdAt: "1", lastSeenAt: "2026-01-02" },
    ] },
    api: async (path: string, options: object) => { calls.push({ path, ...options }); return {}; },
    act: (run: () => Promise<void>) => run(), render: async () => {}, ago: () => "1h ago", flash: (text: string) => said.push(text),
  });
  const browser = { id: "b1", name: "Research", owner: { type: "agent", id: "owner" },
    lentTo: [{ granteeId: "inside", access: "control" }, { granteeId: "reader", access: "read" }] };
  const adding = env.letAgentIn(browser);
  const form = env.document.body.querySelector("form");
  const [agent, access] = form.querySelectorAll("select");
  assert.deepEqual(agent.children.map((o: Element) => o.textContent), ["Gemini, last used 1h ago", "Cursor, last used 1h ago"]);
  assert.doesNotMatch(form.textContent, /tunnel/);
  agent.value = "reader";
  access.value = "control";
  await form.events.submit(event());
  await adding;
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ path: "/api/v1/browsers/b1/grants/reader", method: "PUT", body: { access: "control" } }]);
  assert.deepEqual(said, ["Cursor can now work in Research, alongside any other agent."]);

  const again = env.letAgentIn(browser, [{ authority: "localhost:3000" }]);
  const second = env.document.body.querySelector("form");
  assert.match(second.textContent, /closes this browser's open tunnel/, "a side effect is said before it happens");
  second.querySelector('button[type="button"]').events.click(event());
  assert.equal(await again, undefined);

  env.state.agents = env.state.agents.slice(0, 2);
  await env.letAgentIn(browser);
  assert.match(said[1]!, /no other agent to add to Research/);
  assert.equal(calls.length, 1);
});

test("pairing denial cannot race approval and failed denial keeps the code retryable", async () => {
  const request = deferred();
  const screens: Element[] = [];
  const calls: string[] = [];
  let fail = true;
  const env = harness(["pairView", "holdButton"], {
    api: async (path: string, options?: any) => {
      if (!options) return { pairing: { state: "pending", userCode: "ABC123", deviceName: "My browser", createdAt: "now" } };
      calls.push(path);
      if (fail) return request.promise;
      return {};
    },
    agentPicker: () => ({ el: null, value: () => ({ anyAgent: false, agentIds: [] }) }),
    layout: (screen: Element) => screens.push(screen), ago: () => "now", go: () => {},
  });
  await env.pairView("ABC123");
  const form = screens[0].querySelector("form");
  const deny = (form as any).deny;
  const approve = (form as any).approve;
  const denying = deny.events.click();
  assert.equal(deny.disabled, true);
  assert.equal(approve.disabled, true);
  await form.events.submit(event());
  assert.equal(calls.length, 1, "pending denial blocks approval even if submitted programmatically");
  request.reject(new Error("Unavailable"));
  await denying;
  assert.equal(screens.length, 1, "failure does not render a success screen");
  assert.match(screens[0].textContent, /ABC123/);
  assert.match(form.querySelector(".err").textContent, /Could not confirm denial/);
  assert.equal(deny.disabled, false);
  assert.equal(approve.disabled, false);
  fail = false;
  await deny.events.click();
  assert.equal(screens.length, 2);
  assert.match(screens[1].textContent, /Request denied/);
});

test("saved profile sources exclude linked and worker browsers", () => {
  const env = harness(["eligibleProfileBrowsers"], { state: { browsers: [
    { id: "local", kind: "managed", worker: null },
    { id: "linked", kind: "linked", worker: null },
    { id: "worker", kind: "managed", worker: { id: "w1" } },
  ] } });
  assert.deepEqual([...env.eligibleProfileBrowsers()].map(b => b.id), ["local"]);
});

test("saved-profile updates never default to an ineligible source", async () => {
  let fields: any[] = [];
  const env = harness(["eligibleProfileBrowsers", "saveProfileTemplate"], {
    state: { browsers: [
      { id: "local", name: "Local", kind: "managed", worker: null },
      { id: "linked", name: "Linked", kind: "linked", worker: null },
      { id: "worker", name: "Worker", kind: "managed", worker: { id: "w1" } },
    ] },
    askFor: async (_title: string, shown: any[]) => { fields = shown; return null; },
  });
  await env.saveProfileTemplate(null, { id: "s1", name: "Saved", created_from_browser_id: "worker" });
  const picker = fields.find(field => field.name === "browserId");
  assert.equal(picker.value, "");
  assert.deepEqual([...picker.options].map(option => option.value), ["", "local"]);
});

test("token replacement explains the consequence before the request and retains failure for retry", async () => {
  let calls = 0;
  const tokens: string[] = [];
  const env = harness([...forms, "rotate"], {
    state: { agents: [{ id: "a1", name: "Research" }] },
    api: async () => { if (++calls === 1) throw new Error("Unavailable"); return { token: "one-time" }; },
    revealToken: (_title: string, token: string) => tokens.push(token),
  });
  const rotating = env.rotate("a1");
  assert.equal(calls, 0);
  assert.match(env.document.body.textContent, /current token will stop working immediately/);
  assert.match(env.document.body.textContent, /Research/);
  const form = env.document.body.querySelector("form");
  await form.events.submit(event());
  assert.deepEqual(tokens, []);
  assert.equal(form.isConnected, true);
  await form.events.submit(event());
  await rotating;
  assert.deepEqual(tokens, ["one-time"]);
});
