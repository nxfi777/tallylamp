import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resetDbForTests } from "../src/db.js";
import { BrowserManager } from "../src/browsers.js";
import { McpGateway } from "../src/mcp.js";
import { createApp } from "../src/server.js";
import { attachViewerUpgrade } from "../src/viewer.js";
import { attachTunnelUpgrade } from "../src/tunnels.js";
import { attachGatewayUpgrade, closeAllGateways } from "../src/gateways.js";
import { attachLinkUpgrade, closeAllLinks } from "../src/linked.js";
import { attachAndroidUpgrade, closeAllAndroidDevices } from "../src/android.js";
import { attachAndroidViewerUpgrade } from "../src/android-viewer.js";
import { createAgent } from "../src/auth.js";
import { resetRateLimits } from "../src/rate-limit.js";

export type TestCtx = {
  url: string;
  /** Where this server's sqlite file lives, so a restart test can point a second one at it. */
  dataDir: string;
  /** The Express app, so a test can register a route of its own after startup. */
  app: ReturnType<typeof createApp>;
  adminSecret: string;
  browsers: BrowserManager;
  mcp: McpGateway;
  close: () => Promise<void>;
  cookie: string;
  agentToken: string;
};

export async function startTestServer(opts?: {
  adminSecret?: string;
  /** Reuse an existing data directory, which is how a test restarts "the same" service. */
  dataDir?: string;
  /** Leave the data directory on disk at close, so a second server can be pointed at it. */
  keepDataDir?: boolean;
}): Promise<TestCtx> {
  const dir = opts?.dataDir ?? mkdtempSync(path.join(os.tmpdir(), "tallylamp-test-"));
  process.env.TALLYLAMP_DATA_DIR = dir;
  process.env.ADMIN_SECRET = opts?.adminSecret ?? "test-admin-secret-value";
  process.env.TALLYLAMP_FAKE_CHROME = "1";
  process.env.TALLYLAMP_PUBLIC_URL = "http://127.0.0.1";
  process.env.TALLYLAMP_OAUTH = "1";
  process.env.TALLYLAMP_MAX_BROWSERS = "4";
  resetRateLimits();
  resetDbForTests(path.join(dir, "tallylamp.sqlite"));

  const browsers = new BrowserManager();
  const mcp = new McpGateway(browsers);
  const app = createApp(browsers, mcp);
  const server = http.createServer(app);
  attachViewerUpgrade(server, browsers);
  attachTunnelUpgrade(server);
  attachGatewayUpgrade(server);
  attachLinkUpgrade(server, browsers);
  attachAndroidUpgrade(server);
  attachAndroidViewerUpgrade(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const url = `http://127.0.0.1:${port}`;
  process.env.TALLYLAMP_PUBLIC_URL = url;

  const login = await fetch(`${url}/api/v1/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secret: process.env.ADMIN_SECRET }),
  });
  const setCookie = login.headers.get("set-cookie") || "";
  const cookie = setCookie.split(";")[0] || "";
  const created = createAgent({ name: "Test Agent", maxBrowsers: 3 });

  return {
    url,
    dataDir: dir,
    app,
    adminSecret: process.env.ADMIN_SECRET!,
    browsers,
    mcp,
    cookie,
    agentToken: created.token,
    close: async () => {
      await mcp.closeAll();
      // An upgraded socket is no longer the HTTP server's to close, so a test that failed
      // before hanging up its fake extension would otherwise hold the process open.
      closeAllLinks();
      closeAllGateways();
      closeAllAndroidDevices();
      await browsers.shutdown();
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
        setTimeout(resolve, 1000);
      });
      if (!opts?.keepDataDir) rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function json(url: string, opts: RequestInit = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
}
