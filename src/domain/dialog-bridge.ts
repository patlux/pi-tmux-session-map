import { randomUUID } from "node:crypto";

/**
 * Bridge for extension dialogs, so TWS can show and answer them away from the
 * terminal (the iOS chat). Pi's extensions share one `ctx.ui`; wrapping its
 * dialog methods sees every `select`, `confirm`, `input` and `editor` with its
 * title, text and options. The open dialog goes into the pane's status file;
 * TWS answers through a file of the same name in the answer directory. The
 * terminal dialog stays usable and closes through its `signal` when the answer
 * comes from TWS. Anything unexpected falls back to the plain dialog.
 */

export type DialogKind = "select" | "confirm" | "input" | "editor";

/** The open dialog as published in the status file. */
export type DialogStatus = {
  id: string;
  kind: DialogKind;
  title: string;
  /** confirm: the question below the title. */
  message?: string;
  /** select: the choices, in order. */
  options?: string[];
  /** input: placeholder; editor: prefilled text. */
  placeholder?: string;
  opened_at_ms: number;
};

/** What TWS writes: the dialog id and a value, or a cancel. */
export type DialogAnswer = {
  id: string;
  cancel?: boolean;
  value?: string | boolean;
};

type DialogOptions = { signal?: AbortSignal; timeout?: number } & Record<string, unknown>;

type DialogUi = {
  select: (title: string, options: string[], opts?: DialogOptions) => Promise<string | undefined>;
  confirm: (title: string, message: string, opts?: DialogOptions) => Promise<boolean>;
  input: (title: string, placeholder?: string, opts?: DialogOptions) => Promise<string | undefined>;
  editor: (title: string, prefill?: string) => Promise<string | undefined>;
};

export type DialogBridgeHooks = {
  /** The open dialog changed (null: none open). */
  changed: (dialog: DialogStatus | null) => void;
  /** Read and remove the answer file; null while none is there. */
  takeAnswer: () => Promise<DialogAnswer | null>;
  now?: () => number;
  pollMs?: number;
  /** Polling never keeps Pi alive; tests turn this off to wait for answers. */
  unrefTimers?: boolean;
};

const WRAPPED = Symbol.for("pi-tmux-session-map.dialog-bridge");

/** The value a dialog returns for an answer, or undefined if it does not fit. */
export function answerValue(dialog: DialogStatus, answer: DialogAnswer): { value: unknown } | undefined {
  // The editor cannot be closed from outside: terminal only.
  if (answer.id !== dialog.id || dialog.kind === "editor") {
    return undefined;
  }
  if (answer.cancel === true) {
    return { value: dialog.kind === "confirm" ? false : undefined };
  }
  switch (dialog.kind) {
    case "confirm":
      return typeof answer.value === "boolean" ? { value: answer.value } : undefined;
    case "select":
      return typeof answer.value === "string" && dialog.options?.includes(answer.value) ? { value: answer.value } : undefined;
    case "input":
      return typeof answer.value === "string" ? { value: answer.value } : undefined;
  }
}

/**
 * Wrap the dialog methods of `ui` once. Returns false when `ui` lacks them or
 * is already wrapped.
 */
export function installDialogBridge(ui: unknown, hooks: DialogBridgeHooks): boolean {
  const target = ui as Partial<DialogUi> & { [WRAPPED]?: true };
  if (target === null || typeof target !== "object" || target[WRAPPED]) {
    return false;
  }
  if (typeof target.select !== "function" || typeof target.confirm !== "function" || typeof target.input !== "function") {
    return false;
  }
  const now = hooks.now ?? Date.now;
  const pollMs = hooks.pollMs ?? 250;
  const unref = hooks.unrefTimers ?? true;
  // Nested dialogs: the newest open one is the one shown and answered.
  const open: DialogStatus[] = [];
  const publish = () => hooks.changed(open.at(-1) ?? null);

  const run = <T>(
    dialog: DialogStatus,
    signal: AbortSignal | undefined,
    original: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const controller = new AbortController();
    const forward = () => controller.abort(signal?.reason);
    if (signal?.aborted) {
      controller.abort(signal.reason);
    } else {
      signal?.addEventListener("abort", forward, { once: true });
    }
    open.push(dialog);
    publish();
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fromTws = new Promise<{ value: unknown }>((resolve) => {
      const poll = async () => {
        if (finished) {
          return;
        }
        try {
          // Only the newest dialog takes answers; an older one waits.
          const answer = open.at(-1) === dialog ? await hooks.takeAnswer() : null;
          const accepted = answer ? answerValue(dialog, answer) : undefined;
          if (accepted && !finished) {
            resolve(accepted);
            return;
          }
        } catch {
          // An unreadable answer is ignored; the terminal dialog still works.
        }
        if (!finished) {
          timer = setTimeout(poll, pollMs);
          if (unref) timer.unref?.();
        }
      };
      timer = setTimeout(poll, pollMs);
      if (unref) timer.unref?.();
    });
    const local = original(controller.signal).then((value) => ({ value, local: true as const }));
    const done = () => {
      finished = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      signal?.removeEventListener("abort", forward);
      const index = open.indexOf(dialog);
      if (index >= 0) {
        open.splice(index, 1);
      }
      publish();
    };
    return Promise.race([local, fromTws]).then(
      (result) => {
        done();
        if (!("local" in result)) {
          // Answered from TWS: close the terminal dialog, ignore what it returns.
          controller.abort();
          local.catch(() => undefined);
        }
        return result.value as T;
      },
      (error: unknown) => {
        done();
        throw error;
      },
    );
  };

  const base = { now, id: () => randomUUID() };
  const original = { select: target.select, confirm: target.confirm, input: target.input, editor: target.editor };
  target.select = (title, options, opts) =>
    run(
      { id: base.id(), kind: "select", title, options: [...options], opened_at_ms: base.now() },
      opts?.signal,
      (signal) => original.select!.call(target, title, options, { ...opts, signal }),
    );
  target.confirm = (title, message, opts) =>
    run(
      { id: base.id(), kind: "confirm", title, message, opened_at_ms: base.now() },
      opts?.signal,
      (signal) => original.confirm!.call(target, title, message, { ...opts, signal }),
    );
  target.input = (title, placeholder, opts) =>
    run(
      { id: base.id(), kind: "input", title, ...(placeholder ? { placeholder } : {}), opened_at_ms: base.now() },
      opts?.signal,
      (signal) => original.input!.call(target, title, placeholder, { ...opts, signal }),
    );
  if (typeof original.editor === "function") {
    // The editor takes no signal: an answer from TWS cannot close it, so it is
    // published as terminal-only (no answer is accepted).
    target.editor = (title, prefill) => {
      const dialog: DialogStatus = { id: base.id(), kind: "editor", title, ...(prefill ? { placeholder: prefill } : {}), opened_at_ms: base.now() };
      open.push(dialog);
      publish();
      const finish = () => {
        const index = open.indexOf(dialog);
        if (index >= 0) {
          open.splice(index, 1);
        }
        publish();
      };
      return original.editor!.call(target, title, prefill).finally(finish);
    };
  }
  target[WRAPPED] = true;
  return true;
}
