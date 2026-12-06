import assert from "node:assert/strict";
import { test } from "node:test";

import { extractWidgetLine, hasActiveBackgroundActivity, installUiBridge, installWidgetBridge, type LiveStatus } from "../src/domain/widget-bridge.ts";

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

test("installUiBridge mirrors component-factory widgets without double instantiation, setStatus and notify", () => {
  let factoryCalls = 0;
  let widgetChanged = 0;
  const statusesLog: LiveStatus[][] = [];
  const notices: Array<{ level: string; text: string }> = [];
  let mountedFactory: ((tui: unknown, theme: unknown) => unknown) | undefined;

  const ui = {
    setWidget(_key: string, content: unknown) {
      if (typeof content === "function") {
        mountedFactory = (...args: unknown[]) => content(...args);
      }
    },
    setStatus(_key: string, _text: unknown) {},
    notify(_msg: string, _level?: string) {},
  };

  const handle = installUiBridge(ui, () => undefined, {
    onWidgetsChanged: () => {
      widgetChanged += 1;
    },
    onStatusesChanged: (statuses) => {
      statusesLog.push(statuses);
    },
    onNotice: (level, text) => {
      notices.push({ level, text });
    },
  });
  assert.equal(handle.installed, true);

  let lines = ["\x1b[1mAntigravity\x1b[0m · 1 background task", " ⠋ task-1  build  0:12"];
  let disposed = false;
  ui.setWidget("antigravity-background", () => {
    factoryCalls += 1;
    return {
      render: () => lines,
      dispose: () => {
        disposed = true;
      },
    };
  });
  // Factory must not be invoked by the bridge before Pi mounts it.
  assert.equal(factoryCalls, 0);
  assert.equal(handle.hasWidgets(), true);
  assert.deepEqual(handle.sampleWidgets(), []);

  const component = mountedFactory?.({}, {});
  assert.equal(factoryCalls, 1);
  assert.deepEqual(handle.sampleWidgets(), [
    {
      key: "antigravity-background",
      lines: ["Antigravity · 1 background task", "⠋ task-1 build 0:12"],
    },
  ]);

  // Dynamic updates inside the live component are picked up on the next sample.
  lines = ["Antigravity · working on its own", " ⠙ 3 tool calls → read_file"];
  assert.deepEqual(handle.sampleWidgets(), [
    {
      key: "antigravity-background",
      lines: ["Antigravity · working on its own", "⠙ 3 tool calls → read_file"],
    },
  ]);

  if (component && typeof component === "object" && "dispose" in component && typeof component.dispose === "function") {
    component.dispose();
  }
  assert.equal(disposed, true);
  assert.deepEqual(handle.sampleWidgets(), []);

  ui.setStatus("antigravity-background", "\x1b[33magy ⚙ on its own\x1b[0m");
  ui.setStatus("precompact", "precompact: ready");
  ui.setStatus("antigravity-background", undefined);
  assert.deepEqual(statusesLog.at(-1), [{ key: "precompact", text: "precompact: ready" }]);

  ui.notify("\x1b[33m1 background subagent running\x1b[0m", "warning");
  assert.deepEqual(notices, [{ level: "warning", text: "1 background subagent running" }]);
  assert.ok(widgetChanged >= 3);
});

test("hasActiveBackgroundActivity detects Antigravity tasks/statuses and ignores idle widgets", () => {
  assert.equal(
    hasActiveBackgroundActivity(
      [{ key: "session-recap", lines: ["Aufgabe Stand?"] }],
      [{ key: "precompact", text: "precompact: idle" }],
    ),
    false,
  );
  assert.equal(
    hasActiveBackgroundActivity(
      [
        {
          key: "antigravity-background",
          lines: ["Antigravity · 1 background task", "⠋ task-4788 Merge profraw 9:54"],
        },
      ],
      [],
    ),
    true,
  );
  assert.equal(
    hasActiveBackgroundActivity([], [{ key: "antigravity-background", text: "agy ⏳ 1" }]),
    true,
  );
  assert.equal(
    hasActiveBackgroundActivity([], [{ key: "antigravity-background", text: "agy ⚙ on its own" }]),
    true,
  );
  assert.equal(
    hasActiveBackgroundActivity([{ key: "antigravity-background", lines: [] }], []),
    false,
  );
});

test("hasActiveBackgroundActivity ignores passive recap, precompact and session-id mirrors", () => {
  assert.equal(
    hasActiveBackgroundActivity(
      [{ key: "session-recap", lines: ["Aufgabe ok kannst du prüfen ob alles noch läuft"] }],
      [],
    ),
    false,
  );
  assert.equal(
    hasActiveBackgroundActivity(
      [{ key: "session-recap", lines: ["Aufgabe fix running subagent ⏳"] }],
      [
        { key: "session-recap", text: "Rückblick läuft" },
        { key: "precompact", text: "precompact: running" },
        { key: "session-id", text: "session-working-1" },
      ],
    ),
    false,
  );
  assert.equal(
    hasActiveBackgroundActivity(
      [{ key: "session-recap", lines: ["Aufgabe ok kannst du prüfen ob alles noch läuft"] }],
      [{ key: "antigravity-background", text: "agy ⏳ 1" }],
    ),
    true,
  );
});
