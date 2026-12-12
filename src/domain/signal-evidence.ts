// Records whether this process received SIGHUP/SIGTERM or hit a dead-terminal
// stream error (EIO/EPIPE/ENOTCONN/ENOTTY/EBADF, as in Pi 1.10+ handleTerminalLost),
// so a session_shutdown caused by a closed terminal, a dead tmux server or a reboot
// can be told apart from an interactive quit (both reach extensions as reason "quit").
//
// Pi's own handler starts the shutdown from the same signal or error dispatch.
// The listener here only sets a flag; consumers read it later, when the queued
// status write builds its payload: Node/Bun runs every listener synchronously
// before any promise continuation, so the flag is set by then regardless of
// listener order.

export type TerminationSignal = "SIGHUP" | "SIGTERM" | "TERMINAL_LOST";

const DEAD_TERMINAL_ERROR_CODES = new Set(["EIO", "EPIPE", "ENOTCONN", "ENOTTY", "EBADF"]);

export function isDeadTerminalError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const code = error.code;
  return typeof code === "string" && DEAD_TERMINAL_ERROR_CODES.has(code);
}

type SignalTarget = {
  prependListener(event: "SIGHUP" | "SIGTERM", listener: () => void): unknown;
  removeListener(event: "SIGHUP" | "SIGTERM", listener: () => void): unknown;
};

type StreamErrorTarget = {
  prependListener(event: "error", listener: (error: unknown) => void): unknown;
  removeListener(event: "error", listener: (error: unknown) => void): unknown;
  listenerCount(event: "error"): number;
};

let recorded: TerminationSignal | null = null;

export function recordedTerminationSignal(): TerminationSignal | null {
  return recorded;
}

/** Test hook: forget a recorded signal. */
export function resetRecordedTerminationSignal(): void {
  recorded = null;
}

export type SignalEvidenceListener = {
  install(): void;
  uninstall(): void;
};

export function createSignalEvidenceListener(
  target: SignalTarget = process,
  streams: readonly StreamErrorTarget[] = [process.stdin, process.stdout, process.stderr],
): SignalEvidenceListener {
  const signalListeners = new Map<"SIGHUP" | "SIGTERM", () => void>();
  const streamListeners = new Map<StreamErrorTarget, (error: unknown) => void>();
  return {
    install() {
      if (signalListeners.size > 0 || streamListeners.size > 0) {
        return;
      }
      for (const signal of ["SIGHUP", "SIGTERM"] as const) {
        const listener = () => {
          recorded ??= signal;
        };
        signalListeners.set(signal, listener);
        target.prependListener(signal, listener);
      }
      for (const stream of streams) {
        const listener = (error: unknown) => {
          if (isDeadTerminalError(error)) {
            recorded ??= "TERMINAL_LOST";
            return;
          }
          // Never swallow unrelated stream errors if no other handler is attached.
          if (stream.listenerCount("error") <= 1) {
            throw error;
          }
        };
        streamListeners.set(stream, listener);
        stream.prependListener("error", listener);
      }
    },
    uninstall() {
      for (const [signal, listener] of signalListeners) {
        target.removeListener(signal, listener);
      }
      signalListeners.clear();
      for (const [stream, listener] of streamListeners) {
        stream.removeListener("error", listener);
      }
      streamListeners.clear();
    },
  };
}
