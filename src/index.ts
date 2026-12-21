import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { open, readFile, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { cleanupStaleSessionMappings, cleanupStaleTempFiles, cleanupSupersededStatusFiles, ensureDirectory, writeAtomic, writeAtomicExclusive } from "./domain/atomic-write.ts";
import { createAsyncQueue } from "./domain/async-queue.ts";
import { findModel, parseChatAction, sessionView } from "./domain/chat-bridge.ts";
import { installDialogBridge, type DialogAnswer, type DialogStatus } from "./domain/dialog-bridge.ts";
import { LivePublisher } from "./domain/live-publisher.ts";
import {
  hasActiveBackgroundActivity,
  installUiBridge,
  type LiveStatus,
  type LiveWidget,
} from "./domain/widget-bridge.ts";
import { prefilledEditorText, takeEditorPrefill } from "./domain/editor-prefill.ts";
import { createThrottledErrorReporter } from "./domain/error-reporter.ts";
import { publishSessionMapping } from "./domain/mapping-publisher.ts";
import { PANE_KEY_FORMAT, defaultStateDir, statusFileName } from "./domain/pane-key.ts";
import { parsePaneInfoOutput, parseZellijPaneInfo, mexPaneInfo } from "./domain/pane-info.ts";
import { ownsInteractivePane, paneOwnershipEvidence } from "./domain/pane-ownership.ts";
import { buildRestoreAck, restoreAckPath, restoreExpectationFromEnvironment, serializeRestoreAck } from "./domain/restore-ack.ts";
import { createRuntimeState, nextStatusTransition, refreshStatusTransition, type FinalWorkState, type RuntimeState, type WorkState } from "./domain/state.ts";
import { ContinuationExecutor } from "./continuation-executor.ts";
import { createSignalEvidenceListener, recordedTerminationSignal } from "./domain/signal-evidence.ts";
import { buildTwsStatusPayload, serializeStatusPayload, type ContinueStatus, type PaneInfo, type RecoveryEvidence, type RunAnchor, type SessionInfo, type ShutdownCause } from "./domain/status.ts";

interface BunSpawnResult {
  readonly stdout: ReadableStream<Uint8Array> | null;
  readonly exited: Promise<number>;
  kill: () => void;
}

interface BunRuntime {
  spawn?: (
    cmd: readonly string[],
    options: { stdin: "ignore"; stdout: "pipe"; stderr: "ignore" },
  ) => BunSpawnResult;
  gc?: (force?: boolean) => void;
}

function getBunRuntime(): BunRuntime | undefined {
  const candidate: unknown = Reflect.get(globalThis, "Bun");
  if (candidate === null || typeof candidate !== "object") {
    return undefined;
  }
  const spawn: unknown = Reflect.get(candidate, "spawn");
  const gc: unknown = Reflect.get(candidate, "gc");
  return {
    spawn: typeof spawn === "function" ? spawn.bind(candidate) : undefined,
    gc: typeof gc === "function" ? gc.bind(candidate) : undefined,
  };
}

function execFileWithBun(
  spawnFn: NonNullable<BunRuntime["spawn"]>,
  file: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let proc: BunSpawnResult;
    try {
      proc = spawnFn([file, ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    } catch (error) {
      reject(error);
      return;
    }
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        proc.kill();
      } catch {
        // Process already exited.
      }
      reject(new Error(`Command timed out after ${timeoutMs}ms: ${file}`));
    }, timeoutMs);
    timer.unref?.();

    const stdoutPromise = proc.stdout ? new Response(proc.stdout).text() : Promise.resolve("");
    Promise.all([proc.exited, stdoutPromise]).then(
      ([exitCode, stdout]) => {
        clearTimeout(timer);
        if (settled) {
          return;
        }
        settled = true;
        if (exitCode !== 0) {
          reject(new Error(`Command failed with exit code ${exitCode}: ${file}`));
          return;
        }
        resolve({ stdout });
      },
      (error) => {
        clearTimeout(timer);
        if (settled) {
          return;
        }
        settled = true;
        reject(error);
      },
    );
  });
}

function execFileAsync(file: string, args: readonly string[], timeoutMs = muxTimeoutMs): Promise<{ stdout: string }> {
  const bunSpawn = getBunRuntime()?.spawn;
  if (bunSpawn) {
    return execFileWithBun(bunSpawn, file, args, timeoutMs);
  }
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve({ stdout });
    });
  });
}
const stateDir = process.env.PI_TMUX_SESSION_MAP_STATE_DIR ?? defaultStateDir();
const twsConfigDir = process.env.PI_TMUX_SESSION_MAP_TWS_CONFIG_DIR ?? join(homedir(), ".config", "tws");
const twsStatusDir = process.env.PI_TMUX_SESSION_MAP_TWS_STATUS_DIR ?? join(twsConfigDir, "pi-status");
const twsTriggerFile = process.env.PI_TMUX_SESSION_MAP_TWS_TRIGGER_FILE ?? join(twsConfigDir, "agent.trigger");
const twsAnswerDir = process.env.PI_TMUX_SESSION_MAP_TWS_ANSWER_DIR ?? join(twsConfigDir, "pi-answers");
const twsLiveDir = process.env.PI_TMUX_SESSION_MAP_TWS_LIVE_DIR ?? join(twsConfigDir, "pi-live");
const twsCommandsDir = process.env.PI_TMUX_SESSION_MAP_TWS_COMMANDS_DIR ?? join(twsConfigDir, "pi-commands");
const twsSessionDir = process.env.PI_TMUX_SESSION_MAP_TWS_SESSION_DIR ?? join(twsConfigDir, "pi-session");
// TWS touches `<live file>.watch` on every chat poll; older means nobody looks.
const liveWatchTtlMs = 15_000;
const tmuxBin = process.env.PI_TMUX_SESSION_MAP_TMUX_BIN ?? "tmux";
const zellijBin = process.env.PI_TMUX_SESSION_MAP_ZELLIJ_BIN ?? "zellij";
const muxTimeoutMs = 1000;
// A restore recreates many panes at once and keeps the tmux server busy, so a
// 1 s `display-message` can time out exactly when a restored Pi starts. Without
// pane info the one-shot restore acknowledgement was never written (observed in
// a 106-session Tart drill on 2026-11-06). While that acknowledgement is
// pending, retry with growing timeouts; about 31 s in total, below the restore
// engine's minimum acknowledgement window of 15 s + 2 s per resumed pane.
const restorePaneInfoTimeoutsMs = (process.env.PI_TMUX_SESSION_MAP_RESTORE_PANE_TIMEOUTS_MS ?? "1000,2000,4000,8000,16000")
  .split(",")
  .map((value) => Number.parseInt(value, 10))
  .filter((value) => Number.isFinite(value) && value > 0);
const cleanupMaxAgeMs = 24 * 60 * 60 * 1000;
const cleanupWindowMs = 60 * 60 * 1000;
const cleanupDelayMs = 1000;
const reconcileIntervalMs = Math.max(
  10_000,
  Number.parseInt(process.env.PI_TMUX_SESSION_MAP_RECONCILE_INTERVAL_MS ?? "60000", 10) || 60_000,
);
const PANE_INFO_FORMAT = `${PANE_KEY_FORMAT}\t#{session_name}\t#{window_index}\t#{pane_index}\t#{pid}`;

type StatusAction = WorkState | "refresh" | null;

type EventAction = {
  mapping: boolean;
  status: StatusAction;
  restoreReason?: string;
  refreshPane?: boolean;
  /** Leaf captured synchronously at agent_start, before the prompt is persisted. */
  runStartLeafId?: string | null;
  /** session_shutdown reason; the cause is resolved when the payload is built. */
  shutdownReason?: string;
};

type ArtifactCache = {
  paneInfo: PaneInfo | undefined;
  paneInfoResolved: boolean;
  mappingSignature: string | null;
  statusSignature: string | null;
  /** session_start reason of a restore acknowledgement not yet written. */
  pendingRestoreReason: string | null;
  /** Anchor of the current agent run; null outside a run. */
  runAnchor: RunAnchor | null;
  /** In-process status of the restore acknowledgement, once known. */
  restoreAckStatus: "resumed" | "mismatch" | undefined;
  /** Auto-continue executor state for the status sidecar. */
  continueState: () => ContinueStatus | null;
  /** The extension dialog waiting for an answer, if any. */
  dialog: DialogStatus | null;
  /** True while mirrored UI widgets/statuses indicate live background work. */
  backgroundActive: boolean;
};

export function effectiveWorkState(state: WorkState, backgroundActive: boolean): WorkState {
  if (
    backgroundActive
    && (state === "idle" || state === "done" || state === "cancelled" || state === "incomplete")
  ) {
    return "working";
  }
  return state;
}

export function shutdownCauseFor(reason: string, signal: string | null): ShutdownCause {
  switch (reason) {
    case "quit":
      return signal === null ? "quit" : "signal";
    case "reload":
      return "reload";
    default:
      return "replace";
  }
}

type AgentEndMessage = {
  role: string;
  stopReason?: string;
};

export function finalWorkStateForMessages(messages: readonly AgentEndMessage[]): FinalWorkState {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "assistant") {
      continue;
    }
    switch (message.stopReason) {
      case "error":
        return "failed";
      case "aborted":
        return "cancelled";
      case "length":
        return "incomplete";
      default:
        return "done";
    }
  }
  return "done";
}

export function provisionalWorkState(finalState: FinalWorkState): WorkState {
  return finalState === "failed" ? "retrying" : finalState;
}

export async function resolvePaneInfo(timeoutMs = muxTimeoutMs): Promise<PaneInfo | undefined> {
  const tmuxPane = process.env.TMUX_PANE;
  if (process.env.TMUX && tmuxPane) {
    try {
      const { stdout } = await execFileAsync(
        tmuxBin,
        ["display-message", "-p", "-t", tmuxPane, PANE_INFO_FORMAT],
        timeoutMs,
      );
      return parsePaneInfoOutput(stdout, tmuxPane);
    } catch {
      return undefined;
    }
  }

  const zellijSession = process.env.ZELLIJ_SESSION_NAME;
  const zellijPane = process.env.ZELLIJ_PANE_ID;
  if (process.env.ZELLIJ && zellijSession && zellijPane) {
    try {
      const { stdout } = await execFileAsync(
        zellijBin,
        ["--session", zellijSession, "action", "list-panes", "--json", "--all"],
      );
      return parseZellijPaneInfo(stdout, zellijSession, zellijPane);
    } catch {
      return undefined;
    }
  }

  const mexSession = process.env.MEX_SESSION;
  if (mexSession && !process.env.TMUX_PANE) {
    return mexPaneInfo(mexSession);
  }

  return undefined;
}

async function touchTwsTrigger(path = twsTriggerFile): Promise<void> {
  const now = new Date();
  try {
    await utimes(path, now, now);
  } catch {
    try {
      const handle = await open(path, "w", 0o600);
      await handle.close();
    } catch {
      // Status files are still picked up by tws on its periodic scan.
    }
  }
}

export function sessionMappingSignature(
  info: PaneInfo,
  session: SessionInfo,
  sessionId: string,
): string | null {
  if (session.sessionFile === null || info.backend !== "tmux") {
    return null;
  }
  return JSON.stringify([
    info.paneKey,
    info.paneId,
    info.tmuxServerPid,
    session.sessionFile,
    sessionId,
    session.cwd,
    session.sessionName,
  ]);
}

export function reconciliationDelayMs(identity: string, intervalMs = reconcileIntervalMs): number {
  let hash = 2166136261;
  for (const byte of Buffer.from(identity, "utf8")) {
    hash ^= byte;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash % intervalMs;
}

export function twsStatusSignature(
  info: PaneInfo,
  session: SessionInfo,
  state: WorkState,
  startedAtMs: number | null,
  finishedAtMs: number | null,
  sessionId: string,
  evidence: RecoveryEvidence = { runAnchor: null, shutdownCause: null },
  dialog: DialogStatus | null = null,
): string {
  return JSON.stringify([
    dialog,
    evidence.runAnchor,
    evidence.shutdownCause,
    evidence.continueState ?? null,
    info.backend,
    info.paneKey,
    info.paneId,
    info.tmuxServerPid,
    info.sessionName,
    info.windowIndex,
    info.paneIndex,
    session.cwd,
    session.sessionFile,
    session.sessionName,
    sessionId,
    state,
    startedAtMs,
    finishedAtMs,
  ]);
}

async function writeSessionMapping(info: PaneInfo, session: SessionInfo, sessionId: string): Promise<boolean> {
  return (await publishSessionMapping(stateDir, info, session, sessionId)) !== undefined;
}

/**
 * Publish the one-shot restore acknowledgement. The first acknowledgement for a
 * token wins: a later session_start in the same process (for example after
 * /new or /reload) must not replace the proof of what the restore resumed.
 */
async function writeRestoreAcknowledgement(
  info: PaneInfo,
  session: SessionInfo,
  sessionId: string,
  reason: string,
): Promise<"resumed" | "mismatch" | undefined> {
  const expectation = restoreExpectationFromEnvironment();
  if (!expectation) {
    return undefined;
  }
  const ack = buildRestoreAck(expectation, info, session, sessionId, reason, Date.now());
  await ensureDirectory(expectation.ackDir);
  await writeAtomicExclusive(restoreAckPath(expectation), serializeRestoreAck(ack), 0o600);
  return ack.status;
}

/** Resolve pane info for a pending restore acknowledgement, with growing timeouts. */
async function resolvePaneInfoForRestore(): Promise<PaneInfo | undefined> {
  for (const [attempt, timeoutMs] of restorePaneInfoTimeoutsMs.entries()) {
    const info = await resolvePaneInfo(timeoutMs);
    if (info) {
      return info;
    }
    if (attempt + 1 < restorePaneInfoTimeoutsMs.length) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  return undefined;
}

function getSessionInfo(ctx: ExtensionContext): SessionInfo {
  return {
    cwd: ctx.cwd,
    sessionFile: ctx.sessionManager.getSessionFile() ?? null,
    sessionName: ctx.sessionManager.getSessionName() ?? null,
  };
}

function statusDirectory(info: PaneInfo): string {
  switch (info.backend) {
    case "zellij":
      return process.env.PI_TMUX_SESSION_MAP_ZELLIJ_STATUS_DIR
        ?? join(homedir(), ".config", "tws-zellij", "pi-status");
    case "tmux":
    case "mex":
      // mex shares the default tws pi-status dir + trigger with tmux.
      return twsStatusDir;
  }
}

function triggerFile(info: PaneInfo): string {
  switch (info.backend) {
    case "zellij":
      return process.env.PI_TMUX_SESSION_MAP_ZELLIJ_TRIGGER_FILE
        ?? join(homedir(), ".config", "tws-zellij", "agent.trigger");
    case "tmux":
    case "mex":
      return twsTriggerFile;
  }
}

async function writeTwsStatus(
  info: PaneInfo,
  session: SessionInfo,
  state: WorkState,
  updatedAtMs: number,
  startedAtMs: number | null,
  finishedAtMs: number | null,
  sessionId: string,
  evidence: RecoveryEvidence,
  dialog: DialogStatus | null,
): Promise<void> {
  const payload = buildTwsStatusPayload(info, session, state, updatedAtMs, startedAtMs, finishedAtMs,
    { sessionId, piPid: process.pid }, evidence, dialog);

  const directory = statusDirectory(info);
  const fileName = statusFileName(info.paneKey);
  await ensureDirectory(directory);
  await writeAtomic(join(directory, fileName), serializeStatusPayload(payload), 0o600);
  await cleanupSupersededStatusFiles(directory, fileName, info.paneId);

  await touchTwsTrigger(triggerFile(info));
}

async function cleanupStaleFiles(liveTmuxServerPid: string | null): Promise<void> {
  await ensureDirectory(stateDir);
  // One process per time window, including when TWS restores many panes at
  // once. Expired claims are swept with the other temporary files below.
  const window = Math.floor(Date.now() / cleanupWindowMs);
  const claim = join(stateDir, `.maintenance.tmp-${window}`);
  try {
    await writeFile(claim, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") return;
    throw error;
  }
  const zellijStatusDir = process.env.PI_TMUX_SESSION_MAP_ZELLIJ_STATUS_DIR
    ?? join(homedir(), ".config", "tws-zellij", "pi-status");
  await cleanupStaleTempFiles(stateDir, cleanupMaxAgeMs);
  await cleanupStaleTempFiles(twsStatusDir, cleanupMaxAgeMs);
  await cleanupStaleTempFiles(zellijStatusDir, cleanupMaxAgeMs);
  await cleanupStaleSessionMappings(stateDir, 30 * cleanupMaxAgeMs, Date.now(), { liveTmuxServerPid });
}

/** The answer directory next to the pane's status directory. */
function answerDirectory(info: PaneInfo): string {
  switch (info.backend) {
    case "zellij":
      return process.env.PI_TMUX_SESSION_MAP_ZELLIJ_ANSWER_DIR
        ?? join(homedir(), ".config", "tws-zellij", "pi-answers");
    case "tmux":
    case "mex":
      return twsAnswerDir;
  }
}

/** The live directory next to the pane's status directory. */
function liveDirectory(info: PaneInfo): string {
  switch (info.backend) {
    case "zellij":
      return process.env.PI_TMUX_SESSION_MAP_ZELLIJ_LIVE_DIR
        ?? join(homedir(), ".config", "tws-zellij", "pi-live");
    case "tmux":
    case "mex":
      return twsLiveDir;
  }
}

/** The command list directory next to the pane's status directory. */
function commandsDirectory(info: PaneInfo): string {
  switch (info.backend) {
    case "zellij":
      return process.env.PI_TMUX_SESSION_MAP_ZELLIJ_COMMANDS_DIR
        ?? join(homedir(), ".config", "tws-zellij", "pi-commands");
    case "tmux":
    case "mex":
      return twsCommandsDir;
  }
}

/** The session view directory next to the pane's status directory. */
function sessionDirectory(info: PaneInfo): string {
  switch (info.backend) {
    case "zellij":
      return process.env.PI_TMUX_SESSION_MAP_ZELLIJ_SESSION_DIR
        ?? join(homedir(), ".config", "tws-zellij", "pi-session");
    case "tmux":
    case "mex":
      return twsSessionDir;
  }
}

type CommandInfo = { name: string; description?: string; source: string };

/** The invokable commands for TWS's `/` suggestions: name, description, source. */
export function commandList(commands: readonly CommandInfo[]): Array<{ name: string; description: string; source: string }> {
  return commands
    .filter((c) => typeof c?.name === "string" && c.name !== "")
    .map((c) => ({ name: c.name, description: (c.description ?? "").slice(0, 200), source: c.source }));
}

/** Read and remove the pane's answer file; null while there is none. */
export async function takeDialogAnswer(path: string): Promise<DialogAnswer | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return null;
  }
  await unlink(path).catch(() => undefined);
  try {
    const value = JSON.parse(text) as DialogAnswer;
    return typeof value?.id === "string" ? value : null;
  } catch {
    return null;
  }
}

async function applyEventAction(
  ctx: ExtensionContext,
  action: EventAction,
  runtimeState: RuntimeState,
  artifactCache: ArtifactCache,
  errorReporter: ReturnType<typeof createThrottledErrorReporter>,
): Promise<RuntimeState> {
  if (!ownsInteractivePane(paneOwnershipEvidence(ctx.mode, process.stdin.isTTY))) {
    return runtimeState;
  }

  const session = getSessionInfo(ctx);
  const mappingSessionFile = action.mapping ? session.sessionFile : null;
  if (mappingSessionFile === null && action.status === null) {
    return runtimeState;
  }

  if (action.restoreReason !== undefined && restoreExpectationFromEnvironment() !== undefined) {
    artifactCache.pendingRestoreReason = action.restoreReason;
  }
  const restorePending = artifactCache.pendingRestoreReason !== null;
  if (action.refreshPane === true || !artifactCache.paneInfoResolved || (restorePending && !artifactCache.paneInfo)) {
    const resolved = restorePending ? await resolvePaneInfoForRestore() : await resolvePaneInfo();
    // A refresh that fails (tmux busy past its timeout) keeps the last known pane of this
    // process. Dropping it skipped this event's status write, e.g. `working` at agent_start.
    artifactCache.paneInfo = resolved ?? artifactCache.paneInfo;
    artifactCache.paneInfoResolved = true;
  }
  const info = artifactCache.paneInfo;
  if (!info) {
    // A pending restore acknowledgement stays pending; the next event or the
    // periodic reconciliation retries it.
    return runtimeState;
  }

  const sessionId = ctx.sessionManager.getSessionId();
  if (artifactCache.pendingRestoreReason !== null && info.backend === "tmux") {
    // Acknowledge before the mapping: the restore only waits for this file,
    // and a mapping failure must not suppress it.
    artifactCache.restoreAckStatus = await writeRestoreAcknowledgement(info, session, sessionId, artifactCache.pendingRestoreReason);
    artifactCache.pendingRestoreReason = null;
  }

  const mappingSignature = sessionMappingSignature(info, session, sessionId);
  if (mappingSessionFile !== null && mappingSignature !== null && mappingSignature !== artifactCache.mappingSignature) {
    const published = await writeSessionMapping(info, session, sessionId);
    const firstMapping = artifactCache.mappingSignature === null;
    artifactCache.mappingSignature = published ? mappingSignature : null;
    // New sessions and keyboard wakes do not necessarily change the tmux topology.
    // The startup wrapper already schedules one save for all restored live Pis.
    const autosave = process.env.PI_TMUX_SESSION_MAP_AUTOSAVE;
    if (published && firstMapping && info.backend === "tmux" && process.env.TMUX
        && !(action.restoreReason === "startup" && artifactCache.restoreAckStatus) && autosave?.startsWith("/")) {
      execFile(autosave, ["--pi-change"], { timeout: 5000 }, (error) => {
        if (error) errorReporter.report("pi-tmux-session-map: cannot request autosave", error);
      });
    }
  }

  if (action.status === null) {
    return runtimeState;
  }

  const now = Date.now();
  const transition =
    action.status === "refresh"
      ? refreshStatusTransition(runtimeState, now)
      : action.status === runtimeState.lastState
        ? refreshStatusTransition(runtimeState, now)
        : nextStatusTransition(runtimeState, action.status, now);
  if (!transition.shouldWrite) {
    return transition;
  }

  // A run starts on the first `working` after a non-running state; retries keep
  // the anchor. Final states and idle end the run.
  if (transition.state === "working" && runtimeState.lastState !== "working" && runtimeState.lastState !== "retrying") {
    artifactCache.runAnchor = {
      leaf_id: action.runStartLeafId ?? null,
      started_at_ms: transition.startedAtMs ?? now,
    };
  } else if (transition.state !== "working" && transition.state !== "retrying" && transition.state !== "shutdown") {
    artifactCache.runAnchor = null;
  }
  const evidence: RecoveryEvidence = {
    continueState: artifactCache.continueState(),
    runAnchor: artifactCache.runAnchor,
    shutdownCause: action.shutdownReason === undefined
      ? null
      : shutdownCauseFor(action.shutdownReason, recordedTerminationSignal()),
  };

  const writtenState = effectiveWorkState(transition.state, artifactCache.backgroundActive);
  const statusSignature = twsStatusSignature(
    info,
    session,
    writtenState,
    transition.startedAtMs,
    transition.finishedAtMs,
    sessionId,
    evidence,
    artifactCache.dialog,
  );
  if (statusSignature === artifactCache.statusSignature) {
    return transition;
  }

  await writeTwsStatus(info, session, writtenState, now, transition.startedAtMs, transition.finishedAtMs, sessionId, evidence, artifactCache.dialog);
  artifactCache.statusSignature = statusSignature;
  return transition;
}

/**
 * Maps each tmux pane (session:window.pane) to the Pi session file running in
 * it, so tmux-resurrect can restore the exact session (e.g. via a
 * `pi-tmux-resume` wrapper) instead of blindly continuing the newest session
 * of the pane's working directory.
 *
 * Also writes tws-compatible Pi work-status sidecar JSON files so tws can show
 * active/retrying state and distinguish successful, cancelled, incomplete, and
 * failed outcomes.
 */
export default function tmuxSessionMap(pi: ExtensionAPI) {
  const queue = createAsyncQueue();
  const errorReporter = createThrottledErrorReporter();
  let runtimeState = createRuntimeState();
  let pendingFinalState: FinalWorkState = "done";
  const artifactCache: ArtifactCache = {
    paneInfo: undefined,
    paneInfoResolved: false,
    mappingSignature: null,
    statusSignature: null,
    pendingRestoreReason: null,
    runAnchor: null,
    restoreAckStatus: undefined,
    continueState: () => executor?.status() ?? null,
    dialog: null,
    backgroundActive: false,
  };
  let latestStatuses: LiveStatus[] = [];
  let sampleWidgetsRef: (() => LiveWidget[]) | null = null;
  const syncBackgroundActivity = () => {
    const widgets = sampleWidgetsRef ? sampleWidgetsRef() : [];
    const nextBg = hasActiveBackgroundActivity(widgets, latestStatuses);
    if (nextBg !== artifactCache.backgroundActive) {
      artifactCache.backgroundActive = nextBg;
      if (currentCtx) {
        enqueue(currentCtx, { mapping: false, status: "refresh" }).catch(() => undefined);
      }
    }
  };
  // The context of the latest session_start; the dialog bridge outlives a
  // session replacement because Pi keeps the same ui object.
  let currentCtx: ExtensionContext | undefined;
  let ownsPaneNow = false;
  const readPaneInfo = (): PaneInfo | undefined => artifactCache.paneInfo;
  const livePath = () => {
    const info = artifactCache.paneInfo;
    return info ? join(liveDirectory(info), statusFileName(info.paneKey)) : null;
  };
  const live = new LivePublisher(
    {
      watched: async () => {
        const path = livePath();
        if (!ownsPaneNow || path === null) {
          return false;
        }
        try {
          return Date.now() - (await stat(`${path}.watch`)).mtimeMs < liveWatchTtlMs;
        } catch {
          return false;
        }
      },
      write: async (payload) => {
        const path = livePath();
        if (path === null) {
          return;
        }
        await ensureDirectory(liveDirectory(artifactCache.paneInfo!));
        await writeAtomic(path, `${JSON.stringify(payload)}\n`, 0o600);
      },
      clear: async () => {
        const path = livePath();
        if (path !== null) {
          await unlink(path).catch(() => undefined);
        }
      },
    },
    () => currentCtx?.sessionManager.getSessionId() ?? "",
  );
  let commandsSignature: string | null = null;
  // Publish Pi's commands (extensions, templates, skills) for TWS's `/` suggestions.
  const publishCommands = async () => {
    const info = artifactCache.paneInfo;
    if (!ownsPaneNow || !info) {
      return;
    }
    try {
      const list = commandList(pi.getCommands() as CommandInfo[]);
      const payload = JSON.stringify({ schema: 1, session_id: currentCtx?.sessionManager.getSessionId() ?? "", commands: list });
      if (payload === commandsSignature) {
        return;
      }
      await ensureDirectory(commandsDirectory(info));
      await writeAtomic(join(commandsDirectory(info), statusFileName(info.paneKey)), `${payload}\n`, 0o600);
      commandsSignature = payload;
    } catch (error) {
      errorReporter.report("pi-tmux-session-map: failed to publish commands", error);
    }
  };
  let sessionSignature: string | null = null;
  // Publish model, thinking level, context and the models to switch to for
  // TWS's session info and model picker.
  const publishSession = async (ctx: ExtensionContext) => {
    const info = artifactCache.paneInfo;
    if (!ownsPaneNow || !info) {
      return;
    }
    try {
      const view = sessionView({
        sessionId: ctx.sessionManager.getSessionId(),
        model: ctx.model,
        thinking: pi.getThinkingLevel?.(),
        levels: ctx.model?.reasoning ? getSupportedThinkingLevels(ctx.model) : null,
        usage: ctx.getContextUsage?.(),
        // Pi 1.5 and newer; older Pi offers every available model.
        scoped: (ctx as { scopedModels?: readonly { model: { provider?: string; id?: string } }[] }).scopedModels ?? [],
        available: ctx.modelRegistry?.getAvailable?.() ?? [],
      });
      const payload = JSON.stringify(view);
      if (payload === sessionSignature) {
        return;
      }
      await ensureDirectory(sessionDirectory(info));
      await writeAtomic(join(sessionDirectory(info), statusFileName(info.paneKey)), `${payload}\n`, 0o600);
      sessionSignature = payload;
    } catch (error) {
      errorReporter.report("pi-tmux-session-map: failed to publish the session", error);
    }
  };
  // Commands the TWS chat types while Pi is idle; each takes one JSON object.
  pi.registerCommand("tws-tree", {
    description: "TWS: an einem früheren Punkt weitermachen (JSON)",
    handler: async (args, ctx) => {
      const action = parseChatAction(args, "navigate");
      if (action instanceof Error || action.kind !== "navigate") {
        ctx.ui.notify(`tws-tree: ${action instanceof Error ? action.message : "invalid"}`, "error");
        return;
      }
      await ctx.waitForIdle();
      const result = await ctx.navigateTree(action.entry, {
        summarize: action.summarize === true,
        customInstructions: action.instructions,
        label: action.label,
      });
      if (result.cancelled) {
        return;
      }
      if (action.prompt !== undefined) {
        pi.sendUserMessage(action.prompt);
      } else if (!action.summarize && action.label === undefined) {
        // Nothing else is written after a plain move: a marker below the
        // target makes it the file's last entry, so TWS reads the new branch.
        pi.appendEntry("tws-navigate", { entry: action.entry });
      }
    },
  });
  pi.registerCommand("tws-fork", {
    description: "TWS: neue Session ab einem Eintrag (JSON)",
    handler: async (args, ctx) => {
      const action = parseChatAction(args, "fork");
      if (action instanceof Error || action.kind !== "fork") {
        ctx.ui.notify(`tws-fork: ${action instanceof Error ? action.message : "invalid"}`, "error");
        return;
      }
      await ctx.waitForIdle();
      await ctx.fork(action.entry, { position: action.at === true ? "at" : "before" });
    },
  });
  // Pi's `/model <ref>` looks only among the scoped models when there are
  // any and otherwise opens its selector in the terminal, which then takes
  // every later prompt as its search. TWS switches through this command
  // instead: any available model, and an error notice, never a selector.
  pi.registerCommand("tws-model", {
    description: "TWS: Modell wechseln (provider/id)",
    handler: async (args, ctx) => {
      const ref = args.trim();
      const model = findModel(ref, ctx.modelRegistry?.getAvailable?.() ?? []);
      if (!model) {
        ctx.ui.notify(`tws-model: ${ref || "kein Modell"} ist nicht verfügbar`, "error");
        return;
      }
      if (!(await pi.setModel(model))) {
        ctx.ui.notify(`tws-model: ${model.provider} ist nicht angemeldet`, "error");
      }
    },
  });
  pi.registerCommand("tws-label", {
    description: "TWS: Lesezeichen setzen oder entfernen (JSON)",
    handler: async (args, ctx) => {
      const action = parseChatAction(args, "label");
      if (action instanceof Error || action.kind !== "label") {
        ctx.ui.notify(`tws-label: ${action instanceof Error ? action.message : "invalid"}`, "error");
        return;
      }
      pi.setLabel(action.entry, action.label);
    },
  });
  // Wraps ctx.ui once per ui object (bridges ignore a second call).
  const ensureDialogBridge = (ctx: ExtensionContext) => {
    try {
      installDialogBridge(ctx.ui, {
        changed: (dialog) => {
          artifactCache.dialog = dialog;
          if (currentCtx) {
            void enqueue(currentCtx, { mapping: false, status: "refresh" });
          }
        },
        takeAnswer: async () => {
          const info = artifactCache.paneInfo;
          return info ? takeDialogAnswer(join(answerDirectory(info), statusFileName(info.paneKey))) : null;
        },
      });
      const uiBridge = installUiBridge(
        ctx.ui,
        (task) => {
          live.setTask(task);
        },
        {
          onWidgetsChanged: () => {
            live.notifyWidgetsChanged();
            syncBackgroundActivity();
          },
          onStatusesChanged: (statuses) => {
            latestStatuses = statuses;
            live.setStatuses(statuses);
            syncBackgroundActivity();
          },
          onNotice: (level, text) => {
            live.pushNotice(level, text);
          },
        },
      );
      if (uiBridge.installed) {
        sampleWidgetsRef = uiBridge.sampleWidgets;
        live.setWidgetSampler(uiBridge.sampleWidgets, uiBridge.hasWidgets);
        syncBackgroundActivity();
      }
    } catch (error) {
      errorReporter.report("pi-tmux-session-map: failed to bridge dialogs", error);
    }
  };
  const signalEvidence = createSignalEvidenceListener();
  let executor: ContinuationExecutor | undefined;

  const enqueue = async (ctx: ExtensionContext, action: EventAction) => {
    await queue.enqueue(async () => {
      try {
        runtimeState = await applyEventAction(ctx, action, runtimeState, artifactCache, errorReporter);
      } catch (error) {
        errorReporter.report("pi-tmux-session-map: failed to update sidecars", error);
      }
    });
  };

  // TWS's "New Pi with reference" leaves the editor text as a one-shot pane
  // option; it is never submitted.
  const applyEditorPrefill = async (ctx: ExtensionContext) => {
    const paneId = process.env.TMUX_PANE;
    // A restored Pi was started by the restore engine, not by TWS; skipping
    // it spares a tmux server that is busy recreating panes.
    if (!process.env.TMUX || !paneId || process.env.PI_TMUX_RESTORE_TOKEN !== undefined) {
      return;
    }
    try {
      const text = await takeEditorPrefill(async (args) => (await execFileAsync(tmuxBin, args)).stdout, paneId);
      if (text !== null) {
        ctx.ui.setEditorText(prefilledEditorText(text, ctx.ui.getEditorText() ?? ""));
      }
    } catch (error) {
      errorReporter.report("pi-tmux-session-map: failed to take the editor prefill", error);
    }
  };

  let reconciliationTimer: ReturnType<typeof setTimeout> | undefined;
  let reconciliationActive = false;

  const stopReconciliation = () => {
    reconciliationActive = false;
    if (reconciliationTimer !== undefined) {
      clearTimeout(reconciliationTimer);
      reconciliationTimer = undefined;
    }
  };

  const scheduleReconciliation = (ctx: ExtensionContext, delayMs: number) => {
    reconciliationTimer = setTimeout(async () => {
      reconciliationTimer = undefined;
      if (!reconciliationActive) {
        return;
      }
      syncBackgroundActivity();
      await enqueue(ctx, { mapping: true, status: "refresh", refreshPane: true });
      if (
        runtimeState.lastState !== "working"
        && runtimeState.lastState !== "retrying"
        && !artifactCache.backgroundActive
      ) {
        // Reclaim subprocess pipe buffers immediately on idle panes so periodic
        // reconciliation does not dirty MADV_FREE pages over hours of idle time.
        const gc = getBunRuntime()?.gc;
        if (gc) {
          gc(true);
          gc(true);
        }
      }
      if (reconciliationActive) {
        scheduleReconciliation(ctx, reconcileIntervalMs);
      }
    }, delayMs);
    reconciliationTimer.unref();
  };

  const startReconciliation = (ctx: ExtensionContext) => {
    stopReconciliation();
    if (
      !process.env.TMUX
      || !process.env.TMUX_PANE
      || !ownsInteractivePane(paneOwnershipEvidence(ctx.mode, process.stdin.isTTY))
    ) {
      return;
    }
    reconciliationActive = true;
    scheduleReconciliation(ctx, reconciliationDelayMs(process.env.TMUX_PANE));
  };

  // Intentionally no cleanup on session_shutdown: the mapping must survive a
  // tmux server restart so resurrect can restore the exact session.
  pi.on("session_start", async (event, ctx) => {
    // Only the visible interactive Pi owns the pane; print, RPC and headless
    // children never install a signal listener or take the editor prefill.
    const ownsPane = ownsInteractivePane(paneOwnershipEvidence(ctx.mode, process.stdin.isTTY));
    // First, so the text appears as soon as possible after Pi's editor.
    const prefill = ownsPane && event.reason === "startup" ? applyEditorPrefill(ctx) : Promise.resolve();
    artifactCache.paneInfo = undefined;
    artifactCache.paneInfoResolved = false;
    artifactCache.mappingSignature = null;
    artifactCache.statusSignature = null;
    artifactCache.pendingRestoreReason = null;
    artifactCache.runAnchor = null;
    artifactCache.dialog = null;
    runtimeState = createRuntimeState();
    await enqueue(ctx, {
      mapping: true,
      status: "idle",
      restoreReason: event.reason,
      refreshPane: true,
    });
    if (ownsPane) {
      signalEvidence.install();
    }
    currentCtx = ctx;
    ownsPaneNow = ownsPane;
    if (ownsPane) {
      ensureDialogBridge(ctx);
    }
    // Auto-continue executor: only the restored Pi that the restore engine
    // planned (PI_TMUX_CONTINUE_PLAN), once, at its startup.
    if (ownsPane && event.reason === "startup" && executor === undefined && process.env.TMUX) {
      executor = ContinuationExecutor.fromEnvironment(
        {
          ackResumed: () => (artifactCache.restoreAckStatus === undefined ? undefined : artifactCache.restoreAckStatus === "resumed"),
          paneKey: () => artifactCache.paneInfo?.paneKey ?? null,
          sessionId: () => ctx.sessionManager.getSessionId(),
          sessionFile: () => ctx.sessionManager.getSessionFile() ?? null,
          branch: () => ctx.sessionManager.getBranch() as never,
          idle: () => ctx.isIdle(),
          pendingMessages: () => ctx.hasPendingMessages(),
          editorText: () => ctx.ui.getEditorText() ?? "",
        },
        (message, options) => pi.sendMessage(message, options),
        () => {
          void enqueue(ctx, { mapping: false, status: "refresh" });
        },
      );
      if (executor) {
        // Any keystroke before the dispatch vetoes it (terminal replies do not
        // reach this listener inside tmux; measured in tmux-recovery phase 0).
        ctx.ui.onTerminalInput(() => {
          executor?.noteUserActivity();
          return undefined;
        });
        executor.start();
      }
    }
    startReconciliation(ctx);
    // After the queued status write resolved the pane.
    void queue.enqueue(publishCommands);
    void queue.enqueue(() => publishSession(ctx));
    await prefill;
    const livePane = readPaneInfo();
    if (ownsPane && event.reason === "startup" && livePane) {
      const liveServerPid = livePane.tmuxServerPid;
      // Maintenance must not delay startup, restore acknowledgement or the
      // sidecar queue while many panes are opening or receiving input.
      setTimeout(() => {
        cleanupStaleFiles(liveServerPid).catch((error: unknown) => {
          errorReporter.report("pi-tmux-session-map: failed to clean up stale sidecars", error);
        });
      }, cleanupDelayMs).unref();
    }
  });
  pi.on("input", (event, ctx) => {
    if (event.source !== "extension") {
      executor?.noteUserActivity();
      if (ownsPaneNow && !ctx.isIdle() && typeof event.text === "string" && event.text.trim() !== "") {
        live.enqueueInput("steer", event.text);
      }
    }
    return undefined;
  });
  // Pi 1.5 emits ui_prompt_start/end around extension dialogs; older Pi never does.
  const onUiPrompt = pi.on as unknown as (event: string, handler: () => void) => void;
  onUiPrompt("ui_prompt_start", () => {
    executor?.notePrompt(true);
  });
  onUiPrompt("ui_prompt_end", () => {
    executor?.notePrompt(false);
  });
  // Live view of a running turn for TWS; cheap no-ops while nobody watches.
  pi.on("message_update", (event) => {
    if (ownsPaneNow) {
      live.message(event.message);
    }
  });
  pi.on("message_end", (event, ctx) => {
    if (!ownsPaneNow) {
      return undefined;
    }
    if (artifactCache.mappingSignature === null) {
      // A brand-new session persists its JSONL only after agent_start, so its
      // initial session_start/agent_start publish skips. Publish as soon as the
      // first message lands instead of waiting for the reconciliation interval.
      enqueue(ctx, { mapping: true, status: null }).catch(() => undefined);
    }
    if (event.message.role === "assistant") {
      live.messageEnd();
    } else if (event.message.role === "user") {
      const content = event.message.content;
      const text = typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
              .map((part) => part.text)
              .join("\n")
          : "";
      if (text !== "") {
        live.consumeQueued(text);
      }
    }
    return undefined;
  });
  pi.on("turn_end", (_event, ctx) => {
    if (!ownsPaneNow) {
      return;
    }
    if (artifactCache.mappingSignature === null) {
      enqueue(ctx, { mapping: true, status: null }).catch(() => undefined);
    }
    if (!ctx.hasPendingMessages()) {
      live.clearQueue();
    }
    queue.enqueue(() => publishSession(ctx)).catch(() => undefined);
  });
  pi.on("tool_execution_update", (event) => {
    if (ownsPaneNow) {
      live.tool(event.toolCallId, event.toolName, event.partialResult);
    }
  });
  pi.on("tool_execution_end", (event) => {
    if (ownsPaneNow) {
      live.toolEnd(event.toolCallId);
    }
  });
  pi.on("before_agent_start", (event) => {
    executor?.beforeAgentStart(event as never);
    return undefined;
  });
  pi.on("session_info_changed", async (_event, ctx) => {
    await enqueue(ctx, { mapping: true, status: "refresh", refreshPane: true });
  });
  pi.on("agent_start", async (_event, ctx) => {
    pendingFinalState = "done";
    if (ownsInteractivePane(paneOwnershipEvidence(ctx.mode, process.stdin.isTTY))) {
      ensureDialogBridge(ctx);
    }
    // Read the leaf now: the run's prompt entry is persisted after agent_start.
    const runStartLeafId = ctx.sessionManager.getLeafId() ?? null;
    await enqueue(ctx, { mapping: true, status: "working", refreshPane: true, runStartLeafId });
  });
  // agent_end may be followed by automatic retry/compaction. Keep failures
  // provisional until agent_settled confirms that no continuation will run.
  pi.on("agent_end", async (event, ctx) => {
    pendingFinalState = finalWorkStateForMessages(event.messages);
    await live.turnEnd();
    // When SIGHUP/SIGTERM or a dead-terminal EIO already started process
    // teardown, Pi's dispose() aborts the active run and emits agent_end before
    // session_shutdown. Persist shutdown/signal right away (preserving
    // run_anchor) so a slow session_shutdown hook or 5s terminal-lost timeout
    // can never leave a stale working/cancelled status behind; if the turn had
    // actually finished, the JSONL tail still records stopReason "stop".
    if (recordedTerminationSignal() !== null) {
      await enqueue(ctx, { mapping: false, status: "shutdown", shutdownReason: "quit" });
      return;
    }
    await enqueue(ctx, {
      mapping: true,
      refreshPane: true,
      // Technical errors may still recover through Pi's automatic retry or
      // compaction flow. User aborts and token-limit responses are already
      // definitive and should not briefly look like retries.
      status: provisionalWorkState(pendingFinalState),
    });
  });
  pi.on("agent_settled", async (_event, ctx) => {
    if (recordedTerminationSignal() !== null) {
      return;
    }
    executor?.agentSettled(pendingFinalState);
    await enqueue(ctx, { mapping: true, status: pendingFinalState });
    void queue.enqueue(() => publishSession(ctx));
  });
  // Model and thinking level changes from the terminal or from TWS.
  const onSessionChange = pi.on as unknown as (event: string, handler: (event: unknown, ctx: ExtensionContext) => void) => void;
  for (const event of ["model_select", "thinking_level_select"]) {
    onSessionChange(event, (_event, ctx) => {
      void queue.enqueue(() => publishSession(ctx));
    });
  }
  pi.on("session_shutdown", async (event, ctx) => {
    stopReconciliation();
    executor?.shutdown();
    if (event.reason !== "quit") {
      // A replacement instance installs its own listener; a quit keeps it so a
      // signal that arrives during the shutdown is still recorded.
      signalEvidence.uninstall();
    }
    await enqueue(ctx, { mapping: false, status: "shutdown", shutdownReason: event.reason });
    await live.end();
    artifactCache.paneInfo = undefined;
    artifactCache.paneInfoResolved = false;
    artifactCache.mappingSignature = null;
    artifactCache.statusSignature = null;
    artifactCache.pendingRestoreReason = null;
    artifactCache.runAnchor = null;
    runtimeState = createRuntimeState();
  });
}
