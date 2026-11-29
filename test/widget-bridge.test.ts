import assert from "node:assert/strict";
import { test } from "node:test";

import { extractWidgetLine, installWidgetBridge } from "../src/domain/widget-bridge.ts";

test("extractWidgetLine strips ANSI codes and returns the first non-empty line", () => {
  assert.equal(extractWidgetLine(["", "\x1b[33mZiel: Chat-Parität\x1b[0m", "zweite Zeile"]), "Ziel: Chat-Parität");
  assert.equal(extractWidgetLine([]), null);
  assert.equal(extractWidgetLine(() => undefined), null);
});

test("installWidgetBridge mirrors widgets by priority, forwards calls and wraps once", () => {
  const calls: Array<{ key: string; content: unknown }> = [];
  const ui = {
    setWidget(key: string, content: unknown) {
      calls.push({ key, content });
    },
  };
  const emitted: Array<string | null> = [];
  assert.equal(installWidgetBridge(ui, (task) => emitted.push(task)), true);
  assert.equal(installWidgetBridge(ui, (task) => emitted.push(task)), false);

  ui.setWidget("session-recap", ["\x1b[2mAufgabe: Diffs verbessern\x1b[0m"]);
  ui.setWidget("pi-goal", ["Ziel aktiv · 250k / 1M"]);
  ui.setWidget("pi-goal", undefined);
  ui.setWidget("session-recap", undefined);

  assert.equal(calls.length, 4);
  assert.deepEqual(emitted, [
    "Aufgabe: Diffs verbessern",
    "Ziel aktiv · 250k / 1M",
    "Aufgabe: Diffs verbessern",
    null,
  ]);
});
