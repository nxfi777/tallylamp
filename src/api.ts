import type { Express, NextFunction, Request, Response } from "express";
import { config } from "./config.js";
import { prepare } from "./db.js";
import type { ChromeRuntime } from "./chrome.js";
import { Err, errorBody, statusOf, AppError } from "./errors.js";
import {
  DEFAULT_AGENT_SCOPES,
  OPT_IN_SCOPES,
  authenticateBearer,
  createAgent,
  createAdminSession,
  destroySession,
  hasScope,
  listAgents,
  parseBearer,
  readSession,
  requireScope,
  rotateAgentCredential,
  updateAgent,
  verifyAdminSecret,
  type Principal,
} from "./auth.js";
import { rateLimit } from "./rate-limit.js";
import type { BrowserManager } from "./browsers.js";
import { inbox, answerRequest, letIn, revokeGrant } from "./lending.js";
import { assertMaySeeTunnels, createTunnel, listTunnels, revokeTunnel, tunnelIsConnected } from "./tunnels.js";
import { createGateway, gatewayCommand, gatewayView, listGateways, removeGateway } from "./gateways.js";
import {
  androidCommand,
  androidControlState,
  androidDeviceRow,
  androidDeviceView,
  createAndroidDevice,
  heartbeatAndroidControl,
  listAndroidDevices,
  releaseAndroidControl,
  removeAndroidDevice,
  removeAndroidDeviceAccess,
  setAndroidDeviceAccess,
  takeAndroidControl,
} from "./android.js";
import { issueAndroidViewerTicket } from "./android-viewer.js";
import { audit, listActivity, listAudit } from "./audit.js";
import { approvePairing, denyPairing, describePairing, dropLinksFor, linkedAccess, pollPairing, setLinkedAccess, startPairing } from "./linked.js";
import { hub } from "./events.js";
import { adminTicketRef, issueViewerTicket } from "./viewer.js";
import { createGuest, listGuests, revokeGuest } from "./guests.js";
import { openApiSpec } from "./openapi.js";
import { captureScreenshot } from "./cdp.js";
import { cookieSerialize, readCookie, wwwAuthenticate, startSseKeepalive } from "./http-util.js";
import { removeSiteAccess, reportSiteAccess } from "./site-access.js";
import { exportInstance } from "./transfer.js";
import { mountFilesApi } from "./files-api.js";

declare global {
  namespace Express {
    interface Request {
      principal?: Principal;
      sessionToken?: string;
    }
  }
}

/** Never includes token_hash: the token is shown once, at creation, and not stored in clear. */
function tunnelView(row: import("./tunnels.js").TunnelRow) {
  return {
    id: row.id,
    browserId: row.browser_id,
    authority: `${row.host}:${row.port}`,
    host: row.host,
    port: row.port,
    connected: tunnelIsConnected(row.id),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    connectedAt: row.connected_at,
    lastSeenAt: row.last_seen_at,
    bytesUp: row.bytes_up,
    bytesDown: row.bytes_down,
  };
}

function canSeeTunnels(browsers: BrowserManager, browserId: string, principal: Principal): boolean {
  try {
    assertMaySeeTunnels(browsers, browserId, principal);
    return true;
  } catch {
    return false;
  }
}

function cookieToken(req: Request): string | null {
  return readCookie(req.headers.cookie, "tallylamp_session");
}

export function authFromRequest(req: Request): Principal | null {
  const bearer = parseBearer(req.header("authorization"));
  if (bearer) {
    try {
      // No expected audience: a credential bound to /mcp is refused on the control API.
      return authenticateBearer(bearer);
    } catch {
      return null;
    }
  }
  const tok = cookieToken(req);
  if (tok) return readSession(tok);
  return null;
}

function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  const p = authFromRequest(req);
  if (!p) return next(Err.unauthenticated());
  req.principal = p;
  // Only when the cookie is what authenticated this request: a bearer caller that also carries a
  // stale cookie would otherwise mint viewer tickets bound to a session that is not its own.
  req.sessionToken = parseBearer(req.header("authorization")) ? undefined : (cookieToken(req) ?? undefined);
  next();
}

function requireAdmin(req: Request, _res: Response, next: NextFunction): void {
  if (!req.principal || req.principal.type !== "admin") return next(Err.unauthorized("admin only"));
  next();
}

function csrf(req: Request, _res: Response, next: NextFunction): void {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
  if (parseBearer(req.header("authorization"))) return next();
  const origin = req.header("origin");
  if (!origin) return next();
  const allowed = new Set([config.publicUrl, `http://127.0.0.1:${config.port}`, `http://localhost:${config.port}`, ...config.extraOrigins]);
  if (![...allowed].some((o) => origin === o || origin === o.replace(/\/$/, ""))) {
    return next(Err.unauthorized("csrf origin mismatch"));
  }
  next();
}

function safeLabels(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function asyncRoute(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
  };
}

export function mountApi(app: Express, browsers: BrowserManager): void {
  // Share only work that is still in flight. Every later request captures fresh pixels,
  // and a replacement runtime cannot inherit a stopped browser's capture.
  const thumbnails = new WeakMap<ChromeRuntime, Promise<Buffer>>();
  app.use("/api/v1", (req, _res, next) => {
    if (browsers.transferInProgress && !["GET", "HEAD", "OPTIONS"].includes(req.method) && !["/login", "/logout"].includes(req.path)) {
      return next(Err.browserUnavailable("an export is in progress; retry when it finishes"));
    }
    next();
  });

  app.post("/api/v1/export", requireAuth, csrf, requireAdmin, asyncRoute(async (req, res) => {
    try { await exportInstance(browsers, res, req.body ?? {}, () => {
      res.setHeader("Content-Type", "application/gzip");
      res.setHeader("Content-Disposition", `attachment; filename="tallylamp-${new Date().toISOString().slice(0, 10)}.tar.gz"`);
      res.setHeader("Cache-Control", "no-store");
    }); } catch (e) {
      if (e instanceof AppError) throw e;
      throw Err.browserUnavailable(`Export failed: ${(e as Error).message}`);
    }
  }));

  app.get("/api/v1/openapi.json", (_req, res) => res.json(openApiSpec));

  app.post(
    "/api/v1/login",
    asyncRoute(async (req, res) => {
      rateLimit(`login:${req.ip}`, 10, 5);
      const secret = typeof req.body?.secret === "string" ? req.body.secret : "";
      if (!verifyAdminSecret(secret)) throw Err.unauthenticated("invalid admin secret");
      const sess = createAdminSession();
      res.setHeader("Set-Cookie", cookieSerialize("tallylamp_session", sess.token, {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        maxAge: Math.floor(config.sessionTtlMs / 1000),
        secure: config.publicUrl.startsWith("https://"),
      }));
      res.json({ ok: true, expiresAt: sess.expiresAt });
    }),
  );

  app.post(
    "/api/v1/logout",
    asyncRoute(async (req, res) => {
      const tok = cookieToken(req);
      if (tok) destroySession(tok);
      res.setHeader("Set-Cookie", cookieSerialize("tallylamp_session", "", { path: "/", maxAge: 0, httpOnly: true }));
      res.json({ ok: true });
    }),
  );

  app.get("/api/v1/me", requireAuth, (req, res) => {
    res.json({ principal: req.principal });
  });

  // Pairing a linked browser, the extension's half. These two are unauthenticated by design:
  // the caller is an extension that has no credential yet, which is the whole reason it is
  // calling. Neither returns anything an approval did not already authorize, and neither reads
  // a cookie, which is what makes the wildcard CORS below safe rather than lazy -- a
  // chrome-extension:// origin differs per install, so there is no list to check against.
  const openCors = (req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "content-type");
    res.setHeader("Access-Control-Max-Age", "600");
    if (req.method === "OPTIONS") return void res.status(204).end();
    next();
  };
  app.use("/api/v1/links/pair", (req, res, next) => (req.path === "/" || req.path === "/poll" ? openCors(req, res, next) : next()));
  app.post("/api/v1/links/pair", (req, res) => {
    rateLimit(`link-pair:${req.ip}`, 10, 5);
    res.json(startPairing({ deviceName: req.body?.deviceName, userAgent: req.header("user-agent"), remoteAddr: req.ip }));
  });
  app.post("/api/v1/links/pair/poll", (req, res) => {
    rateLimit(`link-poll:${req.ip}`, 90, 30);
    res.json(pollPairing(typeof req.body?.deviceCode === "string" ? req.body.deviceCode : ""));
  });

  // A worker's two calls. No session and no agent token: a worker has neither. It proves
  // itself with a one-time join token, then with the secret that join returned.
  app.post("/api/v1/workers/join", (req, res) => {
    rateLimit(`worker-join:${req.ip}`, 20, 10);
    res.json(browsers.workers.join(req.body ?? {}));
  });
  app.post("/api/v1/workers/hello", (req, res) => {
    rateLimit(`worker-hello:${req.ip}`, 60, 20);
    res.json(browsers.workers.hello(req.body ?? {}));
  });

  const api = app;

  api.use("/api/v1", requireAuth, csrf);
  mountFilesApi(api, browsers, requireAdmin);

  api.get("/api/v1/workers", requireAdmin, (_req, res) => {
    res.json({ workers: browsers.workers.list(), release: config.release, placement: config.placement });
  });
  api.post("/api/v1/workers/join-tokens", requireAdmin, (req, res) => {
    res.status(201).json(browsers.workers.createJoinToken(req.principal!));
  });
  api.delete("/api/v1/workers/:id", requireAdmin, (req, res) => {
    browsers.workers.remove(req.params.id, req.principal!);
    res.json({ removed: req.params.id });
  });
  // Gateways: computers the operator owns, which browsers can reach the web from instead of
  // from this host. Admin only: a gateway carries a browser's traffic.
  api.get("/api/v1/gateways", requireAdmin, (_req, res) => {
    res.json({ gateways: listGateways() });
  });
  api.post("/api/v1/gateways", requireAdmin, (req, res) => {
    const { row, token } = createGateway(req.principal!, { name: req.body?.name });
    // The token is in this response and nowhere else. Only its hash is stored.
    res.status(201).json({ gateway: gatewayView(row), token, command: gatewayCommand(token) });
  });
  api.delete("/api/v1/gateways/:id", requireAdmin, (req, res) => {
    removeGateway(req.principal!, req.params.id);
    res.json({ removed: req.params.id });
  });
  // First-class Android devices connected via `tallylamp android` over outbound WebSocket.
  api.get("/api/v1/android-devices", (req, res) => {
    res.json({ devices: listAndroidDevices(req.principal!) });
  });
  api.post("/api/v1/android-devices", requireAdmin, (req, res) => {
    const { row, token } = createAndroidDevice(req.principal!, {
      name: req.body?.name,
      metadata: req.body?.metadata,
    });
    res.status(201).json({ device: androidDeviceView(row, "control", true), token, command: androidCommand(token) });
  });
  api.delete("/api/v1/android-devices/:id", requireAdmin, (req, res) => {
    removeAndroidDevice(req.principal!, req.params.id);
    res.json({ removed: req.params.id });
  });
  api.put("/api/v1/android-devices/:id/agents/:agentId", requireAdmin, (req, res) => {
    setAndroidDeviceAccess(req.principal!, req.params.id, req.params.agentId, req.body?.access);
    res.json({ device: androidDeviceView(androidDeviceRow(req.params.id), "control", true) });
  });
  api.delete("/api/v1/android-devices/:id/agents/:agentId", requireAdmin, (req, res) => {
    removeAndroidDeviceAccess(req.principal!, req.params.id, req.params.agentId);
    res.json({ device: androidDeviceView(androidDeviceRow(req.params.id), "control", true) });
  });
  api.post("/api/v1/android-devices/:id/control", requireAdmin, (req, res) => {
    res.json({ control: takeAndroidControl(req.params.id, req.principal!) });
  });
  api.post("/api/v1/android-devices/:id/control/take", requireAdmin, (req, res) => {
    res.json({ control: takeAndroidControl(req.params.id, req.principal!) });
  });
  api.delete("/api/v1/android-devices/:id/control", requireAdmin, (req, res) => {
    res.json({ control: releaseAndroidControl(req.params.id, req.principal!) });
  });
  api.post("/api/v1/android-devices/:id/control/release", requireAdmin, (req, res) => {
    res.json({ control: releaseAndroidControl(req.params.id, req.principal!) });
  });
  api.post("/api/v1/android-devices/:id/control/heartbeat", requireAdmin, (req, res) => {
    const state = heartbeatAndroidControl(req.params.id, String(req.body?.leaseToken ?? ""), req.principal!);
    res.json({ control: state });
  });
  api.post("/api/v1/android-devices/:id/viewer-ticket", requireAdmin, (req, res) => {
    const row = androidDeviceRow(req.params.id);
    const mode = req.body?.mode === "control" ? "control" : "watch";
    if (mode === "control" && androidControlState(row.id).controllerType !== "human") {
      throw Err.unauthorized("take control before requesting an interactive viewer");
    }
    const ticket = issueAndroidViewerTicket(row.id, adminTicketRef(req.sessionToken), mode);
    res.json({ ticket, expiresInSec: Math.floor(config.viewerTicketTtlMs / 1000), mode });
  });
  api.put("/api/v1/browsers/:id/gateway", requireAdmin, (req, res) => {
    if (!req.body || !("gatewayId" in req.body)) {
      throw Err.invalid("gatewayId is required: a gateway's id, or null for this host's connection");
    }
    res.json({ browser: browsers.publicView(browsers.updateGateway(req.params.id, req.body.gatewayId, req.principal!)) });
  });
  api.post("/api/v1/browsers/:id/move", requireAdmin, asyncRoute(async (req, res) => {
    const to = req.body?.workerId;
    if (to !== null && typeof to !== "string") throw Err.invalid("workerId must be a worker's id, or null for the main instance");
    const moved = await browsers.moveTo(req.params.id, to, req.principal!);
    res.json({ browser: browsers.publicView(moved), restarted: moved.restarted });
  }));

  // The dashboard's half. Admin only: approving a link grants standing access to somebody's
  // signed-in browser, which no agent should be able to grant itself.
  api.get("/api/v1/links/pair/:code", requireAdmin, (req, res) => {
    rateLimit(`link-lookup:${req.ip}`, 30, 10);
    res.json({ pairing: describePairing(req.params.code) });
  });
  api.post("/api/v1/links/pair/:code/approve", requireAdmin, (req, res) => {
    const out = approvePairing(browsers, req.principal!, {
      userCode: req.params.code,
      agentIds: req.body?.agentIds,
      anyAgent: req.body?.anyAgent,
      agentId: req.body?.agentId,
      name: typeof req.body?.name === "string" ? req.body.name : undefined,
    });
    res.status(201).json({ ...out, browser: browsers.publicView(browsers.row(out.browserId)) });
  });
  api.post("/api/v1/links/pair/:code/deny", requireAdmin, (req, res) => {
    denyPairing(req.principal!, req.params.code);
    res.json({ ok: true });
  });
  // Who may use a linked browser. Admin only in both directions: which agents can act as a
  // person in their own browser is that person's call, never an agent's.
  api.get("/api/v1/browsers/:id/access", requireAdmin, (req, res) => {
    if (browsers.row(req.params.id).kind !== "linked") throw Err.invalid("that is not a linked browser");
    res.json({ access: linkedAccess(req.params.id) });
  });
  api.put(
    "/api/v1/browsers/:id/access",
    requireAdmin,
    asyncRoute(async (req, res) => {
      const access = await setLinkedAccess(browsers, req.principal!, req.params.id, { anyAgent: req.body?.anyAgent, agentIds: req.body?.agentIds });
      res.json({ access, browser: browsers.publicView(browsers.row(req.params.id)) });
    }),
  );
  api.delete("/api/v1/browsers/:id/link", requireAdmin, (req, res) => {
    browsers.row(req.params.id);
    dropLinksFor(req.params.id, "revoked from the dashboard");
    audit({ actorType: "admin", actorId: "admin", action: "browser.link.revoked", targetType: "browser", targetId: req.params.id });
    res.json({ browser: browsers.publicView(browsers.row(req.params.id)) });
  });

  api.get("/api/v1/status", (req, res) => {
    res.json({
      version: config.release,
      maxBrowsers: config.maxBrowsers,
      running: browsers.runningCount(),
      occupiedSlots: browsers.occupiedSlotCount(),
      sandbox: config.sandbox,
      gpu: config.gpu,
      allowPrivateNetwork: config.allowPrivateNetwork,
      xvfb: config.xvfb,
      fullBrowser: config.fullBrowser,
      oauth: config.oauth,
      // The dashboard tells the operator how long a takeover lasts. Serve the number so that
      // sentence cannot drift from TALLYLAMP_HUMAN_LEASE_TTL_SEC.
      humanLeaseTtlSec: Math.floor(config.humanLeaseTtlMs / 1000),
      // The process ceiling every browser on this host shares, what is held for pinned browsers
      // and starts in progress, and when the kernel last refused a process. pids is null where
      // the host sets no ceiling.
      host: browsers.capacity.hostView(),
      principal: req.principal,
    });
  });

  api.get("/api/v1/browsers", (req, res) => {
    const p = req.principal!;
    const rows = p.type === "admin" ? browsers.list() : browsers.list({ ownerType: "agent", ownerId: p.id });
    res.json({ browsers: rows.map((r) => browsers.publicView(r)) });
  });

  api.post(
    "/api/v1/browsers",
    asyncRoute(async (req, res) => {
      const p = req.principal!;
      if (p.type === "agent") requireScope(p, "browser:create");
      rateLimit(`create:${p.id}`, 20, 8);
      const row = (await browsers.create({
        principal: p,
        via: p.type === "admin" ? "dashboard" : "control_api",
        name: req.body?.name,
        persistent: req.body?.persistent !== false,
        metadata: req.body?.metadata,
        seedId: req.body?.seedId,
        proxy: req.body?.proxy,
        // Absent lets placement decide. Only the administrator may say; create() checks.
        ...(req.body && Object.prototype.hasOwnProperty.call(req.body, "workerId") ? { workerId: req.body.workerId === null ? null : String(req.body.workerId) } : {}),
      }));
      if (req.body?.start !== false) await browsers.ensureRunning(row.id);
      res.status(201).json({ browser: browsers.publicView(browsers.row(row.id)) });
    }),
  );

  api.get("/api/v1/browsers/:id", (req, res) => {
    const row = browsers.row(req.params.id);
    browsers.assertAccess(req.principal!, row, "read");
    res.json({
      browser: browsers.publicView(row),
      activity: listActivity(row.id),
      tunnels: canSeeTunnels(browsers, row.id, req.principal!) ? listTunnels(row.id).map(tunnelView) : [],
    });
  });

  api.patch("/api/v1/browsers/:id", (req, res) => {
    const body = req.body ?? {};
    let updated = browsers.row(req.params.id);
    if (Object.prototype.hasOwnProperty.call(body, "proxy")) {
      updated = browsers.updateProxy(req.params.id, body.proxy, req.principal!);
    }
    if (Object.prototype.hasOwnProperty.call(body, "name")) {
      updated = browsers.updateName(req.params.id, body.name, req.principal!);
    }
    if (Object.prototype.hasOwnProperty.call(body, "metadata")) {
      updated = browsers.updateMetadata(req.params.id, body.metadata, req.principal!);
    } else if (!Object.prototype.hasOwnProperty.call(body, "name") && !Object.prototype.hasOwnProperty.call(body, "proxy")) {
      // Backwards compatibility for the original endpoint, which accepted metadata directly.
      updated = browsers.updateMetadata(req.params.id, body, req.principal!);
    }
    res.json({ browser: browsers.publicView(updated) });
  });

  api.post("/api/v1/browsers/:id/sites", (req, res) => {
    const row = browsers.row(req.params.id);
    browsers.assertAccess(req.principal!, row, "control");
    browsers.assertNotBorrowed(req.principal!, row, "recording a signed-in site");
    rateLimit(`site-report:${req.principal!.id}`, 120, 60);
    const site = reportSiteAccess(
      row.id,
      { origin: req.body?.origin, name: req.body?.name, state: req.body?.state },
      req.principal!,
    );
    res.status(201).json({ site, browser: browsers.publicView(browsers.row(row.id)) });
  });

  api.delete("/api/v1/browsers/:id/sites/:siteId", (req, res) => {
    const row = browsers.row(req.params.id);
    browsers.assertAccess(req.principal!, row, "control");
    browsers.assertNotBorrowed(req.principal!, row, "removing a signed-in site");
    if (!removeSiteAccess(row.id, req.params.siteId, req.principal!)) throw Err.notFound("signed-in site not found");
    res.status(204).end();
  });

  api.delete(
    "/api/v1/browsers/:id",
    asyncRoute(async (req, res) => {
      await browsers.destroy(req.params.id, req.principal!);
      res.status(204).end();
    }),
  );

  api.post(
    "/api/v1/browsers/:id/start",
    asyncRoute(async (req, res) => {
      const row = browsers.row(req.params.id);
      browsers.assertAccess(req.principal!, row, "control");
      await browsers.ensureRunning(row.id);
      res.json({ browser: browsers.publicView(browsers.row(row.id)) });
    }),
  );

  api.post(
    "/api/v1/browsers/:id/stop",
    asyncRoute(async (req, res) => {
      const row = browsers.row(req.params.id);
      browsers.assertAccess(req.principal!, row, "control");
      browsers.assertNotBorrowed(req.principal!, row, "stopping a browser");
      await browsers.stop(row.id);
      res.json({ browser: browsers.publicView(browsers.row(row.id)) });
    }),
  );

  api.post(
    "/api/v1/browsers/:id/restart",
    asyncRoute(async (req, res) => {
      const row = browsers.row(req.params.id);
      browsers.assertAccess(req.principal!, row, "control");
      browsers.assertNotBorrowed(req.principal!, row, "restarting a browser");
      await browsers.restart(row.id);
      res.json({ browser: browsers.publicView(browsers.row(row.id)) });
    }),
  );

  // Loopback tunnels. Creating one hands back a token exactly once; it is the credential the
  // machine being reached uses to dial in, and it is never readable again afterwards.
  api.get("/api/v1/browsers/:id/tunnels", (req, res) => {
    assertMaySeeTunnels(browsers, req.params.id, req.principal!);
    res.json({ tunnels: listTunnels(req.params.id).map(tunnelView) });
  });

  api.post("/api/v1/browsers/:id/tunnels", (req, res) => {
    const { row, token } = createTunnel(browsers, req.principal!, {
      browserId: req.params.id,
      host: typeof req.body?.host === "string" ? req.body.host : undefined,
      port: Number(req.body?.port),
      ttlSec: req.body?.ttlSec === undefined ? undefined : Number(req.body.ttlSec),
    });
    res.status(201).json({
      tunnel: tunnelView(row),
      token,
      connectUrl: `${config.publicUrl.replace(/^http/, "ws")}/api/v1/tunnels/${row.id}/connect`,
    });
  });

  api.delete("/api/v1/tunnels/:id", (req, res) => {
    revokeTunnel(browsers, req.principal!, req.params.id);
    res.status(204).end();
  });

  // Lending. The operator is the one principal who can always answer, so these exist as much
  // to unstick a queue whose owner agent has gone away as to run the feature by hand.
  api.get("/api/v1/requests", (req, res) => {
    res.json({ requests: inbox(browsers, req.principal!) });
  });

  api.post("/api/v1/requests/:id/answer", (req, res) => {
    const decision = req.body?.decision === "grant" ? "grant" : "deny";
    const row = answerRequest(browsers, req.principal!, {
      requestId: req.params.id,
      decision,
      // The three things an operator decides at the moment of approving: how much, for how
      // long, and whether it lapses on its own at all.
      access: req.body?.access === "read" ? "read" : req.body?.access === "control" ? "control" : undefined,
      durationSec: typeof req.body?.durationSec === "number" ? req.body.durationSec : undefined,
      untilRevoked: req.body?.untilRevoked === true,
      etaSec: typeof req.body?.etaSec === "number" ? req.body.etaSec : undefined,
      reason: typeof req.body?.reason === "string" ? req.body.reason : undefined,
    });
    res.json({ request: row });
  });

  api.post("/api/v1/browsers/:id/lendable", (req, res) => {
    const row = browsers.setLendable(req.params.id, req.body?.lendable === true, req.principal!);
    res.json({ browser: browsers.publicView(row) });
  });

  api.put("/api/v1/browsers/:id/grants/:granteeId", requireAdmin, (req, res) => {
    const access = req.body?.access ?? "control";
    if (access !== "read" && access !== "control") throw Err.invalid("access must be read or control");
    letIn(browsers, req.principal!, req.params.id, req.params.granteeId, access);
    res.json({ browser: browsers.publicView(browsers.row(req.params.id)) });
  });

  api.delete("/api/v1/browsers/:id/grants/:granteeId", (req, res) => {
    revokeGrant(browsers, req.params.id, req.params.granteeId, req.principal!);
    res.json({ revoked: true });
  });

  api.post("/api/v1/browsers/:id/control", (req, res) => {
    if (req.principal!.type !== "admin") throw Err.unauthorized("only the administrator can take human control");
    const force = Boolean(req.body?.force);
    const state = browsers.acquireControl(req.params.id, "human", "admin", { force, actor: { type: "admin", id: "admin" } });
    res.json({ control: state });
  });

  api.delete("/api/v1/browsers/:id/control", (req, res) => {
    if (req.principal!.type !== "admin") throw Err.unauthorized();
    const state = browsers.releaseControl(req.params.id, req.principal);
    res.json({ control: state });
  });

  api.post("/api/v1/browsers/:id/control/heartbeat", (req, res) => {
    if (req.principal!.type !== "admin") throw Err.unauthorized();
    const state = browsers.heartbeatControl(req.params.id, String(req.body?.leaseToken ?? ""), "admin");
    res.json({ control: state });
  });

  api.post("/api/v1/browsers/:id/viewer-ticket", (req, res) => {
    if (req.principal!.type !== "admin") throw Err.unauthorized();
    const row = browsers.row(req.params.id);
    const mode = req.body?.mode === "control" ? "control" : "watch";
    if (mode === "control" && browsers.controlState(row.id).controllerType !== "human") {
      throw Err.unauthorized("take control before requesting an interactive viewer");
    }
    const ticket = issueViewerTicket(row.id, adminTicketRef(req.sessionToken), mode);
    res.json({ ticket, expiresInSec: Math.floor(config.viewerTicketTtlMs / 1000), mode });
  });

  // Guest links: let one more person watch, and optionally drive, exactly one browser. Admin
  // only, because a guest link is a credential for a signed-in profile. The token is in the
  // response once and never again. What a guest can then do lives in guest-api.ts, not here:
  // nothing under /api/v1 can resolve a guest at all.
  api.post("/api/v1/browsers/:id/guests", requireAdmin, (req, res) => {
    rateLimit("guest-create", 30, 10);
    const out = createGuest(
      browsers,
      req.params.id,
      {
        label: req.body?.label,
        modes: req.body?.modes,
        expiresInSec: req.body?.expiresInSec,
        allowedHosts: req.body?.allowedHosts,
      },
      { type: "admin", id: "admin" },
    );
    res.setHeader("Cache-Control", "no-store");
    res.status(201).json(out);
  });

  api.get("/api/v1/browsers/:id/guests", requireAdmin, (req, res) => {
    res.json({ guests: listGuests(browsers, req.params.id) });
  });

  api.delete("/api/v1/browsers/:id/guests/:guestId", requireAdmin, (req, res) => {
    res.json({ guest: revokeGuest(browsers, req.params.id, req.params.guestId, { type: "admin", id: "admin" }) });
  });

  api.put("/api/v1/browsers/:id/extensions", requireAdmin, (req, res) => {
    if (typeof req.body?.enabled !== "boolean") throw Err.invalid("enabled must be a boolean");
    res.json({ browser: browsers.publicView(browsers.updateExtensions(req.params.id, req.body.enabled, req.principal!)) });
  });

  api.put("/api/v1/browsers/:id/pinned", requireAdmin, (req, res) => {
    if (typeof req.body?.pinned !== "boolean") throw Err.invalid("pinned must be a boolean");
    res.json({ browser: browsers.publicView(browsers.setPinned(req.params.id, req.body.pinned, req.principal!)) });
  });

  api.put("/api/v1/browsers/:id/starred", requireAdmin, (req, res) => {
    if (typeof req.body?.starred !== "boolean") throw Err.invalid("starred must be a boolean");
    res.json({ browser: browsers.publicView(browsers.setStarred(req.params.id, req.body.starred, req.principal!)) });
  });

  api.post("/api/v1/browsers/:id/threads/reset", requireAdmin, (req, res) => {
    res.json({ browser: browsers.publicView(browsers.resetThreads(req.params.id, req.principal!)) });
  });

  api.put("/api/v1/browsers/:id/agent-desktop", requireAdmin, (req, res) => {
    if (typeof req.body?.enabled !== "boolean") throw Err.invalid("enabled must be a boolean");
    res.json({ browser: browsers.publicView(browsers.updateAgentDesktop(req.params.id, req.body.enabled, req.principal!)) });
  });

  api.get(
    "/api/v1/browsers/:id/thumbnail",
    asyncRoute(async (req, res) => {
      if (req.principal!.type !== "admin") throw Err.unauthorized();
      const rt = browsers.runtime(req.params.id);
      if (!rt) {
        res.status(204).end();
        return;
      }
      let capture = thumbnails.get(rt);
      if (!capture) {
        capture = captureScreenshot(rt.cdpUrl, 35).finally(() => thumbnails.delete(rt));
        thumbnails.set(rt, capture);
      }
      const buf = await capture;
      res.setHeader("Content-Type", "image/jpeg");
      res.setHeader("Cache-Control", "no-store");
      res.send(buf);
    }),
  );

  api.get("/api/v1/agents", requireAdmin, (req, res) => {
    void req;
    const counts = new Map((prepare(`SELECT owner_id, COUNT(*) AS count FROM browsers WHERE owner_type = 'agent' GROUP BY owner_id`).all() as Array<{ owner_id: string; count: number }>).map(row => [row.owner_id, row.count]));
    res.json({
      agents: listAgents().map((a) => ({
        id: a.id,
        name: a.name,
        scopes: JSON.parse(a.scopes_json),
        maxBrowsers: a.max_browsers,
        enabled: a.enabled === 1,
        createdAt: a.created_at,
        lastSeenAt: a.last_seen_at,
        labels: safeLabels(a.labels_json),
        browserCount: counts.get(a.id) ?? 0,
      })),
      // The dashboard offers these when it creates an agent and when it edits one, in the
      // consent page's words. `scopes` on create replaces the defaults rather than adding to
      // them, so a form that grants one permission has to send the defaults alongside it.
      permissions: OPT_IN_SCOPES,
      defaultScopes: DEFAULT_AGENT_SCOPES,
    });
  });

  api.post("/api/v1/agents", requireAdmin, (req, res) => {
    rateLimit("agent-create", 10, 5);
    const created = createAgent({
      name: String(req.body?.name ?? "Agent"),
      scopes: req.body?.scopes,
      maxBrowsers: req.body?.maxBrowsers,
    });
    res.status(201).json({ agent: created.agent, token: created.token });
  });

  api.patch("/api/v1/agents/:id", requireAdmin, (req, res) => {
    const agent = updateAgent(req.params.id, req.body ?? {});
    res.json({ agent });
  });

  api.post("/api/v1/agents/:id/rotate", requireAdmin, (req, res) => {
    const token = rotateAgentCredential(req.params.id);
    res.json({ token });
  });

  api.get("/api/v1/seeds", requireAdmin, (_req, res) => {
    res.json({ seeds: browsers.listSeeds() });
  });

  api.post(
    "/api/v1/seeds",
    asyncRoute(async (req, res) => {
      const seed = await browsers.snapshotSeed(
        String(req.body?.browserId),
        String(req.body?.name ?? "seed"),
        req.principal!,
        { metadata: req.body?.metadata },
      );
      res.status(201).json({ seed });
    }),
  );

  api.put("/api/v1/seeds/:id", asyncRoute(async (req, res) => {
    const seed = await browsers.snapshotSeed(String(req.body?.browserId), String(req.body?.name ?? ""), req.principal!,
      { seedId: req.params.id, metadata: req.body?.metadata });
    res.json({ seed });
  }));

  // Correcting the manifest, not the snapshot: no browser is involved and nothing on disk moves.
  api.post("/api/v1/seeds/:id/sites", requireAdmin, (req, res) => {
    rateLimit(`seed-site:${req.principal!.id}`, 120, 60);
    const site = browsers.editSeedSite(
      req.params.id,
      { origin: req.body?.origin, name: req.body?.name, state: req.body?.state },
      req.principal!,
    );
    res.status(201).json({ site, seed: browsers.listSeeds().find((seed) => seed.id === req.params.id) });
  });

  // The origin is the key here — seed_site_access has no row id — and it is a URL, which is why
  // it travels in the body rather than a path segment, as the seed delete's confirmName does.
  api.delete("/api/v1/seeds/:id/sites", requireAdmin, (req, res) => {
    if (!browsers.removeSeedSite(req.params.id, req.body?.origin, req.principal!)) throw Err.notFound("recorded site not found");
    res.status(204).end();
  });

  api.delete("/api/v1/seeds/:id", requireAdmin, asyncRoute(async (req, res) => {
    res.json(await browsers.deleteSeed(req.params.id, req.body?.confirmName, req.principal!));
  }));

  api.get("/api/v1/audit", requireAdmin, (_req, res) => {
    res.json({ events: listAudit() });
  });

  api.get("/api/v1/events", requireAdmin, (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();
    const stop = startSseKeepalive(res);
    const onEvent = (ev: unknown) => {
      res.write(`data: ${JSON.stringify(ev)}\n\n`);
    };
    hub.on("event", onEvent);
    req.on("close", () => {
      hub.off("event", onEvent);
      stop();
    });
  });

  void hasScope;
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (res.headersSent) { console.error(err); res.destroy(); return; }
  if (statusOf(err) === 401 && !res.getHeader("WWW-Authenticate")) {
    res.setHeader("WWW-Authenticate", wwwAuthenticate("invalid_token"));
  }
  const status = statusOf(err);
  if (!(err instanceof AppError)) {
    console.error(err);
  }
  res.status(status).json(errorBody(err));
}
