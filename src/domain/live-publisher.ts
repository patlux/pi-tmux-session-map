/**
 * Live view of a running Pi turn for TWS (the iOS chat, M1): the assistant
 * text while it streams and the last lines of each running tool. Pi persists
 * a message only when it ends; this sidecar covers the time before.
 *
 * Written only while TWS watches the pane: TWS touches `<file>.watch` on
 * every chat poll, and a watch older than `watchTtlMs` stops all writes, so
 * a pane nobody looks at costs nothing beyond one stat per update.
 */

export type LiveTool = {
  id: string;
  name: string;
  /** Last lines of the partial result, oldest first. */
  tail: string[];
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
};

export const TAIL_LINES = 3;
export const MAX_LINE_CHARS = 200;
export const MAX_TEXT_CHARS = 8000;
export const MAX_THINKING_CHARS = 600;
export const MAX_QUEUE_ITEMS = 6;
export const MAX_QUEUE_CHARS = 240;
export const MAX_TASK_CHARS = 160;

const ANSI_ESCAPE = /\x1b\[[0-9;?]*[A-Za-z]/g;

type ContentBlock = { type?: string; text?: string; thinking?: string };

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
  const content = (message as { content?: unknown })?.content;
  if (!Array.isArray(content)) {
    return { text: null, thinking: false, thinkingText: null };
  }
  const blocks = content as ContentBlock[];
  const text = blocks
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("");
  const last = blocks.at(-1);
  const thinking = last?.type === "thinking";
  let thinkingText: string | null = null;
  if (thinking) {
    const rawThinking = blocks
      .filter((b) => b?.type === "thinking" && typeof b.thinking === "string")
      .map((b) => (b.thinking as string).trim())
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
  const content = (partial as { content?: unknown })?.content;
  const text = Array.isArray(content)
    ? (content as ContentBlock[])
        .filter((b) => b?.type === "text" && typeof b.text === "string")
        .map((b) => b.text as string)
        .join("")
    : typeof partial === "string"
      ? partial
      : "";
  // Only the end matters; do not split megabytes of output.
  const end = text.slice(-lines * MAX_LINE_CHARS * 4);
  return end
    .split(/\r?\n/)
    // Strip terminal escapes; the chat shows plain text.
    .map((line) => line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trimEnd())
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

/** Collects stream events and writes at most every `intervalMs`. */
export class LivePublisher {
  private text: string | null = null;
  private thinking = false;
  private thinkingText: string | null = null;
  private readonly tools = new Map<string, LiveTool>();
  private steering: string[] = [];
  private followUp: string[] = [];
  private task: string | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastWrite = 0;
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
    const streamed = streamedText(message);
    this.text = streamed.text;
    this.thinking = streamed.thinking;
    this.thinkingText = streamed.thinkingText;
    this.schedule();
  }

  /** The message is persisted: the transcript has it now. */
  messageEnd(): void {
    this.text = null;
    this.thinking = false;
    this.thinkingText = null;
    this.schedule();
  }

  tool(id: string, name: string, partial: unknown): void {
    this.tools.set(id, { id, name, tail: resultTail(partial) });
    this.schedule();
  }

  toolEnd(id: string): void {
    if (this.tools.delete(id)) {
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
    if (this.hasActiveContent()) {
      this.schedule();
    }
  }

  private hasActiveContent(): boolean {
    return (
      this.text !== null
      || this.thinking
      || this.tools.size > 0
      || this.steering.length > 0
      || this.followUp.length > 0
    );
  }

  /** The run ended: remove the sidecar. */
  async end(): Promise<void> {
    this.text = null;
    this.thinking = false;
    this.thinkingText = null;
    this.tools.clear();
    this.steering = [];
    this.followUp = [];
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.written) {
      this.written = false;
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
      this.flush().catch(() => undefined);
    }, wait);
    this.timer.unref?.();
  }

  async flush(): Promise<void> {
    this.lastWrite = this.now();
    try {
      if (!(await this.sink.watched())) {
        return;
      }
      if (!this.hasActiveContent()) {
        if (this.written) {
          this.written = false;
          await this.sink.clear();
        }
        return;
      }
      const payload: LivePayload = {
        schema: 1,
        session_id: this.sessionId(),
        updated_at_ms: this.now(),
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
      await this.sink.write(payload);
      this.written = true;
    } catch {
      // The live view is best effort; the transcript stays correct.
    }
  }
}
