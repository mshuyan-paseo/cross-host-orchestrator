import os from "node:os";
import { QueryCancelled, QueryDeadline, type PaseoApiLike } from "./target-host-client.ts";
import { hostTelemetrySignalSchema, type HostTelemetrySignal } from "./host-telemetry.ts";

/**
 * R123 — transport boundary for target-host capacity signals.
 *
 * The default implementation rides on an existing active workspace's exclusive metadata key
 * (`cross-host-orchestrator.host-telemetry`) through the public Paseo 0.22.4 Workspaces API:
 *   - write: `workspaces.list()` → pick a resident active workspace → `workspaces.ref(id).setMetadata({ [KEY]: signal })`
 *   - read:  `workspaces.list()` (bounded pagination) → validate `metadata[KEY]` strictly → newest valid signal
 *
 * It NEVER creates or opens a workspace just to carry telemetry. If the target host has no active
 * workspace, no write permission, or no Workspaces API, writes are skipped silently (false) and
 * reads return null; the controller then applies its conservative stale/missing degradation.
 * Future Paseo cross-host plugin RPC transports only need to implement this same interface.
 */

export const HOST_TELEMETRY_METADATA_KEY = "cross-host-orchestrator.host-telemetry";

export interface HostTelemetryReadOptions {
  deadline?: QueryDeadline;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Only signals whose `serverId` equals this value are accepted (prevents cross-host mixups). */
  expectedServerId?: string;
  pageLimit?: number;
  maxPages?: number;
}

export interface HostTelemetryWriteOptions {
  deadline?: QueryDeadline;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Directory of the preferred active workspace on the target host. */
  preferredDirectory?: string;
  pageLimit?: number;
  maxPages?: number;
}

export interface HostTelemetryTransport {
  read(api: PaseoApiLike | null | undefined, options?: HostTelemetryReadOptions): Promise<HostTelemetrySignal | null>;
  write(api: PaseoApiLike | null | undefined, signal: HostTelemetrySignal, options?: HostTelemetryWriteOptions): Promise<boolean>;
  /** Optional alias for transports whose method is named publish. */
  publish?(api: PaseoApiLike | null | undefined, signal: HostTelemetrySignal, options?: HostTelemetryWriteOptions): Promise<boolean>;
}

export interface WorkspaceMetadataTelemetryTransportOptions {
  getPreferredDirectory?: () => string | undefined | null;
  timeoutMs?: number;
  pageLimit?: number;
  maxPages?: number;
}

interface WorkspaceEntryLike {
  id?: unknown;
  workspaceDirectory?: unknown;
  directory?: unknown;
  projectRootPath?: unknown;
  cwd?: unknown;
  path?: unknown;
  project?: { checkout?: { cwd?: unknown } } | null;
  metadata?: unknown;
  internal?: unknown;
  background?: unknown;
  archivedAt?: unknown;
  archivingAt?: unknown;
}

interface WorkspaceListLike {
  list?: (options?: Record<string, unknown>) => Promise<{ entries?: unknown; pageInfo?: { hasMore?: unknown; nextCursor?: unknown } | null } | null | undefined> | unknown;
  ref?: (id: string | WorkspaceEntryLike) => { setMetadata?: (patch: Record<string, unknown>) => Promise<unknown> | unknown } | null | undefined;
}

const DEFAULT_PAGE_LIMIT = 100;
const DEFAULT_MAX_PAGES = 10;
const DEFAULT_READ_TIMEOUT_MS = 1500;
const DEFAULT_WRITE_TIMEOUT_MS = 1500;

function workspacesOf(api: PaseoApiLike | null | undefined): WorkspaceListLike | null {
  if (!api || typeof api !== "object") return null;
  const workspaces = (api as unknown as { workspaces?: unknown }).workspaces;
  if (!workspaces || typeof workspaces !== "object") return null;
  return workspaces as WorkspaceListLike;
}

function directoryOf(entry: WorkspaceEntryLike): string {
  const candidates = [
    entry.workspaceDirectory,
    entry.directory,
    entry.projectRootPath,
    entry.project?.checkout?.cwd,
    entry.cwd,
    entry.path,
  ];
  for (const value of candidates) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return "";
}

function normalizeDirectory(value: string): string {
  let normalized = value.trim().replace(/\\/g, "/");
  while (normalized.length > 1 && normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  // Windows drive-letter paths compare case-insensitively; POSIX paths stay exact.
  return /^[a-zA-Z]:\//.test(normalized) ? normalized.toLowerCase() : normalized;
}

function sameDirectory(left: string, right: string): boolean {
  const a = normalizeDirectory(left);
  const b = normalizeDirectory(right);
  if (a.length === 0 || b.length === 0) return false;
  if (/^[a-z]:\//i.test(a) || /^[a-z]:\//i.test(b)) return a.toLowerCase() === b.toLowerCase();
  return a === b;
}

export function isTemporaryWorkspaceDirectory(directory: string): boolean {
  if (typeof directory !== "string" || directory.trim().length === 0) return false;
  const normalized = directory.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (/^[a-z]:\/(?:windows\/)?temp(?:\/|$)/.test(normalized)) return true;
  if (/^[a-z]:\/(?:tmp)(?:\/|$)/.test(normalized)) return true;
  if (/\/appdata\/local\/temp(?:\/|$)/.test(normalized)) return true;
  if (/^\/(?:tmp|var\/tmp|private\/tmp|var\/folders)(?:\/|$)/.test(normalized)) return true;
  try {
    const osTemp = normalizeDirectory(os.tmpdir()).toLowerCase();
    if (osTemp.length > 1 && (normalized === osTemp || normalized.startsWith(`${osTemp}/`))) return true;
  } catch {
    // ignore tmpdir resolution failures
  }
  return false;
}

function activeWorkspaces(entries: readonly unknown[] | null | undefined): WorkspaceEntryLike[] {
  if (!Array.isArray(entries)) return [];
  const active: WorkspaceEntryLike[] = [];
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as WorkspaceEntryLike;
    if (typeof entry.id !== "string" || entry.id.length === 0) continue;
    if (typeof entry.archivedAt === "string" && entry.archivedAt.length > 0) continue;
    // 0.22.4 descriptor authoritative archiving field: `archivingAt` (non-empty = being archived).
    if (typeof entry.archivingAt === "string" && entry.archivingAt.trim().length > 0) continue;
    // S-01: background workspaces are NEVER telemetry carriers, even when explicitly preferred.
    if (entry.background === true) continue;
    active.push(entry);
  }
  return active;
}

/**
 * Deterministic workspace selection for telemetry writes:
 *  - preferred directory match (when configured and present among usable active workspaces) wins;
 *  - otherwise the first non-temporary resident active workspace (not internal/background);
 *  - never returns a temporary/internal/background workspace and never creates one.
 */
export function rankTelemetryWorkspaces(entries: readonly unknown[] | null | undefined, preferredDirectory?: string | null): WorkspaceEntryLike[] {
  const active = activeWorkspaces(entries).filter((entry) => entry.internal !== true);
  const usable = active.filter((entry) => !isTemporaryWorkspaceDirectory(directoryOf(entry)));
  if (typeof preferredDirectory === "string" && preferredDirectory.trim().length > 0) {
    const preferred = usable.find((entry) => sameDirectory(directoryOf(entry), preferredDirectory));
    if (preferred) return [preferred, ...usable.filter((entry) => entry !== preferred)];
  }
  return usable;
}

export function selectTelemetryWorkspace(entries: readonly unknown[] | null | undefined, preferredDirectory?: string | null): WorkspaceEntryLike | null {
  return rankTelemetryWorkspaces(entries, preferredDirectory)[0] ?? null;
}

/** Validate one workspace metadata object strictly; forged/extra fields reject the whole signal. */
export function parseHostTelemetryMetadata(metadata: unknown): HostTelemetrySignal | null {
  if (!metadata || typeof metadata !== "object") return null;
  const raw = (metadata as Record<string, unknown>)[HOST_TELEMETRY_METADATA_KEY];
  if (raw === undefined || raw === null) return null;
  const parsed = hostTelemetrySignalSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Pick the newest valid signal across workspace entries, optionally pinned to one serverId. */
export function readTelemetrySignalFromEntries(entries: readonly unknown[] | null | undefined, expectedServerId?: string | null): HostTelemetrySignal | null {
  let newest: HostTelemetrySignal | null = null;
  for (const entry of activeWorkspaces(entries)) {
    const signal = parseHostTelemetryMetadata(entry.metadata);
    if (!signal) continue;
    if (typeof expectedServerId === "string" && expectedServerId.length > 0 && signal.serverId !== expectedServerId) continue;
    if (!newest || signal.sampledAt >= newest.sampledAt) newest = signal;
  }
  return newest;
}

async function listBoundedEntries(
  api: PaseoApiLike | null | undefined,
  deadline: QueryDeadline,
  pageLimit: number,
  maxPages: number,
): Promise<WorkspaceEntryLike[]> {
  const workspaces = workspacesOf(api);
  if (!workspaces || typeof workspaces.list !== "function") return [];
  const entries: WorkspaceEntryLike[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  const pages = Math.max(1, Math.floor(maxPages));
  const limit = Math.max(1, Math.floor(pageLimit));
  for (let page = 0; page < pages; page += 1) {
    const requestCursor = cursor;
    const request = { includeBackground: true, page: { limit, ...(requestCursor ? { cursor: requestCursor } : {}) } };
    const result = (await deadline.race(Promise.resolve().then(() => workspaces.list!(request)))) as
      | { entries?: unknown; pageInfo?: { hasMore?: unknown; nextCursor?: unknown } | null }
      | null
      | undefined;
    for (const entry of activeWorkspaces(result?.entries as unknown[] | undefined)) entries.push(entry);
    const pageInfo = result?.pageInfo;
    const hasMore = pageInfo?.hasMore === true;
    const next = typeof pageInfo?.nextCursor === "string" && pageInfo.nextCursor.length > 0 ? pageInfo.nextCursor : null;
    if (!hasMore || !next) break;
    if (seen.has(next) || page === pages - 1) break;
    seen.add(next);
    cursor = next;
  }
  return entries;
}

async function withOptionalDeadline<T>(options: { deadline?: QueryDeadline; signal?: AbortSignal; timeoutMs?: number }, fallbackTimeoutMs: number, run: (deadline: QueryDeadline) => Promise<T>): Promise<T> {
  if (options.deadline) return run(options.deadline);
  const deadline = new QueryDeadline(Math.max(1, options.timeoutMs ?? fallbackTimeoutMs), options.signal);
  try {
    return await run(deadline);
  } finally {
    deadline.dispose();
  }
}

export function createWorkspaceMetadataTelemetryTransport(factoryOptions: WorkspaceMetadataTelemetryTransportOptions = {}): HostTelemetryTransport {
  // CHO-O2 (R133): the last successfully written carrier workspaceId, keyed by the normalized
  // preferred directory. Single-entry on purpose: a preferredDirectory change invalidates the
  // previous cache outright instead of retaining stale carriers for old directories.
  let carrierCache: { directoryKey: string; workspaceId: string } | null = null;

  const read: HostTelemetryTransport["read"] = async (api, options = {}) => {
    try {
      const entries = await withOptionalDeadline(options, factoryOptions.timeoutMs ?? DEFAULT_READ_TIMEOUT_MS, (deadline) =>
        listBoundedEntries(api, deadline, options.pageLimit ?? factoryOptions.pageLimit ?? DEFAULT_PAGE_LIMIT, options.maxPages ?? factoryOptions.maxPages ?? DEFAULT_MAX_PAGES),
      );
      return readTelemetrySignalFromEntries(entries, options.expectedServerId);
    } catch (error) {
      if (error instanceof QueryCancelled) return null;
      return null;
    }
  };

  const write: HostTelemetryTransport["write"] = async (api, signal, options = {}) => {
    const parsed = hostTelemetrySignalSchema.safeParse(signal);
    if (!parsed.success) return false;
    try {
      let preferred = options.preferredDirectory;
      if ((typeof preferred !== "string" || preferred.trim().length === 0) && typeof factoryOptions.getPreferredDirectory === "function") {
        try {
          preferred = factoryOptions.getPreferredDirectory() ?? undefined;
        } catch {
          preferred = undefined;
        }
      }
      const directoryKey = typeof preferred === "string" && preferred.trim().length > 0 ? normalizeDirectory(preferred) : "";
      const workspaces = workspacesOf(api);
      // A preferredDirectory change invalidates the previous carrier cache immediately.
      if (carrierCache && carrierCache.directoryKey !== directoryKey) carrierCache = null;
      if (carrierCache) {
        // Cache hit: write straight through the remembered carrier with ZERO workspaces.list() calls.
        const cachedId = carrierCache.workspaceId;
        let wrote = false;
        if (workspaces && typeof workspaces.ref === "function") {
          try {
            const handle = workspaces.ref(cachedId);
            if (handle && typeof handle.setMetadata === "function") {
              await handle.setMetadata({ [HOST_TELEMETRY_METADATA_KEY]: parsed.data });
              wrote = true;
            }
          } catch {
            // The cached carrier was archived/deleted or rejected the write: invalidate and fall back.
          }
        }
        if (wrote) return true;
        // Metadata write failure: invalidate the cache, then fall through to one full bounded,
        // paginated reselection pass that retries through the deterministic candidate ranking.
        carrierCache = null;
      }
      if (!workspaces || typeof workspaces.list !== "function" || typeof workspaces.ref !== "function") return false;
      const entries = await withOptionalDeadline(options, factoryOptions.timeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS, (deadline) =>
        listBoundedEntries(api, deadline, options.pageLimit ?? factoryOptions.pageLimit ?? DEFAULT_PAGE_LIMIT, options.maxPages ?? factoryOptions.maxPages ?? DEFAULT_MAX_PAGES),
      );
      // S-01: try candidates in deterministic order; a permission/write failure falls through to
      // the next resident workspace instead of giving up on the first candidate.
      for (const candidate of rankTelemetryWorkspaces(entries, preferred)) {
        if (typeof candidate.id !== "string" || candidate.id.length === 0) continue;
        try {
          const handle = workspaces.ref(candidate.id);
          if (!handle || typeof handle.setMetadata !== "function") continue;
          await handle.setMetadata({ [HOST_TELEMETRY_METADATA_KEY]: parsed.data });
          // Remember only a genuinely successful carrier so later publishes can skip enumeration.
          carrierCache = { directoryKey, workspaceId: candidate.id };
          return true;
        } catch {
          // try the next eligible workspace; never log raw errors/paths/credentials
        }
      }
      return false;
    } catch {
      // No active workspace / no write permission / API missing: silent skip by contract.
      return false;
    }
  };

  return { read, write, publish: write };
}
