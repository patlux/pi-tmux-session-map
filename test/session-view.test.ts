import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import { loadExtensionHarness } from "./support/extension-harness.ts";

const harness = await loadExtensionHarness();
after(() => harness.cleanup());

const levelMap = { off: null, minimal: null, xhigh: "xhigh", max: "max" };
const reasoning = { provider: "homelab", id: "opus", reasoning: true, thinkingLevelMap: levelMap };

async function publishedLevels(id: string, model: Record<string, unknown>): Promise<unknown> {
  const handlers = harness.loadExtension();
  const session = harness.session(id);
  await handlers.session_start!({ type: "session_start", reason: "startup" }, { ...session.ctx, model });
  const dir = join(harness.root, "tws", "pi-session");
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      for (const name of readdirSync(dir).filter((entry) => entry.endsWith(".json"))) {
        const view = JSON.parse(readFileSync(join(dir, name), "utf8"));
        if (view.session_id === id) return view.levels;
      }
    } catch {
      // Not written yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`no session view for ${id}`);
}

test("the session view names the levels Pi accepts for the current model", async () => {
  assert.deepEqual(await publishedLevels("reasoning", reasoning), ["low", "medium", "high", "xhigh", "max"]);
});

test("a model that does not reason has no levels", async () => {
  assert.equal(await publishedLevels("plain", { provider: "llama.cpp", id: "qwen", reasoning: false }), null);
});
