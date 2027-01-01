import { Readable } from "node:stream";
import { sendFile } from "./http-util.js";
import type { Store } from "./storage.js";

/**
 * A transfer.sh server as somewhere to keep copies of shared files: the program a lot of people
 * host for themselves already (github.com/dutchcoders/transfer.sh). A file goes up with the
 * server's own user name and password and comes back as an address anybody can download it from.
 *
 * It sends every download itself. So it takes them off this host, and whether that is cheaper
 * depends on where it runs.
 */
export type TransferServer = { url: string; user: string; password: string };

export class TransferError extends Error {
  /** Its own words, which are one plain line. */
  readonly said: string;

  constructor(readonly status: number, body = "") {
    const said = body.trim().slice(0, 200);
    super(`the transfer.sh server answered HTTP ${status}${said ? `: ${said}` : ""}`);
    this.said = said;
  }
}

/** It answered, but not the way transfer.sh does. */
export class NotTransfer extends Error {}

/** The server deletes a copy by itself after this long, in case nobody here is left to do it. */
const MAX_DAYS = "31";
const QUICK_MS = 20_000;

/** What it calls an object is the address that deletes it: SERVER/TOKEN/NAME/DELETION-TOKEN. */
export function transferStore(s: TransferServer): Store {
  const auth: Record<string, string> = s.user || s.password
    ? { authorization: `Basic ${Buffer.from(`${s.user}:${s.password}`).toString("base64")}` }
    : {};
  const fileOf = (object: string) => object.slice(s.url.length + 1, object.lastIndexOf("/"));
  return {
    has: (object) => object.startsWith(`${s.url}/`),
    async put(_id, name, body, size, type, signal) {
      const res = await sendFile(`${s.url}/${encodeURIComponent(name)}`, { ...auth, "content-type": type, "max-days": MAX_DAYS }, body, size, { signal });
      if (res.status !== 200) throw new TransferError(res.status, res.text);
      // Only the end of it: behind a proxy it can have the wrong idea of its own address.
      const removal = /([^/]+\/[^/]+\/[^/]+)$/.exec(String(res.headers["x-url-delete"] ?? "").trim())?.[1];
      if (!removal || !res.text.includes(removal.slice(0, removal.indexOf("/")))) throw new NotTransfer();
      return `${s.url}/${removal}`;
    },
    async size(object) {
      const res = await fetch(`${s.url}/${fileOf(object)}`, { method: "HEAD", signal: AbortSignal.timeout(QUICK_MS) });
      if (res.status === 404) return null;
      if (!res.ok) throw new TransferError(res.status);
      return Number(res.headers.get("content-length"));
    },
    async read(object) {
      const res = await fetch(`${s.url}/get/${fileOf(object)}`);
      if (!res.ok || !res.body) throw new TransferError(res.status);
      return Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
    },
    async remove(object) {
      const res = await fetch(object, { method: "DELETE", signal: AbortSignal.timeout(QUICK_MS) });
      if (!res.ok && res.status !== 404) throw new TransferError(res.status);
    },
    // Under /get/ it is always a download. Without it a browser is shown transfer.sh's own page.
    url: (object) => `${s.url}/get/${fileOf(object)}`,
  };
}
