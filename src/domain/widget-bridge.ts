/**
 * Non-invasive bridge for `ctx.ui.setWidget`, mirroring plain-text task/goal
 * widgets (such as `session-recap` and `pi-goal`) into TWS's live sidecar so
 * mobile shows the active task above the composer without altering terminal UI.
 */

const WRAPPED = Symbol.for("pi-tmux-session-map.widget-bridge");
const ANSI_ESCAPE = /\x1b\[[0-9;?]*[A-Za-z]/g;

type SetWidgetFn = (key: string, content: unknown, options?: unknown) => void;

type WidgetUi = {
  setWidget: SetWidgetFn;
  [WRAPPED]?: true;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function widgetPriority(key: string): number {
  const lower = key.toLowerCase();
  if (lower.includes("goal")) {
    return 0;
  }
  if (lower.includes("recap") || lower.includes("task")) {
    return 1;
  }
  return 2;
}

/** Extract the first readable plain-text line from a string[] widget payload. */
export function extractWidgetLine(content: unknown): string | null {
  if (!Array.isArray(content)) {
    return null;
  }
  for (const entry of content) {
    if (typeof entry !== "string") {
      continue;
    }
    const clean = entry.replace(ANSI_ESCAPE, "").replace(/\s+/g, " ").trim();
    if (clean !== "") {
      return clean;
    }
  }
  return null;
}

/** Pick the highest-priority active widget line from the tracked map. */
export function selectTaskLine(widgets: ReadonlyMap<string, string>): string | null {
  let bestKey: string | null = null;
  let bestPriority = Number.POSITIVE_INFINITY;
  let bestText: string | null = null;
  for (const [key, text] of widgets) {
    const priority = widgetPriority(key);
    if (priority < bestPriority || (priority === bestPriority && bestKey === null)) {
      bestPriority = priority;
      bestKey = key;
      bestText = text;
    }
  }
  return bestText;
}

/**
 * Wrap `ui.setWidget` once per `ui` instance. Returns false when `ui` has no
 * `setWidget` method or was already wrapped.
 */
export function installWidgetBridge(ui: unknown, onTask: (task: string | null) => void): boolean {
  if (!isObject(ui) || typeof ui.setWidget !== "function") {
    return false;
  }
  const target = ui as unknown as WidgetUi;
  if (target[WRAPPED]) {
    return false;
  }
  const original = target.setWidget.bind(target);
  const tracked = new Map<string, string>();
  let lastEmitted: string | null = null;

  target[WRAPPED] = true;
  target.setWidget = (key: string, content: unknown, options?: unknown): void => {
    original(key, content, options);
    try {
      if (content === undefined || content === null) {
        tracked.delete(key);
      } else {
        const line = extractWidgetLine(content);
        if (line !== null) {
          tracked.set(key, line);
        } else {
          tracked.delete(key);
        }
      }
      const next = selectTaskLine(tracked);
      if (next !== lastEmitted) {
        lastEmitted = next;
        onTask(next);
      }
    } catch {
      // Best-effort mirror; never interfere with terminal widgets.
    }
  };
  return true;
}
