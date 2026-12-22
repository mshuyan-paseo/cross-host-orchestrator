import type { AgentToolContext } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CrossHostOrchestratorSettingsValues } from "../shared/settings.ts";
import { describeError } from "./sanitize.ts";

/**
 * Relay-recovery child notification re-delivery (dispatch 39 / R15).
 *
 * Root cause being mitigated (report-38): a Paseo 0.22.0 durable remote-subscription watch can go
 * silently deaf when its host link drops while the watch has no in-flight RPC, so a child's finish
 * notification is never enqueued and the subscription is never cleaned on archive. This module does
 * NOT touch Paseo internals or the durable subscription store. When a connected host recovers from
 * an offline episode, it lists that host's child sessions whose parent lives on THIS daemon,
 * classifies them, and delivers ONE aggregate message per local parent so the parent can act:
 *   A completed during/after the outage  -> re-delivered completion notice (with last reply excerpt)
 *     (also covers children that ERRORED during/after the outage: the lost error notice is
 *      re-delivered with the last reply excerpt and explicit "子会话已报错结束" wording)
 *   B still running/initializing         -> parent rebuilds the subscription (unsubscribe+subscribe)
 *   C archived during/after the outage   -> parent unsubscribes (cleans residue); a C-only batch
 *     is delivered ONLY when the parent is running or waiting (waitingOn > 0)
 *   D idle since before the outage       -> LOG-ONLY counter; never delivered, never wakes a parent
 *
 * Dispatch 76-A (R23, 2026-12-20 user screenshot): every relay reconnect used to deliver D-class
 * children (and C-only residue) to long-finished CLOSED historical parents, waking them for a
 * fake finish notification. Zero activity during the outage cannot lose a completion notice, and
 * reusing such a child later via send_agent_prompt re-establishes its subscription automatically,
 * so D is counted for diagnostics but never delivered; C-only residue only reminds a parent that
 * is actually active or waiting. A/B keep their full original semantics.
 *
 * closed is NOT terminal (dispatch 44 rework, verified against 0.22.0 agent-manager.js): closed
 * sessions are resumable (send_agent_prompt resumes them), and retiring a provider closes all its
 * sessions. Daemon restart (dispatch 47 R1-2 correction, verified against 0.22.0
 * restart-recovery/index.js + agent-projections.js): startup recovery rewrites ONLY stored
 * running/initializing records to lastStatus "closed"; idle/error/closed keep their lastStatus.
 * Stored-state EVENTS are dispatched with lifecycle "closed", but the agents.list projection
 * returns record.lastStatus — after a restart a child may therefore list as idle, error, or
 * closed, with updatedAt preserved either way. Because closed rides the SAME Td gate and
 * timeline-tail path as idle/error, a child that finished during the outage is re-delivered as A
 * under ANY of those statuses (the closed marker and resume guidance appear when the list
 * actually shows closed); otherwise -> D. Only running/initializing are B.
 *
 * Capability premises verified against @getpaseo/plugin + @getpaseo/client 0.22.0 (see report-39 §1),
 * re-verified unchanged at 0.22.2 (audit 117-G1; AgentSnapshotPayload still carries status + waitingOn):
 *   - hosts.observe() / hosts.list() expose host status + connectedAt (event-driven, read-only).
 *   - hosts.client(serverId).agents.list({filter:{labels,includeArchived,includeBackground}}) lists
 *     remote children incl. archived; snapshot carries status/updatedAt/archivedAt/labels.
 *   - agents.ref(id).send(text,{sourceAgentId,activeTurnBehavior}) delivers to a local parent; an
 *     idle parent starts a new turn, a running parent queues. Carrying a child sourceAgentId makes
 *     the item agent-sourced so the existing notification-delivery promotes it mid-turn.
 *   - The plugin SDK exposes NO durable-subscription rebuild API, so B/C are instructions to the
 *     parent, not performed here (D is log-only since dispatch 76-A).
 *
 * No timed heartbeat wakes any session: the poll only reads the local hosts directory; the only
 * wake is the intended recovery message to a parent that actually has affected children.
 */

type PaseoApiLike = AgentToolContext["paseo"];
type HostDirectoryLike = Awaited<ReturnType<PaseoApiLike["hosts"]["list"]>>;
type HostRowLike = HostDirectoryLike["hosts"][number];
type AgentListResultLike = Awaited<ReturnType<PaseoApiLike["agents"]["list"]>>;
type AgentEntryLike = AgentListResultLike["entries"][number];
type AgentSnapshotLike = AgentEntryLike["agent"];
type AgentHandleLike = ReturnType<PaseoApiLike["agents"]["ref"]>;
type TimelineRefetchResultLike = Awaited<ReturnType<AgentHandleLike["timeline"]["refetch"]>>;
type SendOptionsLike = NonNullable<Parameters<AgentHandleLike["send"]>[1]>;

/** Parent-address label keys; mirrors @getpaseo/protocol/agent-labels (hardcoded to respect the SDK import boundary). */
const PARENT_SERVER_ID_LABEL = "paseo.parent-server-id";
const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";

const RECOVERY_MARKER = "[cross-host-orchestrator] 中继恢复补发";
/**
 * Plugin-owned messageId prefix for recovery messages. The daemon sets the queued item's `id` to the
 * sent messageId (server agent-messages/delivery.js enqueueMessage), and the queue payload exposes
 * `id`, so notification-delivery can recognize these items by this prefix WITHOUT impersonating a
 * child agent (no sourceAgentId). Exported so notification-delivery shares the single source.
 */
export const RECOVERY_MESSAGE_PREFIX = "chnotify-recovery:";
const LIST_PAGE_LIMIT = 200;
const LIST_PAGE_CAP = 50;
const REPLY_EXCERPT_LIMIT = 400;
/** Dedup records older than this are pruned; the store is also capped. */
const DEDUP_TTL_MS = 7 * 24 * 3600 * 1000;
const DEDUP_MAX_ENTRIES = 2000;

export type RecoveryCategory = "A" | "B" | "C" | "D";

export interface ClassifiedChild {
  id: string;
  title: string | null;
  status: string;
  category: RecoveryCategory;
  /** For A: the token identifying the completed turn (turnId or last-turn-end ISO). */
  turnToken?: string;
  /** For A: truncated last assistant reply, when readable. */
  replyExcerpt?: string;
  /** For A: the child ended in a terminal error (status=error); the notice says so explicitly. */
  errored?: boolean;
  /** For A: the child is closed (resumable — host restart / provider reload); the notice says so. */
  closed?: boolean;
}

export interface ChildNotifyRecoveryDeps {
  getSettings: () => CrossHostOrchestratorSettingsValues;
  /** Injectable clock/timers for deterministic tests (same convention as notification-delivery). */
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Dedup persistence; defaults to a JSON file under $PASEO_HOME/plugin-data. */
  storage?: DedupStorage;
  /** One stdout line per trigger/transition; must not contain credentials. */
  log?: (line: string) => void;
  /** Sanitized stderr line for recovery/list/delivery failures; never silent. */
  logError?: (line: string) => void;
}

export interface DedupStorage {
  load(): Promise<Record<string, number>>;
  save(records: Record<string, number>): Promise<void>;
}

export interface ChildNotifyRecovery {
  /** Idempotent: capture the plugin PaseoApi (from a hook context) and start watching. */
  attach(paseo: PaseoApiLike): void;
  settingsChanged(): void;
  dispose(): void;
  /** Exposed for tests: feed a host directory snapshot through the transition detector. */
  ingestDirectory(directory: HostDirectoryLike): void;
}

interface HostWatch {
  serverId: string;
  label: string | null;
  lastConnectedAt: string | null;
  /** Last observed status ("online"/"offline"/"connecting"/"error"/"disabled"/"absent"); for transition logs. */
  lastStatus: string | null;
  /** Earliest observed offline time (ms) of the current merged outage episode; null when none. */
  pendingTd: number | null;
  timer: unknown | null;
  /** Observed online at least once since attach; gates out startup catch-up. */
  seenOnline: boolean;
  /** Failed recovery attempts in the current episode (bounded retry). */
  attempts: number;
  /**
   * Parents already successfully delivered in the CURRENT episode (dispatch 51-A G1-04). A retry
   * after a transient per-parent delivery failure skips these, so a succeeded parent is never
   * re-delivered while a failed one is retried. Cleared whenever the episode is superseded or ends.
   */
  deliveredParents: Set<string>;
  /**
   * Monotonic episode counter (dispatch 47). Bumped at EVERY boundary that starts or supersedes
   * an episode: a fresh outage, a re-drop while an episode is pending, a merge-window (re)arm,
   * and settings disable. attemptRecovery captures it before runRecovery and discards the stale
   * result when it changed mid-flight, so an old recovery can never clear the new pendingTd,
   * touch its attempts, or overwrite its timer.
   */
  episodeSeq: number;
}

/** Backoff between failed recovery retries, and the per-episode attempt cap (never silent, never infinite). */
const RECOVERY_RETRY_BACKOFF_MS = 15_000;
const RECOVERY_MAX_ATTEMPTS = 4;
/**
 * Total budget for one runRecovery (dispatch 44 finding 2). Checked cooperatively between RPCs:
 * an in-flight RPC may still run to its own client timeout (60s list/refetch, 150s send), so the
 * wall-clock overrun is bounded by one RPC, not unbounded. Exceeding the budget counts as ONE
 * failure and follows the normal backoff retry; lock contention does NOT consume an attempt.
 */
const RECOVERY_BUDGET_MS = 120_000;

/** Thrown when a recovery run exceeds RECOVERY_BUDGET_MS between RPCs. */
class RecoveryBudgetError extends Error {
  constructor() {
    super(`recovery exceeded its ${RECOVERY_BUDGET_MS} ms budget`);
    this.name = "RecoveryBudgetError";
  }
}

function defaultStorageFolder(): string {
  return join(process.env.PASEO_HOME ?? join(homedir(), ".paseo"), "plugin-data", "cross-host-orchestrator");
}

export function createFileDedupStorage(folder: string = defaultStorageFolder()): DedupStorage {
  const file = join(folder, "child-notify-recovery.json");
  return {
    async load() {
      try {
        const parsed = JSON.parse(await readFile(file, "utf8")) as { records?: Record<string, number> };
        return parsed && typeof parsed.records === "object" && parsed.records !== null ? parsed.records : {};
      } catch {
        return {};
      }
    },
    async save(records) {
      await mkdir(folder, { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify({ version: 1, records }), "utf8");
      await rename(temporary, file);
    },
  };
}

function parseMs(iso: string | null | undefined): number | null {
  if (typeof iso !== "string" || iso.length === 0) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function excerpt(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= REPLY_EXCERPT_LIMIT ? trimmed : `${trimmed.slice(0, REPLY_EXCERPT_LIMIT)}…`;
}

/** Latest turn end (ms) + last assistant reply + turn token from a tail/wholeTurns timeline page. */
function readLastTurn(page: TimelineRefetchResultLike): { endMs: number | null; reply: string | null; turnId: string | null } {
  const entries = Array.isArray(page?.entries) ? page.entries : [];
  let endMs: number | null = null;
  let reply: string | null = null;
  let turnId: string | null = null;
  for (const entry of entries) {
    const ms = parseMs((entry as { timestamp?: string }).timestamp);
    if (ms !== null && (endMs === null || ms > endMs)) endMs = ms;
    const item = (entry as { item?: { type?: string; text?: string } }).item;
    if (item && item.type === "assistant_message" && typeof item.text === "string") reply = item.text;
    const tid = (entry as { turnId?: string }).turnId;
    if (typeof tid === "string" && tid.length > 0) turnId = tid;
  }
  return { endMs, reply, turnId };
}

export function createChildNotifyRecovery(deps: ChildNotifyRecoveryDeps): ChildNotifyRecovery {
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const storage = deps.storage ?? createFileDedupStorage();
  const log = deps.log ?? ((line) => process.stdout.write(`${line}\n`));
  const logError = deps.logError ?? ((line) => process.stderr.write(`${line}\n`));

  function logTransition(watch: HostWatch, from: string | null, to: string, td: number | null): void {
    log(
      `[child-notify-recovery] transition host=${watch.label ?? watch.serverId} serverId=${watch.serverId} ` +
        `${from ?? "(new)"}→${to}${td !== null ? ` Td=${new Date(td).toISOString()}` : ""}`,
    );
  }

  let paseo: PaseoApiLike | null = null;
  let selfServerId: string | null = null;
  let started = false;
  let disposed = false;
  let pollTimer: unknown | null = null;
  let hostsSubscription: { release(): Promise<void> } | null = null;
  let running = false;
  const watches = new Map<string, HostWatch>();
  let dedup: Record<string, number> = {};
  let dedupLoaded = false;
  /** First-failure-of-streak flags for dedup storage logging (reset on success). */
  let dedupLoadFailedLogged = false;
  let dedupSaveFailedLogged = false;
  /** G2-CHO-01 (dispatch 134-A): first-failure-of-streak flag for parent refresh RPC logging (reset on any successful refresh). */
  let parentRefreshFailedLogged = false;

  const enabled = () => deps.getSettings().childNotifyRecoveryEnabled === true;
  const mergeWindowMs = () => Math.max(1, deps.getSettings().childNotifyRecoveryMergeWindowSeconds) * 1000;
  const pollMs = () => Math.max(1, deps.getSettings().childNotifyRecoveryPollSeconds) * 1000;

  async function ensureDedupLoaded(): Promise<void> {
    if (dedupLoaded) return;
    dedup = await storage.load().then(
      (records) => { dedupLoadFailedLogged = false; return records; },
      (error: unknown) => {
        // Dispatch 44 finding 7: a broken store must not be silent; one line per failure streak.
        if (!dedupLoadFailedLogged) {
          dedupLoadFailedLogged = true;
          logError(`[child-notify-recovery] dedup storage load failed (dedup starts empty): ${describeError(error)}`);
        }
        return {};
      },
    );
    dedupLoaded = true;
  }

  function pruneDedup(): void {
    const cutoff = now() - DEDUP_TTL_MS;
    const entries = Object.entries(dedup).filter(([, at]) => at >= cutoff);
    entries.sort((a, b) => b[1] - a[1]);
    dedup = Object.fromEntries(entries.slice(0, DEDUP_MAX_ENTRIES));
  }

  async function persistDedup(): Promise<void> {
    pruneDedup();
    await storage.save(dedup).then(
      () => { dedupSaveFailedLogged = false; },
      (error: unknown) => {
        if (!dedupSaveFailedLogged) {
          dedupSaveFailedLogged = true;
          logError(`[child-notify-recovery] dedup storage save failed (records kept in memory only): ${describeError(error)}`);
        }
      },
    );
  }

  function cancelRecoveryTimer(watch: HostWatch): void {
    if (watch.timer !== null) {
      clearTimer(watch.timer);
      watch.timer = null;
    }
  }

  function scheduleRecovery(watch: HostWatch, td: number): void {
    cancelRecoveryTimer(watch);
    watch.episodeSeq += 1;
    watch.deliveredParents.clear();
    watch.pendingTd = td;
    watch.attempts = 0;
    watch.timer = setTimer(() => {
      watch.timer = null;
      void attemptRecovery(watch);
    }, mergeWindowMs());
  }

  /**
   * Runs one recovery attempt for the pending episode. pendingTd is cleared only on success; on
   * failure it is kept and a bounded backoff retry is armed, so a transient list/route error is logged
   * and retried instead of silently dropping the episode.
   */
  async function attemptRecovery(watch: HostWatch): Promise<void> {
    const td = watch.pendingTd;
    if (td === null || disposed || !enabled()) return;
    const ep = watch.episodeSeq;
    const outcome = await runRecovery(watch, td);
    // Dispatch 47: a newer episode took over while this recovery was in flight (another
    // offline/online, an absence, or a settings disable). Discard the stale result entirely —
    // ok/busy/failed alike: never clear the new pendingTd, never touch its attempts, never
    // overwrite its timer. The new episode's own merge-window timer drives the next attempt.
    if (disposed || !enabled() || watch.episodeSeq !== ep) return;
    if (outcome === "ok") {
      watch.pendingTd = null;
      watch.attempts = 0;
      watch.deliveredParents.clear();
      return;
    }
    if (outcome === "busy") {
      // Dispatch 44 finding 2: another host's recovery holds the lock. Contention is not a failure:
      // rearm the backoff WITHOUT consuming an attempt, so a slow recovery (up to the budget plus
      // one in-flight RPC) can never exhaust this episode's retry cap and drop it.
      cancelRecoveryTimer(watch);
      watch.timer = setTimer(() => {
        watch.timer = null;
        void attemptRecovery(watch);
      }, RECOVERY_RETRY_BACKOFF_MS);
      return;
    }
    watch.attempts += 1;
    if (watch.attempts >= RECOVERY_MAX_ATTEMPTS) {
      logError(
        `[child-notify-recovery] giving up host=${watch.label ?? watch.serverId} serverId=${watch.serverId} ` +
          `after ${watch.attempts} failed attempts (Td=${new Date(td).toISOString()})`,
      );
      watch.pendingTd = null;
      watch.attempts = 0;
      watch.deliveredParents.clear();
      return;
    }
    cancelRecoveryTimer(watch);
    watch.timer = setTimer(() => {
      watch.timer = null;
      void attemptRecovery(watch);
    }, RECOVERY_RETRY_BACKOFF_MS);
  }

  /** Transition detector shared by the observe stream and the poll safety net. */
  function ingestDirectory(directory: HostDirectoryLike): void {
    if (disposed || !enabled() || !directory) return;
    if (typeof directory.self?.serverId === "string") selfServerId = directory.self.serverId;
    const present = new Set<string>();
    for (const row of directory.hosts ?? []) {
      const serverId = row.serverId;
      if (typeof serverId !== "string" || serverId.length === 0 || serverId === selfServerId) continue;
      present.add(serverId);
      let watch = watches.get(serverId);
      if (!watch) {
        watch = { serverId, label: row.label ?? null, lastConnectedAt: null, lastStatus: null, pendingTd: null, timer: null, seenOnline: false, attempts: 0, episodeSeq: 0, deliveredParents: new Set() };
        watches.set(serverId, watch);
      }
      watch.label = row.label ?? watch.label;
      const prev = watch.lastStatus;
      const status = typeof row.status === "string" ? row.status : "offline";
      if (status === "online") {
        const connectedAt = typeof row.connectedAt === "string" ? row.connectedAt : null;
        // Arm the merge window ONLY on the transition INTO online. Continued online observations must
        // NOT re-arm it, or a poll faster than the window would reset the timer forever (never fire).
        if (watch.pendingTd !== null) {
          if (prev !== "online") {
            logTransition(watch, prev, "online", watch.pendingTd);
            scheduleRecovery(watch, watch.pendingTd);
          }
        } else if (watch.seenOnline && watch.lastConnectedAt && connectedAt && connectedAt !== watch.lastConnectedAt) {
          // Reconnected without a witnessed offline frame: fall back to the previous connectedAt as Td.
          const td = parseMs(watch.lastConnectedAt);
          if (td !== null) {
            logTransition(watch, prev, "online", td);
            scheduleRecovery(watch, td);
          }
        }
        watch.seenOnline = true;
        if (connectedAt) watch.lastConnectedAt = connectedAt;
      } else {
        // Any non-online state (offline/connecting/error/disabled) forms an outage once seen online.
        if (watch.seenOnline) {
          if (watch.pendingTd === null) {
            watch.pendingTd = now();
            watch.episodeSeq += 1;
            watch.deliveredParents.clear();
            watch.attempts = 0;
            logTransition(watch, prev, status, watch.pendingTd);
          } else if (prev === "online") {
            // Dispatch 47: a fresh drop while an episode is pending (in-flight recovery or merge
            // window) supersedes it: keep the EARLIEST Td, but invalidate any in-flight result
            // and reset the retry budget. The reconnect re-arms via scheduleRecovery.
            watch.episodeSeq += 1;
            watch.deliveredParents.clear();
            watch.attempts = 0;
            logTransition(watch, prev, status, watch.pendingTd);
          }
          cancelRecoveryTimer(watch);
        }
      }
      watch.lastStatus = status;
    }
    // A host that disappears from the directory is treated as an outage (Td = disappearance time); the
    // watch is KEPT so a later reappearance recovers. Only never-seen-online hosts are dropped.
    for (const [serverId, watch] of watches) {
      if (present.has(serverId)) continue;
      if (watch.seenOnline) {
        if (watch.pendingTd === null) {
          watch.pendingTd = now();
          watch.episodeSeq += 1;
          watch.attempts = 0;
          logTransition(watch, watch.lastStatus, "absent", watch.pendingTd);
        } else if (watch.lastStatus === "online") {
          // Dispatch 47: symmetric to the non-online re-drop above — disappearance while an
          // episode is pending supersedes it, keeping the earliest Td.
          watch.episodeSeq += 1;
          watch.attempts = 0;
          logTransition(watch, watch.lastStatus, "absent", watch.pendingTd);
        }
        cancelRecoveryTimer(watch);
        watch.lastStatus = "absent";
      } else {
        cancelRecoveryTimer(watch);
        watches.delete(serverId);
      }
    }
  }

  async function listChildren(remote: PaseoApiLike, localServerId: string, overBudget: () => boolean): Promise<AgentSnapshotLike[]> {
    const children: AgentSnapshotLike[] = [];
    let cursor: string | undefined;
    let hasMorePages = false;
    for (let page = 0; page < LIST_PAGE_CAP; page++) {
      if (overBudget()) throw new RecoveryBudgetError();
      const result = await remote.agents.list({
        filter: {
          labels: { [PARENT_SERVER_ID_LABEL]: localServerId },
          includeArchived: true,
          includeBackground: true,
        },
        page: { limit: LIST_PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
      });
      for (const entry of result.entries ?? []) {
        if (entry?.agent) children.push(entry.agent);
      }
      const next = result.pageInfo?.nextCursor;
      hasMorePages = Boolean(result.pageInfo?.hasMore && next);
      if (!hasMorePages) break;
      cursor = next ?? undefined;
    }
    // Dispatch 51-A G1-10: a capped listing is incomplete — surface it instead of silently truncating.
    if (hasMorePages) {
      logError(
        `[child-notify-recovery] child list reached the ${LIST_PAGE_CAP}-page cap for serverId=${localServerId}; listing may be incomplete`,
      );
    }
    return children;
  }

  async function classifyChild(remote: PaseoApiLike, child: AgentSnapshotLike, td: number): Promise<ClassifiedChild | null> {
    const base = { id: child.id, title: child.title ?? null, status: child.status };
    if (child.archivedAt) {
      // Only archives at/after the outage can be residual subscriptions this recovery should clean.
      // Earlier archives are ignored so repeated reconnects do not keep waking the parent about them.
      const archivedMs = parseMs(child.archivedAt);
      if (archivedMs !== null && archivedMs < td) return null;
      return { ...base, category: "C" };
    }
    // Only running/initializing children are genuinely "still running". errored children need their
    // lost ERROR notice re-delivered; closed children are resumable and need their last-turn result
    // re-delivered — both ride the A/D path below. (Restart nuance, dispatch 47 R1-2: startup only
    // rewrites running/initializing to closed; idle/error keep lastStatus in the list projection and
    // ride this same path, so the result is re-delivered under any of these statuses.)
    if (child.status !== "idle" && child.status !== "error" && child.status !== "closed") {
      return { ...base, category: "B" };
    }
    const updatedMs = parseMs(child.updatedAt);
    if (updatedMs !== null && updatedMs < td) return { ...base, category: "D" };
    // Idle/errored/closed with activity at/after Td: read the latest turn to decide A vs D and grab
    // the last reply (for an errored child this is the last reply before the failure).
    const errored = child.status === "error";
    const closed = child.status === "closed";
    try {
      const page = await remote.agents.ref(child.id).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
      const { endMs, reply, turnId } = readLastTurn(page);
      const effectiveEnd = endMs ?? updatedMs;
      if (effectiveEnd !== null && effectiveEnd >= td) {
        return {
          ...base,
          category: "A",
          ...(errored ? { errored: true } : {}),
          ...(closed ? { closed: true } : {}),
          turnToken: turnId ?? (effectiveEnd !== null ? new Date(effectiveEnd).toISOString() : child.updatedAt),
          ...(reply ? { replyExcerpt: excerpt(reply) } : {}),
        };
      }
      return { ...base, category: "D" };
    } catch {
      // Timeline unreadable: fall back to updatedAt as the turn-end proxy.
      if (updatedMs !== null && updatedMs >= td) {
        return { ...base, category: "A", ...(errored ? { errored: true } : {}), ...(closed ? { closed: true } : {}), turnToken: child.updatedAt };
      }
      return { ...base, category: "D" };
    }
  }

  function buildMessage(hostLabel: string | null, serverId: string, td: number, children: ClassifiedChild[]): string {
    const lines: string[] = [];
    lines.push(RECOVERY_MARKER);
    lines.push(`主机: ${hostLabel ?? serverId} (${serverId})`);
    lines.push(`断线窗口: ${new Date(td).toISOString()} → ${new Date(now()).toISOString()}（合并窗口 ${deps.getSettings().childNotifyRecoveryMergeWindowSeconds}s）`);
    lines.push("说明: 中继断线可能导致子会话完成通知丢失或订阅失效。如果你已收到某个子会话的正常完成通知，可忽略对应条目。");
    // Dispatch 76-A (R23): D is intentionally absent — a D entry must never appear in any
    // recovery message (callers filter it out; the renderer has no D section to fall back on).
    const order: ("A" | "B" | "C")[] = ["A", "B", "C"];
    const labels: Record<"A" | "B" | "C", string> = {
      A: "A 断线期间/之后已完成或已报错（补发完成/报错通知）",
      B: "B 仍在运行（订阅可能已失效）",
      C: "C 已归档（清理残留订阅）",
    };
    for (const category of order) {
      const group = children.filter((child) => child.category === category);
      if (group.length === 0) continue;
      lines.push("");
      lines.push(`【${labels[category]}】`);
      for (const child of group) {
        const marker = category === "A" && child.errored ? "（子会话已报错结束）"
          : category === "A" && child.closed ? "（子会话已关闭）" : "";
        lines.push(`- id=${child.id} 标题=${child.title ?? "(无)"} 状态=${child.status}${marker}`);
        if (category === "A" && child.closed) {
          lines.push("  子会话已关闭（可能因宿主重启或 provider 重载），以下是它最后一轮的结果；如果这一轮是被中断的、任务没有完成，请用 send_agent_prompt 续派恢复（约 1 分钟后恢复运行），并执行 unsubscribe_agent + subscribe_agent 重建订阅。");
        }
        if (category === "A" && child.replyExcerpt) lines.push(`  最后回复摘要: ${child.replyExcerpt}`);
      }
      if (category === "A") lines.push("  → 以上为补发的完成/报错通知，无需重复处理。");
      if (category === "B") lines.push("  → 请对上述每个子会话执行 unsubscribe_agent + subscribe_agent 重建订阅。");
      if (category === "C") lines.push("  → 请对上述每个子会话执行 unsubscribe_agent 清理残留订阅。");
    }
    return lines.join("\n");
  }

  async function deliverToParent(local: PaseoApiLike, parentId: string, serverId: string, td: number, ep: number, children: ClassifiedChild[], hostLabel: string | null): Promise<boolean> {
    // No sourceAgentId: impersonating a child would forge provenance and could markReported on its
    // watch, swallowing a real finish notice. Instead the message is plugin/user-sourced and carries
    // the RECOVERY_MESSAGE_PREFIX in its messageId; notification-delivery recognizes that marker and
    // promotes the queued item mid-turn (other user-sourced items stay untouched).
    // Dispatch 51-A G1-01: the messageId MUST be unique per delivery. The daemon (0.22.0) keeps a
    // permanent fingerprint receipt per messageId and rejects a re-send of the same id with different
    // text (`agent_request_key_conflict`). Reusing `parent:td` across episodes/retries/hosts made an
    // updated aggregate permanently unsendable, losing the new completion notice. serverId + episodeSeq
    // + a random suffix make it unique across hosts, episodes, retries and restarts; A-class idempotency
    // is still guaranteed by the persisted dedup store (not by the messageId).
    const options: SendOptionsLike = {
      activeTurnBehavior: "queue",
      messageId: `${RECOVERY_MESSAGE_PREFIX}${parentId}:${serverId}:${td}:${ep}:${randomUUID().slice(0, 8)}`,
    };
    const text = buildMessage(hostLabel, serverId, td, children);
    await local.agents.ref(parentId).send(text, options);
    return true;
  }

  /**
   * "busy" means another host's recovery holds the global serial lock: contention, NOT a failure.
   * The caller rearms without consuming an attempt so a slow recovery can never starve another
   * host's episode (dispatch 44 finding 2).
   */
  async function runRecovery(watch: HostWatch, td: number): Promise<"ok" | "failed" | "busy"> {
    if (disposed || !enabled() || !paseo) return "failed";
    if (selfServerId === null) return "failed";
    if (running) return "busy";
    running = true;
    // Capture this run's episode: a stale in-flight run must never mutate a newer episode's
    // deliveredParents (the newer episode cleared it on supersede; a late add would skip its parent).
    const ep = watch.episodeSeq;
    const local = paseo;
    const localServerId = selfServerId;
    let remote: PaseoApiLike | null = null;
    const counts: Record<RecoveryCategory, number> = { A: 0, B: 0, C: 0, D: 0 };
    let parentsNotified = 0;
    // Dispatch 51-A G1-04: a transient delivery failure to a still-live parent makes the whole round
    // retryable (bounded backoff); retries skip parents already delivered this episode.
    let hadRetryableDeliveryFailure = false;
    const deadline = now() + RECOVERY_BUDGET_MS;
    const overBudget = () => now() >= deadline;
    try {
      await ensureDedupLoaded();
      remote = await local.hosts.client(watch.serverId);
      const children = await listChildren(remote, localServerId, overBudget);
      if (overBudget()) throw new RecoveryBudgetError();
      const byParent = new Map<string, AgentSnapshotLike[]>();
      for (const child of children) {
        const parentId = child.labels?.[PARENT_AGENT_ID_LABEL];
        if (typeof parentId !== "string" || parentId.length === 0) continue;
        const list = byParent.get(parentId) ?? [];
        list.push(child);
        byParent.set(parentId, list);
      }
      for (const [parentId, group] of byParent) {
        if (overBudget()) throw new RecoveryBudgetError();
        // Skip parents already delivered this episode (zero duplicate on retry).
        if (watch.deliveredParents.has(parentId)) continue;
        // Skip parents not on this host or already archived.
        let parentSnapshot: AgentSnapshotLike | null = null;
        try {
          const refetched = await local.agents.ref(parentId).refresh();
          parentSnapshot = refetched?.agent ?? null;
          parentRefreshFailedLogged = false;
        } catch (error) {
          // G2-CHO-01 (dispatch 134-A): a throwing refresh is a transient RPC fault, NOT a missing
          // parent (that is the null path below). Mark the round retryable so the bounded backoff
          // (4 attempts / 15s) re-delivers the pending completion instead of silently dropping it
          // with the episode; log once per failure streak (same pattern as dedup storage failures).
          hadRetryableDeliveryFailure = true;
          if (!parentRefreshFailedLogged) {
            parentRefreshFailedLogged = true;
            logError(
              `[child-notify-recovery] parent refresh failed host=${watch.serverId} parent=${parentId}: ${describeError(error)}; will retry`,
            );
          }
          continue;
        }
        if (!parentSnapshot || parentSnapshot.archivedAt) continue;

        const classified: ClassifiedChild[] = [];
        for (const child of group) {
          if (overBudget()) throw new RecoveryBudgetError();
          const info = await classifyChild(remote, child, td);
          if (!info) continue; // archived before the outage: ignored, not delivered
          if (info.category === "A" && info.turnToken) {
            const key = `${info.id}@${info.turnToken}`;
            if (dedup[key] !== undefined) continue; // this turn's completion already re-delivered
          }
          classified.push(info);
        }
        if (classified.length === 0) continue;
        for (const info of classified) counts[info.category] += 1;
        // Dispatch 76-A (R23): D-class children had zero activity during the outage, so no
        // completion notice could have been lost; delivering them only woke long-finished
        // historical parents on every reconnect. D stays in the log counters but is NEVER
        // delivered — reusing such a child later via send_agent_prompt re-subscribes automatically.
        const deliverable = classified.filter((info) => info.category !== "D");
        if (deliverable.length === 0) {
          log(
            `[child-notify-recovery] skip delivery host=${watch.label ?? watch.serverId} serverId=${watch.serverId} ` +
              `parent=${parentId} reason=pure-D D=${classified.length} (log-only; never wakes a parent)`,
          );
          continue;
        }
        // Dispatch 76-A (R23): a C-only batch (residual archived subscriptions; no lost completion,
        // no running child) may only remind a parent that is actually active or waiting. Waking a
        // closed / idle-with-no-wait historical parent would fabricate a finish notification.
        const hasAOrB = deliverable.some((info) => info.category === "A" || info.category === "B");
        const parentActiveOrWaiting = parentSnapshot.status === "running" || (parentSnapshot.waitingOn ?? 0) > 0;
        if (!hasAOrB && !parentActiveOrWaiting) {
          log(
            `[child-notify-recovery] skip delivery host=${watch.label ?? watch.serverId} serverId=${watch.serverId} ` +
              `parent=${parentId} reason=C-only parentStatus=${parentSnapshot.status} waitingOn=${parentSnapshot.waitingOn ?? 0} ` +
              `C=${deliverable.length} (parent not active/waiting; log-only)`,
          );
          continue;
        }
        try {
          await deliverToParent(local, parentId, watch.serverId, td, watch.episodeSeq, deliverable, watch.label);
          parentsNotified += 1;
          if (watch.episodeSeq === ep) watch.deliveredParents.add(parentId);
          for (const info of deliverable) {
            if (info.category === "A" && info.turnToken) dedup[`${info.id}@${info.turnToken}`] = now();
          }
          // Dispatch 51-A G1-08: persist incrementally so a later failure / budget overrun / restart
          // never loses the dedup marks of already-delivered A-class completions.
          await persistDedup();
        } catch (error) {
          // Delivery failed: log it (sanitized), do not mark dedup. Not silent.
          logError(
            `[child-notify-recovery] delivery failed host=${watch.serverId} parent=${parentId}: ${describeError(error)}`,
          );
          // Recheck the parent live: only a still-live, unarchived parent is worth retrying. An
          // archived/vanished parent has no recipient — retrying would be futile.
          let retryable = true;
          try {
            const rechecked = await local.agents.ref(parentId).refresh();
            const snap = rechecked?.agent ?? null;
            if (!snap || snap.archivedAt) retryable = false;
          } catch {
            retryable = true; // parent state unknown (host down): retry conservatively
          }
          if (retryable) hadRetryableDeliveryFailure = true;
        }
      }
      await persistDedup();
      log(
        `[child-notify-recovery] host=${watch.label ?? watch.serverId} serverId=${watch.serverId} ` +
          `window=${new Date(td).toISOString()}..${new Date(now()).toISOString()} ` +
          `A=${counts.A} B=${counts.B} C=${counts.C} D=${counts.D} parentsNotified=${parentsNotified}`,
      );
      return hadRetryableDeliveryFailure ? "failed" : "ok";
    } catch (error) {
      if (error instanceof RecoveryBudgetError) {
        // Over budget: one failure, normal backoff retry (dispatch 44 finding 2).
        logError(
          `[child-notify-recovery] recovery budget exceeded host=${watch.label ?? watch.serverId} serverId=${watch.serverId}: ${describeError(error)}; will retry`,
        );
      } else {
        // Host offline again / route or listing failed: log (sanitized) and let attemptRecovery retry.
        logError(
          `[child-notify-recovery] recovery failed host=${watch.label ?? watch.serverId} serverId=${watch.serverId}: ${describeError(error)}`,
        );
      }
      return "failed";
    } finally {
      if (remote) await remote.dispose().catch(() => undefined);
      running = false;
    }
  }

  function stopWatching(): void {
    for (const watch of watches.values()) cancelRecoveryTimer(watch);
    watches.clear();
    if (pollTimer !== null) {
      clearTimer(pollTimer);
      pollTimer = null;
    }
    if (hostsSubscription) {
      void hostsSubscription.release().catch(() => undefined);
      hostsSubscription = null;
    }
  }

  let pollListFailing = false;
  // Dispatch 65-A R2-G1-01: single-flight poll. While a hosts.list RPC is in flight the poll timer
  // is null, so a re-entrant armPoll (any settings save / disable→enable lands here) must NOT arm a
  // second timer; the in-flight tick's finally re-arms exactly one. Without this guard each save
  // during the RPC window stacked another perpetual poll chain (duplicated read-only hosts.list).
  let pollInFlight = false;
  function armPoll(): void {
    // Dispatch 51-A G1-09: a disabled feature does no background hosts.list polling (zero idle RPC).
    if (disposed || pollTimer !== null || pollInFlight || !enabled()) return;
    const tick = () => {
      pollTimer = null;
      if (disposed || !paseo || !enabled()) return;
      pollInFlight = true;
      void paseo.hosts
        .list()
        .then((directory) => {
          pollListFailing = false;
          ingestDirectory(directory);
        })
        .catch((error) => {
          // Log the first failure of a streak (not every poll) so a persistent fault is visible, not silent.
          if (!pollListFailing) {
            pollListFailing = true;
            logError(`[child-notify-recovery] hosts.list poll failed: ${describeError(error)}`);
          }
        })
        .finally(() => {
          pollInFlight = false;
          if (!disposed && enabled()) {
            // Defensive: never leave more than one poll timer armed even if a path armed during flight.
            if (pollTimer !== null) clearTimer(pollTimer);
            pollTimer = setTimer(tick, pollMs());
          }
        });
    };
    pollTimer = setTimer(tick, pollMs());
  }

  function startWatching(): void {
    if (!paseo || disposed) return;
    // Event-driven accelerator; the poll below is the reliable backbone.
    try {
      const subscription = paseo.hosts.observe();
      hostsSubscription = subscription;
      void subscription.ready
        .then((snapshot) => ingestDirectory(snapshot))
        .catch((error) => logError(`[child-notify-recovery] hosts.observe ready failed: ${describeError(error)}`));
      subscription.subscribe({
        snapshot: (snapshot) => ingestDirectory(snapshot),
        update: (message) => {
          const payload = (message as { type?: string; payload?: { directory?: HostDirectoryLike } }).payload;
          if ((message as { type?: string }).type === "hosts.changed" && payload?.directory) {
            ingestDirectory(payload.directory);
          }
        },
        error: (error) => logError(`[child-notify-recovery] hosts.observe error: ${describeError(error)}`),
      });
    } catch (error) {
      // observe unavailable: the poll backbone still detects transitions. Not silent.
      logError(`[child-notify-recovery] hosts.observe unavailable: ${describeError(error)}`);
    }
    armPoll();
  }

  return {
    attach(nextPaseo) {
      if (disposed) return;
      // Recovery needs the connected-hosts surface; a context without it (older host / test double)
      // simply leaves the feature inactive instead of throwing.
      if (!nextPaseo || typeof nextPaseo.hosts?.list !== "function") return;
      if (!paseo) paseo = nextPaseo;
      if (started) return;
      started = true;
      void paseo.hosts
        .list()
        .then((directory) => {
          if (typeof directory.self?.serverId === "string") selfServerId = directory.self.serverId;
          // Seed status without arming startup catch-up: ingest with seenOnline=false semantics.
          ingestDirectory(directory);
          startWatching();
          const hostCount = (directory.hosts ?? []).filter(
            (row) => typeof row.serverId === "string" && row.serverId.length > 0 && row.serverId !== selfServerId,
          ).length;
          log(`[child-notify-recovery] attached; watching ${hostCount} hosts`);
        })
        .catch(() => {
          startWatching();
          log("[child-notify-recovery] attached; initial hosts.list failed, poll fallback armed");
        });
    },
    settingsChanged() {
      if (disposed) return;
      if (!enabled()) {
        // Dispatch 51-A G1-09: stop background polling immediately while disabled.
        if (pollTimer !== null) {
          clearTimer(pollTimer);
          pollTimer = null;
        }
        for (const watch of watches.values()) {
          cancelRecoveryTimer(watch);
          watch.pendingTd = null;
          watch.attempts = 0;
          watch.episodeSeq += 1;
          watch.deliveredParents.clear();
        }
      } else {
        // Re-enabled: re-arm the poll backbone (idempotent; no-op if already running).
        armPoll();
      }
    },
    dispose() {
      disposed = true;
      stopWatching();
      started = false;
      paseo = null;
    },
    ingestDirectory,
  };
}
