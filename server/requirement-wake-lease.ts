import { randomUUID } from "node:crypto";
import {
  buildRequirementWakeLease,
  DEFAULT_REQUIREMENT_WAKE_LEASE_TTL_MS,
  REQUIREMENT_WAKE_LEASE_MAX_TTL_MS,
  REQUIREMENT_WAKE_LEASE_METADATA_KEY,
  type RequirementWakeLease,
} from "../shared/requirement-wake.ts";
import { describeError } from "./sanitize.ts";

/**
 * R124 — writer-side coordinator for the cross-plugin SW yield lease
 * `agent.metadata["cross-host-orchestrator-requirement-wake-lease"]`.
 *
 * Only this exclusive top-level key is ever patched (`setMetadata({[KEY]: lease})`), never the
 * target/requirement/QA/card/SW projection keys. Renewal is strictly dead-banded to half of the
 * TTL (default 180s -> one write at ~90s), so repeated evaluations/turn events never hot-write
 * metadata. Cleanup patches `{[KEY]: null}` on untrack/archive, settings-off or plugin dispose;
 * if the process crashes without cleanup, session-workbench itself restores its pure standalone
 * fallback once the lease expires. All state lives in this plugin instance only.
 */

export type RequirementWakeLeaseSyncStatus = "active" | "inactive" | "unknown";

export interface RequirementWakeLeaseSyncEntry {
  agentId: string;
  /** active: valid SW projection with suppression capability; inactive: release; unknown: transient read failure. */
  status: RequirementWakeLeaseSyncStatus;
}

export interface RequirementWakeLeaseRecord {
  seq: number;
  heartbeatAt: number;
  ttlMs: number;
  leaseUntil: number;
  written: boolean;
}

export type RequirementWakeLeasePatch = Record<string, RequirementWakeLease | null>;

export interface RequirementWakeLeaseCoordinatorOptions {
  /** Unique id of this plugin instance; defaults to a random UUID. */
  instanceId?: string;
  /** Lease TTL in ms (default 180000, max 300000). */
  ttlMs?: number;
  now: () => number;
  writeMetadata: (agentId: string, patch: RequirementWakeLeasePatch) => Promise<void>;
  log?: (line: string) => void;
  logError?: (line: string) => void;
  /** Retry delay after a failed write (default min(30s, ttl/6), at least 1s). */
  retryDelayMs?: number;
}

export interface RequirementWakeLeaseCoordinator {
  readonly instanceId: string;
  readonly ttlMs: number;
  sync(entries: readonly RequirementWakeLeaseSyncEntry[]): Promise<void>;
  nextDueAt(): number | null;
  release(agentId: string): Promise<void>;
  releaseAll(): Promise<void>;
  getLeaseRecord(agentId: string): RequirementWakeLeaseRecord | undefined;
  dispose(): void;
}

interface ActiveLeaseRecord {
  seq: number;
  heartbeatAt: number;
  ttlMs: number;
  leaseUntil: number;
}

export function createRequirementWakeLeaseCoordinator(options: RequirementWakeLeaseCoordinatorOptions): RequirementWakeLeaseCoordinator {
  const now = options.now;
  const requestedTtl = options.ttlMs;
  const ttlMs = typeof requestedTtl === "number" && Number.isInteger(requestedTtl) && requestedTtl > 0 && requestedTtl <= REQUIREMENT_WAKE_LEASE_MAX_TTL_MS
    ? requestedTtl
    : DEFAULT_REQUIREMENT_WAKE_LEASE_TTL_MS;
  const providedInstance = typeof options.instanceId === "string" && options.instanceId.trim().length > 0 ? options.instanceId.trim() : null;
  const instanceId = providedInstance ?? `cho-${randomUUID()}`;
  const defaultRetry = Math.min(30_000, Math.max(1_000, Math.floor(ttlMs / 6)));
  const retryDelayMs = typeof options.retryDelayMs === "number" && Number.isFinite(options.retryDelayMs) && options.retryDelayMs > 0 ? options.retryDelayMs : defaultRetry;
  const log = options.log ?? (() => {});
  const logError = options.logError ?? ((line: string) => process.stderr.write(`${line}\n`));

  const queues = new Map<string, Promise<void>>();
  const active = new Map<string, ActiveLeaseRecord>();
  const seqCounters = new Map<string, number>();
  /** Agents for which this instance attempted a write (so cleanup knows a key may exist). */
  const attempted = new Set<string>();
  const retryAt = new Map<string, number>();
  const lastStatus = new Map<string, RequirementWakeLeaseSyncStatus>();
  let disposed = false;

  function enqueue(agentId: string, task: () => Promise<void>): Promise<void> {
    const previous = queues.get(agentId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(task).catch(() => {});
    queues.set(agentId, next);
    void next.finally(() => {
      if (queues.get(agentId) === next) queues.delete(agentId);
    });
    return next;
  }

  async function writeLease(agentId: string): Promise<boolean> {
    const seq = (seqCounters.get(agentId) ?? 0) + 1;
    seqCounters.set(agentId, seq);
    attempted.add(agentId);
    let lease: RequirementWakeLease;
    try {
      lease = buildRequirementWakeLease({ instanceId, agentId, heartbeatAt: now(), seq, ttlMs });
    } catch (error) {
      retryAt.set(agentId, now() + retryDelayMs);
      logError(`[requirement-wake-lease] build failed agent=${agentId}: ${describeError(error)}`);
      return false;
    }
    try {
      await options.writeMetadata(agentId, { [REQUIREMENT_WAKE_LEASE_METADATA_KEY]: lease });
      active.set(agentId, { seq: lease.seq, heartbeatAt: lease.heartbeatAt, ttlMs: lease.ttlMs, leaseUntil: lease.leaseUntil });
      retryAt.delete(agentId);
      log(`[requirement-wake-lease] set agent=${agentId} seq=${lease.seq} leaseUntil=${lease.leaseUntil}`);
      return true;
    } catch (error) {
      retryAt.set(agentId, now() + retryDelayMs);
      logError(`[requirement-wake-lease] write failed agent=${agentId}: ${describeError(error)}`);
      return false;
    }
  }

  async function cleanup(agentId: string): Promise<void> {
    if (!attempted.has(agentId)) {
      active.delete(agentId);
      retryAt.delete(agentId);
      return;
    }
    try {
      await options.writeMetadata(agentId, { [REQUIREMENT_WAKE_LEASE_METADATA_KEY]: null });
      log(`[requirement-wake-lease] cleared agent=${agentId}`);
    } catch (error) {
      logError(`[requirement-wake-lease] cleanup failed agent=${agentId}: ${describeError(error)}`);
    }
    active.delete(agentId);
    retryAt.delete(agentId);
    attempted.delete(agentId);
  }

  function release(agentId: string): Promise<void> {
    return enqueue(agentId, async () => {
      lastStatus.set(agentId, "inactive");
      await cleanup(agentId);
    });
  }

  async function releaseAll(): Promise<void> {
    const ids = new Set<string>([...active.keys(), ...attempted, ...retryAt.keys()]);
    await Promise.all(Array.from(ids, (agentId) => release(agentId)));
  }

  return {
    get instanceId() { return instanceId; },
    get ttlMs() { return ttlMs; },
    async sync(entries) {
      if (disposed) return;
      const byId = new Map<string, RequirementWakeLeaseSyncEntry>();
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (entry && typeof entry.agentId === "string" && entry.agentId.length > 0) byId.set(entry.agentId, entry);
      }
      // Release anything that was ever written/attempted but is inactive or no longer managed.
      for (const agentId of Array.from(attempted)) {
        const entry = byId.get(agentId);
        if (!entry || entry.status === "inactive") {
          await enqueue(agentId, async () => {
            lastStatus.set(agentId, "inactive");
            await cleanup(agentId);
          });
        }
      }
      for (const entry of byId.values()) {
        const agentId = entry.agentId;
        if (entry.status === "inactive") {
          lastStatus.set(agentId, "inactive");
          if (attempted.has(agentId)) await release(agentId);
          continue;
        }
        if (entry.status === "unknown") {
          lastStatus.set(agentId, "unknown");
          // Transient metadata refresh failure: do not write or clean up; retry read with bounded delay.
          const record = active.get(agentId);
          if (record) {
            const current = now();
            const retry = retryAt.get(agentId);
            if (current >= record.heartbeatAt + Math.floor(record.ttlMs / 2) && (retry === undefined || current >= retry)) {
              retryAt.set(agentId, current + retryDelayMs);
            }
          }
          continue;
        }
        lastStatus.set(agentId, "active");
        const current = now();
        const record = active.get(agentId);
        const retry = retryAt.get(agentId);
        if (retry !== undefined && current < retry) continue;
        const due = !record || current >= record.heartbeatAt + Math.floor(record.ttlMs / 2) || current >= record.leaseUntil;
        if (!due) continue;
        await enqueue(agentId, async () => {
          await writeLease(agentId);
        });
      }
    },
    nextDueAt() {
      let earliest: number | null = null;
      const consider = (at: number) => {
        if (!Number.isFinite(at)) return;
        if (earliest === null || at < earliest) earliest = at;
      };
      for (const [agentId, record] of active) {
        const status = lastStatus.get(agentId) ?? "active";
        if (status === "inactive") continue;
        const retry = retryAt.get(agentId);
        if (retry !== undefined) consider(retry);
        else consider(record.heartbeatAt + Math.floor(record.ttlMs / 2));
      }
      for (const [agentId, retry] of retryAt) {
        if (active.has(agentId)) continue;
        if (lastStatus.get(agentId) === "inactive") continue;
        consider(retry);
      }
      return earliest;
    },
    release,
    releaseAll,
    getLeaseRecord(agentId) {
      const record = active.get(agentId);
      return record ? { ...record, written: true } : undefined;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      void releaseAll().catch(() => {});
    },
  };
}
