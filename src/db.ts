import { DatabaseSync, type StatementSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { config, dbPath } from "./config.js";

let db: DatabaseSync | undefined;
const statements = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

/** Reuse compiled SQL, never results. A reset/reopened database gets its own bounded cache. */
export function prepare(sql: string): StatementSync {
  const database = getDb();
  let cache = statements.get(database);
  if (!cache) statements.set(database, cache = new Map());
  let statement = cache.get(sql);
  if (!statement) {
    statement = database.prepare(sql);
    if (cache.size >= 128) cache.delete(cache.keys().next().value!);
    cache.set(sql, statement);
  }
  return statement;
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  labels_json TEXT NOT NULL DEFAULT '{}',
  scopes_json TEXT NOT NULL,
  max_browsers INTEGER NOT NULL DEFAULT 2,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  last_seen_at TEXT
);

CREATE TABLE IF NOT EXISTS credentials (
  id TEXT PRIMARY KEY,
  principal_type TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT,
  expires_at TEXT,
  kind TEXT NOT NULL DEFAULT 'access',
  audience TEXT,
  client_id TEXT,
  grant_id TEXT
);

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  redirect_uris_json TEXT NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  created_at TEXT NOT NULL,
  client_name TEXT,
  client_host TEXT,
  source TEXT NOT NULL DEFAULT 'dcr',
  agent_id TEXT,
  fetched_at TEXT
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource TEXT,
  principal_type TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  scope TEXT,
  audience TEXT,
  grant_id TEXT
);

CREATE TABLE IF NOT EXISTS browsers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  owner_type TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  created_by_type TEXT NOT NULL,
  created_by_principal_id TEXT NOT NULL,
  created_via TEXT NOT NULL,
  created_at TEXT NOT NULL,
  persistent INTEGER NOT NULL DEFAULT 1,
  ephemeral_ttl_sec INTEGER,
  status TEXT NOT NULL DEFAULT 'stopped',
  profile_path TEXT NOT NULL,
  seed_id TEXT,
  current_url TEXT,
  current_title TEXT,
  chrome_version TEXT,
  sandbox_status TEXT,
  gpu_status TEXT,
  last_activity_at TEXT,
  client_name TEXT,
  client_version TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  labels_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS control_leases (
  browser_id TEXT PRIMARY KEY,
  controller_type TEXT NOT NULL,
  controller_id TEXT NOT NULL,
  lease_token TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  forced INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  principal_type TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS viewer_tickets (
  id TEXT PRIMARY KEY,
  browser_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  mode TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS seeds (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  created_from_browser_id TEXT,
  created_at TEXT NOT NULL,
  notes TEXT
);

-- A deliberately small, declarative inventory of the sites a browser profile is expected to
-- be signed into. This never stores cookies or tokens, and a report is not proof: the timestamp
-- tells callers how fresh the last observation was. The origin is canonical and unique per browser.
CREATE TABLE IF NOT EXISTS browser_site_access (
  id TEXT PRIMARY KEY,
  browser_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  name TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('confirmed', 'expected', 'needs_sign_in')),
  reported_by_type TEXT NOT NULL,
  reported_by_id TEXT NOT NULL,
  reported_at TEXT NOT NULL,
  last_confirmed_at TEXT,
  inherited_from_seed_id TEXT,
  UNIQUE(browser_id, origin)
);

-- Removed snapshots are no longer loadable. Disk cleanup retries across restarts.
CREATE TABLE IF NOT EXISTS deleted_profile_snapshots (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Manual removals must survive detector and service restarts.
CREATE TABLE IF NOT EXISTS browser_site_detection_dismissals (
  browser_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  PRIMARY KEY(browser_id, origin)
);

-- The access manifest is frozen with the seed. A clone receives expected, never confirmed,
-- because sites are free to invalidate a copied session even when every profile byte survived.
CREATE TABLE IF NOT EXISTS seed_site_access (
  seed_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  name TEXT NOT NULL,
  source_state TEXT NOT NULL CHECK(source_state IN ('confirmed', 'expected', 'needs_sign_in')),
  last_confirmed_at TEXT,
  PRIMARY KEY(seed_id, origin)
);

CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS activity_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  browser_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL
);

-- A live permission for one agent to drive a browser it does not own. Deliberately not a
-- column on browsers: lending is many-to-one, always expires, and has to be revocable
-- without touching the browser. A grant is a credential transfer -- the profile carries the
-- logins -- so it is scoped, dated and audited like one.
CREATE TABLE IF NOT EXISTS browser_grants (
  id TEXT PRIMARY KEY,
  browser_id TEXT NOT NULL,
  grantee_id TEXT NOT NULL,
  granted_by TEXT NOT NULL,
  reason TEXT,
  -- 'read' or 'control'. A read grant admits binding and the non-mutating tools and nothing
  -- else, which is what lets an operator hand out the contents of a page without handing over
  -- the ability to act on it. Defaults to 'control' so every grant written before this column
  -- existed keeps exactly the access it was issued with.
  access TEXT NOT NULL DEFAULT 'control',
  created_at TEXT NOT NULL,
  -- Far-future sentinel for "until revoked" rather than NULL: every lookup compares
  -- expires_at > now, and a nullable column would have to special-case each one.
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  UNIQUE(browser_id, grantee_id)
);

-- The queue in front of a grant. A request outlives the turn that made it, so an agent that
-- goes away and comes back is still in line, and one that never comes back expires.
CREATE TABLE IF NOT EXISTS browser_requests (
  id TEXT PRIMARY KEY,
  browser_id TEXT NOT NULL,
  requester_id TEXT NOT NULL,
  requester_name TEXT,
  reason TEXT,
  -- What was asked for, and what the answer actually gave. They differ when an administrator
  -- approves a request for 'control' at 'read', which is a downgrade rather than a denial and
  -- has to be legible to the requester as such.
  access TEXT NOT NULL DEFAULT 'control',
  granted_access TEXT,
  state TEXT NOT NULL DEFAULT 'pending',
  eta_sec INTEGER,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  decided_reason TEXT
);

-- A live permission for ONE browser to reach ONE private address, over a socket dialled
-- outward by the machine that address lives on. The egress proxy refuses private
-- destinations by design, so this is the narrow, expiring, revocable exception to that --
-- and the authority is required to be one the proxy would have refused, so a binding can
-- never shadow a public site the profile is logged into.
CREATE TABLE IF NOT EXISTS browser_tunnels (
  id TEXT PRIMARY KEY,
  browser_id TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_by_type TEXT NOT NULL,
  created_by_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  connected_at TEXT,
  last_seen_at TEXT,
  bytes_up INTEGER NOT NULL DEFAULT 0,
  bytes_down INTEGER NOT NULL DEFAULT 0
);

-- A computer the operator owns, dialled in over an outbound socket, that the browsers assigned
-- to it (browsers.gateway_id) reach the web from. Admin-created; the token is shown once.
-- Every destination is still vetted and pinned here first: the gateway only ever connects to
-- a public address it was handed, never to a name, so it cannot be pointed at its own network.
CREATE TABLE IF NOT EXISTS gateways (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_by_type TEXT NOT NULL,
  created_by_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  connected_at TEXT,
  last_seen_at TEXT,
  remote_address TEXT,
  client_json TEXT,
  bytes_up INTEGER NOT NULL DEFAULT 0,
  bytes_down INTEGER NOT NULL DEFAULT 0
);

-- The standing credential for ONE linked browser: a person's own Chromium, reached through
-- the Tallylamp extension over a socket it dials outward. One live row per browser. The
-- token is minted when the extension claims an approved pairing, so it exists in plaintext
-- only in that one response and in the extension's storage.
CREATE TABLE IF NOT EXISTS browser_links (
  id TEXT PRIMARY KEY,
  browser_id TEXT NOT NULL,
  token_hash TEXT UNIQUE,
  device_name TEXT NOT NULL,
  user_agent TEXT,
  approved_by_type TEXT NOT NULL,
  approved_by_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  connected_at TEXT,
  last_seen_at TEXT,
  revoked_at TEXT
);

-- Which agents may use a linked browser. agent_id '*' means every agent on this server,
-- including ones connected later. Only an administrator writes here, from the dashboard: a
-- linked browser is a person's own, so no agent can add itself or anybody else, and lending
-- is refused for these browsers altogether.
CREATE TABLE IF NOT EXISTS linked_access (
  browser_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (browser_id, agent_id)
);

-- Files somebody sent to a browser (files.ts). A hosted browser's files are whatever is in its
-- downloads folder, so there this only says who sent one. A linked browser has no folder on
-- this side, so there the row is the file.
CREATE TABLE IF NOT EXISTS shared_files (
  id TEXT PRIMARY KEY,
  browser_id TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER,
  mtime INTEGER,
  -- What the bucket it is in calls it (storage.ts). Null: on this disk.
  object TEXT,
  -- 'admin', 'agent', or 'computer' for the person at a linked browser.
  sent_by_type TEXT NOT NULL,
  sent_by_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  upload_hash TEXT UNIQUE,
  upload_until TEXT,
  -- Null until all of it has arrived.
  ready_at TEXT,
  expires_at TEXT,
  -- What the person at a linked browser did with a file sent to them.
  saved_at TEXT,
  dismissed_at TEXT
);

-- One link per file. The token is stored as it is, unlike every other token here: it opens one
-- file that is on this same disk already, and being able to copy the same link again later is
-- worth more than hiding it from somebody who has the file. Exports leave these out.
CREATE TABLE IF NOT EXISTS file_links (
  id TEXT PRIMARY KEY,
  browser_id TEXT NOT NULL,
  -- shared_files.id on a linked browser. Null for one in a hosted browser's folder, which its
  -- name, size and time identify: a file put there since under the same name was not shared.
  file_id TEXT,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime INTEGER,
  token TEXT NOT NULL UNIQUE,
  -- The copy downloads are sent to, once there is one (storage.ts).
  object TEXT,
  made_by_type TEXT NOT NULL,
  made_by_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  opened INTEGER NOT NULL DEFAULT 0,
  last_opened_at TEXT
);

-- Copies to delete from wherever they were put (storage.ts). Kept until that has happened, so
-- one that could not be reached is tried again instead of being paid for from then on.
CREATE TABLE IF NOT EXISTS storage_trash (
  object TEXT PRIMARY KEY,
  at TEXT NOT NULL
);

-- Workers: other services running this image with TALLYLAMP_JOIN, which run Chrome for this
-- instance. The secret is what this instance sends to a worker and a worker sends back, so
-- it is stored in clear, like proxy credentials: protect /data and its backups.
CREATE TABLE IF NOT EXISTS workers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  version TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT
);

-- One use each. Only the hash is kept: the token is shown once, when it is made.
CREATE TABLE IF NOT EXISTS worker_join_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  worker_id TEXT
);

-- A pairing in flight. The extension holds the device secret and shows the short user code;
-- a signed-in admin approves the code. Nothing here is a credential: the user code only
-- names a request, and the device secret can only collect a token somebody else approved.
CREATE TABLE IF NOT EXISTS link_pairings (
  id TEXT PRIMARY KEY,
  user_code TEXT NOT NULL UNIQUE,
  device_hash TEXT NOT NULL UNIQUE,
  device_name TEXT NOT NULL,
  user_agent TEXT,
  remote_addr TEXT,
  state TEXT NOT NULL DEFAULT 'pending',
  link_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- A person let into ONE browser to watch it and, if allowed, take control of it. Not a
-- principal: nothing on /api/v1 or /mcp can resolve one, so a route added there later is
-- closed to guests without anybody remembering to close it. The token is shown once and
-- stored only as a hash, like an agent credential.
CREATE TABLE IF NOT EXISTS browser_guests (
  id TEXT PRIMARY KEY,
  browser_id TEXT NOT NULL,
  label TEXT NOT NULL,
  modes TEXT NOT NULL,
  allowed_hosts_json TEXT NOT NULL DEFAULT '[]',
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  last_used_at TEXT,
  -- Single use: set by the first exchange, after which the link opens nothing.
  token_used_at TEXT,
  -- The guest's hold on control, measured across leases so giving control back and taking
  -- it again straight away does not restart the clock.
  control_since TEXT,
  control_ended_at TEXT,
  control_cooldown_until TEXT,
  -- Audit rows this link has caused. Capped, so an untrusted guest cannot push the log out.
  audit_count INTEGER NOT NULL DEFAULT 0,
  audit_exhausted_at TEXT,
  -- The tab the guest was handed. Its viewers never wander off it to a tab the link does not allow.
  home_target_id TEXT
);

-- What exchanging a guest link buys: a cookie scoped to /guest that lasts as long as the link.
-- Kept apart from the sessions table on purpose, because readSession() is what every admin
-- surface trusts.
CREATE TABLE IF NOT EXISTS guest_sessions (
  id TEXT PRIMARY KEY,
  guest_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

-- An Android device (Redroid container, AVD, or USB phone) reached through an outbound
-- WebSocket from tallylamp android. Admin-owned; agents need an explicit grant row.
CREATE TABLE IF NOT EXISTS android_devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_by_type TEXT NOT NULL,
  created_by_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  connected_at TEXT,
  last_seen_at TEXT,
  remote_address TEXT,
  serial TEXT,
  model TEXT,
  android_version TEXT,
  abi TEXT,
  width INTEGER,
  height INTEGER,
  density INTEGER,
  metadata_json TEXT NOT NULL DEFAULT '{}'
);

-- Per-device agent allowlist (mirrors linked_access). Access is 'read' or 'control'.
CREATE TABLE IF NOT EXISTS android_device_access (
  device_id TEXT NOT NULL REFERENCES android_devices(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  access TEXT NOT NULL DEFAULT 'control',
  created_at TEXT NOT NULL,
  PRIMARY KEY (device_id, agent_id)
);

-- Active control lease on an Android device (mirrors control_leases).
CREATE TABLE IF NOT EXISTS android_control_leases (
  device_id TEXT PRIMARY KEY REFERENCES android_devices(id) ON DELETE CASCADE,
  controller_type TEXT NOT NULL,
  controller_id TEXT NOT NULL,
  lease_token TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  forced INTEGER NOT NULL DEFAULT 0
);

-- Short-lived single-use viewer tickets for Android devices (mirrors viewer_tickets).
CREATE TABLE IF NOT EXISTS android_viewer_tickets (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES android_devices(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  mode TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);

`;

// Indexes run AFTER migrate(): an index on a column that only the migration adds would
// abort the whole SCHEMA exec on an existing database, and take the process down with it.
const INDEXES = `
CREATE INDEX IF NOT EXISTS idx_credentials_hash ON credentials(token_hash);
CREATE INDEX IF NOT EXISTS idx_credentials_principal ON credentials(principal_type, principal_id);
CREATE INDEX IF NOT EXISTS idx_credentials_grant ON credentials(grant_id);
CREATE INDEX IF NOT EXISTS idx_browsers_owner ON browsers(owner_type, owner_id);
CREATE INDEX IF NOT EXISTS idx_activity_browser ON activity_events(browser_id, id);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_events(at);
CREATE INDEX IF NOT EXISTS idx_grants_browser ON browser_grants(browser_id);
CREATE INDEX IF NOT EXISTS idx_grants_grantee ON browser_grants(grantee_id);
CREATE INDEX IF NOT EXISTS idx_requests_browser ON browser_requests(browser_id, state);
CREATE INDEX IF NOT EXISTS idx_requests_requester ON browser_requests(requester_id, state);
CREATE INDEX IF NOT EXISTS idx_tunnels_browser ON browser_tunnels(browser_id);
CREATE INDEX IF NOT EXISTS idx_shared_files_browser ON shared_files(browser_id);
CREATE INDEX IF NOT EXISTS idx_file_links_browser ON file_links(browser_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tunnels_authority ON browser_tunnels(browser_id, host, port) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_links_browser ON browser_links(browser_id);
CREATE INDEX IF NOT EXISTS idx_browser_site_access_browser ON browser_site_access(browser_id);
CREATE INDEX IF NOT EXISTS idx_seed_site_access_seed ON seed_site_access(seed_id);
CREATE INDEX IF NOT EXISTS idx_guests_browser ON browser_guests(browser_id);
CREATE INDEX IF NOT EXISTS idx_guest_sessions_guest ON guest_sessions(guest_id);
CREATE INDEX IF NOT EXISTS idx_android_access_device ON android_device_access(device_id);
CREATE INDEX IF NOT EXISTS idx_android_access_agent ON android_device_access(agent_id);
CREATE INDEX IF NOT EXISTS idx_android_viewer_tickets_device ON android_viewer_tickets(device_id);
`;

export function getDb(): DatabaseSync {
  if (db) return db;
  mkdirSync(path.dirname(dbPath()), { recursive: true });
  mkdirSync(path.join(config.dataDir, "profiles"), { recursive: true });
  mkdirSync(path.join(config.dataDir, "downloads"), { recursive: true });
  mkdirSync(path.join(config.dataDir, "seeds"), { recursive: true });
  db = new DatabaseSync(dbPath());
  db.exec(SCHEMA);
  migrate(db);
  db.exec(INDEXES);
  db.exec(`INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', '7')`);
  db.exec(`UPDATE meta SET value = '7' WHERE key = 'schema_version'`);
  return db;
}

/** Additive column migrations. Every entry is safe to re-apply: applied only when missing. */
const COLUMN_MIGRATIONS: ReadonlyArray<readonly [table: string, column: string, decl: string]> = [
  ["credentials", "expires_at", "TEXT"],
  ["credentials", "kind", "TEXT NOT NULL DEFAULT 'access'"],
  ["credentials", "audience", "TEXT"],
  ["credentials", "client_id", "TEXT"],
  ["credentials", "grant_id", "TEXT"],
  ["oauth_clients", "client_name", "TEXT"],
  ["oauth_clients", "client_host", "TEXT"],
  ["oauth_clients", "source", "TEXT NOT NULL DEFAULT 'dcr'"],
  ["oauth_clients", "agent_id", "TEXT"],
  ["oauth_clients", "fetched_at", "TEXT"],
  ["oauth_codes", "scope", "TEXT"],
  ["oauth_codes", "audience", "TEXT"],
  ["oauth_codes", "grant_id", "TEXT"],
  // Off by default, and deliberately so: `lendable` is the per-browser consent to hand this
  // profile over WITHOUT the owner answering, on the strength of it having gone idle. A
  // browser holding a banking login must never be lent because its owner stopped talking.
  ["browsers", "lendable", "INTEGER NOT NULL DEFAULT 0"],
  ["browsers", "proxy_json", "TEXT"],
  ["browsers", "extensions_enabled", "INTEGER NOT NULL DEFAULT 0"],
  ["browsers", "agent_desktop_enabled", "INTEGER NOT NULL DEFAULT 0"],
  // 'managed' is a Chrome this process launches; 'linked' is somebody's own browser reached
  // through the extension. Everything that needs launch flags, a profile directory or an X
  // display keys off this, because none of those exist for a browser we did not start.
  ["browsers", "kind", "TEXT NOT NULL DEFAULT 'managed'"],
  // Host process accounting. A pinned browser has room held for it on a host with a process
  // ceiling, and other browsers are stopped before it is starved. The two counts are the
  // threads its whole process tree reached: in the first minute of its last start, which is
  // what the next start is admitted on, and over its last run.
  ["browsers", "pinned", "INTEGER NOT NULL DEFAULT 0"],
  ["browsers", "launch_threads", "INTEGER"],
  ["browsers", "peak_threads", "INTEGER"],
  // Null: its Chrome and its profile are on this instance. Otherwise the worker that has them.
  ["browsers", "worker_id", "TEXT"],
  // Null: it reaches the web from the host its Chrome runs on. Otherwise the gateway it uses.
  ["browsers", "gateway_id", "TEXT"],
  // When the administrator starred it, or null. Starred browsers lead the dashboard's fleet
  // list. Ordering only: unlike pinned, it holds no room and changes nothing about capacity.
  ["browsers", "starred_at", "TEXT"],
  // Lending gained an access level. 'control' is the right default for both: it is what every
  // grant and request written before the column existed meant, so an upgrade changes nobody's
  // standing access.
  ["browser_grants", "access", "TEXT NOT NULL DEFAULT 'control'"],
  ["browser_requests", "access", "TEXT NOT NULL DEFAULT 'control'"],
  ["browser_requests", "granted_access", "TEXT"],
  ["seeds", "metadata_json", "TEXT NOT NULL DEFAULT '{}'"],
  ["seeds", "updated_at", "TEXT"],
];

function migrate(database: DatabaseSync): void {
  const seen = new Map<string, Set<string>>();
  for (const [table, column, decl] of COLUMN_MIGRATIONS) {
    let cols = seen.get(table);
    if (!cols) {
      cols = new Set((database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
      seen.set(table, cols);
    }
    if (cols.has(column)) continue;
    database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
    cols.add(column);
  }
  // 0.6.0 made the one agent picked at approval the owner of a linked browser. From 0.6.1 an
  // administrator owns every linked browser and linked_access lists the agents that may use
  // it, so the agent keeps its access and loses only the owner's rights. Idempotent: once
  // moved, nothing matches.
  database.exec(`INSERT OR IGNORE INTO linked_access(browser_id, agent_id, created_at)
    SELECT id, owner_id, created_at FROM browsers WHERE kind = 'linked' AND owner_type = 'agent'`);
  database.exec(`UPDATE browsers SET owner_type = 'admin', owner_id = 'admin' WHERE kind = 'linked' AND owner_type = 'agent'`);
  // Migrate legacy save targets once. Repeating this would resurrect an older
  // target after the user explicitly deletes a browser's linked saved profile.
  if (!database.prepare(`SELECT 1 FROM meta WHERE key = 'profile_links_backfilled'`).get()) {
    database.exec("BEGIN IMMEDIATE");
    try {
      database.exec(`UPDATE browsers SET seed_id = (
        SELECT id FROM seeds WHERE created_from_browser_id = browsers.id
        ORDER BY COALESCE(updated_at, created_at) DESC, id DESC LIMIT 1
      ) WHERE seed_id IS NULL`);
      database.prepare(`INSERT INTO meta(key, value) VALUES ('profile_links_backfilled', '1')`).run();
      database.exec("COMMIT");
    } catch (e) { database.exec("ROLLBACK"); throw e; }
  }
  // Viewer tickets from older builds carried the raw dashboard session token in session_id.
  // Newer ones hold only a reference; scrub anything else rather than wait for the prune.
  database.exec(
    `UPDATE viewer_tickets SET session_id = 'legacy'
     WHERE session_id <> 'admin' AND session_id NOT LIKE 'session:%' AND session_id NOT LIKE 'guest:%'`,
  );
  // Any OAuth token minted by an older build was bound to the admin principal with
  // full scopes and no audience. Those are not recoverable as connector grants.
  database.exec(
    `UPDATE credentials SET revoked_at = COALESCE(revoked_at, datetime('now'))
     WHERE principal_type = 'admin' AND token_prefix LIKE 'tl_oa%'`,
  );
}

export function closeDb(): void {
  db?.close();
  db = undefined;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function resetDbForTests(file = ":memory:"): DatabaseSync {
  db?.close();
  db = new DatabaseSync(file);
  db.exec(SCHEMA);
  migrate(db);
  db.exec(INDEXES);
  return db;
}
