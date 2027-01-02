import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { keepDownloadsIn } from "../src/chrome.js";

describe("where a browser saves its downloads", () => {
  const setup = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tallylamp-downloads-"));
    const profile = path.join(dir, "profile");
    const files = path.join(dir, "files");
    const preferences = path.join(profile, "Default", "Preferences");
    mkdirSync(path.dirname(preferences), { recursive: true });
    return { dir, profile, files, preferences, read: () => JSON.parse(readFileSync(preferences, "utf8")), done: () => rmSync(dir, { recursive: true, force: true }) };
  };

  it("says so in the profile's preferences, and changes nothing else in them", async () => {
    const t = setup();
    // 1.0 has to stay 1.0: Chrome reads a 1 as another type and drops the preference.
    writeFileSync(t.preferences, '{"download":{"prompt_for_download":true},"zoom":1.0,"id":13370000000000000001,"name":"ü","on":[true,null]}');
    await keepDownloadsIn(t.files, t.profile);
    assert.deepEqual(t.read().download, { prompt_for_download: true, default_directory: t.files });
    assert.deepEqual([t.read().savefile, t.read().selectfile], [{ default_directory: t.files }, { last_directory: t.files }]);
    const text = readFileSync(t.preferences, "utf8");
    assert.ok(text.includes('"zoom":1.0,"id":13370000000000000001,"name":"ü","on":[true,null]'), text);
    assert.equal(statSync(t.preferences).mode & 0o777, 0o600);
    const before = statSync(t.preferences).ino;
    await keepDownloadsIn(t.files, t.profile);
    assert.equal(statSync(t.preferences).ino, before, "left alone once it is right");
    await keepDownloadsIn(path.join(t.dir, "moved"), t.profile);
    assert.equal(t.read().download.default_directory, path.join(t.dir, "moved"), "and right again after a move to another host");
    t.done();
  });

  it("works for a profile Chrome has never opened, and leaves one it cannot read to Chrome", async () => {
    const t = setup();
    rmSync(t.profile, { recursive: true });
    await keepDownloadsIn(t.files, t.profile);
    assert.equal(t.read().download.default_directory, t.files);
    writeFileSync(t.preferences, "{broken");
    await keepDownloadsIn(t.files, t.profile);
    assert.equal(readFileSync(t.preferences, "utf8"), "{broken");
    t.done();
  });

  it("brings over what earlier versions saved inside the profile", async () => {
    const t = setup();
    const old = path.join(t.profile, "Downloads");
    mkdirSync(path.join(old, "a folder"), { recursive: true });
    mkdirSync(t.files);
    const long = `${"x".repeat(230)}.pdf`;
    for (const name of ["report.pdf", "same.txt", long]) writeFileSync(path.join(old, name), name);
    utimesSync(path.join(old, "report.pdf"), 1_700_000_000, 1_700_000_000);
    const unfinished = ["Unconfirmed 7.crdownload", ".com.google.Chrome.a1B2c3", "export.csv.crswap", "export.csv", "kept.txt.crswap"].sort();
    for (const name of unfinished) writeFileSync(path.join(old, name), name === "export.csv" ? "" : "half");
    writeFileSync(path.join(old, "kept.txt"), "whole until a page is done changing it");
    writeFileSync(path.join(t.files, "same.txt"), "already here");
    await keepDownloadsIn(t.files, t.profile);
    assert.deepEqual(readdirSync(t.files).sort(), ["a folder", "kept.txt", "report.pdf", "same (1).txt", "same.txt", long].sort());
    assert.equal(readFileSync(path.join(t.files, "same.txt"), "utf8"), "already here");
    assert.equal(statSync(path.join(t.files, "report.pdf")).mtimeMs, 1_700_000_000_000);
    assert.deepEqual(readdirSync(old).sort(), unfinished, "Chrome may still go on with one");
    for (const name of unfinished) rmSync(path.join(old, name));
    await keepDownloadsIn(t.files, t.profile);
    assert.equal(existsSync(old), false);
    t.done();
  });
});
