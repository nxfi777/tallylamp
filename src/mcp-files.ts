import { isUtf8 } from "node:buffer";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Principal } from "./auth.js";
import type { BrowserManager, BrowserRow } from "./browsers.js";
import { AppError, Err } from "./errors.js";
import { LINK_HOURS, LINK_HOURS_MAX } from "./files.js";
import { cleanName } from "./folder.js";
import { typeOf } from "./http-util.js";

/**
 * Files over MCP (files.ts). An agent's own disk is somewhere this server cannot see and a
 * browser's is somewhere the agent cannot, so files have names here and never paths. Large ones
 * travel over plain HTTP, by a command the agent runs; a result is for what a model can read.
 */
const TEXT_MAX = 100_000;
const IMAGE_MAX = 3_000_000;
/** What fits in one tool call. The request body as a whole may be 1 MB. */
const CONTENT_MAX = 700_000;

const BROWSER = { type: "string", description: "Defaults to the browser bound to this session." };

export const FILE_TOOLS: Tool[] = [
  {
    name: "tallylamp_list_files",
    description:
      "List a browser's files, newest first: what its pages downloaded and what was sent to it. " +
      "Use the names with tallylamp_get_file and upload_file. On a linked browser this lists only files sent to or by the person there.",
    inputSchema: { type: "object", properties: { browserId: BROWSER } },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "tallylamp_get_file",
    description:
      "Get a file out of a browser. as: \"link\" (the default) returns an address to download it from, and a command that saves it on your machine. " +
      "Anyone who has the link can download the file until it expires, so give it only to whom the user wants. " +
      "as: \"content\" returns the file itself, for text up to 100 KB or an image up to 3 MB.",
    inputSchema: {
      type: "object",
      required: ["file"],
      properties: {
        file: { type: "string", description: "Its name, or its id, from tallylamp_list_files." },
        as: { type: "string", enum: ["link", "content"] },
        hours: { type: "number", description: `How long the link works. Default ${LINK_HOURS}, at most ${LINK_HOURS_MAX}.` },
        browserId: BROWSER,
      },
    },
  },
  {
    name: "tallylamp_send_file",
    description:
      "Send a file to a browser, to upload in one of its pages or for a person to download. Returns a command to run on your machine, which sends the file. " +
      "If you have no shell, or only text to send, pass it as content instead (up to 700 KB) and it is sent at once. " +
      "Afterwards pass the file's name to upload_file. On a linked browser the person also gets it in their Tallylamp Link panel, to save or ignore.",
    inputSchema: {
      type: "object",
      required: ["file"],
      properties: {
        file: { type: "string", description: "The file's path on your machine, which the command then uses, or only a name. What the browser gets is the name." },
        size: { type: "number", description: "Its size in bytes, if you know it. Lets a large file for a linked browser skip this host." },
        content: { type: "string", description: "The file's contents, instead of sending it with a command." },
        encoding: { type: "string", enum: ["utf8", "base64"], description: "How content is written. Default utf8." },
        browserId: BROWSER,
      },
    },
  },
];

export const FILE_INSTRUCTIONS =
  "Files have names here, not paths: nothing on this server can read your machine's disk. tallylamp_list_files shows a browser's files, which are what its pages downloaded and what was sent to it. " +
  "To get one out, call tallylamp_get_file. To upload one in a page, send it with tallylamp_send_file first and then pass its name in upload_file's filePaths. " +
  "Do not put a file's share link in a page or a message unless the user asked for that: whoever has it can download the file.";

/** Added to the bridge's own description of upload_file, which speaks of paths an agent here does not have. */
export const UPLOAD_NOTE =
  " In filePaths, pass names from tallylamp_list_files. A path on your own machine does not work: send that file with tallylamp_send_file first, then pass its name.";

const say = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export async function callFileTool(browsers: BrowserManager, p: Principal, name: string, args: Record<string, unknown>, browserId: string): Promise<CallToolResult> {
  if (!browserId) throw Err.invalid("pass browserId, or bind a browser first with tallylamp_use_browser");
  const { files } = browsers;
  if (name === "tallylamp_list_files") {
    const { files: found, more } = await files.list(p, browserId);
    return say({
      files: found.map(({ id, link, ...f }) => ({ ...(id === f.name ? {} : { id }), ...f, ...(link ? { link: link.url, linkExpiresAt: link.expiresAt } : {}) })),
      ...(more ? { older: `${more} older files are not listed` } : {}),
    });
  }
  const file = typeof args.file === "string" ? args.file.trim() : "";
  if (!file) throw Err.invalid("file is required");

  if (name === "tallylamp_get_file") {
    if (args.as === "content") {
      const type = typeOf(file);
      const image = /^image\/(?:png|jpeg|gif|webp)$/.test(type);
      const { name: called, bytes } = await files.read(p, browserId, file, image ? IMAGE_MAX : TEXT_MAX);
      if (image) return { content: [{ type: "image", mimeType: type, data: bytes.toString("base64") }] };
      if (!isUtf8(bytes) || bytes.includes(0)) throw Err.invalid(`${called} is neither text nor an image; ask for a link instead`);
      return { content: [{ type: "text", text: bytes.toString("utf8") }] };
    }
    const shared = await files.link(p, browserId, file, args.hours ?? LINK_HOURS);
    return say({
      name: shared.name,
      size: shared.size,
      link: shared.link.url,
      expiresAt: shared.link.expiresAt,
      toSaveItOnYourMachine: `curl -fL -o ${quote(shared.name)} ${quote(shared.link.url)}`,
    });
  }

  if (typeof args.content === "string") {
    const bytes = Buffer.from(args.content, args.encoding === "base64" ? "base64" : "utf8");
    if (bytes.length > CONTENT_MAX) throw Err.invalid(`content is ${bytes.length} bytes and at most ${CONTENT_MAX} fit; leave it out and run the command you get instead`);
    const sent = await files.add(p, browserId, file, bytes);
    return say({ sent: sent.name, size: sent.size, next: "pass this name in upload_file's filePaths to put it in a page" });
  }
  const up = files.send(p, browserId, { name: file, size: args.size });
  return say({
    name: up.name,
    runThisOnYourMachine: up.direct
      ? `curl -fsS -T ${quote(file)} ${quote(up.direct)} && curl -fsS -X POST ${quote(`${up.url}/done`)}`
      : `curl -fsS -T ${quote(file)} ${quote(up.url)}`,
    ...(up.direct ? {} : { ifItStopsPartWay: `curl -s ${quote(up.url)} says how many bytes were received; run the same command with -C and that number to send the rest` }),
    next: `the answer names the file, which is ${up.name} unless the browser had one called that. Pass that name in upload_file's filePaths.`,
  });
}

/**
 * upload_file's paths, as its bridge and the browser's Chrome can use them: names of the
 * browser's files become paths to a copy, and the rest goes through as it always has. `said`
 * pairs each of those with what the agent asked for, which is what an answer should call it.
 */
export async function uploadPaths(browsers: BrowserManager, p: Principal, row: BrowserRow, asked: unknown): Promise<{ paths: unknown; said: Array<[path: string, asked: string]> }> {
  if (!Array.isArray(asked) || asked.length > 16 || !asked.every((f) => typeof f === "string")) return { paths: asked, said: [] };
  const named = (f: string) => !/[/\\]/.test(f);
  const copies = await Promise.all((asked as string[]).map((f) => named(f)
    ? browsers.files.forUpload(p, row.id, f).catch((e: unknown) => {
      if (e instanceof AppError && e.status === 404) throw Err.notFound(`${e.message}. Send it with tallylamp_send_file first, or see tallylamp_list_files for the names.`);
      throw e;
    })
    : f));
  if (row.worker_id) {
    const rest = (asked as string[]).filter((f) => !named(f));
    const staged = (rest.length ? await browsers.workers.stageUploads(row, rest) : []) as string[];
    for (const [i, f] of (asked as string[]).entries()) if (!named(f)) copies[i] = staged.shift()!;
  }
  return { paths: copies, said: copies.map((c, i): [string, string] => [c, asked[i] as string]).filter(([c, a]) => c !== a) };
}

/** Said when the bridge would not take a path: the likely reason is that it is one on the agent's machine. */
export function pathHint(asked: unknown): string | null {
  const given = Array.isArray(asked) ? asked.filter((f): f is string => typeof f === "string" && /[/\\]/.test(f)) : [];
  if (!given.length) return null;
  return `[tallylamp] ${given.length > 1 ? "Those are paths" : "That is a path"}, and this browser cannot read your machine's disk. ` +
    `Send ${given.length > 1 ? "each file" : "the file"} with tallylamp_send_file, then call upload_file with its name, such as ${JSON.stringify(cleanName(given[0]))}.`;
}
