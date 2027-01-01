import { Readable } from "node:stream";
import { audit } from "./audit.js";
import type { Principal } from "./auth.js";
import { config } from "./config.js";
import { getDb, prepare } from "./db.js";
import { Err } from "./errors.js";
import { log } from "./log.js";
import { BucketError, bucketStore, deleteObject, presign, type Bucket } from "./s3.js";
import { NotTransfer, TransferError, transferStore, type TransferServer } from "./transfersh.js";

/**
 * Where downloads of shared files come from, when that is not this disk.
 *
 * Nothing needs it: with none connected, files are served from here. It exists because most
 * hosts charge for what leaves them, while Cloudflare R2, Railway's buckets and others do not,
 * so a file copied there once can be downloaded any number of times for nothing. There are two
 * kinds: a bucket, which is anything that speaks the S3 API, and a transfer.sh server.
 *
 * One is connected in the dashboard, or a bucket by four environment variables, which win.
 * Either way it is tried before anything relies on it and every few minutes after that: one
 * that stops answering is set aside, and files come from this disk until it answers again.
 */
export type Store = {
  /** Whether an object put away earlier is in this one, and not in one connected before it. */
  has(object: string): boolean;
  /** Keep a file. What this returns is what to call it from then on. */
  put(id: string, name: string, body: Readable, size: number, type: string, signal?: AbortSignal): Promise<string>;
  /** Its size, or null when it is no longer there. */
  size(object: string): Promise<number | null>;
  read(object: string): Promise<Readable>;
  remove(object: string): Promise<void>;
  /** An address one download can be sent to. */
  url(object: string, name: string, type: string, method?: "GET" | "HEAD"): string;
  /** A bucket also takes a file straight from whoever has it, on an address signed for that one upload. */
  direct?(id: string, name: string, seconds: number): { object: string; url: string };
};

type BucketKeys = { kind: "bucket" } & Pick<Bucket, "endpoint" | "name" | "accessKeyId" | "secretAccessKey">;
type Keys = BucketKeys | ({ kind: "transfer.sh" } & TransferServer);
type Shape = Pick<Bucket, "region" | "virtualHost">;
type Live = { store: Store; bucket?: Bucket; server?: TransferServer };

const TRY_TIMEOUT_MS = 10_000;
/** The empty object a dashboard tries an upload with. */
const PROBE = "tallylamp/connection-test";

const VARIABLES = {
  endpoint: "TALLYLAMP_S3_ENDPOINT",
  name: "TALLYLAMP_S3_BUCKET",
  accessKeyId: "TALLYLAMP_S3_ACCESS_KEY_ID",
  secretAccessKey: "TALLYLAMP_S3_SECRET_ACCESS_KEY",
} as const;

let live: Live | null = null;
let failure: string | null = null;
let checkedAt = 0;
let checking: Promise<void> | null = null;
/** Goes up with every change of what is connected, so a check begun before one cannot undo it. */
let turn = 0;

/** The store, if one is connected and working right now. */
export const storage = (): Store | null => live?.store ?? null;

function configured(): { keys: Keys; source: "environment" | "dashboard" } | null {
  const env = config.bucketEnv;
  if (Object.values(env).some(Boolean)) return { keys: { kind: "bucket", ...env }, source: "environment" };
  const row = prepare(`SELECT value FROM meta WHERE key = 'storage'`).get() as { value: string } | undefined;
  return row ? { keys: JSON.parse(row.value) as Keys, source: "dashboard" } : null;
}

/** Never the keys: what a person needs to recognise it, and whether it works. */
export function storageView() {
  const found = configured();
  if (!found) return null;
  return {
    kind: found.keys.kind,
    source: found.source,
    name: found.keys.kind === "bucket" ? found.keys.name : null,
    host: hostOf(found.keys),
    working: Boolean(live),
    error: live ? null : failure,
  };
}

const addressOf = (k: Keys): string => (k.kind === "bucket" ? k.endpoint : k.url);

function hostOf(k: Keys): string {
  try {
    return new URL(addressOf(k)).host;
  } catch {
    return addressOf(k);
  }
}

const sameStore = (a: Keys, b: Keys): boolean =>
  a.kind === b.kind && addressOf(a) === addressOf(b) && (a.kind !== "bucket" || a.name === (b as BucketKeys).name);

/** Try what is connected again, unless that was done less than `maxAgeMs` ago. */
export function checkStorage(maxAgeMs = 0): Promise<void> {
  if (checking) return checking;
  if (maxAgeMs && Date.now() - checkedAt < maxAgeMs) return Promise.resolve();
  const before = live;
  const mine = turn;
  const settled = (found: Live | null, error: string | null) => {
    if (mine !== turn) return;
    if (found && !before) log.info("file storage connected", { host: hostOf(configured()!.keys) });
    if (!found && error && (before || !failure)) log.warn("file storage does not work; serving files from this disk", { error });
    settle(found, error);
  };
  checking = (async () => {
    const found = configured();
    if (!found) return settled(null, null);
    try {
      settled(await open(parse(found.keys, found.source), before?.bucket), null);
    } catch (e) {
      settled(null, (e as Error).message);
    }
  })().finally(() => { checking = null; });
  return checking;
}

function settle(found: Live | null, error: string | null): void {
  live = found;
  failure = error;
  checkedAt = Date.now();
}

/**
 * Connect one from the dashboard. Nothing is stored until it has been seen to work, and only
 * then is the one before it left: `leave` takes what Tallylamp put there away again, and says
 * how many files it could not.
 */
export async function connectStorage(principal: Principal, input: Record<string, unknown>, leave: () => Promise<number>): Promise<number> {
  const old = configured();
  if (old?.source === "environment") throw Err.conflict("this instance's bucket is set by its TALLYLAMP_S3_ variables; change it there");
  const keys = parse(input, "dashboard");
  const found = await open(keys);
  const replaced = Boolean(old && !sameStore(old.keys, keys));
  if (replaced) await removeProbe();
  const left = replaced ? await leave() : 0;
  turn++;
  getDb().prepare(`INSERT INTO meta(key, value) VALUES ('storage', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify(keys));
  settle(found, null);
  audit({ actorType: principal.type, actorId: principal.id, action: "storage.connected", detail: { kind: keys.kind, host: hostOf(keys) } });
  return left;
}

export async function disconnectStorage(principal: Principal, leave: () => Promise<number>): Promise<number> {
  const old = configured();
  if (!old) return 0;
  if (old.source === "environment") throw Err.conflict("this instance's bucket is set by its TALLYLAMP_S3_ variables; remove them there");
  await removeProbe();
  const left = await leave();
  turn++;
  getDb().prepare(`DELETE FROM meta WHERE key = 'storage'`).run();
  settle(null, null);
  audit({ actorType: principal.type, actorId: principal.id, action: "storage.disconnected", detail: { kind: old.keys.kind, host: hostOf(old.keys) } });
  return left;
}

/**
 * What the dashboard tries from the operator's own browser, because two things cannot be seen
 * from here: whether that address means anything outside this host's network, and whether a
 * bucket lets a web page upload to it.
 */
export function storageProbe(): { reach: string; upload: string | null } | null {
  if (live?.server) return { reach: `${live.server.url}/`, upload: null };
  if (!live?.bucket) return null;
  const url = presign(live.bucket, "PUT", PROBE, { expiresSec: 300 });
  return { reach: url, upload: url };
}

/** What a dashboard that could upload to the bucket left there. */
const removeProbe = async (): Promise<void> => {
  if (live?.bucket) await deleteObject(live.bucket, PROBE).catch(() => {});
};

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

function parseAddress(raw: string, label: string, example: string): URL {
  if (!raw) throw Err.invalid(`${label} is missing`);
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (/^https?:$/.test(url.protocol)) return url;
  } catch { /* said below */ }
  throw Err.invalid(`${label} is not a web address; it looks like ${example}`);
}

function parse(input: Record<string, unknown>, source: "environment" | "dashboard"): Keys {
  if (input.kind === "transfer.sh") {
    const url = parseAddress(text(input.url), "The address", "https://files.example.com");
    return {
      kind: "transfer.sh",
      url: url.origin + url.pathname.replace(/\/+$/, ""),
      user: text(input.user) || decodeURIComponent(url.username),
      password: text(input.password) || decodeURIComponent(url.password),
    };
  }
  const label = (field: keyof typeof VARIABLES, words: string) => (source === "environment" ? VARIABLES[field] : words);
  const url = parseAddress(text(input.endpoint), label("endpoint", "The address"), "https://ACCOUNT_ID.r2.cloudflarestorage.com");
  // Cloudflare shows the address with the bucket on the end.
  let base = url.pathname.replace(/\/+$/, "");
  const name = text(input.name) || decodeURIComponent(base.slice(base.lastIndexOf("/") + 1));
  if (!name) throw Err.invalid(`${label("name", "The bucket's name")} is missing`);
  if (!/^[a-z0-9][a-z0-9._-]{1,62}$/i.test(name)) throw Err.invalid(`"${name.slice(0, 80)}" is not a bucket name`);
  if (base.endsWith(`/${name}`)) base = base.slice(0, -name.length - 1);
  const keys: BucketKeys = {
    kind: "bucket", endpoint: url.origin + base, name,
    accessKeyId: text(input.accessKeyId), secretAccessKey: text(input.secretAccessKey),
  };
  if (!keys.accessKeyId) throw Err.invalid(`${label("accessKeyId", "The access key ID")} is missing`);
  if (!keys.secretAccessKey) throw Err.invalid(`${label("secretAccessKey", "The secret access key")} is missing`);
  return keys;
}

async function open(keys: Keys, known?: Shape): Promise<Live> {
  if (keys.kind === "bucket") {
    const bucket = await findWorking(keys, known);
    return { bucket, store: bucketStore(bucket) };
  }
  const server: TransferServer = { url: keys.url, user: keys.user, password: keys.password };
  const store = transferStore(server);
  await tryOut(store).catch((e: unknown) => { throw Err.invalid(explainServer(e, hostOf(keys))); });
  return { server, store };
}

/** Keep, look at and delete one small file: everything else here is made of those. */
async function tryOut(store: Store): Promise<void> {
  const body = Buffer.from("tallylamp");
  const object = await store.put("connection-test", "tallylamp.txt", Readable.from([body]), body.length, "text/plain", AbortSignal.timeout(TRY_TIMEOUT_MS));
  const size = await store.size(object);
  await store.remove(object);
  if (size !== body.length) throw new Error("the file sent there did not arrive");
}

/** Where to start. Most providers put their region in the address; R2 and Railway have none. */
function shapeOf(endpoint: string): Shape {
  const host = new URL(endpoint).host;
  return {
    region: /(?:^|\.)s3[.-](?:dualstack\.)?([a-z]+(?:-[a-z0-9]+)+)\./.exec(host)?.[1] ?? "auto",
    virtualHost: /(?:^|\.)(?:storageapi\.dev|amazonaws\.com)$/.test(host),
  };
}

/**
 * Find how this bucket wants to be addressed by using it: providers differ on the region a
 * request is signed for and on whether the bucket's name goes in the host or the path, and
 * neither is a question somebody pasting in two keys should have to answer.
 */
async function findWorking(keys: BucketKeys, known?: Shape): Promise<Bucket> {
  const first = known ?? shapeOf(keys.endpoint);
  const queue: Shape[] = [first, { ...first, virtualHost: !first.virtualHost }];
  const tried = new Set<string>();
  let problem: unknown;
  while (queue.length && tried.size < 6) {
    const shape = queue.shift()!;
    const id = `${shape.region} ${shape.virtualHost}`;
    if (tried.has(id)) continue;
    tried.add(id);
    const { kind: _kind, ...rest } = keys;
    const candidate: Bucket = { ...rest, region: shape.region, virtualHost: shape.virtualHost };
    try {
      await tryOut(bucketStore(candidate));
      return candidate;
    } catch (e) {
      // The other way of addressing it is a guess, so what it answers explains less.
      if (shape.virtualHost === first.virtualHost) problem = e;
      if (e instanceof BucketError && e.region) queue.unshift({ ...shape, region: e.region });
      else if ((e as Error).name === "TimeoutError") break;
    }
  }
  throw Err.invalid(explainBucket(problem, keys));
}

/** What went wrong, in words that say which of the four fields to look at. */
function explainBucket(e: unknown, k: BucketKeys): string {
  const host = hostOf(k);
  if (!(e instanceof BucketError)) return `Nothing answered at ${host}. Check the address.`;
  if (e.code === "NoSuchBucket") return `There is no bucket called ${k.name} at ${host}.`;
  if (e.code === "SignatureDoesNotMatch") return "The secret access key does not go with that access key ID.";
  if (e.code === "InvalidAccessKeyId" || e.status === 401) return `${host} does not know that access key ID.`;
  if (e.status === 403) return `Those keys are not allowed to use ${k.name}. They have to be able to read, write and delete objects in it.`;
  return `${host} answered HTTP ${e.status}${e.code ? ` ${e.code}` : ""}.`;
}

function explainServer(e: unknown, host: string): string {
  if (e instanceof TransferError && e.status === 401) return `${host} did not accept that user name and password.`;
  if (e instanceof NotTransfer || (e instanceof TransferError && [404, 405].includes(e.status))) return `${host} answered, but not like a transfer.sh server. Check the address.`;
  if (e instanceof TransferError) return `${host} answered HTTP ${e.status}${e.said ? `: ${e.said}` : ""}.`;
  return `Nothing answered at ${host}. Check the address.`;
}
