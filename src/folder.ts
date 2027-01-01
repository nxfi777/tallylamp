import { constants, createWriteStream } from "node:fs";
import { copyFile, link, lstat, mkdir, readdir, rename, rm, stat, statfs, truncate, unlink } from "node:fs/promises";
import path from "node:path";
import { Transform, type Readable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { AppError, Err } from "./errors.js";

/**
 * A hosted browser's files: the one folder its Chrome downloads into. What a page saves lands
 * here, what somebody sends lands here, and a page is handed files from here. One place, so
 * there is never a question of where a file went.
 *
 * Pure filesystem, no database and no config: the main instance uses it for its own browsers
 * and a worker uses it for the ones it runs.
 */
export type FolderFile = {
  name: string;
  size: number;
  /**
   * Milliseconds, to the second. With the size, this says whether a file is still the one a
   * link was made for, and a browser moved to another host keeps its files' times only to that.
   */
  mtime: number;
  /** Where it is on the host that runs the browser. Its last part is the name to ask for it by. */
  path: string;
  /** Not all there: Chrome is writing it, or stopped before the end and may never go on. */
  partial: "downloading" | "unfinished" | null;
};

/** A download Chrome has not finished. It is called "Unconfirmed 1234" until it has, or by its own name. */
const CHROME_PARTIAL = ".crdownload";
/** With nothing written for this long it is not on its way any more. */
const STALLED_MS = 120_000;
const wholeSecond = (ms: number): number => Math.floor(ms / 1000) * 1000;
const NAME_MAX_BYTES = 200;

/**
 * A file name somebody else chose, made safe to use as one here. Direction overrides go because
 * they make "report\u202Efdp.exe" read as "reportexe.pdf" in every list that shows it.
 */
export function cleanName(raw: unknown): string {
  let name = (typeof raw === "string" ? raw : "").normalize("NFC").split(/[/\\]/).pop()!
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim();
  // Chrome's own mark for a file it has not finished. One sent under that name would never be ready.
  while (name.toLowerCase().endsWith(CHROME_PARTIAL)) name = name.slice(0, -CHROME_PARTIAL.length).trim();
  if (!name || name === "." || name === "..") return "file";
  const ext = path.extname(name).slice(0, 24);
  let stem = name.slice(0, name.length - path.extname(name).length);
  while (Buffer.byteLength(stem + ext) > NAME_MAX_BYTES) stem = [...stem].slice(0, -1).join("");
  return (stem + ext) || "file";
}

/** The path of a file directly inside the folder. Never anything else, whatever it is called. */
function inside(dir: string, name: string): string {
  if (!name || name === "." || name === ".." || /[/\\\0]/.test(name) || Buffer.byteLength(name) > 255) {
    throw Err.invalid("not a file name");
  }
  return path.join(dir, name);
}

/** Newest first. Folders and links are left out: nothing here makes one, so nothing should follow one. */
export async function listFolder(dir: string): Promise<FolderFile[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
  const names = new Set(entries.map((e) => e.name));
  const found = await Promise.all(entries.map(async (e): Promise<{ file: FolderFile; at: number } | null> => {
    // Chrome can hold the final name with an empty file while the download runs beside it.
    if (!e.isFile() || names.has(e.name + CHROME_PARTIAL)) return null;
    const file = path.join(dir, e.name);
    const st = await lstat(file).catch(() => null); // gone between the two calls
    if (!st) return null;
    const whole = !e.name.endsWith(CHROME_PARTIAL);
    return {
      file: {
        name: whole ? e.name : e.name.slice(0, -CHROME_PARTIAL.length),
        size: st.size,
        mtime: wholeSecond(st.mtimeMs),
        path: file,
        partial: whole ? null : Date.now() - st.mtimeMs < STALLED_MS ? "downloading" : "unfinished",
      },
      at: st.mtimeMs,
    };
  }));
  return found.filter((f) => f !== null).sort((a, b) => b.at - a.at || (a.file.name < b.file.name ? -1 : 1)).map((f) => f.file);
}

export async function folderFile(dir: string, name: string): Promise<FolderFile> {
  const file = inside(dir, name);
  const st = await lstat(file).catch(() => null);
  if (!st?.isFile()) throw Err.notFound(`there is no file called ${name} in this browser's files`);
  return { name, size: st.size, mtime: wholeSecond(st.mtimeMs), path: file, partial: null };
}

/** Move a finished file in. Like Chrome, a name already taken becomes "name (1)"; nothing is overwritten. */
export const placeInFolder = (dir: string, wanted: string, from: string): Promise<FolderFile> => placeAs(dir, cleanName(wanted), from);

async function placeAs(dir: string, name: string, from: string): Promise<FolderFile> {
  await mkdir(dir, { recursive: true });
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 0; n < 1000; n++) {
    const attempt = n ? `${stem} (${n})${ext}` : name;
    const dest = inside(dir, attempt);
    try {
      // A hard link fails when the name is taken, which a rename does not.
      await link(from, dest);
      await unlink(from);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EEXIST") continue;
      if (code === "ENOENT") throw e;
      // No hard links on this disk, or another disk altogether.
      if (await lstat(dest).catch(() => null)) continue;
      await rename(from, dest).catch(async () => {
        await copyFile(from, dest, constants.COPYFILE_EXCL);
        await unlink(from);
      });
    }
    return folderFile(dir, attempt);
  }
  throw Err.conflict(`there are too many files called ${name} here`);
}

/**
 * Bring everything in one folder into another. Nothing already there is replaced, and downloads
 * that never finished stay behind: placed here they would look finished.
 */
export async function mergeFolder(from: string, dir: string): Promise<void> {
  const entries = await readdir(from, { withFileTypes: true });
  const names = new Set(entries.map((e) => e.name));
  await mkdir(dir, { recursive: true });
  for (const e of entries) {
    if (e.name.endsWith(CHROME_PARTIAL) || names.has(e.name + CHROME_PARTIAL)) continue;
    if (e.isFile()) await placeAs(dir, e.name, path.join(from, e.name));
    else if (!(await lstat(path.join(dir, e.name)).catch(() => null))) await rename(path.join(from, e.name), path.join(dir, e.name));
  }
}

export async function removeFromFolder(dir: string, name: string): Promise<void> {
  await folderFile(dir, name);
  await rm(inside(dir, name));
}

/**
 * A copy for upload_file, in a folder of its own under `staging`. The bridge only takes files
 * from the temp directory, and keeping it that way is what stops an agent from naming this
 * instance's database as the file to upload.
 */
export async function stageFromFolder(dir: string, name: string, staging: string): Promise<string> {
  const file = await folderFile(dir, name);
  const dest = path.join(staging, name);
  await mkdir(staging, { recursive: true });
  await link(file.path, dest).catch(() => copyFile(file.path, dest, constants.COPYFILE_FICLONE));
  return dest;
}

/** Room an upload leaves on the disk. Profiles and the database are on it too, and without any nobody can sign in. */
const SPARE_BYTES = 512 * 1024 * 1024;
/** How much arrives between two looks at the room left, which other uploads may be using up as well. */
const LOOK_BYTES = 32 * 1024 * 1024;

async function freeIn(dir: string): Promise<number> {
  const disk = await statfs(dir);
  // Some network disks do not say how large they are.
  return disk.blocks ? disk.bavail * disk.bsize : Infinity;
}

/**
 * Write a request body to a file, from `offset` on, and say how much of the file there is now.
 * What arrived before a dropped connection is kept, so the sender can carry on from there
 * instead of starting a gigabyte again. `coming` is how much is on its way, when that is known.
 */
export async function receiveInto(file: string, body: Readable, offset: number, max: number, { coming = 0, free = freeIn } = {}): Promise<number> {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true });
  const room = async (more: number) => {
    if (await free(dir) - more < SPARE_BYTES) throw new AppError("disk_full", "there is not enough room left on the disk for this file", 507);
  };
  await room(coming);
  if (offset) await truncate(file, offset);
  let have = offset;
  let looked = offset;
  const limit = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      have += chunk.length;
      if (have > max) return cb(new AppError("too_large", `that is more than the ${max} bytes this file was going to be`, 413));
      if (have - looked < LOOK_BYTES) return cb(null, chunk);
      looked = have;
      room(Math.max(0, coming - (have - offset))).then(() => cb(null, chunk), cb);
    },
  });
  // Beside the pipeline and not in it: one that fails tears down all it has, and a sender who is
  // still sending can only be told why while the request stands.
  body.pipe(limit);
  finished(body).catch((e: Error) => limit.destroy(e));
  try {
    await pipeline(limit, createWriteStream(file, { mode: 0o600, ...(offset ? { flags: "r+", start: offset } : {}) }));
  } catch (e) {
    // The rest of it goes nowhere.
    body.unpipe(limit).resume();
    throw e;
  }
  return (await stat(file)).size;
}

export const sizeOf = (file: string): Promise<number> => stat(file).then((s) => s.size, () => 0);
