/**
 * Live view of a running Pi turn or background extension activity for TWS
 * (the iOS chat): the assistant text while it streams, active thinking tail,
 * last lines of running tools, queued inputs, mirrored terminal widgets
 * (including live Component widgets such as Antigravity background activity,
 * subagents and workflows), footer status badges and recent notifications.
 *
 * Written only while TWS watches the pane: TWS touches `<file>.watch` on
 * every chat poll, and a watch older than `watchTtlMs` stops all writes, so
 * a pane nobody looks at costs nothing beyond one stat per update.
 */

import type { LiveStatus, LiveWidget } from "./widget-bridge.ts";

export type LiveTool = {
  id: string;
  name: string;
  /** Last lines of the partial result, oldest first. */
  tail: string[];
};

export type LiveNotice = {
  id: string;
  level: string;
  text: string;
  at_ms: number;
};

export type LivePayload = {
  schema: 1;
  session_id: string;
  updated_at_ms: number;
  /** The assistant text streamed so far in the current message. */
  text: string | null;
  /** The current message is in a thinking block. */
  thinking: boolean;
  /** Tail of the active thinking block while the model reasons. */
  thinking_text?: string | null;
  tools: LiveTool[];
  /** Steering prompts queued for delivery after the running tool. */
  steering?: string[];
  /** Follow-up prompts queued for delivery after this run ends. */
  follow_up?: string[];
  /** Active task/goal widget line mirrored from Pi's UI. */
  task?: string | null;
  /** Rendered terminal widgets (string[] and Component factories). */
  widgets?: LiveWidget[];
  /** Active footer status badges (`ctx.ui.setStatus`). */
  statuses?: LiveStatus[];
  /** Recent transient notifications (`ctx.ui.notify`). */
  notices?: LiveNotice[];
};

export const TAIL_LINES = 3;
export const MAX_LINE_CHARS = 200;
export const MAX_TEXT_CHARS = 8000;
export const MAX_THINKING_CHARS = 600;
export const MAX_QUEUE_ITEMS = 6;
export const MAX_QUEUE_CHARS = 240;
export const MAX_TASK_CHARS = 160;
export const MAX_NOTICES = 5;
export const NOTICE_TTL_MS = 60_000;
export const BACKGROUND_POLL_MS = 1_500;
export const KEEPALIVE_MS = 4_000;

const ANSI_ESCAPE = /\x1b(?:\[[0-9;?]*[A-Za-z]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

type ContentBlock = { type?: string; text?: string; thinking?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function toContentBlocks(value: unknown): ContentBlock[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: ContentBlock[] = [];
  for (const item of value) {
    if (isRecord(item)) {
      out.push({
        type: typeof item.type === "string" ? item.type : undefined,
        text: typeof item.text === "string" ? item.text : undefined,
        thinking: typeof item.thinking === "string" ? item.thinking : undefined,
      });
    }
  }
  return out;
}

function cleanSingleLine(text: string, maxChars: number): string {
  const clean = text.replace(ANSI_ESCAPE, "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) {
    return clean;
  }
  return `${clean.slice(0, maxChars - 1)}…`;
}

/** Text, thinking state and active thinking tail of a partial assistant message. */
export function streamedText(message: unknown): {
  text: string | null;
  thinking: boolean;
  thinkingText: string | null;
} {
  if (!isRecord(message)) {
    return { text: null, thinking: false, thinkingText: null };
  }
  const content = message.content;
  if (!Array.isArray(content)) {
    return { text: null, thinking: false, thinkingText: null };
  }
  const blocks = toContentBlocks(content);
  const text = blocks
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text ?? "")
    .join("");
  const last = blocks.at(-1);
  const thinking = last?.type === "thinking";
  let thinkingText: string | null = null;
  if (thinking) {
    const rawThinking = blocks
      .filter((b) => b.type === "thinking" && typeof b.thinking === "string")
      .map((b) => (b.thinking ?? "").trim())
      .filter((t) => t !== "")
      .join("\n\n");
    if (rawThinking !== "") {
      thinkingText =
        rawThinking.length > MAX_THINKING_CHARS
          ? `…${rawThinking.slice(-(MAX_THINKING_CHARS - 1))}`
          : rawThinking;
    }
  }
  return {
    text: text === "" ? null : text.length > MAX_TEXT_CHARS ? text.slice(-MAX_TEXT_CHARS) : text,
    thinking,
    thinkingText,
  };
}

/** The last non-empty lines of a partial tool result, each shortened. */
export function resultTail(partial: unknown, lines = TAIL_LINES): string[] {
  const content = isRecord(partial) ? partial.content : undefined;
  const text = Array.isArray(content)
    ? toContentBlocks(content)
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text ?? "")
        .join("")
    : typeof partial === "string"
      ? partial
      : "";
  // Only the end matters; do not split megabytes of output.
  const end = text.slice(-lines * MAX_LINE_CHARS * 4);
  return end
    .split(/\r?\n/)
    // Strip terminal escapes; the chat shows plain text.
    .map((line) => line.replace(ANSI_ESCAPE, "").trimEnd())
    .filter((line) => line.trim() !== "")
    .slice(-lines)
    .map((line) => (line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS - 1)}…` : line));
}

export type LiveSink = {
  /** Whether TWS watched recently; checked before every write. */
  watched: () => Promise<boolean>;
  write: (payload: LivePayload) => Promise<void>;
  clear: () => Promise<void>;
};

/** Collects stream and background UI events and writes at most every `intervalMs`. */
export class LivePublisher {
  private text: string | null = null;
  private thinking = false;
  private thinkingText: string | null = null;
  private pendingMessage: unknown = undefined;
  private hasPendingMessage = false;
  private readonly tools = new Map<string, LiveTool>();
  private readonly pendingTools = new Map<string, { id: string; name: string; partial: unknown }>();
  private steering: string[] = [];
  private followUp: string[] = [];
  private task: string | null = null;
  private widgetSampler: (() => LiveWidget[]) | null = null;
  private hasWidgetSource: (() => boolean) | null = null;
  private statuses: LiveStatus[] = [];
  private notices: LiveNotice[] = [];
  private noticeSeq = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private bgTimer: ReturnType<typeof setInterval> | undefined;
  private lastWrite = 0;
  private lastPayloadSignature: string | null = null;
  private written = false;

  private readonly sink: LiveSink;
  private readonly sessionId: () => string;
  private readonly intervalMs: number;
  private readonly now: () => number;

  constructor(sink: LiveSink, sessionId: () => string, intervalMs = 400, now: () => number = Date.now) {
    this.sink = sink;
    this.sessionId = sessionId;
    this.intervalMs = intervalMs;
    this.now = now;
  }

  message(message: unknown): void {
    this.pendingMessage = message;
    this.hasPendingMessage = true;
    this.schedule();
  }

  /** The message is persisted: the transcript has it now. */
  messageEnd(): void {
    this.pendingMessage = undefined;
    this.hasPendingMessage = false;
    this.text = null;
    this.thinking = false;
    this.thinkingText = null;
    this.schedule();
  }

  tool(id: string, name: string, partial: unknown): void {
    this.pendingTools.set(id, { id, name, partial });
    this.schedule();
  }

  toolEnd(id: string): void {
    const removedPending = this.pendingTools.delete(id);
    const removedTool = this.tools.delete(id);
    if (removedPending || removedTool) {
      this.schedule();
    }
  }

  /** Replace queued steering and follow-up messages shown above the composer. */
  setQueue(steering: readonly string[], followUp: readonly string[]): void {
    const clean = (items: readonly string[]) =>
      items
        .map((item) => cleanSingleLine(item, MAX_QUEUE_CHARS))
        .filter((item) => item !== "")
        .slice(0, MAX_QUEUE_ITEMS);
    this.steering = clean(steering);
    this.followUp = clean(followUp);
    this.schedule();
  }

  /** Record a queued steering or follow-up prompt entered while Pi is working. */
  enqueueInput(kind: "steer" | "follow_up", text: string): void {
    const cleaned = cleanSingleLine(text, MAX_QUEUE_CHARS);
    if (cleaned === "") {
      return;
    }
    const target = kind === "follow_up" ? this.followUp : this.steering;
    if (target.length >= MAX_QUEUE_ITEMS) {
      return;
    }
    target.push(cleaned);
    this.schedule();
  }

  /** Remove one delivered user message from the pending queue, if tracked. */
  consumeQueued(text: string): void {
    const cleaned = cleanSingleLine(text, MAX_QUEUE_CHARS);
    if (cleaned === "") {
      return;
    }
    let changed = false;
    const steerIndex = this.steering.indexOf(cleaned);
    if (steerIndex >= 0) {
      this.steering.splice(steerIndex, 1);
      changed = true;
    } else {
      const followIndex = this.followUp.indexOf(cleaned);
      if (followIndex >= 0) {
        this.followUp.splice(followIndex, 1);
        changed = true;
      }
    }
    if (changed) {
      this.schedule();
    }
  }

  /** Clear all queued steering and follow-up prompts. */
  clearQueue(): void {
    if (this.steering.length === 0 && this.followUp.length === 0) {
      return;
    }
    this.steering = [];
    this.followUp = [];
    this.schedule();
  }

  /** Mirror the active task/goal widget line into live payloads. */
  setTask(task: string | null): void {
    const next = task === null ? null : cleanSingleLine(task, MAX_TASK_CHARS) || null;
    if (next === this.task) {
      return;
    }
    this.task = next;
    if (this.hasActiveTurnContent()) {
      this.schedule();
    }
  }

  /** Attach the lazy widget sampler (only invoked while TWS watches). */
  setWidgetSampler(sampler: () => LiveWidget[], hasWidgets?: () => boolean): void {
    this.widgetSampler = sampler;
    this.hasWidgetSource = hasWidgets ?? (() => sampler().length > 0);
    this.syncBackgroundTicker();
  }

  /** Notify that terminal widgets were added, changed, or cleared. */
  notifyWidgetsChanged(): void {
    this.syncBackgroundTicker();
    this.schedule();
  }

  /** Mirror active footer status badges (`ctx.ui.setStatus`). */
  setStatuses(statuses: readonly LiveStatus[]): void {
    this.statuses = statuses.map((s) => ({ key: s.key, text: s.text }));
    this.syncBackgroundTicker();
    this.schedule();
  }

  /** Record a transient terminal notification (`ctx.ui.notify`). */
  pushNotice(level: string, text: string): void {
    const cleaned = cleanSingleLine(text, MAX_LINE_CHARS);
    if (cleaned === "") {
      return;
    }
    const now = this.now();
    this.pruneNotices(now);
    this.noticeSeq += 1;
    this.notices.push({
      id: `n-${this.noticeSeq}`,
      level,
      text: cleaned,
      at_ms: now,
    });
    if (this.notices.length > MAX_NOTICES) {
      this.notices.splice(0, this.notices.length - MAX_NOTICES);
    }
    this.syncBackgroundTicker();
    this.schedule();
  }

  private pruneNotices(now: number): void {
    this.notices = this.notices.filter((n) => now - n.at_ms <= NOTICE_TTL_MS);
  }

  private hasActiveTurnContent(): boolean {
    return (
      this.hasPendingMessage
      || this.text !== null
      || this.thinking
      || this.pendingTools.size > 0
      || this.tools.size > 0
      || this.steering.length > 0
      || this.followUp.length > 0
    );
  }

  private hasBackgroundSources(now: number): boolean {
    this.pruneNotices(now);
    return (
      (this.hasWidgetSource !== null && this.hasWidgetSource())
      || this.statuses.length > 0
      || this.notices.length > 0
    );
  }

  private syncBackgroundTicker(): void {
    const needTicker = this.hasBackgroundSources(this.now());
    if (needTicker && this.bgTimer === undefined) {
      this.bgTimer = setInterval(() => {
        this.flush(true).catch(() => undefined);
      }, BACKGROUND_POLL_MS);
      this.bgTimer.unref?.();
    } else if (!needTicker && this.bgTimer !== undefined) {
      clearInterval(this.bgTimer);
      this.bgTimer = undefined;
    }
  }

  /**
   * An interactive turn ended (`agent_end`): clear turn streaming state, but
   * keep publishing if background widgets, status badges or fresh notices remain.
   */
  async turnEnd(): Promise<void> {
    this.pendingMessage = undefined;
    this.hasPendingMessage = false;
    this.text = null;
    this.thinking = false;
    this.thinkingText = null;
    this.pendingTools.clear();
    this.tools.clear();
    this.steering = [];
    this.followUp = [];
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.syncBackgroundTicker();
    if (this.hasBackgroundSources(this.now())) {
      await this.flush(false);
    } else if (this.written) {
      this.written = false;
      this.lastPayloadSignature = null;
      await this.sink.clear().catch(() => undefined);
    }
  }

  /** The session/run ended completely: stop timers and remove the sidecar. */
  async end(): Promise<void> {
    this.pendingMessage = undefined;
    this.hasPendingMessage = false;
    this.text = null;
    this.thinking = false;
    this.thinkingText = null;
    this.pendingTools.clear();
    this.tools.clear();
    this.steering = [];
    this.followUp = [];
    this.statuses = [];
    this.notices = [];
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.bgTimer !== undefined) {
      clearInterval(this.bgTimer);
      this.bgTimer = undefined;
    }
    if (this.written) {
      this.written = false;
      this.lastPayloadSignature = null;
      await this.sink.clear().catch(() => undefined);
    }
  }

  private schedule(): void {
    if (this.timer !== undefined) {
      return;
    }
    const wait = Math.max(0, this.lastWrite + this.intervalMs - this.now());
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush(false).catch(() => undefined);
    }, wait);
    this.timer.unref?.();
  }

  async flush(fromTicker = false): Promise<void> {
    const now = this.now();
    this.pruneNotices(now);
    this.syncBackgroundTicker();
    try {
      if (!(await this.sink.watched())) {
        return;
      }
      if (this.hasPendingMessage) {
        const streamed = streamedText(this.pendingMessage);
        this.text = streamed.text;
        this.thinking = streamed.thinking;
        this.thinkingText = streamed.thinkingText;
        this.pendingMessage = undefined;
        this.hasPendingMessage = false;
      }
      if (this.pendingTools.size > 0) {
        for (const [id, pending] of this.pendingTools) {
          this.tools.set(id, { id: pending.id, name: pending.name, tail: resultTail(pending.partial) });
        }
        this.pendingTools.clear();
      }
      const widgets = this.widgetSampler ? this.widgetSampler() : [];
      const hasTurn = this.hasActiveTurnContent();
      const hasBg = widgets.length > 0 || this.statuses.length > 0 || this.notices.length > 0;
      if (!hasTurn && !hasBg) {
        if (this.written) {
          this.written = false;
          this.lastPayloadSignature = null;
          await this.sink.clear();
        }
        return;
      }
      const payload: LivePayload = {
        schema: 1,
        session_id: this.sessionId(),
        updated_at_ms: now,
        text: this.text,
        thinking: this.thinking,
        tools: [...this.tools.values()],
      };
      if (this.thinkingText !== null) {
        payload.thinking_text = this.thinkingText;
      }
      if (this.steering.length > 0) {
        payload.steering = [...this.steering];
      }
      if (this.followUp.length > 0) {
        payload.follow_up = [...this.followUp];
      }
      if (this.task !== null) {
        payload.task = this.task;
      }
      if (widgets.length > 0) {
        payload.widgets = widgets;
      }
      if (this.statuses.length > 0) {
        payload.statuses = this.statuses.map((s) => ({ key: s.key, text: s.text }));
      }
      if (this.notices.length > 0) {
        payload.notices = this.notices.map((n) => ({ ...n }));
      }
      const signature = JSON.stringify({ ...payload, updated_at_ms: 0 });
      if (fromTicker && signature === this.lastPayloadSignature && now - this.lastWrite < KEEPALIVE_MS) {
        return;
      }
      this.lastWrite = now;
      this.lastPayloadSignature = signature;
      await this.sink.write(payload);
      this.written = true;
    } catch {
      // The live view is best effort; the transcript stays correct.
    }
  }
}
