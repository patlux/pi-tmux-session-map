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
  tools: LiveTool[];
};

export const TAIL_LINES = 3;
export const MAX_LINE_CHARS = 200;
export const MAX_TEXT_CHARS = 8000;

type ContentBlock = { type?: string; text?: string; thinking?: string };

/** Text and thinking state of a partial assistant message. */
export function streamedText(message: unknown): { text: string | null; thinking: boolean } {
  const content = (message as { content?: unknown })?.content;
  if (!Array.isArray(content)) {
    return { text: null, thinking: false };
  }
  const blocks = content as ContentBlock[];
  const text = blocks
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("");
  const last = blocks.at(-1);
  return {
    text: text === "" ? null : text.length > MAX_TEXT_CHARS ? text.slice(-MAX_TEXT_CHARS) : text,
    thinking: last?.type === "thinking",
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
  private readonly tools = new Map<string, LiveTool>();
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
    this.schedule();
  }

  /** The message is persisted: the transcript has it now. */
  messageEnd(): void {
    this.text = null;
    this.thinking = false;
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

  /** The run ended: remove the sidecar. */
  async end(): Promise<void> {
    this.text = null;
    this.thinking = false;
    this.tools.clear();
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
      void this.flush();
    }, wait);
    this.timer.unref?.();
  }

  async flush(): Promise<void> {
    this.lastWrite = this.now();
    try {
      if (!(await this.sink.watched())) {
        return;
      }
      if (this.text === null && !this.thinking && this.tools.size === 0) {
        if (this.written) {
          this.written = false;
          await this.sink.clear();
        }
        return;
      }
      await this.sink.write({
        schema: 1,
        session_id: this.sessionId(),
        updated_at_ms: this.now(),
        text: this.text,
        thinking: this.thinking,
        tools: [...this.tools.values()],
      });
      this.written = true;
    } catch {
      // The live view is best effort; the transcript stays correct.
    }
  }
}
