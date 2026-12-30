import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  MANAGED_WORKSPACE_METADATA_KEY,
  buildManagedWorkspaceMetadata,
  isManagedWorkspaceMetadata,
  isManagedWorkspaceOptOut,
  type ManagedWorkspaceMetadata,
} from "../shared/managed-workspace.ts";
import { sanitizeArchiveWarning, sanitizeErrorText } from "./sanitize.ts";
import { QueryDeadline, QueryDeadlineExceeded } from "./target-host-client.ts";
import { listActiveAgentsFailClosed, type ActiveAgentsFailClosedResult } from "./workspace-active-agents.ts";
import type { PaseoServiceApi } from "./service-paseo.ts";

/**
 * R252 (REQ-38) — target-host managed workspace tagging + automatic non-forced soft reclaim.
 *
 * Installed on EVERY host that runs cross-host-orchestrator. All background work uses the fixed
 * long-lived `server.paseo` service identity supplied by `index.server.ts`; hook-scoped
 * `context.paseo` is never captured, and no direct client package is imported.
 *
 * Ownership marker:
 *  - `workspace.create.before` tags ONLY when the caller is provably a dispatched sub-session /
 *    worker (short bounded refresh), or when the caller explicitly supplied valid managed
 *    metadata (normalized fast channel). Human/UI/CLI creates and ordinary local root sessions
 *    are never tagged, and explicit opt-outs are left untouched.
 *  - A failed/timed-out caller refresh never blocks workspace creation and never tags.
 *
 * Reclaim lifecycle:
 *  - `agent.archive.after` arms/refreshes a debounced reclaim (default 30s) that avoids the host's
 *    archive-before-close race and the natural 5–15s replace-session cadence.
 *  - `agent.create.before`, `agent.create.after` and `workspace.archive.after` cancel a pending
 *    reclaim; the latter two also clear warning blocks and failure streaks.
 *  - `workspace.create.after`, a single delayed startup sweep and a low-frequency local-only
 *    orphan sweep catch managed workspaces that never received a session or survived a restart.
 *    All timers are unref'd and cleared by `dispose()`.
 *
 * Every reclaim is single-flight per workspace, bounded by one shared deadline, and strictly
 * fail-closed: refresh the authoritative snapshot, re-verify the managed marker, list ALL active
 * sessions through the shared guard, and archive only with the non-forced option. Host warnings
 * (dirty worktree, non-empty managed directory, a just-started running session) block the attempt
 * until the next archive event; errors are logged throttled and sanitized, never retried tightly.
 */

type TimerHandle = unknown;

export const DEFAULT_ARCHIVE_RECLAIM_DELAY_MS = 30_000;
export const DEFAULT_ORPHAN_EMPTY_GRACE_MS = 5 * 60_000;
export const DEFAULT_STARTUP_SWEEP_DELAY_MS = 30_000;
export const DEFAULT_SWEEP_INTERVAL_MS = 5 * 60_000;
export const DEFAULT_RECLAIM_TIMEOUT_MS = 15_000;
export const DEFAULT_CALLER_VERIFY_TIMEOUT_MS = 500;
export const RECLAIM_FAILURE_LOG_EVERY = 10;

const WORKSPACE_SWEEP_PAGE_LIMIT = 200;
const WORKSPACE_SWEEP_PAGE_CAP = 1000;
const CURSOR_STRIP_RE = /[\p{White_Space}\p{Cf}\u180E]+/gu;
const VALID_SOURCES = new Set(["hook-local", "controller-timeline", "explicit-metadata"]);
const VALIDATION_SOURCE_FALLBACK: ManagedWorkspaceMetadata["source"] = "explicit-metadata";

export type ReclaimFailureReason =
  | "refresh-timeout"
  | "refresh-error"
  | "guard-failed"
  | "archive-timeout"
  | "archive-error"
  | "exception";

export type ManagedWorkspaceReclaimOutcome =
  | { status: "archived"; workspaceId: string; archivedAt: string }
  | { status: "blocked"; workspaceId: string; warnings: unknown[]; error: string | null }
  | { status: "failed"; workspaceId: string; reason: ReclaimFailureReason; error: string }
  | {
      status: "skipped";
      workspaceId: string;
      reason: "disposed" | "invalid-workspace-id" | "workspace-missing" | "not-managed" | "active-agents" | "workspace-changed";
      activeCount?: number;
    };

export interface ManagedWorkspaceReclaimOptions {
  /** Fixed long-lived `server.paseo` service identity. Never a hook-scoped API. */
  paseo: PaseoServiceApi;
  addHook: PluginServerContext["addHook"];
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
  log?: (line: string) => void;
  logError?: (line: string) => void;
  archiveReclaimDelayMs?: number;
  orphanEmptyGraceMs?: number;
  startupSweepDelayMs?: number;
  sweepIntervalMs?: number;
  reclaimTimeoutMs?: number;
  callerVerifyTimeoutMs?: number;
}

export interface ManagedWorkspaceReclaimService {
  reclaimWorkspaceIfManagedAndEmpty(workspaceId: string): Promise<ManagedWorkspaceReclaimOutcome>;
  sweepOrphanEmptyWorkspaces(): Promise<number>;
  dispose(): void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

function nonBlankString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function finiteNonNegative(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function finitePositive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Latest valid timestamp among the managed marker's createdAt and the workspace's updatedAt /
 * createdAt. Missing optional workspace timestamps are simply absent; ANY present-but-unparseable
 * timestamp (or a missing/invalid managed createdAt anchor) fails closed with `null`.
 */
function latestValidWorkspaceTimestamp(workspace: Record<string, unknown>): number | null {
  const metadata = isPlainRecord(workspace.metadata) ? workspace.metadata : null;
  const inner = metadata && isPlainRecord(metadata[MANAGED_WORKSPACE_METADATA_KEY])
    ? (metadata[MANAGED_WORKSPACE_METADATA_KEY] as Record<string, unknown>)
    : null;
  if (!inner) return null;
  const managedCreated = parseTimestamp(inner.createdAt);
  if (managedCreated === null) return null;
  let latest = managedCreated;
  for (const value of [workspace.updatedAt, workspace.createdAt]) {
    if (value === undefined || value === null) continue;
    const parsed = parseTimestamp(value);
    if (parsed === null) return null;
    if (parsed > latest) latest = parsed;
  }
  return latest;
}

/** Pure worker/sub-session snapshot predicate used by the target-host create hook. */
export function isSubagentOrWorkerSnapshot(agent: unknown): boolean {
  const record = isPlainRecord(agent) ? agent : null;
  if (!record) return false;
  if (typeof record.parentAgentId === "string" && record.parentAgentId.trim().length > 0) return true;
  const labels = isPlainRecord(record.labels) ? record.labels : null;
  if (!labels) return false;
  const parentLabel = labels["paseo.parent-agent-id"];
  if (typeof parentLabel === "string" && parentLabel.trim().length > 0) return true;
  return labels["orchestrator.role"] === "worker" || labels["dsh-orchestrator.role"] === "worker";
}

function safeJson(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    return typeof text === "string" ? text : "[]";
  } catch {
    return "[unserializable]";
  }
}

export function createManagedWorkspaceReclaim(options: ManagedWorkspaceReclaimOptions): ManagedWorkspaceReclaimService {
  const paseo = options.paseo;
  const now = options.now ?? (() => Date.now());
  const rawSetTimer = options.setTimer ?? ((callback: () => void, ms: number): TimerHandle => setTimeout(callback, ms));
  const rawClearTimer = options.clearTimer ?? ((handle: TimerHandle): void => { clearTimeout(handle as ReturnType<typeof setTimeout>); });
  const log = options.log ?? ((line: string) => { process.stdout.write(`${line}\n`); });
  const logError = options.logError ?? ((line: string) => { process.stderr.write(`${line}\n`); });

  const archiveReclaimDelayMs = finiteNonNegative(options.archiveReclaimDelayMs, DEFAULT_ARCHIVE_RECLAIM_DELAY_MS);
  const orphanEmptyGraceMs = finiteNonNegative(options.orphanEmptyGraceMs, DEFAULT_ORPHAN_EMPTY_GRACE_MS);
  const startupSweepDelayMs = finiteNonNegative(options.startupSweepDelayMs, DEFAULT_STARTUP_SWEEP_DELAY_MS);
  const sweepIntervalMs = finitePositive(options.sweepIntervalMs, DEFAULT_SWEEP_INTERVAL_MS);
  const reclaimTimeoutMs = finitePositive(options.reclaimTimeoutMs, DEFAULT_RECLAIM_TIMEOUT_MS);
  const callerVerifyTimeoutMs = finitePositive(options.callerVerifyTimeoutMs, DEFAULT_CALLER_VERIFY_TIMEOUT_MS);

  let disposed = false;
  const hookRemovers: Array<() => void> = [];
  const pendingReclaimTimers = new Map<string, TimerHandle>();
  const blockedByWarnings = new Set<string>();
  const failureStreaks = new Map<string, number>();
  const inFlight = new Map<string, Promise<ManagedWorkspaceReclaimOutcome>>();
  const rerunRequested = new Set<string>();
  /** R252 r2 S-01: per-workspace monotonic epoch invalidates an in-flight reclaim on new activity. */
  const workspaceEpoch = new Map<string, number>();
  let startupTimer: TimerHandle | null = null;
  let sweptTimer: TimerHandle | null = null;
  let orphanWakeTimer: TimerHandle | null = null;
  let orphanWakeAt: number | null = null;
  let sweepInFlight: Promise<number> | null = null;
  let sweepFailureStreak = 0;

  function safeClearTimer(handle: TimerHandle): void {
    try {
      rawClearTimer(handle);
    } catch {
      // Best-effort timer release.
    }
  }

  /** Schedule one timer and always call `.unref?.()` so background maintenance never pins a process. */
  function scheduleTimer(callback: () => void, ms: number): TimerHandle {
    const handle = rawSetTimer(callback, ms);
    try {
      (handle as { unref?: () => void } | null | undefined)?.unref?.();
    } catch {
      // unref is best-effort.
    }
    return handle;
  }

  function safeWrite(sink: (line: string) => void, line: string): void {
    if (disposed) return;
    try {
      sink(line);
    } catch {
      // Logging must never break reclaim or hooks.
    }
  }

  function safeId(value: unknown): string {
    return sanitizeErrorText(typeof value === "string" ? value : String(value ?? ""));
  }

  function clearPendingReclaim(workspaceId: string): void {
    if (!pendingReclaimTimers.has(workspaceId)) return;
    const handle = pendingReclaimTimers.get(workspaceId);
    pendingReclaimTimers.delete(workspaceId);
    safeClearTimer(handle);
  }

  function clearWorkspaceState(workspaceId: string, cancelPending: boolean): void {
    if (cancelPending) clearPendingReclaim(workspaceId);
    blockedByWarnings.delete(workspaceId);
    failureStreaks.delete(workspaceId);
    rerunRequested.delete(workspaceId);
  }

  function bumpWorkspaceEpoch(workspaceId: string): void {
    workspaceEpoch.set(workspaceId, (workspaceEpoch.get(workspaceId) ?? 0) + 1);
  }

  function currentWorkspaceEpoch(workspaceId: string): number {
    return workspaceEpoch.get(workspaceId) ?? 0;
  }

  function schedulePendingReclaim(workspaceId: string): void {
    if (disposed) return;
    clearPendingReclaim(workspaceId);
    const handle = scheduleTimer(() => {
      pendingReclaimTimers.delete(workspaceId);
      if (disposed) return;
      void reclaimWorkspaceIfManagedAndEmpty(workspaceId).catch(() => undefined);
    }, archiveReclaimDelayMs);
    pendingReclaimTimers.set(workspaceId, handle);
  }

  function armOrphanWakeAt(dueAt: number): void {
    if (disposed) return;
    if (orphanWakeTimer !== null && orphanWakeAt !== null && orphanWakeAt <= dueAt) return;
    if (orphanWakeTimer !== null) {
      safeClearTimer(orphanWakeTimer);
      orphanWakeTimer = null;
      orphanWakeAt = null;
    }
    const delay = Math.max(0, dueAt - now());
    orphanWakeAt = dueAt;
    orphanWakeTimer = scheduleTimer(() => {
      orphanWakeTimer = null;
      orphanWakeAt = null;
      if (disposed) return;
      void sweepOrphanEmptyWorkspaces().catch(() => undefined);
    }, delay);
  }

  async function isConfirmedSubagentOrWorker(callerId: string): Promise<boolean> {
    const deadline = new QueryDeadline(callerVerifyTimeoutMs);
    try {
      const result = await deadline.race(paseo.agents.ref(callerId).refresh());
      if (disposed) return false;
      const agent = isPlainRecord(result) ? (isPlainRecord(result.agent) ? result.agent : result) : null;
      return isSubagentOrWorkerSnapshot(agent);
    } catch {
      return false;
    } finally {
      deadline.dispose();
    }
  }

  async function handleWorkspaceCreateBefore(rawRequest: unknown): Promise<Record<string, unknown> | undefined> {
    if (disposed) return undefined;
    try {
      if (!isPlainRecord(rawRequest)) return undefined;
      const request = rawRequest;
      const rawMetadata = request.metadata;
      if (isManagedWorkspaceOptOut(rawMetadata)) return undefined;

      const buildResult = (marker: ManagedWorkspaceMetadata): Record<string, unknown> | undefined => {
        let base: Record<string, unknown>;
        if (rawMetadata === undefined || rawMetadata === null) base = {};
        else if (isPlainRecord(rawMetadata)) base = rawMetadata;
        else return undefined;
        return { ...request, metadata: { ...base, [MANAGED_WORKSPACE_METADATA_KEY]: marker } };
      };

      if (isManagedWorkspaceMetadata(rawMetadata)) {
        const existing = isPlainRecord(rawMetadata) && isPlainRecord(rawMetadata[MANAGED_WORKSPACE_METADATA_KEY])
          ? (rawMetadata[MANAGED_WORKSPACE_METADATA_KEY] as Record<string, unknown>)
          : {};
        const existingSource = typeof existing.source === "string" && VALID_SOURCES.has(existing.source)
          ? (existing.source as ManagedWorkspaceMetadata["source"])
          : VALIDATION_SOURCE_FALLBACK;
        const marker = buildManagedWorkspaceMetadata({
          source: existingSource,
          createdAt: nonBlankString(existing.createdAt) ?? new Date(now()).toISOString(),
          createdByAgentId: nonBlankString(existing.createdByAgentId) ?? nonBlankString(request.callerAgentId),
          createdByServerId: nonBlankString(existing.createdByServerId),
        });
        return buildResult(marker);
      }

      // Channel A: local sub-session/worker creation. Human/CLI creates (no callerAgentId) and
      // ordinary local root sessions (no parent/worker marker) are never tagged.
      const callerRaw = request.callerAgentId;
      if (typeof callerRaw !== "string" || callerRaw.trim().length === 0) return undefined;
      if (rawMetadata !== undefined && rawMetadata !== null && !isPlainRecord(rawMetadata)) return undefined;
      const callerId = callerRaw.trim();
      const confirmed = await isConfirmedSubagentOrWorker(callerId);
      if (disposed || !confirmed) return undefined;
      const marker = buildManagedWorkspaceMetadata({
        source: "hook-local",
        createdByAgentId: callerId,
        createdAt: new Date(now()).toISOString(),
      });
      return buildResult(marker);
    } catch {
      // Never block workspace creation because tagging failed; fail open to the original request.
      return undefined;
    }
  }

  function registerHook(name: Parameters<PluginServerContext["addHook"]>[0], handler: (...args: never[]) => unknown): void {
    const remove = options.addHook(name, handler as never) as unknown;
    if (typeof remove === "function") hookRemovers.push(remove as () => void);
  }

  // Hook 1: precise tagging before creation.
  registerHook("workspace.create.before", async ({ request }: { request: unknown }) => {
    return (await handleWorkspaceCreateBefore(request)) as never;
  });

  // Hook 2: a session archived -> clear warning block + arm/refresh debounce.
  registerHook("agent.archive.after", async ({ agent }: { agent?: unknown }) => {
    if (disposed) return;
    try {
      const record = isPlainRecord(agent) ? agent : null;
      const workspaceId = nonBlankString(record?.workspaceId);
      if (!workspaceId) return;
      blockedByWarnings.delete(workspaceId);
      failureStreaks.delete(workspaceId);
      schedulePendingReclaim(workspaceId);
    } catch {
      // Observation hook must never throw into the host.
    }
  });

  // Hook 3a: replacement session creation starts -> immediately cancel pending reclaim.
  registerHook("agent.create.before", async ({ request }: { request?: unknown }) => {
    if (disposed) return;
    try {
      const record = isPlainRecord(request) ? request : null;
      const workspaceId = nonBlankString(record?.workspaceId);
      if (workspaceId) {
        bumpWorkspaceEpoch(workspaceId);
        clearPendingReclaim(workspaceId);
      }
    } catch {
      // Best-effort protection.
    }
  });

  // Hook 3b: new session confirmed -> cancel pending reclaim and clear warning/failure memory.
  registerHook("agent.create.after", async ({ agent }: { agent?: unknown }) => {
    if (disposed) return;
    try {
      const record = isPlainRecord(agent) ? agent : null;
      const workspaceId = nonBlankString(record?.workspaceId);
      if (workspaceId) {
        bumpWorkspaceEpoch(workspaceId);
        clearWorkspaceState(workspaceId, true);
      }
    } catch {
      // Best-effort protection.
    }
  });

  // Hook 3c: workspace archived (manually or automatically) -> cancel + clear state.
  registerHook("workspace.archive.after", async ({ workspace }: { workspace?: unknown }) => {
    if (disposed) return;
    try {
      const record = isPlainRecord(workspace) ? workspace : null;
      const workspaceId = nonBlankString(record?.id);
      if (workspaceId) {
        bumpWorkspaceEpoch(workspaceId);
        clearWorkspaceState(workspaceId, true);
      }
    } catch {
      // Best-effort cleanup.
    }
  });

  // Hook 4a: managed workspace created -> wake the local orphan sweep at its grace boundary.
  registerHook("workspace.create.after", async ({ workspace }: { workspace?: unknown }) => {
    if (disposed) return;
    try {
      const record = isPlainRecord(workspace) ? workspace : null;
      if (!record) return;
      if (!nonBlankString(record.id)) return;
      if (!isManagedWorkspaceMetadata(record.metadata)) return;
      const latest = latestValidWorkspaceTimestamp(record);
      if (latest === null) return;
      armOrphanWakeAt(latest + orphanEmptyGraceMs);
    } catch {
      // Observation hook must never throw into the host.
    }
  });

  function recordFailure(
    workspaceId: string,
    reason: ReclaimFailureReason,
    rawError: unknown,
  ): ManagedWorkspaceReclaimOutcome {
    if (disposed) return { status: "skipped", workspaceId, reason: "disposed" };
    const safeError = sanitizeErrorText(rawError);
    const streak = (failureStreaks.get(workspaceId) ?? 0) + 1;
    failureStreaks.set(workspaceId, streak);
    if (streak === 1 || streak % RECLAIM_FAILURE_LOG_EVERY === 0) {
      safeWrite(
        logError,
        `[managed-workspace-reclaim] ${reason} workspace=${safeId(workspaceId)} (streak ${streak}): ${safeError}`,
      );
    }
    return { status: "failed", workspaceId, reason, error: safeError };
  }

  function sanitizeWarningList(warnings: unknown[]): unknown[] {
    return warnings.map((warning) => {
      if (isPlainRecord(warning)) {
        try {
          return sanitizeArchiveWarning(warning as { message?: unknown; params?: unknown });
        } catch {
          return "[unavailable]";
        }
      }
      return sanitizeErrorText(warning);
    });
  }

  function handleArchiveOutcome(workspaceId: string, rawOutcome: unknown): ManagedWorkspaceReclaimOutcome {
    if (disposed) return { status: "skipped", workspaceId, reason: "disposed" };
    if (!isPlainRecord(rawOutcome)) {
      return recordFailure(workspaceId, "archive-error", "workspace archive returned a malformed result");
    }
    const archivedAt = rawOutcome.archivedAt;
    if (typeof archivedAt === "string" && archivedAt.trim().length > 0) {
      clearWorkspaceState(workspaceId, true);
      safeWrite(
        log,
        `[managed-workspace-reclaim] auto-archived workspace=${safeId(workspaceId)} archivedAt=${safeId(archivedAt)}`,
      );
      return { status: "archived", workspaceId, archivedAt };
    }
    const warnings = Array.isArray(rawOutcome.warnings) ? (rawOutcome.warnings as unknown[]) : [];
    const rawError = rawOutcome.error;
    if (warnings.length > 0) {
      const safeWarnings = sanitizeWarningList(warnings);
      const safeError = rawError === null || rawError === undefined ? null : sanitizeErrorText(rawError);
      blockedByWarnings.add(workspaceId);
      failureStreaks.delete(workspaceId);
      const warningSummary = sanitizeErrorText(safeJson(safeWarnings));
      safeWrite(
        log,
        `[managed-workspace-reclaim] archive blocked workspace=${safeId(workspaceId)} warnings=${warningSummary}${safeError ? ` error=${safeError}` : ""}`,
      );
      return { status: "blocked", workspaceId, warnings: safeWarnings, error: safeError };
    }
    const errorText = rawError === null || rawError === undefined
      ? "workspace archive returned archivedAt=null without warnings"
      : rawError;
    return recordFailure(workspaceId, "archive-error", sanitizeErrorText(errorText));
  }

  async function attemptReclaim(workspaceId: string, expectedEpoch: number): Promise<ManagedWorkspaceReclaimOutcome> {
    if (disposed) return { status: "skipped", workspaceId, reason: "disposed" };
    const changedDuringAttempt = (): boolean => currentWorkspaceEpoch(workspaceId) !== expectedEpoch;
    const deadline = new QueryDeadline(reclaimTimeoutMs);
    try {
      let snapshot: unknown;
      try {
        snapshot = await deadline.race(paseo.workspaces.ref(workspaceId).refresh());
      } catch (err) {
        if (disposed) return { status: "skipped", workspaceId, reason: "disposed" };
        const reason = err instanceof QueryDeadlineExceeded ? "refresh-timeout" : "refresh-error";
        return recordFailure(workspaceId, reason, sanitizeErrorText(err));
      }
      if (disposed) return { status: "skipped", workspaceId, reason: "disposed" };
      // R252 r2 S-01: a replacement session/archive event during refresh invalidates this attempt.
      if (changedDuringAttempt()) return { status: "skipped", workspaceId, reason: "workspace-changed" };
      if (snapshot === null) {
        clearWorkspaceState(workspaceId, true);
        return { status: "skipped", workspaceId, reason: "workspace-missing" };
      }
      if (!isPlainRecord(snapshot)) {
        return recordFailure(workspaceId, "refresh-error", "workspace refresh returned a malformed snapshot");
      }
      if (!isManagedWorkspaceMetadata(snapshot.metadata)) {
        clearWorkspaceState(workspaceId, true);
        return { status: "skipped", workspaceId, reason: "not-managed" };
      }

      let listing: ActiveAgentsFailClosedResult;
      try {
        listing = await listActiveAgentsFailClosed(paseo, workspaceId, deadline, reclaimTimeoutMs, "managed-workspace-reclaim");
      } catch (err) {
        if (disposed) return { status: "skipped", workspaceId, reason: "disposed" };
        return recordFailure(workspaceId, "guard-failed", sanitizeErrorText(err));
      }
      if (disposed) return { status: "skipped", workspaceId, reason: "disposed" };
      // R252 r2 S-01: re-check after the fail-closed active-agent listing, immediately before any
      // archive request; a new session/archive event during the listing aborts without archiving.
      if (changedDuringAttempt()) return { status: "skipped", workspaceId, reason: "workspace-changed" };
      if (!listing.ok) {
        return recordFailure(workspaceId, "guard-failed", listing.message);
      }
      if (listing.agents.length > 0) {
        failureStreaks.delete(workspaceId);
        return { status: "skipped", workspaceId, reason: "active-agents", activeCount: listing.agents.length };
      }

      let rawOutcome: unknown;
      try {
        // Non-forced soft archive only. Local disk directories are never deleted by this plugin.
        rawOutcome = await deadline.race(paseo.workspaces.archive(workspaceId, { force: false }));
      } catch (err) {
        if (disposed) return { status: "skipped", workspaceId, reason: "disposed" };
        const reason = err instanceof QueryDeadlineExceeded ? "archive-timeout" : "archive-error";
        return recordFailure(workspaceId, reason, sanitizeErrorText(err));
      }
      if (disposed) return { status: "skipped", workspaceId, reason: "disposed" };
      return handleArchiveOutcome(workspaceId, rawOutcome);
    } catch (err) {
      if (disposed) return { status: "skipped", workspaceId, reason: "disposed" };
      return recordFailure(workspaceId, "exception", sanitizeErrorText(err));
    } finally {
      deadline.dispose();
    }
  }

  function reclaimWorkspaceIfManagedAndEmpty(workspaceId: string): Promise<ManagedWorkspaceReclaimOutcome> {
    const normalizedId = typeof workspaceId === "string" ? workspaceId.trim() : "";
    if (disposed) return Promise.resolve({ status: "skipped", workspaceId: normalizedId, reason: "disposed" });
    if (!normalizedId || normalizedId !== workspaceId) {
      return Promise.resolve({ status: "skipped", workspaceId: normalizedId, reason: "invalid-workspace-id" });
    }
    const existing = inFlight.get(workspaceId);
    if (existing) {
      rerunRequested.add(workspaceId);
      return existing;
    }
    let loop!: Promise<ManagedWorkspaceReclaimOutcome>;
    loop = (async (): Promise<ManagedWorkspaceReclaimOutcome> => {
      let last: ManagedWorkspaceReclaimOutcome = { status: "skipped", workspaceId, reason: "disposed" };
      // R252 r2 S-01: capture the epoch when this reclaim invocation enters; any create/archive
      // activity while refresh/listing is pending bumps it and aborts before workspaces.archive.
      const entryEpoch = currentWorkspaceEpoch(workspaceId);
      for (;;) {
        const outcome = await attemptReclaim(workspaceId, entryEpoch);
        last = outcome;
        if (disposed) break;
        if (outcome.status === "archived") break;
        if (outcome.status === "skipped" && (outcome.reason === "workspace-missing" || outcome.reason === "not-managed" || outcome.reason === "workspace-changed")) break;
        if (!rerunRequested.has(workspaceId)) break;
        rerunRequested.delete(workspaceId);
      }
      return last;
    })().finally(() => {
      if (inFlight.get(workspaceId) === loop) inFlight.delete(workspaceId);
      rerunRequested.delete(workspaceId);
    });
    inFlight.set(workspaceId, loop);
    return loop;
  }

  async function listLocalWorkspacesForSweep(): Promise<{ ok: true; entries: unknown[] } | { ok: false; error: string; disposed?: boolean }> {
    const deadline = new QueryDeadline(reclaimTimeoutMs);
    try {
      const entries: unknown[] = [];
      const requested = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < WORKSPACE_SWEEP_PAGE_CAP; page += 1) {
        let raw: unknown;
        try {
          raw = await deadline.race(paseo.workspaces.list({
            includeBackground: true,
            page: { limit: WORKSPACE_SWEEP_PAGE_LIMIT, ...(cursor !== undefined ? { cursor } : {}) },
          }));
        } catch (err) {
          if (disposed) return { ok: false, error: "disposed", disposed: true };
          return { ok: false, error: sanitizeErrorText(err) };
        }
        if (disposed) return { ok: false, error: "disposed", disposed: true };
        if (!isPlainRecord(raw) || !Array.isArray(raw.entries)) {
          return { ok: false, error: "malformed local workspaces list result" };
        }
        const pageInfo = raw.pageInfo;
        if (!isPlainRecord(pageInfo) || typeof pageInfo.hasMore !== "boolean") {
          return { ok: false, error: "malformed local workspaces pageInfo" };
        }
        entries.push(...(raw.entries as unknown[]));
        if (pageInfo.hasMore === false) return { ok: true, entries };
        const next = pageInfo.nextCursor;
        if (typeof next !== "string" || next.replace(CURSOR_STRIP_RE, "").length === 0) {
          return { ok: false, error: "malformed local workspaces cursor" };
        }
        if (requested.has(next)) return { ok: false, error: "repeated local workspaces cursor" };
        requested.add(next);
        cursor = next;
      }
      return { ok: false, error: `local workspaces listing exceeded ${WORKSPACE_SWEEP_PAGE_CAP} pages` };
    } finally {
      deadline.dispose();
    }
  }

  function noteSweepFailure(errorText: string): void {
    if (disposed) return;
    sweepFailureStreak += 1;
    if (sweepFailureStreak === 1 || sweepFailureStreak % RECLAIM_FAILURE_LOG_EVERY === 0) {
      safeWrite(
        logError,
        `[managed-workspace-reclaim] orphan-sweep failed (streak ${sweepFailureStreak}): ${sanitizeErrorText(errorText)}`,
      );
    }
  }

  async function runOrphanSweep(): Promise<number> {
    if (disposed) return 0;
    try {
      const listing = await listLocalWorkspacesForSweep();
      if (disposed) return 0;
      if (!listing.ok) {
        if (!("disposed" in listing && listing.disposed)) noteSweepFailure(listing.error);
        return 0;
      }
      sweepFailureStreak = 0;
      let attempted = 0;
      for (const rawWorkspace of listing.entries) {
        if (disposed) break;
        const workspace = isPlainRecord(rawWorkspace) ? rawWorkspace : null;
        if (!workspace) continue;
        const workspaceId = nonBlankString(workspace.id);
        if (!workspaceId) continue;
        if (workspace.archivingAt !== null && workspace.archivingAt !== undefined) continue;
        if (!isManagedWorkspaceMetadata(workspace.metadata)) continue;
        if (blockedByWarnings.has(workspaceId)) continue;
        if (pendingReclaimTimers.has(workspaceId) || inFlight.has(workspaceId) || rerunRequested.has(workspaceId)) continue;
        const latest = latestValidWorkspaceTimestamp(workspace);
        if (latest === null) continue; // Fail closed: never archive without a valid idle-time anchor.
        const current = now();
        if (!Number.isFinite(current)) continue;
        if (current - latest < orphanEmptyGraceMs) continue;
        attempted += 1;
        await reclaimWorkspaceIfManagedAndEmpty(workspaceId);
      }
      return attempted;
    } catch (err) {
      if (!disposed) noteSweepFailure(sanitizeErrorText(err));
      return 0;
    }
  }

  async function sweepOrphanEmptyWorkspaces(): Promise<number> {
    if (disposed) return 0;
    if (sweepInFlight) return await sweepInFlight;
    const run = runOrphanSweep();
    sweepInFlight = run;
    try {
      return await run;
    } finally {
      if (sweepInFlight === run) sweepInFlight = null;
    }
  }

  function armPeriodicSweep(): void {
    if (disposed) return;
    const handle = scheduleTimer(() => {
      if (sweptTimer === handle) sweptTimer = null;
      if (disposed) return;
      void sweepOrphanEmptyWorkspaces()
        .catch(() => undefined)
        .finally(() => {
          if (!disposed) armPeriodicSweep();
        });
    }, sweepIntervalMs);
    sweptTimer = handle;
  }

  // Hook 4b: one delayed startup sweep + low-frequency local orphan sweep.
  const startupHandle = scheduleTimer(() => {
    if (startupTimer === startupHandle) startupTimer = null;
    if (disposed) return;
    void sweepOrphanEmptyWorkspaces().catch(() => undefined);
  }, startupSweepDelayMs);
  startupTimer = startupHandle;
  armPeriodicSweep();

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    for (const remove of hookRemovers.splice(0)) {
      try {
        remove();
      } catch {
        // Host may already have torn down the hook registry.
      }
    }
    for (const handle of pendingReclaimTimers.values()) safeClearTimer(handle);
    pendingReclaimTimers.clear();
    if (startupTimer !== null) {
      safeClearTimer(startupTimer);
      startupTimer = null;
    }
    if (sweptTimer !== null) {
      safeClearTimer(sweptTimer);
      sweptTimer = null;
    }
    if (orphanWakeTimer !== null) {
      safeClearTimer(orphanWakeTimer);
      orphanWakeTimer = null;
      orphanWakeAt = null;
    }
    blockedByWarnings.clear();
    failureStreaks.clear();
    rerunRequested.clear();
    workspaceEpoch.clear();
    inFlight.clear();
    sweepInFlight = null;
  }

  return { reclaimWorkspaceIfManagedAndEmpty, sweepOrphanEmptyWorkspaces, dispose };
}
