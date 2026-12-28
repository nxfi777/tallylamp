import { describe, it } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * A reconnect attempt can hang: the host accepts the connection and never answers the upgrade.
 * Node 22 fires no onclose when such a socket is closed, which once left a capture phone offline
 * for two days with its bridge still running.
 */
const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../bin/tallylamp.mjs");

// Runs the client's clock and its watchdog 100x faster, so 65 s of silence takes 0.65 s.
const fastClock = `data:text/javascript,${encodeURIComponent(`
  const now = Date.now, start = now(), every = setInterval;
  Date.now = () => start + (now() - start) * 100;
  globalThis.setInterval = (fn, ms, ...args) => every(fn, ms / 100, ...args);
`)}`;

async function retriesAfterHanging(args: string[], env: Record<string, string>) {
  // Requests, not connections: Node opens a spare connection after an abort without using it.
  let requests = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.once("data", () => (requests += 1));
    sock.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  const child = spawn(process.execPath, ["--import", fastClock, cli, ...args, "--allow-sleep"], {
    env: { ...process.env, TALLYLAMP_URL: `http://127.0.0.1:${port}`, ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  try {
    const deadline = Date.now() + 10_000;
    while (requests < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.ok(requests >= 2, `never tried again after a hung attempt. stderr:\n${stderr}`);
    // One hung attempt, one retry: the watchdog and a late onclose must not both schedule one.
    assert.equal(stderr.match(/Trying again/g)?.length, 1, stderr);
    assert.match(stderr, /could not connect \(no answer\)/);
  } finally {
    child.kill("SIGKILL");
    for (const sock of sockets) sock.destroy();
    server.close();
  }
}

describe("bridge reconnects", { concurrency: true }, () => {
  it("gateway tries again after an attempt that never gets an answer", () =>
    retriesAfterHanging(["gateway"], { TALLYLAMP_GATEWAY_TOKEN: "test" }));

  it("android tries again after an attempt that never gets an answer", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tallylamp-adb-mock-"));
    const adb = path.join(dir, "adb");
    writeFileSync(adb, `#!/bin/sh\n[ "$1" = devices ] && printf 'List of devices attached\\n127.0.0.1:5555\\tdevice\\n'\nexit 0\n`);
    chmodSync(adb, 0o755);
    try {
      await retriesAfterHanging(["android", "--adb", adb], { TALLYLAMP_ANDROID_TOKEN: "test" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
