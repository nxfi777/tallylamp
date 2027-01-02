import { strict as assert } from "node:assert";
import { test } from "node:test";
import { sentence, sizeText } from "../dashboard/upload.js";
import { deferred, fn, harness, source, type Element } from "./dashboard-dom.js";

const settled = () => new Promise((resolve) => setImmediate(resolve));
const section = (from: string, to: string) => {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `the dashboard still has ${from}`);
  return source.slice(start, end);
};
/** The whole Files section of the dashboard, with uploads that end when a test says so. */
function page(extra: Record<string, unknown> = {}) {
  const sent: Array<{ name: string; done: (name?: string) => void; fail: (why: string, unreadable?: boolean) => void; cancelled: boolean }> = [];
  const said: string[] = [];
  const toasts: Array<{ text: string; detail?: string; action?: { label: string; run: () => void } }> = [];
  const drops: Record<string, (event: any) => void> = {};
  const timers: Array<() => void> = [];
  const env = harness(
    ["addFiles", "endUpload", "filesPanel", "fileRow", "uploadRow", "pickerTakes", "fileChooser", "openModal", "uploads", "filesSeen", "pane", "into"],
    {
      window: { addEventListener: (type: string, handler: (event: any) => void) => { drops[type] = handler; } },
      location: { origin: "https://tallylamp.example" }, CSS: { escape: (text: string) => text }, Intl, sentence, sizeText,
      setTimeout: (run: () => void) => { timers.push(run); return timers.length; }, clearTimeout() {},
      icon: () => null, ago: () => "just now", act: (run: () => unknown) => run(), confirmDialog: async () => true, segmented: () => null,
      ICON_DOWNLOAD: "", ICON_LINK: "", ICON_TRASH: "", ICON_CLOSE: "", ICON_COPY: "",
      flash: (text: string) => said.push(text),
      toast: (text: string, more: object = {}) => toasts.push({ text, ...more }),
      droppedFiles: (data: { files: unknown[] }) => data.files,
      api: async () => ({ files: [], more: 0 }),
      sendFile: (file: { name: string }) => {
        const end = deferred<string>();
        const one = {
          name: file.name, cancelled: false,
          done: (name = file.name) => end.resolve(name),
          fail: (why: string, unreadable = false) => end.reject(Object.assign(new Error(why), { unreadable })),
        };
        sent.push(one);
        return { done: end.promise, cancel: () => { one.cancelled = true; } };
      },
      ...extra,
    },
    `${fn("openModal")}
     ${section("const uploads = [];", "function siteAccessSection(")}
     const pane = (now) => { if (now !== undefined) filesPane = now; return filesPane; };
     const into = () => dropInto;`,
  );
  return { ...env, sent, said, toasts, drops, timers };
}
const file = (name: string, size = 1_000) => ({ name, size });
const browser = { id: "b1", name: "Research", kind: "managed" };
const landed = (name: string, more = {}) => ({ id: name, name, size: 1_000, at: "2027-01-01T10:00:00Z", from: { type: "page", name: null }, link: null, ...more });
const buttons = (el: Element) => el.querySelectorAll("button").filter((b) => !b.hidden).map((b) => b.textContent || b.attrs["aria-label"]);
const press = (el: Element, label: string) => {
  const found = el.querySelectorAll("button").find((b) => !b.hidden && (b.textContent || b.attrs["aria-label"]) === label);
  assert.ok(found, `there is a button that says ${label}, among ${buttons(el).join(", ")}`);
  return found.click();
};

test("files go three at a time, and one that fails neither holds up the rest nor disappears", async () => {
  const env = page();
  const added = env.addFiles(browser, ["a", "b", "c", "d", "e"].map((name) => file(name)));
  assert.deepEqual(env.sent.map((s) => s.name), ["a", "b", "c"]);
  assert.match(env.uploadRow(added[3]).textContent, /Waiting its turn/);

  env.sent[1]!.fail("this instance is out of room");
  await settled();
  assert.deepEqual(env.sent.map((s) => s.name), ["a", "b", "c", "d"]);
  assert.equal(added[1].state, "failed");
  assert.match(env.uploadRow(added[1]).textContent, /This instance is out of room\./);
  assert.deepEqual(env.said, ["b was not sent to Research. This instance is out of room."]);

  env.sent[0]!.done();
  await settled();
  assert.deepEqual(env.sent.map((s) => s.name), ["a", "b", "c", "d", "e"]);
  assert.equal(env.toasts[0]!.text, "a added");
  assert.deepEqual([...env.uploads].map((u: any) => u.file.name), ["b", "c", "d", "e"]);

  // Two are still going, so the one that failed can go again at once.
  for (const i of [2, 3]) env.sent[i]!.done();
  await settled();
  press(env.uploadRow(added[1]), "Try again");
  assert.equal(added[1].state, "sending");
  assert.equal(env.sent.at(-1)!.name, "b");
});

test("cancelling stops the one being sent and lets the next go; a folder is never offered a second try", async () => {
  const env = page();
  const added = env.addFiles(browser, ["a", "b", "c", "d"].map((name) => file(name)));
  press(env.uploadRow(added[0]), "Cancel sending a");
  assert.equal(env.sent[0]!.cancelled, true);
  assert.equal(env.sent.at(-1)!.name, "d");
  // The address it was being sent to answers late. It has been given up on by then.
  env.sent[0]!.done();
  await settled();
  assert.equal(added[0].state, "ended");
  assert.deepEqual(env.toasts, []);

  env.sent[1]!.fail("it can't be read. If it is a folder, zip it first", true);
  await settled();
  assert.deepEqual(buttons(env.uploadRow(added[1])), ["Dismiss b"]);
});

test("a row says where a file came from and what state it is in, and offers only what works", () => {
  const env = page();
  const row = (f: object, b: object = browser) => { const { el, tick } = env.fileRow(b, f); tick(); return el as Element; };
  const done = row(landed("report.csv"));
  assert.match(done.textContent, /report\.csv1 KB · From a page · just now/);
  assert.equal(done.querySelector("a")!.attrs.href, "/api/v1/browsers/b1/files/report.csv/content");
  assert.deepEqual(buttons(done), ["Get link", "Delete report.csv"]);

  const going = row(landed("Unconfirmed 48213", { partial: "downloading", size: 5_000_000 }));
  assert.match(going.textContent, /^Download in progress5\.0 MB so far$/);
  assert.deepEqual([...buttons(going), going.querySelector("a")], [null]);
  assert.match(row(landed("Unconfirmed a1B2c3", { partial: "downloading" })).textContent, /^Download in progress/);
  assert.match(row(landed("Unconfirmed a1B2c3", { partial: "unfinished" })).textContent, /^Unfinished download/);
  const stopped = row(landed("archive.zip", { partial: "unfinished" }));
  assert.match(stopped.textContent, /It stopped before the end/);
  assert.deepEqual(buttons(stopped), ["Delete archive.zip"]);

  const linked = { id: "b2", name: "Maria's Mac", kind: "linked", link: {} };
  assert.match(row(landed("x", { delivery: "waiting", from: { type: "admin" } }), linked).textContent, /Waiting to be saved · From the dashboard/);
  assert.match(row(landed("x", { delivery: "saved", from: { type: "agent", name: "Codex" } }), linked).textContent, /Saved · From Codex/);
  assert.match(row(landed("x", { from: { type: "computer", name: null } }), linked).textContent, /From its owner/);
  assert.match(row(landed("x", { link: { url: "u", expiresAt: "2040-01-01T00:00:00Z", opened: 0 } })).textContent, /Link on until /);
});

test("a download is announced to the person in control, once, and only when its tab is not open", async () => {
  let files = [landed("old.pdf")];
  const shown: string[] = [];
  const open = (human: boolean) => {
    const env = page({ api: async () => ({ files, more: 0 }) });
    const pane = env.filesPanel(browser, { human, onCount() {}, show: () => shown.push("files") });
    env.document.body.append(pane.el);
    pane.el.hidden = true;
    pane.start();
    return { ...env, pane };
  };
  const env = open(true);
  await settled();
  assert.deepEqual(env.toasts, [], "what was there before is not news");

  files = [landed("new.pdf"), landed("half.zip", { partial: "downloading" }), landed("mine.txt", { from: { type: "admin" } }), ...files];
  await env.pane.load();
  await env.pane.load();
  assert.deepEqual(env.toasts.map((t) => t.text), ["new.pdf downloaded"]);
  env.toasts[0]!.action!.run();
  assert.deepEqual(shown, ["files"]);

  env.pane.el.hidden = false;
  files = [landed("seen.pdf"), ...files];
  await env.pane.load();
  assert.equal(env.toasts.length, 1, "its row is on screen");

  const watching = open(false);
  await settled();
  files = [landed("agents.pdf"), ...files];
  await watching.pane.load();
  assert.deepEqual(watching.toasts, [], "an agent's downloads do not interrupt whoever looks on");
});

test("the list tells loading, empty, failed and long apart", async () => {
  let answer: () => Promise<unknown> = () => new Promise(() => {});
  const env = page({ api: () => answer() });
  const counts: number[] = [];
  const pane = env.filesPanel(browser, { human: false, onCount: (n: number) => counts.push(n), show() {} });
  pane.start();
  assert.match(pane.el.textContent, /Loading files…/);

  const fresh = (reply: () => Promise<unknown>) => {
    answer = reply;
    const other = page({ api: () => answer() });
    const p = other.filesPanel(browser, { human: false, onCount: (n: number) => counts.push(n), show() {} });
    other.document.body.append(p.el);
    p.start();
    return p;
  };
  const empty = fresh(async () => ({ files: [], more: 0 }));
  await settled();
  assert.match(empty.el.textContent, /No files yet\.Press Add files, or drop some anywhere on this page\./);

  const failed = fresh(async () => { throw new Error("the worker does not answer"); });
  await settled();
  assert.match(failed.el.textContent, /The files could not be read\. The worker does not answer\./);
  assert.doesNotMatch(failed.el.textContent, /No files yet/);
  answer = async () => ({ files: [landed("back.txt")], more: 0 });
  press(failed.el, "Retry");
  await settled();
  assert.match(failed.el.textContent, /back\.txt/);
  assert.doesNotMatch(failed.el.textContent, /could not be read/);

  const long = fresh(async () => ({ files: Array.from({ length: 60 }, (_, i) => landed(`scan-${i}.png`)), more: 12 }));
  await settled();
  assert.equal(long.el.querySelectorAll(".file").length, 50);
  assert.equal(counts.at(-1), 72);
  assert.match(long.el.textContent, /12 older files are not listed\./);
  press(long.el, "Show all 60");
  assert.equal(long.el.querySelectorAll(".file").length, 60);
});

test("what a page's picker takes is put in words and used on the names offered", () => {
  const { pickerTakes } = page();
  const csv = pickerTakes(" .csv, .TXT ");
  assert.equal(csv.words, "It takes .csv and .txt.");
  assert.deepEqual(["a.CSV", "b.txt", "c.pdf", "csv"].map(csv.fits), [true, true, false, false]);
  const images = pickerTakes("image/*,application/pdf");
  assert.equal(images.words, "It takes images and .pdf.");
  assert.deepEqual(["a.HEIC", "b.pdf", "c.zip"].map(images.fits), [true, true, false]);
  // A type this does not know says nothing and hides nothing: the page decides.
  for (const accept of ["", "application/x-made-up", ".csv,application/x-made-up"]) {
    assert.deepEqual([pickerTakes(accept).words, pickerTakes(accept).fits("anything")], ["", true]);
  }
});

const ask = (more = {}) => ({ id: 1, multiple: false, accept: "", ...more });
const dialogOf = (env: ReturnType<typeof page>) => env.document.body.querySelector(".modal-box") as Element;

test("a page that asks for a file can have one that is already in the browser, or nothing", () => {
  const env = page();
  env.filesSeen.set("b1", { files: [landed("cv.pdf"), landed("photo.png"), landed("half.pdf", { partial: "downloading" })], more: 0 });
  const answers: string[][] = [];
  env.fileChooser(browser, ask({ accept: ".pdf" }), (names: string[]) => answers.push([...names]));
  assert.deepEqual(dialogOf(env).querySelectorAll(".pick").map((p) => p.querySelector(".setting-name")!.textContent), ["cv.pdf"]);
  dialogOf(env).querySelector(".pick")!.click();
  assert.deepEqual(answers, [["cv.pdf"]]);
  assert.equal(dialogOf(env), null);

  env.fileChooser(browser, ask(), (names: string[]) => answers.push([...names]));
  press(dialogOf(env), "Cancel");
  assert.deepEqual(answers, [["cv.pdf"], []], "the page is told, so its button works again");
});

test("a page that takes several gets all of them together, once the last has arrived", async () => {
  const env = page();
  const answers: string[][] = [];
  env.fileChooser(browser, ask({ multiple: true }), (names: string[]) => answers.push([...names]));
  const choose = (...files: object[]) => { const picker = env.into().take; void picker(files); };
  choose(file("a.csv"), file("b.csv"));
  await settled();
  // The name it has in the browser, which is another one when that was taken.
  env.sent[0]!.done("a (1).csv");
  await settled();
  assert.deepEqual(answers, []);
  env.sent[1]!.done();
  await settled();
  assert.deepEqual(answers, [["a (1).csv", "b.csv"]]);
  assert.deepEqual(env.toasts, [], "the page has them, which is all there is to say");
});

test("one that is tried again while the others are on their way still goes to the page with them", async () => {
  const env = page();
  const answers: string[][] = [];
  env.fileChooser(browser, ask({ multiple: true }), (names: string[]) => answers.push([...names]));
  void env.into().take([file("a.csv"), file("b.csv")]);
  await settled();
  env.sent[0]!.fail("the connection dropped");
  await settled();
  press(dialogOf(env), "Try again");
  env.sent[1]!.done();
  await settled();
  assert.deepEqual(answers, [], "a.csv is on its way again");
  assert.match(dialogOf(env).textContent, /b\.csv1 KB · Sent/);
  env.sent[2]!.done();
  await settled();
  assert.deepEqual(answers, [["a.csv", "b.csv"]]);
});

test("one that is cancelled leaves the dialog, and the page gets the rest", async () => {
  const env = page();
  const answers: string[][] = [];
  env.fileChooser(browser, ask({ multiple: true }), (names: string[]) => answers.push([...names]));
  void env.into().take([file("a.csv"), file("b.csv")]);
  await settled();
  press(dialogOf(env), "Cancel sending a.csv");
  assert.equal(env.sent[0]!.cancelled, true);
  assert.doesNotMatch(dialogOf(env).textContent, /a\.csv/);
  assert.ok(dialogOf(env).contains(env.document.activeElement), "the keyboard is still in the dialog");
  env.sent[1]!.done();
  await settled();
  assert.deepEqual(answers, [["b.csv"]]);
});

test("what is dropped while others are on their way joins them, or takes their place where only one goes", async () => {
  const several = page();
  const answers: string[][] = [];
  several.fileChooser(browser, ask({ multiple: true }), (names: string[]) => answers.push([...names]));
  void several.into().take([file("a.csv")]);
  void several.into().take([file("b.csv")]);
  await settled();
  assert.match(dialogOf(several).textContent, /a\.csv.*b\.csv.*The page gets them as soon as they are all here/);
  several.sent[0]!.done();
  await settled();
  assert.deepEqual(answers, []);
  several.sent[1]!.done();
  await settled();
  assert.deepEqual(answers, [["a.csv", "b.csv"]]);

  const one = page();
  one.fileChooser(browser, ask(), (names: string[]) => answers.push([...names]));
  void one.into().take([file("wrong.pdf")]);
  void one.into().take([file("right.pdf")]);
  await settled();
  assert.equal(one.sent[0]!.cancelled, true);
  assert.doesNotMatch(dialogOf(one).textContent, /wrong\.pdf/);
  one.sent[1]!.done();
  await settled();
  assert.deepEqual(answers[1], ["right.pdf"]);
});

test("a file that did not get there leaves the page waiting and the person with another go", async () => {
  const env = page();
  const answers: string[][] = [];
  env.fileChooser(browser, ask(), (names: string[]) => answers.push([...names]));
  void env.into().take([file("big.iso")]);
  await settled();
  env.sent[0]!.fail("it is over 5 GB");
  await settled();
  assert.deepEqual(answers, []);
  assert.match(dialogOf(env).textContent, /big\.iso was not sent\. It is over 5 GB\./);
  assert.ok(buttons(dialogOf(env)).includes("Choose from this computer"));
  assert.equal(env.uploads.length, 0);
});

test("when the page stops waiting, the dialog says so and what was being sent still arrives", async () => {
  const env = page();
  const answers: string[][] = [];
  const chooser = env.fileChooser(browser, ask(), (names: string[]) => answers.push([...names]));
  void env.into().take([file("cv.pdf")]);
  await settled();
  chooser.gone();
  assert.equal(dialogOf(env), null);
  assert.equal(env.toasts[0]!.text, "The page stopped waiting for a file");
  assert.equal(env.sent[0]!.cancelled, false);
  env.sent[0]!.done();
  await settled();
  assert.deepEqual(answers, []);
  assert.equal(env.toasts[1]!.text, "cv.pdf added");
});

test("a file dropped on the page goes to the browser and never opens in the tab", async () => {
  const env = page();
  const event = (type: string) => {
    let stopped = false;
    env.drops[type]!({ dataTransfer: { types: ["Files"], files: [file("drop.txt")] }, relatedTarget: null, preventDefault() { stopped = true; } });
    return stopped;
  };
  assert.equal(event("drop"), false, "nothing here takes files yet");
  const pane = env.filesPanel(browser, { human: true, onCount() {}, show() {} });
  env.document.body.append(pane.el);
  pane.start();
  assert.equal(event("dragover"), true);
  assert.match(env.document.body.textContent, /Drop to add to Research/);
  assert.equal(event("drop"), true);
  assert.equal(env.sent[0]!.name, "drop.txt");
  assert.doesNotMatch(env.document.body.textContent, /Drop to add to Research/);
});

test("storage that this computer cannot reach is taken back out, and the form keeps what was typed", async () => {
  const calls: string[] = [];
  const painted: unknown[] = [];
  let reachable = false;
  const now = { storage: { kind: "bucket", name: "files", host: "minio.internal:9000", working: true }, probe: { reach: "http://minio.internal:9000/x", upload: null } };
  const toasts: string[] = [];
  const env = harness(["connectStorageUi", "openModal"], {
    api: async (path: string, { method = "GET", body = null as any } = {}) => { calls.push(`${method} ${path}${body ? ` ${body.kind} ${body.endpoint}` : ""}`); return now; },
    fetch: async () => { if (!reachable) throw new TypeError("Failed to fetch"); return {}; },
    AbortSignal, Blob, toast: (text: string) => toasts.push(text), paintStorage: async (_host: unknown, answer: unknown) => { painted.push(answer); },
  }, [fn("openModal"), fn("askFor"), fn("holdButton"), section("const FILES_GUIDE", "function filesSection("), fn("connectStorageUi")].join("\n"));
  const fields = [{ name: "endpoint", label: "S3 address" }];
  const done = env.connectStorageUi({}, { kind: "bucket", title: "Connect a bucket", fields });
  const form = env.document.body.querySelector("form");
  form.querySelector("input").value = "http://minio.internal:9000";
  await form.events.submit({ preventDefault() {} });
  assert.deepEqual(calls, ["PUT /api/v1/storage bucket http://minio.internal:9000", "DELETE /api/v1/storage"]);
  assert.match(form.querySelector(".err").textContent, /this computer cannot reach it, so its links would not open/);
  assert.equal(form.querySelector("input").value, "http://minio.internal:9000");
  assert.deepEqual([toasts, painted], [[], []]);

  reachable = true;
  await form.events.submit({ preventDefault() {} });
  await done;
  assert.equal(calls.length, 3);
  assert.deepEqual([toasts, painted.length], [["files connected"], 1]);
});
