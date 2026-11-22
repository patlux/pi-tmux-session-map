import assert from "node:assert/strict";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { loadExtensionHarness } from "./support/extension-harness.ts";

const harness = await loadExtensionHarness();
after(() => harness.cleanup());

const stateDir = join(harness.root, "state");
mkdirSync(stateDir);

function staleMapping(name: string): string {
  const path = join(stateDir, `${name}.session`);
  writeFileSync(path, `${join(harness.root, "missing.jsonl")}\n`);
  const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
  utimesSync(path, old, old);
  return path;
}

test("publishes pane status before cleaning up old mappings", async () => {
  const path = staleMapping("stale-background");
  const session = harness.session("maintenance");
  const handlers = harness.loadExtension();
  try {
    await handlers.session_start!({ reason: "startup" }, session.ctx);
    assert.ok(existsSync(path), "session_start must not scan or remove old mappings");
    assert.equal(harness.readStatusFor(session.id).session_id, session.id);
    const deadline = Date.now() + 5000;
    while (existsSync(path) && Date.now() < deadline) await sleep(20);
    assert.equal(existsSync(path), false, "deferred cleanup should still remove stale mappings");
  } finally {
    await handlers.session_shutdown!({ reason: "quit" }, session.ctx);
  }
});

test("does not repeat maintenance when another startup claimed the hour", async () => {
  const hour = Math.floor(Date.now() / (60 * 60 * 1000));
  // Also claim the next hour so the test is independent of wall-clock boundaries.
  for (const bucket of [hour, hour + 1]) {
    writeFileSync(join(stateDir, `.maintenance.tmp-${bucket}`), "");
  }
  const path = staleMapping("stale-after-claim");
  const session = harness.session("claimed-maintenance");
  const handlers = harness.loadExtension();
  try {
    await handlers.session_start!({ reason: "startup" }, session.ctx);
    await sleep(1250);
    assert.ok(existsSync(path), "a second startup should not repeat the scan");
  } finally {
    await handlers.session_shutdown!({ reason: "quit" }, session.ctx);
  }
});
