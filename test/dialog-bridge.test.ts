import assert from "node:assert/strict";
import { test } from "node:test";

import { answerValue, installDialogBridge, type DialogAnswer, type DialogStatus } from "../src/domain/dialog-bridge.ts";

type Opts = { signal?: AbortSignal; timeout?: number };

/** A terminal UI whose dialogs stay open until answered locally or aborted. */
function fakeUi() {
  const pending: Array<{ kind: string; resolve: (value: unknown) => void; signal?: AbortSignal }> = [];
  const wait = (kind: string, opts: Opts | undefined, onAbort: unknown) =>
    new Promise<unknown>((resolve) => {
      pending.push({ kind, resolve, signal: opts?.signal });
      opts?.signal?.addEventListener("abort", () => resolve(onAbort), { once: true });
    });
  const ui = {
    select: (_title: string, _options: string[], opts?: Opts) => wait("select", opts, undefined) as Promise<string | undefined>,
    confirm: (_title: string, _message: string, opts?: Opts) => wait("confirm", opts, false) as Promise<boolean>,
    input: (_title: string, _placeholder?: string, opts?: Opts) => wait("input", opts, undefined) as Promise<string | undefined>,
    editor: (_title: string, _prefill?: string) => wait("editor", undefined, undefined) as Promise<string | undefined>,
    notify: () => undefined,
  };
  return { ui, pending };
}

function harness() {
  const { ui, pending } = fakeUi();
  const published: Array<DialogStatus | null> = [];
  let answer: DialogAnswer | null = null;
  const installed = installDialogBridge(ui, {
    changed: (dialog) => published.push(dialog),
    takeAnswer: async () => {
      const taken = answer;
      answer = null;
      return taken;
    },
    now: () => 1000,
    pollMs: 5,
    unrefTimers: false,
  });
  return {
    ui,
    pending,
    published,
    installed,
    answer: (value: DialogAnswer) => {
      answer = value;
    },
    current: () => published.at(-1) ?? null,
  };
}

test("a select is published with its options and answered from TWS", async () => {
  const h = harness();
  assert.equal(h.installed, true);
  const result = h.ui.select("Welches Modell?", ["opus", "sonnet"]);
  const dialog = h.current();
  assert.ok(dialog);
  assert.equal(dialog.kind, "select");
  assert.equal(dialog.title, "Welches Modell?");
  assert.deepEqual(dialog.options, ["opus", "sonnet"]);
  h.answer({ id: dialog.id, value: "sonnet" });
  assert.equal(await result, "sonnet");
  assert.equal(h.current(), null);
  // The terminal dialog was closed through its signal.
  assert.equal(h.pending[0]?.signal?.aborted, true);
});

test("a local answer in the terminal wins and clears the dialog", async () => {
  const h = harness();
  const result = h.ui.confirm("Löschen?", "Wirklich alles löschen?");
  assert.equal(h.current()?.message, "Wirklich alles löschen?");
  h.pending[0]?.resolve(true);
  assert.equal(await result, true);
  assert.equal(h.current(), null);
});

test("answers for another dialog or of the wrong type are ignored", async () => {
  const h = harness();
  const result = h.ui.select("Wahl", ["a", "b"]);
  const dialog = h.current()!;
  h.answer({ id: "other", value: "a" });
  await new Promise((r) => setTimeout(r, 20));
  h.answer({ id: dialog.id, value: "c" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.current()?.id, dialog.id);
  h.answer({ id: dialog.id, cancel: true });
  assert.equal(await result, undefined);
});

test("input takes text, confirm a boolean, cancel gives each kind's default", () => {
  const input: DialogStatus = { id: "1", kind: "input", title: "Name", opened_at_ms: 0 };
  const confirm: DialogStatus = { id: "2", kind: "confirm", title: "Ok?", opened_at_ms: 0 };
  assert.deepEqual(answerValue(input, { id: "1", value: "tws" }), { value: "tws" });
  assert.equal(answerValue(input, { id: "1", value: true }), undefined);
  assert.deepEqual(answerValue(confirm, { id: "2", value: false }), { value: false });
  assert.deepEqual(answerValue(confirm, { id: "2", cancel: true }), { value: false });
  assert.deepEqual(answerValue(input, { id: "1", cancel: true }), { value: undefined });
});

test("the editor is published but takes no answer from TWS", async () => {
  const h = harness();
  const result = h.ui.editor("Commit-Nachricht", "fix: ");
  const dialog = h.current()!;
  assert.equal(dialog.kind, "editor");
  assert.equal(answerValue(dialog, { id: dialog.id, value: "x" }), undefined);
  h.pending[0]?.resolve("fix: typo");
  assert.equal(await result, "fix: typo");
  assert.equal(h.current(), null);
});

test("nested dialogs show the newest, then the outer one again", async () => {
  const h = harness();
  const outer = h.ui.confirm("Außen", "?");
  const outerDialog = h.current()!;
  const inner = h.ui.input("Innen");
  const innerDialog = h.current()!;
  assert.notEqual(innerDialog.id, outerDialog.id);
  h.answer({ id: innerDialog.id, value: "x" });
  assert.equal(await inner, "x");
  assert.equal(h.current()?.id, outerDialog.id);
  h.answer({ id: outerDialog.id, value: true });
  assert.equal(await outer, true);
});

test("an aborted caller signal closes the dialog and publishes none", async () => {
  const h = harness();
  const controller = new AbortController();
  const result = h.ui.select("Wahl", ["a"], { signal: controller.signal });
  controller.abort();
  assert.equal(await result, undefined);
  assert.equal(h.current(), null);
});

test("installing twice wraps once", () => {
  const { ui } = fakeUi();
  const hooks = { changed: () => undefined, takeAnswer: async () => null };
  assert.equal(installDialogBridge(ui, hooks), true);
  assert.equal(installDialogBridge(ui, hooks), false);
  assert.equal(installDialogBridge({}, hooks), false);
});
