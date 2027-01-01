import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { json, startTestServer, type TestCtx } from "./helpers.js";
import { reportSiteAccess, listSiteAccess } from "../src/site-access.js";
import { createAgent, DEFAULT_AGENT_SCOPES } from "../src/auth.js";
import { answerRequest, requestBrowser } from "../src/lending.js";
import { getDb } from "../src/db.js";

let ctx: TestCtx;
const admin = { type: "admin", id: "admin", name: "Administrator", scopes: ["*"] } as const;
const create = async (name: string, seedId?: string) => (await ctx.browsers.create({ name, seedId, principal: admin, via: "dashboard" }));
const marker = (id: string) => path.join(ctx.browsers.row(id).profile_path, "fixture.txt");

describe("reusable saved profiles", () => {
  before(async () => { ctx = await startTestServer(); });
  afterEach(async () => {
    delete process.env.TALLYLAMP_MAX_BROWSERS;
    for (const row of ctx.browsers.list()) if (ctx.browsers.runtime(row.id)) await ctx.browsers.stop(row.id);
  });
  after(async () => ctx.close());

  it("reserves pending clone capacity and protects its source until the complete copy is published", async () => {
    const source = await create("Async source");
    writeFileSync(marker(source.id), "complete snapshot");
    const saved = await ctx.browsers.snapshotSeed(source.id, "Async seed", admin);
    const owner = createAgent({ name: "Clone owner", maxBrowsers: 1, scopes: [...DEFAULT_AGENT_SCOPES, "seed:use"] });
    const manager = ctx.browsers as unknown as { copyProfile: (from: string, to: string) => Promise<void> };
    const original = manager.copyProfile;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    manager.copyProfile = async (from, to) => { await gate; await original.call(ctx.browsers, from, to); };
    const copying = ctx.browsers.create({ principal: owner.agent, via: "mcp", seedId: saved.id, name: "Async copy" });
    try {
      assert.equal(ctx.browsers.list({ ownerType: "agent", ownerId: owner.agent.id }).length, 0, "a partial profile is never visible");
      await assert.rejects(ctx.browsers.create({ principal: owner.agent, via: "mcp", seedId: saved.id }), /max browsers/);
      await assert.rejects(ctx.browsers.deleteSeed(saved.id, "Async seed", admin), /being copied/);
      await assert.rejects(ctx.browsers.snapshotSeed(source.id, "New snapshot", admin, { seedId: saved.id }), /being copied/);
      assert.throws(() => ctx.browsers.editSeedSite(saved.id, { origin: "https://example.com", state: "expected" }, admin), /being copied/);
      await assert.rejects(ctx.browsers.withExport([], async () => undefined), /busy/);
      release();
      const row = await copying;
      assert.equal(readFileSync(marker(row.id), "utf8"), "complete snapshot");
    } finally { release(); await copying.catch(() => undefined); manager.copyProfile = original; }
  });

  it("cleans a failed asynchronous clone and releases the owner's reservation", async () => {
    const source = await create("Clone failure source");
    const saved = await ctx.browsers.snapshotSeed(source.id, "Clone failure seed", admin);
    const owner = createAgent({ name: "Failed clone owner", maxBrowsers: 1, scopes: [...DEFAULT_AGENT_SCOPES, "seed:use"] });
    const manager = ctx.browsers as unknown as { copyProfile: (from: string, to: string) => Promise<void> };
    const original = manager.copyProfile;
    let destination = "";
    manager.copyProfile = async (_from, to) => { destination = to; writeFileSync(path.join(to, "partial"), "partial"); throw new Error("clone fixture failure"); };
    try {
      await assert.rejects(ctx.browsers.create({ principal: owner.agent, via: "mcp", seedId: saved.id }), /clone fixture failure/);
      assert.equal(existsSync(destination), false);
      assert.equal(ctx.browsers.list({ ownerType: "agent", ownerId: owner.agent.id }).length, 0);
    } finally { manager.copyProfile = original; }
    const row = await ctx.browsers.create({ principal: owner.agent, via: "mcp", seedId: saved.id });
    assert.ok(row.id, "a failed clone does not consume a browser slot");
  });

  it("saves a running source, resumes it, and clones independent profiles with metadata and site inventory", async () => {
    const source = (await create("Source"));
    writeFileSync(marker(source.id), "original");
    await ctx.browsers.ensureRunning(source.id);
    reportSiteAccess(source.id, { origin: "https://example.com", state: "confirmed" }, admin);
    const response = await json(`${ctx.url}/api/v1/seeds`, {
      method: "POST", headers: { Cookie: ctx.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ browserId: source.id, name: "Reusable research", metadata: { project: "Research", purpose: "References" } }),
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    const { seed } = response.body as { seed: { id: string; resumed: boolean } };
    assert.equal(seed.resumed, true);
    assert.ok(ctx.browsers.runtime(source.id));
    const first = (await create("First", seed.id));
    const second = (await create("Second", seed.id));
    assert.notEqual(first.profile_path, second.profile_path);
    assert.deepEqual(JSON.parse(first.metadata_json), { project: "Research", purpose: "References" });
    assert.equal(first.persistent, 1);
    assert.equal(listSiteAccess(first.id)[0].state, "expected");
    writeFileSync(marker(first.id), "first browser only");
    assert.equal(readFileSync(marker(second.id), "utf8"), "original");
    assert.equal(readFileSync(marker(source.id), "utf8"), "original");
    assert.equal(readFileSync(path.join(ctx.browsers.listSeeds().find(s => s.id === seed.id)!.path, "fixture.txt"), "utf8"), "original");
  });

  it("copies logins and not downloads, which earlier releases kept in the same place", async () => {
    const source = await create("Had downloads");
    writeFileSync(marker(source.id), "logins");
    const download = (profile: string) => path.join(profile, "Downloads", "statement.pdf");
    const put = (profile: string) => { mkdirSync(path.dirname(download(profile))); writeFileSync(download(profile), "private"); };
    put(ctx.browsers.row(source.id).profile_path);
    const saved = await ctx.browsers.snapshotSeed(source.id, "Logins only", admin);
    assert.equal(existsSync(download(saved.path)), false);
    assert.ok(existsSync(download(ctx.browsers.row(source.id).profile_path)), "the browser still has them, for its next start to bring over");

    put(saved.path); // as in one that an earlier release saved
    const copy = await create("Made from it", saved.id);
    assert.equal(readFileSync(marker(copy.id), "utf8"), "logins");
    assert.equal(existsSync(path.dirname(download(ctx.browsers.row(copy.id).profile_path))), false);
  });

  it("refreshes site observations before a running browser is snapshotted", async () => {
    const source = (await create("Just signed in"));
    await ctx.browsers.ensureRunning(source.id);
    const manager = ctx.browsers as unknown as { siteDetector: { scan: (id: string, pages: unknown[], running: () => boolean, force?: boolean) => Promise<void> } };
    const original = manager.siteDetector.scan;
    manager.siteDetector.scan = async (id, _pages, running, force) => {
      if (!force) return;
      assert.equal(force, true);
      assert.equal(running(), true, "detection must run before Chrome stops");
      reportSiteAccess(id, { origin: "https://www.google.com", name: "Google", state: "confirmed" }, admin);
    };
    try {
      const saved = await ctx.browsers.snapshotSeed(source.id, "Fresh sign-in", admin);
      assert.equal(ctx.browsers.listSeeds().find(s => s.id === saved.id)?.signedInSites[0].name, "Google");
    } finally { manager.siteDetector.scan = original; }
  });

  it("updating a saved profile changes future copies only and keeps its id", async () => {
    const source = (await create("Update source"));
    writeFileSync(marker(source.id), "v1");
    const saved = await ctx.browsers.snapshotSeed(source.id, "Version one", admin);
    assert.equal(saved.resumed, false);
    assert.equal(ctx.browsers.runtime(source.id), undefined);
    const oldCopy = (await create("Old copy", saved.id));
    writeFileSync(marker(source.id), "v2");
    const update = await json(`${ctx.url}/api/v1/seeds/${saved.id}`, {
      method: "PUT", headers: { Cookie: ctx.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ browserId: source.id, name: "Version two", metadata: { project: "Updated" } }),
    });
    assert.equal(update.status, 200, JSON.stringify(update.body));
    assert.equal((update.body as { seed: { id: string } }).seed.id, saved.id);
    const newCopy = (await create("New copy", saved.id));
    assert.equal(readFileSync(marker(oldCopy.id), "utf8"), "v1");
    assert.equal(readFileSync(marker(newCopy.id), "utf8"), "v2");
    assert.deepEqual(JSON.parse(newCopy.metadata_json), { project: "Updated" });
    assert.equal(existsSync(saved.path), false, "old snapshot is cleaned up after publication");
  });

  it("reserves the resume slot, refuses conflicting lifecycle operations, and publishes nothing on copy failure", async () => {
    const source = (await create("Failure source"));
    await ctx.browsers.ensureRunning(source.id);
    process.env.TALLYLAMP_MAX_BROWSERS = "1";
    const before = ctx.browsers.listSeeds().length;
    const manager = ctx.browsers as unknown as { copyProfile: (from: string, to: string) => Promise<void> };
    const original = manager.copyProfile;
    let release!: () => void;
    let entered!: () => void;
    const copying = new Promise<void>(resolve => { entered = resolve; });
    manager.copyProfile = async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); throw new Error("fixture copy failure"); };
    const save = ctx.browsers.snapshotSeed(source.id, "Failed snapshot", admin);
    try {
      await copying;
      await assert.rejects(ctx.browsers.ensureRunning(source.id), /being saved/);
      await assert.rejects(ctx.browsers.stop(source.id), /being saved/);
      await assert.rejects(ctx.browsers.destroy(source.id, admin), /being saved/);
      await assert.rejects(ctx.browsers.snapshotSeed(source.id, "Duplicate", admin), /busy/);
      const intruder = (await create("Other start"));
      await assert.rejects(ctx.browsers.ensureRunning(intruder.id), /fleet is full/);
      release();
      await assert.rejects(save, /fixture copy failure/);
      assert.ok(ctx.browsers.runtime(source.id), "source resumes even when copying fails");
      assert.equal(ctx.browsers.listSeeds().length, before);
    } finally { release?.(); manager.copyProfile = original; }
  });

  it("requires explicit write authorization to publish or overwrite saved authenticated profiles", async () => {
    const source = (await create("Private source"));
    const response = await json(`${ctx.url}/api/v1/seeds`, {
      method: "POST", headers: { Authorization: `Bearer ${ctx.agentToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ browserId: source.id, name: "Unauthorized" }),
    });
    assert.equal(response.status, 403);
    await assert.rejects(ctx.browsers.snapshotSeed(source.id, "", admin), /profile name/);
    await assert.rejects(ctx.browsers.snapshotSeed(source.id, "Missing", admin, { seedId: "missing" }), /not found/);
  });

  it("lets an authorized agent update a loaded shared profile, but refuses unrelated IDs and human control", async () => {
    const sharedSource = (await create("Shared source"));
    const shared = await ctx.browsers.snapshotSeed(sharedSource.id, "Shared", admin);
    const other = await ctx.browsers.snapshotSeed(sharedSource.id, "Other", admin);
    const writer = createAgent({ name: "Writer", scopes: [...DEFAULT_AGENT_SCOPES, "seed:use", "seed:write"] });
    const loaded = (await ctx.browsers.create({ principal: writer.agent, via: "mcp", seedId: shared.id }));
    const update = await ctx.browsers.saveProfile(loaded.id, writer.agent, { updateOnly: true });
    assert.equal(update.profile.id, shared.id);
    await assert.rejects(ctx.browsers.saveProfile(loaded.id, writer.agent, { profileId: other.id, updateOnly: true }), /only the saved profile linked/);
    ctx.browsers.acquireControl(loaded.id, "human", "admin", true);
    await assert.rejects(ctx.browsers.saveProfile(loaded.id, writer.agent), /human/i);
  });

  it("does not allow an agent to export a borrowed browser, even with profile write permission", async () => {
    const owner = createAgent({ name: "Owner", scopes: [...DEFAULT_AGENT_SCOPES, "browser:lend"] });
    const borrower = createAgent({ name: "Borrower", scopes: [...DEFAULT_AGENT_SCOPES, "browser:borrow", "seed:write"] });
    const source = (await ctx.browsers.create({ principal: owner.agent, via: "mcp" }));
    const pending = requestBrowser(ctx.browsers, borrower.agent, { browserId: source.id });
    assert.equal(pending.state, "pending");
    await answerRequest(ctx.browsers, owner.agent, { requestId: pending.requestId!, decision: "grant" });
    ctx.browsers.assertAccess(borrower.agent, source, "control");
    await assert.rejects(ctx.browsers.saveProfile(source.id, borrower.agent), /borrowed browsers cannot be copied/);
  });

  it("deletes only the confirmed snapshot and detaches save targets without falling back to an older profile", async () => {
    const source = (await create("Delete source"));
    writeFileSync(marker(source.id), "kept browser data");
    reportSiteAccess(source.id, { origin: "https://example.com", state: "confirmed" }, admin);
    const older = await ctx.browsers.snapshotSeed(source.id, "Older", admin);
    const saved = await ctx.browsers.snapshotSeed(source.id, "Delete me", admin);
    const copy = (await create("Existing copy", saved.id));
    await ctx.browsers.ensureRunning(copy.id);
    const response = await json(`${ctx.url}/api/v1/seeds/${saved.id}`, {
      method: "DELETE", headers: { Cookie: ctx.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ confirmName: "Delete me" }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { deleted: true, cleanupPending: false });
    assert.equal(existsSync(saved.path), false);
    assert.equal(existsSync(older.path), true);
    assert.equal(ctx.browsers.linkedProfile(source.id), null, "must not silently target Older after deletion");
    assert.equal(ctx.browsers.linkedProfile(copy.id), null);
    assert.ok(ctx.browsers.runtime(copy.id), "existing Chrome is not stopped");
    assert.equal(readFileSync(marker(copy.id), "utf8"), "kept browser data");
    assert.equal(readFileSync(marker(source.id), "utf8"), "kept browser data");
    assert.equal(listSiteAccess(copy.id).length, 1);
    await assert.rejects(create("Cannot reload deleted", saved.id), /not found/);
    assert.equal(getDb().prepare(`SELECT 1 FROM seed_site_access WHERE seed_id = ?`).get(saved.id), undefined);
  });

  it("requires current-name confirmation and administrator access before deletion", async () => {
    const saved = await ctx.browsers.snapshotSeed((await create("Confirmation source")).id, "Confirm this", admin);
    for (const confirmName of [undefined, "Old name"]) {
      const response = await json(`${ctx.url}/api/v1/seeds/${saved.id}`, {
        method: "DELETE", headers: { Cookie: ctx.cookie, "Content-Type": "application/json" }, body: JSON.stringify({ confirmName }),
      });
      assert.equal(response.status, 400);
    }
    const writer = createAgent({ name: "No deletion", scopes: [...DEFAULT_AGENT_SCOPES, "seed:use", "seed:write"] });
    const denied = await json(`${ctx.url}/api/v1/seeds/${saved.id}`, {
      method: "DELETE", headers: { Authorization: `Bearer ${writer.token}`, "Content-Type": "application/json" }, body: JSON.stringify({ confirmName: "Confirm this" }),
    });
    assert.equal(denied.status, 403);
    assert.equal(existsSync(saved.path), true);
    assert.ok(ctx.browsers.listSeeds().some(s => s.id === saved.id));
  });

  it("keeps failed disk cleanup durable and retries it without restoring the deleted profile", async () => {
    const saved = await ctx.browsers.snapshotSeed((await create("Cleanup source")).id, "Cleanup", admin);
    const manager = ctx.browsers as unknown as { removeSnapshot: (file: string) => Promise<void> };
    const original = manager.removeSnapshot;
    manager.removeSnapshot = async () => { throw new Error("fixture disk failure"); };
    try {
      assert.deepEqual(await ctx.browsers.deleteSeed(saved.id, "Cleanup", admin), { deleted: true, cleanupPending: true });
      assert.ok(!ctx.browsers.listSeeds().some(s => s.id === saved.id));
      assert.ok(getDb().prepare(`SELECT 1 FROM deleted_profile_snapshots WHERE id = ?`).get(saved.id));
    } finally { manager.removeSnapshot = original; }
    await ctx.browsers.cleanupDeletedProfiles();
    assert.equal(existsSync(saved.path), false);
    assert.equal(getDb().prepare(`SELECT 1 FROM deleted_profile_snapshots WHERE id = ?`).get(saved.id), undefined);
  });

  it("refuses deletion while the same profile is being updated", async () => {
    const source = (await create("Concurrent source"));
    const saved = await ctx.browsers.snapshotSeed(source.id, "Concurrent", admin);
    const manager = ctx.browsers as unknown as { copyProfile: (from: string, to: string) => Promise<void> };
    const original = manager.copyProfile;
    let release!: () => void;
    let entered!: () => void;
    const copying = new Promise<void>(resolve => { entered = resolve; });
    manager.copyProfile = async (from, to) => { entered(); await new Promise<void>(resolve => { release = resolve; }); await original.call(ctx.browsers, from, to); };
    const saving = ctx.browsers.snapshotSeed(source.id, "Concurrent", admin, { seedId: saved.id });
    try {
      await copying;
      await assert.rejects(ctx.browsers.deleteSeed(saved.id, "Concurrent", admin), /being updated/);
      assert.ok(ctx.browsers.listSeeds().some(s => s.id === saved.id));
    } finally { release(); await saving; manager.copyProfile = original; }
  });
});
