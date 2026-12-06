/**
 * Non-invasive bridge for Pi's `ctx.ui` (`setWidget`, `setStatus`, `notify`),
 * mirroring plain-text and live component widgets, footer status badges and
 * recent notifications into TWS's live sidecar so mobile sees background work
 * (Antigravity autonomous turns, tasks, subagents, workflows, goals, or any
 * future extension) without altering terminal UI.
 */

const WRAPPED = Symbol.for("pi-tmux-session-map.widget-bridge");
const ANSI_ESCAPE = /\x1b(?:\[[0-9;?]*[A-Za-z]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

export const MAX_WIDGETS = 8;
export const MAX_WIDGET_LINES = 12;
export const MAX_WIDGET_LINE_CHARS = 200;
export const MAX_STATUSES = 8;
export const MAX_STATUS_CHARS = 120;
export const DEFAULT_RENDER_WIDTH = 88;

export type LiveWidget = {
  key: string;
  lines: string[];
};

export type LiveStatus = {
  key: string;
  text: string;
};

export type UiMirrorObservers = {
  onWidgetsChanged?: () => void;
  onStatusesChanged?: (statuses: LiveStatus[]) => void;
  onNotice?: (level: string, text: string) => void;
};

export type WidgetBridgeHandle = {
  installed: boolean;
  sampleWidgets: () => LiveWidget[];
  hasWidgets: () => boolean;
};

type RenderableComponent = {
  render: (width: number) => unknown;
  dispose?: () => void;
};

type TrackedWidget =
  | { kind: "lines"; lines: string[] }
  | { kind: "component"; component: RenderableComponent | null };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function isRenderableComponent(value: unknown): value is RenderableComponent {
  return isRecord(value) && typeof value.render === "function";
}

function cleanLine(text: string, maxChars: number): string {
  const clean = text.replace(ANSI_ESCAPE, "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) {
    return clean;
  }
  return `${clean.slice(0, maxChars - 1)}…`;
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

const ACTIVE_BACKGROUND_GLYPHS = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏", "⏳", "⚙"] as const;
const ACTIVE_BACKGROUND_NEEDLES = [
  "on its own",
  "working",
  "running",
  "in progress",
  "background task",
  "subagent",
  "swarm worker",
  "selbstständig",
  "eigenständig",
  "läuft",
  "arbeitet",
] as const;

function looksActiveBackgroundText(text: string): boolean {
  for (const glyph of ACTIVE_BACKGROUND_GLYPHS) {
    if (text.includes(glyph)) {
      return true;
    }
  }
  const lower = text.toLowerCase();
  for (const needle of ACTIVE_BACKGROUND_NEEDLES) {
    if (lower.includes(needle)) {
      return true;
    }
  }
  return false;
}

const PASSIVE_BACKGROUND_KEY_PARTS = ["recap", "precompact", "session-id"] as const;

function isPassiveBackgroundKey(key: string): boolean {
  const lower = key.toLowerCase();
  for (const part of PASSIVE_BACKGROUND_KEY_PARTS) {
    if (lower.includes(part)) {
      return true;
    }
  }
  return false;
}

/**
 * True when mirrored widgets or status badges indicate ongoing background work
 * (e.g. Antigravity autonomous turns, background tasks, subagents, workflows)
 * while Pi's interactive turn is idle/done.
 *
 * Passive summary/housekeeping mirrors (such as `session-recap`, which displays
 * arbitrary user prompt text, `precompact`, and `session-id`) are excluded so
 * prompt words or silent context housekeeping cannot falsely force `working`.
 */
export function hasActiveBackgroundActivity(
  widgets: readonly LiveWidget[],
  statuses: readonly LiveStatus[],
): boolean {
  for (const widget of widgets) {
    if (widget.lines.length === 0) {
      continue;
    }
    const key = widget.key.toLowerCase();
    if (isPassiveBackgroundKey(key)) {
      continue;
    }
    if (key.includes("background") || key.includes("subagent") || key.includes("workflow")) {
      return true;
    }
    if (widget.lines.some((line) => looksActiveBackgroundText(line))) {
      return true;
    }
  }
  for (const status of statuses) {
    if (isPassiveBackgroundKey(status.key)) {
      continue;
    }
    if (looksActiveBackgroundText(status.text)) {
      return true;
    }
  }
  return false;
}

/** Extract cleaned non-empty plain-text lines from a string[] widget payload. */
export function extractWidgetLines(content: unknown, maxLines = MAX_WIDGET_LINES): string[] {
  if (!Array.isArray(content)) {
    return [];
  }
  const lines: string[] = [];
  for (const entry of content) {
    if (typeof entry !== "string") {
      continue;
    }
    const clean = cleanLine(entry, MAX_WIDGET_LINE_CHARS);
    if (clean !== "") {
      lines.push(clean);
      if (lines.length >= maxLines) {
        break;
      }
    }
  }
  return lines;
}

/** Extract the first readable plain-text line from a string[] widget payload. */
export function extractWidgetLine(content: unknown): string | null {
  return extractWidgetLines(content, 1)[0] ?? null;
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

function renderTrackedWidget(key: string, entry: TrackedWidget): LiveWidget | null {
  if (entry.kind === "lines") {
    return entry.lines.length > 0 ? { key, lines: [...entry.lines] } : null;
  }
  if (entry.component === null) {
    return null;
  }
  try {
    const rendered = entry.component.render(DEFAULT_RENDER_WIDTH);
    const lines = extractWidgetLines(rendered, MAX_WIDGET_LINES);
    if (lines.length > 0) {
      return { key, lines };
    }
    return null;
  } catch {
    // Fallback so an unreadable widget still indicates live terminal activity.
    return { key, lines: ["Aktives Terminal-Widget"] };
  }
}

/**
 * Wrap `ui.setWidget` (and optionally `setStatus` / `notify`) once per `ui`
 * instance. Returns a handle with `installed: false` when `ui` has no
 * `setWidget` method or was already wrapped.
 */
export function installUiBridge(
  ui: unknown,
  onTask: (task: string | null) => void,
  observers: UiMirrorObservers = {},
): WidgetBridgeHandle {
  const emptyHandle: WidgetBridgeHandle = {
    installed: false,
    sampleWidgets: () => [],
    hasWidgets: () => false,
  };
  if (!isRecord(ui) || typeof ui.setWidget !== "function") {
    return emptyHandle;
  }
  if (Reflect.get(ui, WRAPPED) === true) {
    return emptyHandle;
  }

  const originalSetWidget = ui.setWidget.bind(ui);
  const taskLines = new Map<string, string>();
  const widgets = new Map<string, TrackedWidget>();
  const statuses = new Map<string, string>();
  let lastTask: string | null = null;

  const emitTask = () => {
    const next = selectTaskLine(taskLines);
    if (next !== lastTask) {
      lastTask = next;
      onTask(next);
    }
  };

  const emitStatuses = () => {
    const list: LiveStatus[] = [];
    for (const [key, text] of statuses) {
      list.push({ key, text });
      if (list.length >= MAX_STATUSES) {
        break;
      }
    }
    observers.onStatusesChanged?.(list);
  };

  const sampleWidgets = (): LiveWidget[] => {
    const list: LiveWidget[] = [];
    for (const [key, entry] of widgets) {
      const sampled = renderTrackedWidget(key, entry);
      if (sampled !== null) {
        list.push(sampled);
        if (list.length >= MAX_WIDGETS) {
          break;
        }
      }
    }
    return list;
  };

  Reflect.set(ui, WRAPPED, true);
  ui.setWidget = (key: unknown, content: unknown, options?: unknown): void => {
    if (typeof key !== "string" || key === "") {
      originalSetWidget(key, content, options);
      return;
    }

    if (typeof content === "function") {
      const factory = content;
      const entry: TrackedWidget = { kind: "component", component: null };
      widgets.set(key, entry);
      taskLines.delete(key);
      emitTask();

      const wrappedFactory = (...args: unknown[]): unknown => {
        const component = factory(...args);
        try {
          if (isRenderableComponent(component) && widgets.get(key) === entry) {
            entry.component = component;
            if (typeof component.dispose === "function") {
              const originalDispose = component.dispose.bind(component);
              component.dispose = () => {
                if (widgets.get(key) === entry) {
                  entry.component = null;
                }
                originalDispose();
                try {
                  observers.onWidgetsChanged?.();
                } catch {
                  // Best-effort mirror; never interfere with widget teardown.
                }
              };
            }
            observers.onWidgetsChanged?.();
          }
        } catch {
          // Best-effort mirror; never interfere with terminal widgets.
        }
        return component;
      };

      originalSetWidget(key, wrappedFactory, options);
      try {
        observers.onWidgetsChanged?.();
      } catch {
        // Best-effort mirror.
      }
      return;
    }

    originalSetWidget(key, content, options);
    try {
      if (content === undefined || content === null) {
        taskLines.delete(key);
        widgets.delete(key);
      } else {
        const lines = extractWidgetLines(content);
        if (lines.length > 0) {
          taskLines.set(key, lines[0]!);
          widgets.set(key, { kind: "lines", lines });
        } else {
          taskLines.delete(key);
          widgets.delete(key);
        }
      }
      emitTask();
      observers.onWidgetsChanged?.();
    } catch {
      // Best-effort mirror; never interfere with terminal widgets.
    }
  };

  if (typeof ui.setStatus === "function") {
    const originalSetStatus = ui.setStatus.bind(ui);
    ui.setStatus = (key: unknown, text: unknown): void => {
      originalSetStatus(key, text);
      try {
        if (typeof key !== "string" || key === "") {
          return;
        }
        if (typeof text === "string") {
          const cleaned = cleanLine(text, MAX_STATUS_CHARS);
          if (cleaned !== "") {
            statuses.set(key, cleaned);
          } else {
            statuses.delete(key);
          }
        } else {
          statuses.delete(key);
        }
        emitStatuses();
      } catch {
        // Best-effort mirror; never interfere with terminal status bar.
      }
    };
  }

  if (typeof ui.notify === "function") {
    const originalNotify = ui.notify.bind(ui);
    ui.notify = (message: unknown, level?: unknown): void => {
      originalNotify(message, level);
      try {
        if (typeof message !== "string") {
          return;
        }
        const cleaned = cleanLine(message, MAX_WIDGET_LINE_CHARS);
        if (cleaned === "") {
          return;
        }
        const safeLevel =
          level === "warning" || level === "error" || level === "info" ? level : "info";
        observers.onNotice?.(safeLevel, cleaned);
      } catch {
        // Best-effort mirror; never interfere with terminal notifications.
      }
    };
  }

  return {
    installed: true,
    sampleWidgets,
    hasWidgets: () => widgets.size > 0,
  };
}

/**
 * Compatibility wrapper preserving the boolean return signature of earlier
 * `installWidgetBridge` callers.
 */
export function installWidgetBridge(
  ui: unknown,
  onTask: (task: string | null) => void,
  observers?: UiMirrorObservers,
): boolean {
  return installUiBridge(ui, onTask, observers).installed;
}
