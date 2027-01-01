// Sends one file to a browser, in parts, so a connection that drops costs one part and not the
// whole file. The dashboard and Tallylamp Link both do it with this file: extension/upload.js is
// a copy, kept identical by tests/linked-extension.test.ts. The other end is src/files-api.ts.

/** Hosts close a request that is still arriving after a few minutes. A slow line gets this through in time. */
const PART = 16 * 1024 * 1024;
/** How long to wait before each new try, while nothing is getting through. */
const WAITS = [500, 1_000, 2_000, 4_000, 8_000, 15_000];

/** The same words as the download page's, src/files-api.ts. */
export function sizeText(bytes) {
  if (bytes < 1000) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  const units = ["KB", "MB", "GB", "TB"];
  let n = bytes;
  let u = -1;
  do { n /= 1000; u++; } while (n >= 999.5 && u < units.length - 1);
  return `${n >= 99.5 || u === 0 ? Math.round(n) : n.toFixed(1)} ${units[u]}`;
}

/** What the server answers is half a sentence, written for a program. A person gets all of one. */
export const sentence = (text) => `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? "" : "."}`;

/**
 * What was dropped on a page. A folder comes along looking like a file, on some systems an empty
 * one that reads without an error, so it is marked while there is still something to ask.
 */
export function droppedFiles(data) {
  return [...data.items].filter((item) => item.kind === "file").map((item) => {
    const file = item.getAsFile();
    return file && item.webkitGetAsEntry?.()?.isDirectory ? Object.assign(file, { folder: true }) : file;
  }).filter(Boolean);
}

/** Trying again won't help with a file that can't be read, so `unreadable` says not to offer it. */
const mustRead = (file, otherwise) =>
  (file.folder ? Promise.reject() : file.slice(0, 1).arrayBuffer()).catch(() => { throw Object.assign(new Error(otherwise), { unreadable: true }); });
/** Worth trying again: no answer at all, a host in between that gave up, or a server that is busy. */
const passing = (status) => !status || [408, 409, 425, 429].includes(status) || (status >= 500 && status !== 507);

/**
 * `open(file)` asks the server where the file goes, and `server` is the address this page knows
 * that server by. `moved(share)` hears how far it is, from 0 to 1. `done` resolves with what the
 * file is called there, or rejects with a sentence for the person who picked it.
 */
export function sendFile(file, { open, server, moved = () => {} }) {
  let xhr = null;
  let at = null;
  let stopped = false;

  const call = (method, url, { body = null, headers = {}, before = 0 } = {}) => new Promise((resolve, reject) => {
    if (stopped) return reject(new Error("Cancelled."));
    xhr = new XMLHttpRequest();
    xhr.open(method, url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    if (body) xhr.upload.onprogress = (e) => moved(Math.min(1, (before + e.loaded) / file.size));
    const fail = (message, status) => reject(Object.assign(new Error(message), { status }));
    xhr.onload = () => {
      let answer = {};
      try {
        answer = JSON.parse(xhr.responseText);
      } catch {
        /* a bucket answers with nothing, a proxy with a page */
      }
      if (xhr.status < 300) resolve(answer);
      else fail(answer.error?.message ? sentence(answer.error.message) : `The server answered ${xhr.status}.`, xhr.status);
    };
    xhr.onerror = xhr.onabort = () => fail("The connection dropped.", 0);
    xhr.send(body);
  });

  const inParts = async () => {
    let sent = 0;
    let tries = 0;
    let lost = false;
    const next = () => {
      // What had arrived is kept, so ask how much that is before sending any of it again.
      if (lost) return call("GET", at);
      // Every byte is there and the file is not: the browser it goes to was out of reach.
      if (file.size && sent >= file.size) return call("POST", `${at}/done`);
      const end = Math.min(file.size, sent + PART);
      return call("PUT", at, { body: file.slice(sent, end), before: sent, headers: file.size ? { "Content-Range": `bytes ${sent}-${end - 1}/${file.size}` } : {} });
    };
    for (;;) {
      try {
        const state = await next();
        if (state.done) return state.name;
        if (!lost) tries = 0;
        lost = false;
        sent = state.received;
      } catch (e) {
        if (stopped || !passing(e.status) || tries >= WAITS.length) throw e;
        await mustRead(file, "It was moved or changed while it was being sent. Choose it again.");
        await new Promise((resolve) => setTimeout(resolve, WAITS[tries++]));
        lost = true;
      }
    }
  };

  const run = async () => {
    // A folder dropped on a page looks like a file until it is read.
    await mustRead(file, "It can't be read. If it is a folder, zip it first.");
    const to = await open(file);
    at = new URL(new URL(to.url, server).pathname, server).href;
    if (stopped) return cancel();
    if (to.direct) {
      // Straight to the storage, which has to allow that from web pages. If not, through the server.
      try {
        await call("PUT", to.direct, { body: file });
        return (await call("POST", `${at}/done`)).name;
      } catch (e) {
        if (stopped) throw e;
      }
    }
    return inParts();
  };

  const cancel = () => {
    stopped = true;
    xhr?.abort();
    if (at) fetch(at, { method: "DELETE" }).catch(() => {});
  };

  return { done: run(), cancel };
}
