import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { cleanupStaleSessionMappings, cleanupStaleTempFiles, cleanupSupersededSessionMappings, cleanupSupersededStatusFiles, ensureDirectory, writeAtomic } from "../src/domain/atomic-write.ts";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "pi-tmux-session-map-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("writeAtomic writes final content and cleans temp files", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "status.json");

    await writeAtomic(file, "one\n", 0o600);
    await writeAtomic(file, "two\n", 0o600);

    assert.equal(await readFile(file, "utf8"), "two\n");
    const entries = await readdir(dir);
    assert.deepEqual(entries, ["status.json"]);
  });
});

test("concurrent writeAtomic calls use unique temp files", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "status.json");

    await Promise.all([
      writeAtomic(file, "one\n", 0o600),
      writeAtomic(file, "two\n", 0o600),
      writeAtomic(file, "three\n", 0o600),
    ]);

    const finalContent = await readFile(file, "utf8");
    assert.ok(["one\n", "two\n", "three\n"].includes(finalContent));
    const entries = await readdir(dir);
    assert.deepEqual(entries, ["status.json"]);
  });
});

test("cleanupStaleTempFiles removes only old temp files", async () => {
  await withTempDir(async (dir) => {
    const oldTemp = join(dir, "status.json.tmp-1");
    const freshTemp = join(dir, "status.json.tmp-2");
    const normal = join(dir, "status.json");
    await writeFile(oldTemp, "old");
    await writeFile(freshTemp, "fresh");
    await writeFile(normal, "normal");
    const oldDate = new Date(1000);
    await utimes(oldTemp, oldDate, oldDate);

    const result = await cleanupStaleTempFiles(dir, 5000, 10000);

    assert.equal(result.scanned, 2);
    assert.equal(result.removed, 1);
    assert.deepEqual((await readdir(dir)).sort(), ["status.json", "status.json.tmp-2"]);
  });
});

test("cleanupSupersededStatusFiles removes older status files for the same pane id", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "old.json"), JSON.stringify({ pane_id: "%22", state: "working" }));
    await writeFile(join(dir, "current.json"), JSON.stringify({ pane_id: "%22", state: "done" }));
    await writeFile(join(dir, "other-pane.json"), JSON.stringify({ pane_id: "%23", state: "working" }));
    await writeFile(join(dir, "broken.json"), "not json");

    const result = await cleanupSupersededStatusFiles(dir, "current.json", "%22");

    assert.equal(result.scanned, 3);
    assert.equal(result.removed, 1);
    assert.deepEqual((await readdir(dir)).sort(), ["broken.json", "current.json", "other-pane.json"]);
  });
});

test("cleanupSupersededSessionMappings removes other mappings pointing at the same session file", async () => {
  await withTempDir(async (dir) => {
    const target = join(dir, "session-019f272f.jsonl");
    // Same live session reached under an old key name and a legacy filename.
    await writeFile(join(dir, "tws_a_progress_1.0-hash.session"), `${JSON.stringify({ schema: 3, paneKey: "a:1.0", paneId: "%22", tmuxServerPid: "89538", sessionFile: target, sessionId: "id", cwd: dir, sessionName: null, updatedAtMs: 1 })}\n`);
    await writeFile(join(dir, "tws_a_notification_1.0.session"), `${target}\n`);
    await writeFile(join(dir, "tws_a_notification_1.0-old.session"), `${target}\n`);
    // Unrelated session must survive.
    await writeFile(join(dir, "tws_b_other_1.0-hash.session"), `${join(dir, "other.jsonl")}\n`);

    const result = await cleanupSupersededSessionMappings(dir, "tws_a_progress_1.0-hash.session", target, { paneId: "%22", tmuxServerPid: "89538" });

    assert.equal(result.scanned, 3);
    assert.equal(result.removed, 2);
    assert.deepEqual((await readdir(dir)).sort(), [
      "tws_a_progress_1.0-hash.session",
      "tws_b_other_1.0-hash.session",
    ]);
  });
});

test("cleanupSupersededSessionMappings removes an old key for the same stable pane id", async () => {
  await withTempDir(async (dir) => {
    const current = "current.session";
    const alias = "pane-id.session";
    const oldKey = "old-key.session";
    const target = join(dir, "session.jsonl");
    const currentMapping = JSON.stringify({ schema: 3, paneKey: "work:3.0", paneId: "%42", tmuxServerPid: "89538", sessionFile: target, sessionId: "id", cwd: dir, sessionName: null, updatedAtMs: 3 });
    const oldMapping = JSON.stringify({ schema: 3, paneKey: "work:2.0", paneId: "%42", tmuxServerPid: "89538", sessionFile: join(dir, "old.jsonl"), sessionId: "old", cwd: dir, sessionName: null, updatedAtMs: 1 });
    await writeFile(join(dir, current), `${currentMapping}\n`);
    await writeFile(join(dir, alias), `${currentMapping}\n`);
    await writeFile(join(dir, oldKey), `${oldMapping}\n`);

    const result = await cleanupSupersededSessionMappings(dir, [current, alias], target, { paneId: "%42", tmuxServerPid: "89538" });

    assert.equal(result.removed, 1);
    assert.deepEqual((await readdir(dir)).sort(), [alias, current].sort());
  });
});

test("cleanupStaleSessionMappings removes only old mappings with missing target session files", async () => {
  await withTempDir(async (dir) => {
    const liveTarget = join(dir, "live-session.jsonl");
    const oldLiveMapping = join(dir, "old-live.session");
    const oldMissingMapping = join(dir, "old-missing.session");
    const freshMissingMapping = join(dir, "fresh-missing.session");
    const status = join(dir, "status.json");
    await writeFile(liveTarget, "session");
    await writeFile(oldLiveMapping, `${JSON.stringify({ schema: 2, paneKey: "live:1.0", sessionFile: liveTarget, sessionId: "id", cwd: dir, sessionName: null, updatedAtMs: 1 })}\n`);
    await writeFile(oldMissingMapping, `${join(dir, "missing-session.jsonl")}\n`);
    await writeFile(freshMissingMapping, `${join(dir, "missing-fresh-session.jsonl")}\n`);
    await writeFile(status, "status");
    const oldDate = new Date(1000);
    await utimes(oldLiveMapping, oldDate, oldDate);
    await utimes(oldMissingMapping, oldDate, oldDate);

    const result = await cleanupStaleSessionMappings(dir, 5000, 10000);

    assert.equal(result.scanned, 3);
    assert.equal(result.removed, 1);
    assert.deepEqual((await readdir(dir)).sort(), [
      "fresh-missing.session",
      "live-session.jsonl",
      "old-live.session",
      "status.json",
    ]);
  });
});

test("cleanupStaleSessionMappings prunes dead-server aliases and >30d dead-server mappings even when JSONL still exists", async () => {
  await withTempDir(async (dir) => {
    const liveTarget = join(dir, "archived-session.jsonl");
    await writeFile(liveTarget, "session");
    const deadAliasOld = join(dir, "pane-id-_1-dead.session");
    const deadAliasFresh = join(dir, "pane-id-_2-fresh.session");
    const liveAliasOld = join(dir, "pane-id-_3-live.session");
    const deadKeyOld = join(dir, "work_1.0-dead.session");
    const liveKeyOld = join(dir, "work_2.0-live.session");

    const makeMapping = (paneKey: string, paneId: string, tmuxServerPid: string) =>
      `${JSON.stringify({ schema: 3, paneKey, paneId, tmuxServerPid, sessionFile: liveTarget, sessionId: "id", cwd: dir, sessionName: null, updatedAtMs: 1 })}\n`;

    await writeFile(deadAliasOld, makeMapping("old:1.0", "%1", "11111"));
    await writeFile(deadAliasFresh, makeMapping("old:2.0", "%2", "11111"));
    await writeFile(liveAliasOld, makeMapping("cur:1.0", "%3", "22222"));
    await writeFile(deadKeyOld, makeMapping("old:1.0", "%1", "11111"));
    await writeFile(liveKeyOld, makeMapping("cur:2.0", "%4", "22222"));

    const nowMs = 40 * 24 * 60 * 60 * 1000;
    const twoHoursAgo = new Date(nowMs - 2 * 60 * 60 * 1000);
    const fiveMinAgo = new Date(nowMs - 5 * 60 * 1000);
    const thirtyFiveDaysAgo = new Date(nowMs - 35 * 24 * 60 * 60 * 1000);
    await utimes(deadAliasOld, twoHoursAgo, twoHoursAgo);
    await utimes(deadAliasFresh, fiveMinAgo, fiveMinAgo);
    await utimes(liveAliasOld, thirtyFiveDaysAgo, thirtyFiveDaysAgo);
    await utimes(deadKeyOld, thirtyFiveDaysAgo, thirtyFiveDaysAgo);
    await utimes(liveKeyOld, thirtyFiveDaysAgo, thirtyFiveDaysAgo);

    const result = await cleanupStaleSessionMappings(dir, 30 * 24 * 60 * 60 * 1000, nowMs, {
      liveTmuxServerPid: "22222",
      isServerAlive: (pid) => pid === "22222",
      paneIdAliasMaxAgeMs: 60 * 60 * 1000,
    });

    assert.equal(result.removed, 2);
    assert.deepEqual((await readdir(dir)).sort(), [
      "archived-session.jsonl",
      "pane-id-_2-fresh.session",
      "pane-id-_3-live.session",
      "work_2.0-live.session",
    ]);
  });
});

test("ensureDirectory creates nested private directory", async () => {
  await withTempDir(async (dir) => {
    const nested = join(dir, "a", "b");
    await ensureDirectory(nested);
    await writeFile(join(nested, "ok"), "ok");
    assert.equal(await readFile(join(nested, "ok"), "utf8"), "ok");
  });
});
