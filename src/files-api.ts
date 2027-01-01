import type { Express, NextFunction, Request, Response } from "express";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { BrowserManager } from "./browsers.js";
import { AppError, Err, errorBody } from "./errors.js";
import { downloadUrl, type Shared, type Source } from "./files.js";
import { disposition, typeOf } from "./http-util.js";
import { rateLimit } from "./rate-limit.js";
import { checkStorage, connectStorage, disconnectStorage, storageProbe, storageView } from "./storage.js";

/**
 * Two kinds of address that need no account, because holding one is the permission: /u/TOKEN
 * takes one file for one browser, and /f/TOKEN gives one file out. Everything else about files
 * is behind the same sign-in as the rest of the API.
 */

/** How long a person's browser waits for the copy before it is shown that one is being made. */
const SHOW_WAIT_MS = 2_500;

const route = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => {
  fn(req, res).catch(next);
};

/** Mounted before anything reads request bodies: an upload's body is the file. */
export function mountFileAddresses(app: Express, browsers: BrowserManager): void {
  const files = browsers.files;

  // From anywhere: a page of this dashboard, the extension, an agent's shell. No cookie is read.
  app.use("/u", (req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, PUT, POST, DELETE");
    res.setHeader("Access-Control-Allow-Headers", "content-range, content-type");
    res.setHeader("Access-Control-Max-Age", "600");
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "OPTIONS") return void res.status(204).end();
    next();
  });
  app.get("/u/:token", route(async (req, res) => res.json(await files.uploadState(req.params.token!))));
  app.post("/u/:token/done", route(async (req, res) => res.json(await files.finish(req.params.token!))));
  app.delete("/u/:token", route(async (req, res) => {
    await files.abandon(req.params.token!);
    res.json({ ended: true });
  }));
  app.put("/u/:token", route(async (req, res) => {
    res.json(await files.receive(req.params.token!, req, rangeOf(req)));
  }));
  app.use("/u", (error: unknown, req: Request, res: Response, next: NextFunction) => {
    // The sender went away, so there is nobody to answer. What arrived is kept for its return.
    if (req.destroyed && !req.complete) return;
    if (res.headersSent || !(error instanceof AppError)) return next(error);
    res.status(error.status).json(errorBody(error));
  });

  app.get("/f/:token/:name?", route(async (req, res) => {
    pageHeaders(res);
    const person = (req.header("accept") ?? "").includes("text/html");
    const gone = () => {
      rateLimit(`file-miss:${req.ip}`, 120, 60);
      if (!person) return void res.status(404).type("text/plain").send("This link no longer works. It has expired or been turned off, or the file was deleted.\n");
      res.status(404).send(page("This link no longer works", "<p>It has expired or been turned off, or the file was deleted. Ask whoever sent it for a new one.</p>"));
    };
    try {
      const shared = await files.shared(req.params.token!);
      if (!shared) return gone();
      // A link opens a page with the file's name on it. A download meant for one click has none.
      if (person && shared.link && req.query.dl === undefined && req.method === "GET") {
        files.prepareDownload(shared);
        return void res.send(filePage(shared));
      }
      if (req.method === "HEAD") return await sendSource(browsers, res, req, shared, shared.source);
      const source = await files.forDownload(shared, person ? SHOW_WAIT_MS : undefined);
      if (!source) return gone();
      if (person && source.at !== "store" && files.copying(shared)) {
        res.setHeader("Refresh", "2");
        // It stays on screen after the download has begun, so it has to be true then as well.
        return void res.send(page(shared.name, `<p>${sizeText(shared.size)}. The download starts by itself as soon as it is ready.</p>
      <p class="small">You can close this page once it has.</p>`));
      }
      if (/^(?:bytes=0-.*)?$/.test(req.header("range") ?? "")) files.countDownload(shared);
      await sendSource(browsers, res, req, shared, source);
    } catch (e) {
      if (res.headersSent || !(e instanceof AppError) || e.status === 429) throw e;
      pageHeaders(res);
      if (e.status === 404) return gone();
      // Which host it is on and what is wrong there is not for whoever has the link.
      if (!person) return void res.status(503).type("text/plain").send("This file can't be reached right now. Try again in a minute.\n");
      res.status(503).send(page("This file can’t be reached right now", "<p>It is still there. Try again in a minute.</p>"));
    }
  }));
}

export function mountFilesApi(app: Express, browsers: BrowserManager, requireAdmin: (req: Request, res: Response, next: NextFunction) => void): void {
  const files = browsers.files;
  const at = "/api/v1/browsers/:id/files";

  app.get(at, route(async (req, res) => res.json(await files.list(req.principal!, req.params.id!))));
  app.post(at, route(async (req, res) => res.status(201).json(files.send(req.principal!, req.params.id!, req.body ?? {}))));
  app.get(`${at}/:file/content`, route(async (req, res) => {
    const f = await files.open(req.principal!, req.params.id!, req.params.file!);
    res.setHeader("Cache-Control", "private, no-store");
    await sendSource(browsers, res, req, f, f.source);
  }));
  app.post(`${at}/:file/link`, route(async (req, res) => res.status(201).json(await files.link(req.principal!, req.params.id!, req.params.file!, req.body?.hours))));
  app.delete(`${at}/:file/link`, route(async (req, res) => {
    await files.unlink(req.principal!, req.params.id!, req.params.file!);
    res.json({ ended: true });
  }));
  app.delete(`${at}/:file`, route(async (req, res) => {
    await files.remove(req.principal!, req.params.id!, req.params.file!);
    res.json({ deleted: req.params.file });
  }));

  const about = (left = 0) => ({ storage: storageView(), probe: storageProbe(), ...(left ? { left } : {}) });
  const leave = () => files.leaveStorage();
  app.get("/api/v1/storage", requireAdmin, (_req, res) => void res.json(about()));
  app.put("/api/v1/storage", requireAdmin, route(async (req, res) => res.json(about(await connectStorage(req.principal!, req.body ?? {}, leave)))));
  app.delete("/api/v1/storage", requireAdmin, route(async (req, res) => res.json(about(await disconnectStorage(req.principal!, leave)))));
  app.post("/api/v1/storage/check", requireAdmin, route(async (_req, res) => {
    await checkStorage();
    res.json(about());
  }));
}

/** Where this part of a file goes. `curl -C N -T file` and the dashboard both say it with Content-Range. */
function rangeOf(req: Request): { start: number; total: number | null } {
  const header = req.header("content-range");
  if (header) {
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(header.trim());
    if (!m) throw Err.invalid("Content-Range must look like bytes 0-999/5000, with the size of the whole file at the end");
    return { start: Number(m[1]), total: Number(m[3]) };
  }
  const length = req.header("content-length");
  return { start: 0, total: length === undefined ? null : Number(length) };
}

/**
 * It is somebody else's content on this origin. It is a download, and should a browser show it
 * anyway, it gets no script and no access to anything signed in here.
 */
function asDownload(res: Response, name: string): void {
  res.setHeader("Content-Disposition", disposition(name));
  res.setHeader("Content-Type", typeOf(name));
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
}

async function sendSource(browsers: BrowserManager, res: Response, req: Request, f: { name: string; size: number }, source: Source): Promise<void> {
  const method = req.method === "HEAD" ? "HEAD" : "GET";
  if (source.at === "store") return res.redirect(302, downloadUrl(source, f.name, method));
  if (source.at === "disk") {
    asDownload(res, f.name);
    return new Promise((resolve, reject) => {
      res.sendFile(source.path, { dotfiles: "allow", cacheControl: false }, (e) => {
        // A download that was cancelled is not a fault.
        if (!e || res.headersSent || ["ECONNABORTED", "EPIPE", "ECONNRESET"].includes((e as NodeJS.ErrnoException).code ?? "")) return resolve();
        for (const h of ["Content-Disposition", "Content-Type", "Content-Security-Policy"]) res.removeHeader(h);
        reject((e as { status?: number }).status === 404 ? Err.notFound("that file is no longer there") : e);
      });
    });
  }
  const abort = new AbortController();
  res.on("close", () => abort.abort());
  const from = await browsers.workers.openFile(source.row, source.name, { method, range: req.header("range"), signal: abort.signal });
  asDownload(res, f.name);
  res.status(from.status);
  for (const h of ["content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
    const v = from.headers.get(h);
    if (v) res.setHeader(h, v);
  }
  if (method === "HEAD" || !from.body) return void res.end();
  await pipeline(Readable.fromWeb(from.body as import("node:stream/web").ReadableStream), res).catch(() => undefined);
}

// ---- What a person sees when they open a link. No script: nothing here needs any.

function pageHeaders(res: Response): void {
  res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
}

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function sizeText(bytes: number): string {
  if (bytes < 1000) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  const units = ["KB", "MB", "GB", "TB"];
  let n = bytes;
  let u = -1;
  do { n /= 1000; u++; } while (n >= 999.5 && u < units.length - 1);
  return `${n >= 99.5 || u === 0 ? Math.round(n) : n.toFixed(1)} ${units[u]}`;
}

function howLong(until: string): string {
  const minutes = Math.max(1, Math.round((Date.parse(until) - Date.now()) / 60_000));
  const say = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  if (minutes < 90) return say(minutes, "minute");
  return minutes < 48 * 60 ? say(Math.round(minutes / 60), "hour") : say(Math.round(minutes / 1440), "day");
}

const filePage = (s: Shared): string =>
  page(s.name, `<p>${sizeText(s.size)}</p>
      <a class="get" href="?dl=1">Download</a>
      <p class="small">This link works for another ${howLong(s.link!.expiresAt)}.</p>`);

const page = (title: string, body: string): string => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${esc(title)}</title>
    <link rel="icon" href="/guest/assets/icon.svg" type="image/svg+xml">
    <link rel="stylesheet" href="/guest/assets/guest.css">
    <link rel="stylesheet" href="/guest/assets/file.css">
  </head>
  <body>
    <main class="file">
      <h1>${esc(title)}</h1>
      ${body}
    </main>
  </body>
</html>
`;
