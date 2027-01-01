import { createReadStream } from "node:fs";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { audit } from "./audit.js";
import { getAgent, newToken, sha256, type Principal } from "./auth.js";
import type { BrowserManager, BrowserRow } from "./browsers.js";
import { config, downloadDir, filesDir } from "./config.js";
import { getDb, nowIso, prepare } from "./db.js";
import { AppError, Err } from "./errors.js";
import { hub } from "./events.js";
import { cleanName, listFolder, placeInFolder, receiveInto, removeFromFolder, sizeOf, stageFromFolder } from "./folder.js";
import { typeOf } from "./http-util.js";
import { activeGrant, grantAccess } from "./lending.js";
import { linkFor, liveLink } from "./linked.js";
import type { Attachment } from "./linked-cdp.js";
import { log } from "./log.js";
import { MAX_OBJECT_BYTES } from "./s3.js";
import { checkStorage, storage, type Store } from "./storage.js";
import { uploadStaging } from "./worker.js";

/**
 * Files in and out of a browser, and links to pass one on.
 *
 * A hosted browser has one folder, the one its Chrome downloads into (folder.ts), and that
 * folder is the truth: this lists it, adds to it and takes from it. A linked browser is on
 * somebody's own computer, where nothing here can reach the disk. A file for it waits here
 * until the person saves it, and one they send waits until somebody fetches it.
 *
 * Most hosts charge for the bytes that leave them, so a file should leave at most once. With
 * somewhere else connected (storage.ts) the first download of a link puts a copy there and
 * every download is a redirect to it, and when that is a bucket, files to and from a linked
 * browser go to it directly and never touch this host. Otherwise everything comes from this disk.
 */
export type Sender = { type: "admin" | "agent" | "computer"; id: string };

type FileRow = {
  id: string;
  browser_id: string;
  name: string;
  size: number | null;
  mtime: number | null;
  object: string | null;
  sent_by_type: Sender["type"];
  sent_by_id: string;
  created_at: string;
  upload_hash: string | null;
  upload_until: string | null;
  ready_at: string | null;
  expires_at: string | null;
  saved_at: string | null;
  dismissed_at: string | null;
};

type LinkRow = {
  id: string;
  browser_id: string;
  file_id: string | null;
  name: string;
  size: number;
  mtime: number | null;
  token: string;
  object: string | null;
  expires_at: string;
  opened: number;
  last_opened_at: string | null;
};

export type FileLink = { url: string; expiresAt: string; opened: number; lastOpenedAt: string | null };

export type FileView = {
  /** What the other calls take. On a hosted browser this is what the file is called on its disk. */
  id: string;
  name: string;
  size: number;
  at: string;
  /** Who put it there. "page": the browser downloaded it. */
  from: { type: "page" | Sender["type"]; name: string | null };
  /** Not all there: on its way, or stopped before the end. It can only be deleted. */
  partial?: "downloading" | "unfinished";
  /** What the person at a linked browser has done with a file sent to them. */
  delivery?: "waiting" | "saved" | "dismissed";
  link: FileLink | null;
};

export type Upload = {
  id: string;
  name: string;
  /** PUT the bytes here, whole or in parts with Content-Range. GET says how much has arrived. */
  url: string;
  /** Or PUT them here, straight into the bucket, and then POST to `url`/done. */
  direct: string | null;
};

export type UploadState = { name: string; received: number; size: number | null; done: boolean };

/** Where a file's bytes are. */
export type Source =
  | { at: "disk"; path: string }
  | { at: "worker"; row: BrowserRow; name: string }
  | { at: "store"; store: Store; object: string };

/** A file found, whichever kind of browser it is for. `record` is set when the row is the file. */
type Held = { id: string; name: string; size: number; mtime: number | null; record?: FileRow };

/** What a link opens. `link` is missing for a one-time download, which has no page of its own. */
export type Shared = { name: string; size: number; source: Source; link?: { id: string; expiresAt: string } };

export const LINK_HOURS = 24;
export const LINK_HOURS_MAX = 30 * 24;
const LIST_MAX = 500;
const UPLOAD_MS = 6 * 3_600_000;
const UPLOADS_AT_ONCE = 50;
/** How long a file for or from a linked browser is kept. */
const KEEP_MS = 7 * 24 * 3_600_000;
const TICKET_MS = 10 * 60_000;
/** What upload_file puts in a linked browser's page by way of the debugger. */
const ATTACH_MAX = 100 * 1024 * 1024;
/** Downloads wait for the copy they will be sent to until it is this old. Then they are served from here. */
const COPY_WAIT_MS = 60_000;
/** After a copy fails its link is served from here this long before another is tried, since a failed one costs as much. */
const COPY_AGAIN_MS = 3_600_000;
const SWEEP_MS = 60_000;
const TRASH_MS = 30 * 24 * 3_600_000;

const newId = (): string => randomBytes(8).toString("hex");
const partPath = (id: string): string => path.join(filesDir(), `${id}.part`);
const keptPath = (id: string): string => path.join(filesDir(), id);
const inMs = (ms: number): string => new Date(Date.now() + ms).toISOString();
/** Where this object is, if that is connected and working right now. */
function kept(object: string | null | undefined): Extract<Source, { at: "store" }> | null {
  const store = storage();
  return store && object && store.has(object) ? { at: "store", store, object } : null;
}

export class Files {
  /** Uploads being written, by file. */
  private readonly writing = new Map<string, { body: Readable; done: Promise<unknown> }>();
  /** Finished uploads on their way into a browser's folder, by file. */
  private readonly landing = new Map<string, { browserId: string; done: Promise<void> }>();
  /** Copies on their way to the store, by link. */
  private readonly copies = new Map<string, { began: number; done: Promise<boolean> }>();
  /** When a copy last failed, by link. */
  private readonly failed = new Map<string, number>();
  /** Downloads for the person at a linked browser, who has no account here to sign in with. */
  private readonly tickets = new Map<string, { file: string; until: number }>();
  private sweptAt = 0;

  constructor(private readonly browsers: BrowserManager) {}

  // ---- Looking

  async list(p: Principal, browserId: string): Promise<{ files: FileView[]; more: number }> {
    const { row, since } = this.seen(p, browserId, "read");
    const files = (await this.view(row)).filter((f) => Date.parse(f.at) >= since);
    return { files: files.slice(0, LIST_MAX), more: Math.max(0, files.length - LIST_MAX) };
  }

  /** One file's bytes, for somebody who may see it. */
  async open(p: Principal, browserId: string, id: string): Promise<{ name: string; size: number; source: Source }> {
    const { row, since } = this.seen(p, browserId, "read");
    const f = await this.find(row, id, since);
    // A copy that is out there already costs nothing to download again.
    const copy = kept(this.linkOf(row.id, f)?.object);
    const there = copy && (await copy.store.size(copy.object).catch(() => null)) === f.size;
    return { name: f.name, size: f.size, source: there ? copy : this.source(row, f) };
  }

  /** The same, in memory, for an answer that carries the file itself. */
  async read(p: Principal, browserId: string, id: string, max: number): Promise<{ name: string; bytes: Buffer }> {
    const { row, since } = this.seen(p, browserId, "read");
    const f = await this.find(row, id, since);
    if (f.size > max) throw Err.invalid(`${f.name} is ${f.size} bytes and at most ${max} fit in an answer; ask for a link instead`);
    return { name: f.name, bytes: await buffer(await this.stream(this.source(row, f))) };
  }

  /**
   * Whose files these are to see. A file can be as private as the login that fetched it, so
   * being lent a browser opens only what arrived during the loan, and only with control.
   */
  private seen(p: Principal, browserId: string, need: "read" | "control"): { row: BrowserRow; since: number; own: boolean } {
    const row = this.browsers.row(browserId);
    this.browsers.assertAccess(p, row, need);
    if (p.type === "admin" || (row.owner_type === "agent" && row.owner_id === p.id)) return { row, since: 0, own: true };
    if (row.kind === "linked") return { row, since: 0, own: false };
    const grant = activeGrant(row.id, p.id);
    if (!grant || grantAccess(grant) !== "control") {
      throw Err.grantLevel('your grant on this browser is "read", which does not cover its files. Ask for "control" with tallylamp_request_browser.');
    }
    return { row, since: Date.parse(grant.created_at), own: false };
  }

  private async view(row: BrowserRow): Promise<FileView[]> {
    const records = prepare(`SELECT * FROM shared_files WHERE browser_id = ? AND ready_at IS NOT NULL ORDER BY ready_at DESC, rowid DESC`).all(row.id) as FileRow[];
    const links = prepare(`SELECT * FROM file_links WHERE browser_id = ? AND expires_at > ?`).all(row.id, nowIso()) as LinkRow[];
    if (row.kind === "linked") {
      return records.map((r) => ({
        id: r.id,
        name: r.name,
        size: r.size ?? 0,
        at: r.ready_at!,
        from: { type: r.sent_by_type, name: this.senderName(r) },
        ...(r.sent_by_type === "computer" ? {} : { delivery: r.saved_at ? "saved" as const : r.dismissed_at ? "dismissed" as const : "waiting" as const }),
        link: linkView(links.find((l) => l.file_id === r.id)),
      }));
    }
    const sent = new Map(records.map((r) => [`${r.name}\0${r.size}\0${r.mtime}`, r]));
    const linked = new Map(links.map((l) => [`${l.name}\0${l.size}\0${l.mtime}`, l]));
    return (await this.folder(row)).map((f) => {
      const key = `${f.name}\0${f.size}\0${f.mtime}`;
      const record = sent.get(key);
      return {
        id: path.basename(f.path),
        name: f.name,
        size: f.size,
        at: new Date(f.mtime).toISOString(),
        from: record ? { type: record.sent_by_type, name: this.senderName(record) } : { type: "page" as const, name: null },
        ...(f.partial ? { partial: f.partial } : {}),
        link: linkView(linked.get(key)),
      };
    });
  }

  private senderName(r: FileRow): string | null {
    if (r.sent_by_type === "agent") return getAgent(r.sent_by_id)?.name ?? null;
    return r.sent_by_type === "computer" ? linkFor(r.browser_id)?.device_name ?? null : null;
  }

  private folder(row: BrowserRow) {
    return row.worker_id ? this.browsers.workers.folder(row) : listFolder(downloadDir(row.id));
  }

  private async find(row: BrowserRow, id: string, since = 0, unfinished = false): Promise<Held> {
    if (row.kind === "linked") {
      // By name as well, since that is what somebody reading the list would say: the newest one.
      const record = prepare(`SELECT * FROM shared_files WHERE browser_id = ? AND ready_at IS NOT NULL AND (id = ? OR name = ?)
        ORDER BY id = ? DESC, ready_at DESC, rowid DESC LIMIT 1`).get(row.id, id, id, id) as FileRow | undefined;
      if (!record) throw Err.notFound(`there is no file called ${id} for this browser`);
      return { id: record.id, name: record.name, size: record.size ?? 0, mtime: record.mtime, record };
    }
    const all = await this.folder(row);
    const f = all.find((x) => path.basename(x.path) === id) ?? all.find((x) => x.name === id);
    if (!f || f.mtime < since) throw Err.notFound(`there is no file called ${id} in this browser's files`);
    if (f.partial && !(unfinished && f.partial === "unfinished")) {
      throw Err.conflict(f.partial === "downloading" ? `${f.name} is still downloading` : `${f.name} did not finish downloading`);
    }
    return { id: path.basename(f.path), name: f.name, size: f.size, mtime: f.mtime };
  }

  private source(row: BrowserRow, f: Held): Source {
    if (f.record?.object) {
      const there = kept(f.record.object);
      if (!there) throw Err.browserUnavailable("this file is in a bucket that is not answering right now");
      return there;
    }
    if (f.record) return { at: "disk", path: keptPath(f.record.id) };
    if (row.worker_id) return { at: "worker", row, name: f.name };
    return { at: "disk", path: path.join(downloadDir(row.id), f.name) };
  }

  private async stream(s: Source): Promise<Readable> {
    if (s.at === "disk") return createReadStream(s.path);
    if (s.at === "store") return s.store.read(s.object);
    const res = await this.browsers.workers.openFile(s.row, s.name);
    return Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
  }

  // ---- Sending a file to a browser

  /** Open an upload. What it returns is all that is needed to send the file, from anywhere. */
  send(p: Principal, browserId: string, input: { name?: unknown; size?: unknown }): Upload {
    return this.begin({ type: p.type, id: p.id }, this.seen(p, browserId, "control").row, input);
  }

  private begin(from: Sender, row: BrowserRow, input: { name?: unknown; size?: unknown }): Upload {
    const size = input.size === undefined || input.size === null ? null : Number(input.size);
    if (size !== null && (!Number.isSafeInteger(size) || size < 0)) throw Err.invalid("size must be a number of bytes");
    if (size !== null && size > MAX_OBJECT_BYTES) throw tooLarge();
    const open = prepare(`SELECT COUNT(*) AS n FROM shared_files WHERE browser_id = ? AND ready_at IS NULL`).get(row.id) as { n: number };
    if (open.n >= UPLOADS_AT_ONCE) throw Err.rateLimited(`${UPLOADS_AT_ONCE} uploads to this browser are unfinished already; finish those, or wait for them to lapse`);
    const id = newId();
    const name = cleanName(input.name);
    const token = newToken("tl_up");
    const direct = row.kind === "linked" && size ? storage()?.direct?.(id, name, UPLOAD_MS / 1000) : undefined;
    prepare(`INSERT INTO shared_files(id, browser_id, name, size, object, sent_by_type, sent_by_id, created_at, upload_hash, upload_until)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, row.id, name, size, direct?.object ?? null, from.type, from.id, nowIso(), sha256(token), inMs(UPLOAD_MS));
    return { id, name, url: `${config.publicUrl}/u/${token}`, direct: direct?.url ?? null };
  }

  private upload(token: string): FileRow {
    const f = prepare(`SELECT * FROM shared_files WHERE upload_hash = ? AND upload_until > ?`).get(sha256(token), nowIso()) as FileRow | undefined;
    if (!f) throw Err.notFound("this upload address has expired or was never one; ask for a new one");
    return f;
  }

  async uploadState(token: string): Promise<UploadState> {
    const f = this.upload(token);
    if (f.ready_at) return { name: f.name, received: f.size ?? 0, size: f.size, done: true };
    return { name: f.name, received: await sizeOf(partPath(f.id)), size: f.size, done: false };
  }

  /** Take some or all of a file. Ends with it in place once the last byte is here. */
  async receive(token: string, body: Readable, range: { start: number; total: number | null }): Promise<UploadState> {
    const f = this.upload(token);
    if (f.ready_at) return this.uploadState(token);
    if (this.browsers.transferInProgress) throw Err.browserUnavailable("an export is in progress; retry when it finishes");
    // Its sender knows a connection has dropped long before this end does, so a second request
    // for the same file takes over from the first instead of being told to wait for it.
    const before = this.writing.get(f.id);
    if (before) {
      before.body.destroy();
      await before.done.catch(() => undefined);
    }
    const work = this.write(f, body, range);
    this.writing.set(f.id, { body, done: work });
    try {
      await work;
    } finally {
      if (this.writing.get(f.id)?.done === work) this.writing.delete(f.id);
    }
    return this.uploadState(token);
  }

  private async write(f: FileRow, body: Readable, range: { start: number; total: number | null }): Promise<void> {
    const part = partPath(f.id);
    const have = await sizeOf(part);
    if (range.start > have) throw Err.conflict(`${have} bytes of this file have arrived; continue from there`);
    if (f.size !== null && range.total !== null && range.total !== f.size) throw Err.invalid(`this upload was opened for a file of ${f.size} bytes, not ${range.total}`);
    const total = f.size ?? range.total;
    if (total !== null && total > MAX_OBJECT_BYTES) throw tooLarge();
    if (f.size === null && total !== null) prepare(`UPDATE shared_files SET size = ? WHERE id = ?`).run(total, f.id);
    const now = await receiveInto(part, body, range.start, total ?? MAX_OBJECT_BYTES, { coming: Math.max(0, (total ?? 0) - have) });
    if (total !== null && now < total) return;
    // With no size given, a body that ended properly is the whole file.
    await this.land({ ...f, size: now });
  }

  /**
   * The sender says all of it has been sent. Safe to repeat, which is how somebody whose last
   * answer got lost, or whose worker was away when it arrived, finds out or tries again.
   */
  async finish(token: string): Promise<UploadState> {
    const f = this.upload(token);
    if (f.ready_at) return this.uploadState(token);
    const have = await sizeOf(partPath(f.id));
    if (f.size !== null && f.size > 0 && have === f.size) {
      await this.land(f);
      return this.uploadState(token);
    }
    const there = kept(f.object);
    const sent = there ? await there.store.size(there.object) : null;
    if (sent === null || sent !== f.size) throw Err.conflict(`${sent ?? have} of ${f.size ?? "an unknown number of"} bytes have arrived`);
    this.ready(f, { object: f.object, size: sent, mtime: Date.now() });
    return this.uploadState(token);
  }

  /** Its sender changed their mind. Whatever had arrived goes. */
  async abandon(token: string): Promise<void> {
    const f = this.upload(token);
    if (!f.ready_at && !this.landing.has(f.id)) await this.end([f], []);
  }

  /** A small file in one call, for an agent that has the contents and no way to send a request. */
  async add(p: Principal, browserId: string, name: unknown, bytes: Buffer): Promise<FileView> {
    const { row } = this.seen(p, browserId, "control");
    const f = prepare(`INSERT INTO shared_files(id, browser_id, name, size, sent_by_type, sent_by_id, created_at, upload_until)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`)
      .get(newId(), row.id, cleanName(name), bytes.length, p.type, p.id, nowIso(), inMs(UPLOAD_MS)) as FileRow;
    await mkdir(filesDir(), { recursive: true });
    await writeFile(partPath(f.id), bytes, { mode: 0o600 });
    await this.land(f);
    const placed = prepare(`SELECT name, ready_at FROM shared_files WHERE id = ?`).get(f.id) as Pick<FileRow, "name" | "ready_at">;
    return {
      id: row.kind === "linked" ? f.id : placed.name,
      name: placed.name,
      size: bytes.length,
      at: placed.ready_at!,
      from: { type: p.type, name: p.type === "agent" ? p.name : null },
      link: null,
    };
  }

  /** Whether a file is on its way into this browser's folder, or any, which then must not be copied. */
  arriving(browserId?: string): boolean {
    return [...this.landing.values()].some((l) => browserId === undefined || l.browserId === browserId);
  }

  private land(f: FileRow): Promise<void> {
    let job = this.landing.get(f.id);
    if (!job) {
      job = { browserId: f.browser_id, done: this.place(f).finally(() => this.landing.delete(f.id)) };
      this.landing.set(f.id, job);
    }
    return job.done;
  }

  private async place(f: FileRow): Promise<void> {
    const row = this.browsers.row(f.browser_id);
    const part = partPath(f.id);
    if (row.kind === "linked") {
      await rename(part, keptPath(f.id));
      return this.ready(f, { object: null, size: f.size!, mtime: Date.now() });
    }
    if (this.browsers.relocating(row.id)) {
      throw Err.browserUnavailable("this browser is being moved or exported. The file is kept: finish the upload again when that is done");
    }
    const placed = row.worker_id ? await this.browsers.workers.putFile(row, f.name, part) : await placeInFolder(downloadDir(row.id), f.name, part);
    await rm(part, { force: true });
    this.ready(f, { object: null, name: placed.name, size: placed.size, mtime: placed.mtime });
  }

  private ready(f: FileRow, now: { object: string | null; name?: string; size: number; mtime: number }): void {
    const keep = this.browsers.row(f.browser_id).kind === "linked" ? inMs(KEEP_MS) : null;
    prepare(`UPDATE shared_files SET name = ?, size = ?, mtime = ?, object = ?, ready_at = ?, expires_at = ? WHERE id = ?`)
      .run(now.name ?? f.name, now.size, now.mtime, now.object, nowIso(), keep, f.id);
    audit({
      actorType: f.sent_by_type, actorId: f.sent_by_id, action: "file.sent", targetType: "browser", targetId: f.browser_id,
      detail: { name: now.name ?? f.name, size: now.size },
    });
    this.changed(f.browser_id);
  }

  private changed(browserId: string): void {
    hub.emitEvent("browser.files", {}, browserId);
    liveLink(browserId)?.push("files", { waiting: this.waiting(browserId) });
  }

  // ---- Links

  async link(p: Principal, browserId: string, id: string, hours: unknown = LINK_HOURS): Promise<{ name: string; size: number; link: FileLink }> {
    const { row, since } = this.seen(p, browserId, "read");
    const f = await this.find(row, id, since);
    if (typeof hours !== "number" || !(hours > 0) || hours > LINK_HOURS_MAX) throw Err.invalid(`hours must be more than 0 and at most ${LINK_HOURS_MAX}`);
    const old = this.linkOf(row.id, f);
    const until = Date.now() + hours * 3_600_000;
    // An agent that wants a link for an hour must not end the one somebody sent out for a month.
    const expires = new Date(old && p.type !== "admin" ? Math.max(until, Date.parse(old.expires_at)) : until).toISOString();
    if (old) prepare(`UPDATE file_links SET expires_at = ? WHERE id = ?`).run(expires, old.id);
    else {
      prepare(`INSERT INTO file_links(id, browser_id, file_id, name, size, mtime, token, made_by_type, made_by_id, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(newId(), row.id, f.record?.id ?? null, f.name, f.size, f.mtime, randomBytes(16).toString("base64url"), p.type, p.id, nowIso(), expires);
    }
    audit({ actorType: p.type, actorId: p.id, action: "file.link.created", targetType: "browser", targetId: row.id, detail: { name: f.name, expiresAt: expires } });
    this.changed(row.id);
    return { name: f.name, size: f.size, link: linkView(this.linkOf(row.id, f))! };
  }

  async unlink(p: Principal, browserId: string, id: string): Promise<void> {
    const { row, since } = this.seen(p, browserId, "control");
    const f = await this.find(row, id, since);
    const link = this.linkOf(row.id, f);
    if (!link) return;
    this.endLink(link);
    audit({ actorType: p.type, actorId: p.id, action: "file.link.ended", targetType: "browser", targetId: row.id, detail: { name: f.name } });
    this.changed(row.id);
  }

  private linkOf(browserId: string, f: Held): LinkRow | undefined {
    return (f.record
      ? prepare(`SELECT * FROM file_links WHERE browser_id = ? AND file_id = ? AND expires_at > ?`).get(browserId, f.record.id, nowIso())
      : prepare(`SELECT * FROM file_links WHERE browser_id = ? AND file_id IS NULL AND name = ? AND size = ? AND mtime = ? AND expires_at > ?`)
        .get(browserId, f.name, f.size, f.mtime, nowIso())) as LinkRow | undefined;
  }

  private endLink(link: LinkRow): void {
    prepare(`DELETE FROM file_links WHERE id = ?`).run(link.id);
    this.discard(link.object);
  }

  /** What is behind a public address, or null when there is nothing any more. */
  async shared(token: string): Promise<Shared | null> {
    const ticket = this.tickets.get(token);
    if (ticket) {
      const record = prepare(`SELECT * FROM shared_files WHERE id = ?`).get(ticket.file) as FileRow | undefined;
      if (!record || ticket.until < Date.now()) return null;
      return { name: record.name, size: record.size ?? 0, source: { at: "disk", path: keptPath(record.id) } };
    }
    const link = prepare(`SELECT * FROM file_links WHERE token = ? AND expires_at > ?`).get(token, nowIso()) as LinkRow | undefined;
    if (!link) return null;
    const copy = kept(link.object);
    return copy ? { ...about(link), source: copy } : this.original(link);
  }

  /** The file a link was made for, or null when that is no longer there. */
  private async original(link: LinkRow): Promise<Shared | null> {
    const row = this.browsers.row(link.browser_id);
    const f = await this.find(row, link.file_id ?? link.name).catch((e: unknown) => {
      if (e instanceof AppError && e.status === 404) return null;
      throw e;
    });
    if (!f || f.size !== link.size || f.mtime !== link.mtime) return null;
    return { ...about(link), source: this.source(row, f) };
  }

  /**
   * Where to send a download, or null when the file is gone after all. With a store connected
   * that is the copy in it, which the first download makes: everybody who comes before it is
   * ready waits for the same one, so the bytes leave this host once. If it takes too long or
   * fails, this host serves the file itself.
   */
  async forDownload(s: Shared, waitMs = COPY_WAIT_MS): Promise<Source | null> {
    if (!s.link) return s.source;
    if (s.source.at === "store") {
      const { store, object } = s.source;
      const size = await store.size(object).catch(() => undefined);
      if (size === s.size) return s.source;
      // Cleared away by a rule of the bucket's or the server's own, or nothing is answering.
      if (size === undefined) void checkStorage();
      else prepare(`UPDATE file_links SET object = NULL WHERE id = ? AND object = ?`).run(s.link.id, object);
      const link = prepare(`SELECT * FROM file_links WHERE id = ?`).get(s.link.id) as LinkRow | undefined;
      const here = link && await this.original(link);
      if (here && here.source.at !== "store") return size === undefined ? here.source : this.forDownload(here, waitMs);
      if (size === undefined) throw Err.browserUnavailable("this file is in a bucket that is not answering right now");
      return null;
    }
    if (!this.worthCopying(s)) return s.source;
    const job = this.copy(s);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<false>((r) => { timer = setTimeout(r, Math.min(waitMs, job.began + COPY_WAIT_MS - Date.now()), false); });
    const copied = await Promise.race([job.done, late]).finally(() => clearTimeout(timer));
    if (!copied) return s.source;
    return kept((prepare(`SELECT object FROM file_links WHERE id = ?`).get(s.link.id) as { object: string | null } | undefined)?.object) ?? s.source;
  }

  /** Whether its copy is still on the way, and worth waiting for. */
  copying(s: Shared): boolean {
    const job = s.link && this.copies.get(s.link.id);
    return Boolean(job && Date.now() - job.began < COPY_WAIT_MS);
  }

  /** Start that copy without waiting for it, when somebody is about to press Download. */
  prepareDownload(s: Shared): void {
    if (this.worthCopying(s)) this.copy(s);
  }

  private worthCopying(s: Shared): boolean {
    return Boolean(s.link && storage()) && s.source.at !== "store" && s.size > 0 && s.size <= MAX_OBJECT_BYTES
      && Date.now() - (this.failed.get(s.link!.id) ?? 0) > COPY_AGAIN_MS;
  }

  private copy(s: Shared): { began: number; done: Promise<boolean> } {
    const id = s.link!.id;
    let job = this.copies.get(id);
    if (!job) {
      const done = this.putCopy(id, s).catch((e: Error) => {
        log.warn("could not copy a shared file to the storage that is connected; serving it from here", { error: e.message });
        this.failed.set(id, Date.now());
        void checkStorage();
        return false;
      }).finally(() => this.copies.delete(id));
      job = { began: Date.now(), done };
      this.copies.set(id, job);
    }
    return job;
  }

  private async putCopy(id: string, s: Shared): Promise<boolean> {
    const store = storage()!;
    const object = await store.put(id, s.name, await this.stream(s.source), s.size, typeOf(s.name));
    // Disconnected while the copy was going up.
    if (!kept(object)) {
      await store.remove(object).catch(() => this.discard(object));
      return false;
    }
    const wanted = prepare(`UPDATE file_links SET object = ? WHERE id = ?`).run(object, id).changes;
    // The link was turned off while the copy was going up.
    if (!wanted) this.discard(object);
    return Boolean(wanted);
  }

  countDownload(s: Shared): void {
    if (s.link) prepare(`UPDATE file_links SET opened = opened + 1, last_opened_at = ? WHERE id = ?`).run(nowIso(), s.link.id);
  }

  // ---- The person at a linked browser. Their extension asks over its own socket (linked.ts).

  /** Files sent to them that they have neither saved nor waved away. */
  waiting(browserId: string): Array<{ id: string; name: string; size: number; from: string | null }> {
    return (prepare(`SELECT * FROM shared_files WHERE browser_id = ? AND ready_at IS NOT NULL AND sent_by_type <> 'computer'
      AND saved_at IS NULL AND dismissed_at IS NULL ORDER BY ready_at DESC, rowid DESC LIMIT 50`).all(browserId) as FileRow[])
      .map((r) => ({ id: r.id, name: r.name, size: r.size ?? 0, from: this.senderName(r) }));
  }

  async fromComputer(browserId: string, method: string, params: Record<string, unknown>): Promise<unknown> {
    const row = this.browsers.row(browserId);
    // Paths for what is here: the person may have linked to another name than the public one.
    if (method === "files.send") {
      const opened = this.begin({ type: "computer", id: linkFor(browserId)?.id ?? browserId }, row, params);
      return { ...opened, url: new URL(opened.url).pathname };
    }
    const record = prepare(`SELECT * FROM shared_files WHERE id = ? AND browser_id = ? AND ready_at IS NOT NULL AND sent_by_type <> 'computer'`)
      .get(String(params.id ?? ""), browserId) as FileRow | undefined;
    if (!record) throw Err.notFound("that file is no longer here");
    if (method === "files.dismiss") {
      prepare(`UPDATE shared_files SET dismissed_at = ? WHERE id = ?`).run(nowIso(), record.id);
      this.changed(browserId);
      return {};
    }
    if (method !== "files.save") throw Err.invalid("unknown request");
    const source = this.source(row, await this.find(row, record.id));
    let url: string;
    if (source.at === "store") url = downloadUrl(source, record.name);
    else {
      const ticket = randomBytes(16).toString("base64url");
      this.tickets.set(ticket, { file: record.id, until: Date.now() + TICKET_MS });
      url = new URL(sharedUrl(ticket, record.name)).pathname;
    }
    prepare(`UPDATE shared_files SET saved_at = ? WHERE id = ?`).run(nowIso(), record.id);
    this.changed(browserId);
    return { url };
  }

  // ---- upload_file, and a page asking for a file in the live view

  /**
   * What to tell the bridge to upload for one of this browser's files. It takes paths under the
   * temp directory only, which is what keeps an agent from naming this instance's database, so
   * a hosted browser's file is copied there first, on the host its Chrome runs on. A linked
   * browser gets a path that stands for the file: linked-cdp.ts reads it by way of `attachment`.
   */
  async forUpload(p: Principal, browserId: string, id: string): Promise<string> {
    const { row, since } = this.seen(p, browserId, "control");
    const f = await this.find(row, id, since);
    if (f.record) {
      if (f.size > ATTACH_MAX) throw Err.invalid(`${f.name} is too large to put in a linked browser's page; the limit is ${ATTACH_MAX / 1024 / 1024} MB`);
      return path.join(uploadStaging(row.id), f.record.id, f.name);
    }
    if (row.worker_id) return this.browsers.workers.stageFile(row, f.name);
    return stageFromFolder(downloadDir(row.id), f.name, path.join(uploadStaging(row.id), randomBytes(6).toString("hex")));
  }

  /** The file a stand-in path names, or null when it names none. */
  async attachment(browserId: string, standIn: string): Promise<Attachment | null> {
    const [id, name, ...rest] = path.relative(uploadStaging(browserId), standIn).split(path.sep);
    if (!id || !name || rest.length || !/^[0-9a-f]{16}$/.test(id)) return null;
    const row = this.browsers.row(browserId);
    const f = await this.find(row, id);
    return { name: f.name, type: typeOf(f.name), open: () => this.stream(this.source(row, f)) };
  }

  // ---- Ending

  async remove(p: Principal, browserId: string, id: string): Promise<void> {
    const { row, since, own } = this.seen(p, browserId, "control");
    const f = await this.find(row, id, since, true);
    const sent = f.record ?? prepare(`SELECT * FROM shared_files WHERE browser_id = ? AND name = ? AND size = ? AND mtime = ?`).get(row.id, f.name, f.size, f.mtime) as FileRow | undefined;
    if (!own && !(sent?.sent_by_type === p.type && sent.sent_by_id === p.id)) throw Err.unauthorized("only files you sent are yours to delete here");
    if (f.record) await rm(keptPath(f.record.id), { force: true });
    else if (row.worker_id) await this.browsers.workers.deleteFile(row, f.id);
    else await removeFromFolder(downloadDir(row.id), f.id);
    const link = this.linkOf(row.id, f);
    if (link) this.endLink(link);
    if (sent) this.drop(sent);
    audit({ actorType: p.type, actorId: p.id, action: "file.deleted", targetType: "browser", targetId: row.id, detail: { name: f.name } });
    this.changed(row.id);
  }

  private drop(record: FileRow): void {
    prepare(`DELETE FROM shared_files WHERE id = ?`).run(record.id);
    this.discard(record.object);
  }

  private discard(object: string | null): void {
    if (object) prepare(`INSERT OR IGNORE INTO storage_trash(object, at) VALUES (?, ?)`).run(object, nowIso());
  }

  /** A browser is gone: so are its files and every link to one. Its folder goes with its profile. */
  async forget(browserId: string): Promise<void> {
    await this.end(
      prepare(`SELECT * FROM shared_files WHERE browser_id = ?`).all(browserId) as FileRow[],
      prepare(`SELECT * FROM file_links WHERE browser_id = ?`).all(browserId) as LinkRow[],
    );
  }

  private async end(records: FileRow[], links: LinkRow[]): Promise<void> {
    for (const link of links) this.endLink(link);
    for (const r of records) {
      this.writing.get(r.id)?.body.destroy();
      await Promise.all([rm(partPath(r.id), { force: true }), rm(keptPath(r.id), { force: true })]);
      for (const link of prepare(`SELECT * FROM file_links WHERE file_id = ?`).all(r.id) as LinkRow[]) this.endLink(link);
      this.drop(r);
    }
  }

  /**
   * Leave what is connected now. Links go back to being served from here. Files that are only
   * in a bucket, on their way to or from a linked browser, go with it. Says how many files
   * could not be deleted there.
   */
  async leaveStorage(): Promise<number> {
    for (const link of prepare(`SELECT * FROM file_links WHERE object IS NOT NULL`).all() as LinkRow[]) {
      prepare(`UPDATE file_links SET object = NULL WHERE id = ?`).run(link.id);
      this.discard(link.object);
    }
    const there = prepare(`SELECT * FROM shared_files WHERE object IS NOT NULL`).all() as FileRow[];
    await this.end(there, []);
    await this.emptyTrash(-1);
    const left = (prepare(`SELECT COUNT(*) AS n FROM storage_trash`).get() as { n: number }).n;
    getDb().exec(`DELETE FROM storage_trash`);
    this.failed.clear();
    for (const id of new Set(there.map((r) => r.browser_id))) this.changed(id);
    return left;
  }

  private async emptyTrash(limit: number): Promise<void> {
    for (const { object } of prepare(`SELECT object FROM storage_trash ORDER BY at LIMIT ?`).all(limit) as Array<{ object: string }>) {
      const there = kept(object);
      if (!there) continue;
      try {
        await there.store.remove(object);
        prepare(`DELETE FROM storage_trash WHERE object = ?`).run(object);
      } catch (e) {
        log.warn("could not delete a shared file's copy; trying again later", { error: (e as Error).message });
        return;
      }
    }
  }

  /** Everything here that ends by itself. Called often; does its work once a minute. */
  async sweep(force = false): Promise<void> {
    if (!force && Date.now() - this.sweptAt < SWEEP_MS) return;
    this.sweptAt = Date.now();
    const now = nowIso();
    for (const [token, t] of this.tickets) if (t.until < Date.now()) this.tickets.delete(token);
    const over = (prepare(`SELECT * FROM shared_files WHERE (ready_at IS NULL AND upload_until < ?) OR expires_at < ?`).all(now, now) as FileRow[])
      .filter((r) => !this.writing.has(r.id) && !this.landing.has(r.id));
    await this.end(over, prepare(`SELECT * FROM file_links WHERE expires_at < ?`).all(now) as LinkRow[]);
    for (const id of new Set(over.map((r) => r.browser_id))) this.changed(id);
    for (const [id, at] of this.failed) if (Date.now() - at > COPY_AGAIN_MS) this.failed.delete(id);
    await checkStorage(10 * 60_000);
    await this.emptyTrash(50);
    prepare(`DELETE FROM storage_trash WHERE at < ?`).run(new Date(Date.now() - TRASH_MS).toISOString());
  }

  /** At start: nothing is being uploaded, so a file here without a row belongs to nobody. */
  async tidy(): Promise<void> {
    const known = new Set((prepare(`SELECT id FROM shared_files`).all() as Array<{ id: string }>).map((r) => r.id));
    for (const name of await readdir(filesDir()).catch(() => [] as string[])) {
      if (!known.has(name.replace(/\.part$/, ""))) await rm(path.join(filesDir(), name), { force: true });
    }
  }
}

const tooLarge = (): AppError => new AppError("too_large", `a file can be at most ${MAX_OBJECT_BYTES / 1024 ** 3} GB`, 413);

const sharedUrl = (token: string, name: string): string => `${config.publicUrl}/f/${token}/${encodeURIComponent(name)}`;

const about = (l: LinkRow): Omit<Shared, "source"> => ({ name: l.name, size: l.size, link: { id: l.id, expiresAt: l.expires_at } });

const linkView = (l: LinkRow | undefined): FileLink | null =>
  (l ? { url: sharedUrl(l.token, l.name), expiresAt: l.expires_at, opened: l.opened, lastOpenedAt: l.last_opened_at } : null);

/** An address of the store's own for one download. */
export const downloadUrl = (s: Extract<Source, { at: "store" }>, name: string, method: "GET" | "HEAD" = "GET"): string =>
  s.store.url(s.object, name, typeOf(name), method);
