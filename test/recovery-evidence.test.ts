import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { resetRecordedTerminationSignal } from "../src/domain/signal-evidence.ts";
import { loadExtensionHarness } from "./support/extension-harness.ts";

// Evidence for tmux-recovery's auto-continue decision (docs/pi-auto-continue.md
// §3.1 in tmux-recovery): `run_anchor` marks a running agent turn, and
// `shutdown_cause` separates a signal (closed terminal, dead tmux server,
// reboot) from an interactive quit, which both reach extensions as "quit".

const harness = await loadExtensionHarness();
const { shutdownCauseFor } = await import("../src/index.ts");
after(() => harness.cleanup());

test("shutdown causes map session_shutdown reasons and recorded signals", () => {
  assert.equal(shutdownCauseFor("quit", null), "quit");
  assert.equal(shutdownCauseFor("quit", "SIGHUP"), "signal");
  assert.equal(shutdownCauseFor("quit", "SIGTERM"), "signal");
  assert.equal(shutdownCauseFor("quit", "TERMINAL_LOST"), "signal");
  assert.equal(shutdownCauseFor("reload", "SIGHUP"), "reload");
  assert.equal(shutdownCauseFor("new", null), "replace");
  assert.equal(shutdownCauseFor("resume", null), "replace");
  assert.equal(shutdownCauseFor("fork", null), "replace");
});

test("a run anchor captures the leaf before the prompt and survives retries", async () => {
  const session = harness.session("anchor");
  session.leafId = "leaf-before-prompt";
  const handlers = harness.loadExtension();
  await handlers.session_start!({ reason: "startup" }, session.ctx);
  assert.equal(harness.readStatus().run_anchor, null);
  await handlers.agent_start!({}, session.ctx);
  const working = harness.readStatus();
  assert.equal(working.state, "working");
  assert.deepEqual((working.run_anchor as Record<string, unknown>).leaf_id, "leaf-before-prompt");
  const anchor = working.run_anchor;
  // A technical error is provisional (`retrying`); Pi's retry starts another agent run.
  session.leafId = "leaf-after-error";
  await handlers.agent_end!({ messages: [{ role: "assistant", stopReason: "error" }] }, session.ctx);
  assert.equal(harness.readStatus().state, "retrying");
  await handlers.agent_start!({}, session.ctx);
  assert.deepEqual(harness.readStatus().run_anchor, anchor, "a retry keeps the original anchor");
  await handlers.agent_end!({ messages: [{ role: "assistant", stopReason: "stop" }] }, session.ctx);
  await handlers.agent_settled!({}, session.ctx);
  const done = harness.readStatus();
  assert.equal(done.state, "done");
  assert.equal(done.run_anchor, null, "a final state ends the run");
  await handlers.session_shutdown!({ reason: "quit" }, session.ctx);
});

test("an interactive quit during a run is recorded as quit", async () => {
  resetRecordedTerminationSignal();
  const session = harness.session("quit");
  const handlers = harness.loadExtension();
  await handlers.session_start!({ reason: "startup" }, session.ctx);
  await handlers.agent_start!({}, session.ctx);
  await handlers.session_shutdown!({ reason: "quit" }, session.ctx);
  const status = harness.readStatus();
  assert.equal(status.state, "shutdown");
  assert.equal(status.shutdown_cause, "quit");
  assert.notEqual(status.run_anchor, null);
});

test("a signal is recorded even when Pi starts the shutdown before this listener runs", async () => {
  resetRecordedTerminationSignal();
  const session = harness.session("signal");
  const handlers = harness.loadExtension();
  await handlers.session_start!({ reason: "startup" }, session.ctx);
  await handlers.agent_start!({}, session.ctx);
  // Pi registers its own handler with prependListener during init and calls the
  // session_shutdown handlers from it (`void this.shutdown({ fromSignal: true })`).
  // Register the same shape in front of the extension's listener.
  let shutdown: Promise<void> | undefined;
  const piHandler = () => {
    shutdown = Promise.resolve(handlers.session_shutdown!({ reason: "quit" }, session.ctx));
  };
  process.prependListener("SIGHUP", piHandler);
  try {
    process.emit("SIGHUP");
    await shutdown;
  } finally {
    process.removeListener("SIGHUP", piHandler);
  }
  const status = harness.readStatus();
  assert.equal(status.state, "shutdown");
  assert.equal(status.shutdown_cause, "signal");
});

test("a replacement shutdown removes the signal and stream error listeners", async () => {
  const session = harness.session("replace");
  const handlers = harness.loadExtension();
  const beforeSighup = process.listenerCount("SIGHUP");
  const beforeStdoutErr = process.stdout.listenerCount("error");
  await handlers.session_start!({ reason: "startup" }, session.ctx);
  assert.equal(process.listenerCount("SIGHUP"), beforeSighup + 1);
  assert.equal(process.stdout.listenerCount("error"), beforeStdoutErr + 1);
  await handlers.session_shutdown!({ reason: "new" }, session.ctx);
  assert.equal(process.listenerCount("SIGHUP"), beforeSighup);
  assert.equal(process.stdout.listenerCount("error"), beforeStdoutErr);
  assert.equal(harness.readStatus().shutdown_cause, "replace");
});

test("dead-terminal EIO records signal cause and prevents dispose-abort from writing cancelled", async () => {
  resetRecordedTerminationSignal();
  const session = harness.session("terminal-lost");
  session.leafId = "leaf-before-eio";
  const handlers = harness.loadExtension();
  await handlers.session_start!({ reason: "startup" }, session.ctx);
  await handlers.agent_start!({}, session.ctx);
  const anchor = harness.readStatus().run_anchor;
  assert.notEqual(anchor, null);

  // Mirror Pi 1.10 handleTerminalLost(): stdout emits EIO, then dispose()
  // aborts the active run (agent_end with stopReason=aborted) and runs session_shutdown.
  let afterAgentEnd: Record<string, unknown> | undefined;
  let teardown: Promise<void> | undefined;
  const piErrorHandler = () => {
    teardown = (async () => {
      await handlers.agent_end!({ messages: [{ role: "assistant", stopReason: "aborted" }] }, session.ctx);
      afterAgentEnd = harness.readStatus();
      await handlers.agent_settled!({}, session.ctx);
      await handlers.session_shutdown!({ reason: "quit" }, session.ctx);
    })();
  };
  process.stdout.on("error", piErrorHandler);
  try {
    const eio = Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
    process.stdout.emit("error", eio);
    await teardown;
  } finally {
    process.stdout.removeListener("error", piErrorHandler);
    resetRecordedTerminationSignal();
  }
  assert.equal(afterAgentEnd?.state, "shutdown");
  assert.equal(afterAgentEnd?.shutdown_cause, "signal");
  assert.deepEqual(afterAgentEnd?.run_anchor, anchor);
  const status = harness.readStatus();
  assert.equal(status.state, "shutdown");
  assert.equal(status.shutdown_cause, "signal");
  assert.deepEqual(status.run_anchor, anchor);
});

test("a brand-new session publishes its mapping immediately on first message_end", async () => {
  resetRecordedTerminationSignal();
  const session = harness.session("brand-new");
  const log = join(harness.root, "save-events");
  const trigger = join(harness.root, "request-save");
  writeFileSync(trigger, `#!/bin/sh\necho "$*" >> "${log}"\n`, { mode: 0o700 });
  process.env.PI_TMUX_SESSION_MAP_AUTOSAVE = trigger;
  // Simulate Pi before first message: the JSONL file does not exist yet at session_start/agent_start.
  rmSync(session.file, { force: true });
  const stateDir = join(harness.root, "state");
  if (existsSync(stateDir)) {
    for (const file of readdirSync(stateDir).filter((name) => name.endsWith(".session"))) {
      rmSync(join(stateDir, file), { force: true });
    }
  }
  const handlers = harness.loadExtension();
  try {
    await handlers.session_start!({ reason: "startup" }, session.ctx);
    await handlers.agent_start!({}, session.ctx);
    const beforeFiles = existsSync(stateDir)
      ? readdirSync(stateDir).filter((name) => name.endsWith(".session"))
      : [];
    assert.deepEqual(beforeFiles, [], "mapping cannot publish before JSONL exists");

    // Pi persists the JSONL header + initiating user message, then emits message_end.
    writeFileSync(
      session.file,
      `${JSON.stringify({ type: "session", version: 3, id: session.id, timestamp: new Date().toISOString(), cwd: harness.root })}\n`,
    );
    handlers.message_end!({ message: { role: "user", content: "hello" } }, session.ctx);
    const deadline = Date.now() + 2000;
    while (
      Date.now() < deadline
      && (!existsSync(stateDir) || readdirSync(stateDir).filter((name) => name.endsWith(".session")).length === 0)
    ) {
      await sleep(20);
    }
    const afterFiles = existsSync(stateDir)
      ? readdirSync(stateDir).filter((name) => name.endsWith(".session"))
      : [];
    assert.equal(afterFiles.length, 2, "both pane-key and pane-id mappings should publish immediately");
    await handlers.agent_start!({}, session.ctx);
    while (!existsSync(log) && Date.now() < deadline) await sleep(20);
    assert.equal(existsSync(log), true, "request a save after first successful publication");
    assert.equal(readFileSync(log, "utf8"), "--pi-change\n");
  } finally {
    delete process.env.PI_TMUX_SESSION_MAP_AUTOSAVE;
    await handlers.session_shutdown!({ reason: "quit" }, session.ctx);
  }
});
