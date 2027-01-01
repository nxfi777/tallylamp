import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";
import express, { type Response } from "express";
import { config } from "./config.js";

export function cookieSerialize(
  name: string,
  value: string,
  opts: { httpOnly?: boolean; sameSite?: "lax" | "strict" | "none"; path?: string; maxAge?: number; secure?: boolean },
): string {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  if (opts.maxAge !== undefined) parts.push(`Max-Age=${opts.maxAge}`);
  if (opts.path) parts.push(`Path=${opts.path}`);
  if (opts.httpOnly) parts.push("HttpOnly");
  if (opts.secure) parts.push("Secure");
  if (opts.sameSite) parts.push(`SameSite=${opts.sameSite[0]!.toUpperCase()}${opts.sameSite.slice(1)}`);
  return parts.join("; ");
}

/** Read one cookie value out of a raw Cookie header. Shared by the API and the OAuth consent flow. */
export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${name}=`)) return decodeURIComponent(trimmed.slice(name.length + 1));
  }
  return null;
}

/** RFC 9728 challenge: tells an MCP client where to find this resource's metadata. */
export function wwwAuthenticate(error?: string): string {
  const parts = [
    'Bearer realm="mcp"',
    `resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource"`,
    'scope="mcp:tools"',
  ];
  if (error) parts.push(`error="${error}"`);
  return parts.join(", ");
}

const SSE_KEEPALIVE_MS = 30_000;

/** Keeps an SSE response alive through proxies. No MCP dependency; lives here so the API
 * routes do not import the MCP SDK just for a timer. */
export function startSseKeepalive(res: Response, everyMs = SSE_KEEPALIVE_MS): () => void {
  const timer = setInterval(() => {
    if (!res.headersSent || res.writableEnded || !res.writable) return;
    const ct = res.getHeader("content-type");
    if (ct !== undefined && !String(ct).includes("text/event-stream")) return;
    try {
      res.write(": keepalive\n\n");
    } catch {
      /* ignore */
    }
  }, everyMs);
  timer.unref?.();
  res.on("close", () => clearInterval(timer));
  return () => clearInterval(timer);
}

export const typeOf = (name: string): string => express.static.mime.lookup(name);

/** "Save this, under this name", with a name every client can read and then the real one (RFC 6266). */
export const disposition = (name: string): string =>
  `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\%]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;

/** With nothing moving for this long, whatever is at the other end is not going to answer. */
const QUIET_MS = 5 * 60_000;

/**
 * PUT a file somewhere and say what came back. Not fetch: a bucket refuses a chunked body, and
 * fetch sends a stream as one however its length is declared.
 */
export function sendFile(
  url: string,
  headers: Record<string, string>,
  body: Readable,
  size: number,
  { signal, quietMs = QUIET_MS }: { signal?: AbortSignal; quietMs?: number } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (error: Error | null, res?: http.IncomingMessage, text = "") => {
      if (settled) return;
      settled = true;
      body.destroy();
      if (res) resolve({ status: res.statusCode ?? 0, headers: res.headers, text });
      else reject(error);
    };
    const req = (url.startsWith("https:") ? https : http).request(url, {
      method: "PUT",
      headers: { ...headers, "content-length": size },
      signal,
      timeout: quietMs,
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => { if (text.length < 4096) text += c; });
      res.on("end", () => settle(null, res, text));
      res.on("error", settle);
    });
    // A refusal arrives while the body is still going out, and the broken pipe that follows
    // would otherwise be reported in its place.
    req.on("error", (e) => { setTimeout(() => settle(e), 250); });
    req.on("timeout", () => req.destroy(new Error(`nothing moved for ${quietMs / 1000} seconds`)));
    body.on("error", (e) => { req.destroy(); settle(e); });
    body.pipe(req);
  });
}
