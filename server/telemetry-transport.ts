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
  ref?: (id: string | WorkspaceEntryLike) => WorkspaceHandleLike | null | undefined;
}

/**
 * The real Paseo 0.22.4 `workspaces.ref(id)` handle exposes the authoritative single-workspace
 * read `refresh(): Promise<PaseoWorkspace | null>` (and `setMetadata`). `get` is accepted as an
 * equivalent single-object reader for compatible transports; neither existing => fail-closed.
 */
interface WorkspaceHandleLike {
  /**
   * Real Paseo 0.22.4 handle refresh: internally a directed findWorkspace -> fetchWorkspaces
   * query by workspaceId, NOT a strict single-object RPC and NOT a zero-read operation.
   */
  refresh?: () => Promise<unknown> | unknown;
  get?: () => Promise<unknown> | unknown;
  setMetadata?: (patch: Record<string, unknown>) => Promise<unknown> | unknown;
}

interface CarrierCacheEntry {
  directoryKey: string;
  workspaceId: string;
  generation: number;
  /**
   * R2-MUST-01 (R133 r3): true only when this carrier was selected because its directory matched
   * the configured preferredDirectory. A legal resident fallback (false) stays reusable on cache
   * hits without re-requiring a preferred-directory match; a preferred carrier (true) must still
   * match the configured preferredDirectory when revalidated.
   */
  preferenceMatched: boolean;
}

interface ApiCarrierCacheState {
  /** Monotonic high-water mark of write-attempt generations observed for this api instance. */
  generation: number;
  /** Last authoritatively validated successful carrier, or null when invalidated/missing. */
  entry: CarrierCacheEntry | null;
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
  // W-04 (R133 r2): preserve a Windows drive root as "c:/" instead of stripping the slash and
  // leaving an uppercase drive letter ("C:") that never compares equal to "c:".
  if (/^[a-zA-Z]:\/+$/.test(normalized)) return `${normalized[0].toLowerCase()}:/`;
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

/**
 * F1 (R133 r2): authoritative eligibility gate for a cached carrier. It re-runs the exact reader
 * predicates on the single fresh descriptor returned by `workspaces.ref(cachedId).refresh()`:
 *   - the descriptor is a present object for the expected workspace id;
 *   - `activeWorkspaces` accepts it (rejects archivedAt / archivingAt / background and invalid ids);
 *   - `internal !== true` and its directory is not temporary;
 *   - only when `requirePreferredMatch` is true (the cached entry was itself a preference match)
 *     its directory must still match the configured preferredDirectory. A legal fallback entry
 *     (preferenceMatched=false) only needs the real active/non-internal/non-temporary checks above
 *     so it is reused stably instead of oscillating.
 * Anything else is fail-closed: the caller invalidates the cache and falls back to a full listing.
 */
function isAuthoritativeTelemetryCarrier(
  descriptor: unknown,
  expectedWorkspaceId: string,
  preferredDirectory?: string | null,
  requirePreferredMatch = false,
): boolean {
  if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)) return false;
  const entry = descriptor as WorkspaceEntryLike;
  if (entry.id !== expectedWorkspaceId) return false;
  if (activeWorkspaces([entry]).length !== 1) return false;
  if (entry.internal === true) return false;
  const directory = directoryOf(entry);
  if (isTemporaryWorkspaceDirectory(directory)) return false;
  // R2-MUST-01 (R133 r3): only a carrier cached AS A PREFERENCE MATCH must keep matching the
  // configured preferredDirectory. A legal fallback carrier (preferenceMatched=false) only needs
  // to stay a genuinely active/non-temporary/non-internal workspace, so it is reused stably
  // instead of being rejected, excluded and re-enumerated on every publish.
  if (requirePreferredMatch === true) {
    if (typeof preferredDirectory !== "string" || preferredDirectory.trim().length === 0) return false;
    if (!sameDirectory(directory, preferredDirectory)) return false;
  }
  return true;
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
  // CHO-O2 (R133) + F1/W-03 (R133 r2): one cache state per api INSTANCE via WeakMap. Each
  // CacheEntry is keyed by the normalized preferred directory and carries the monotonic generation
  // of its successful write. A newer write for the same api advances the high-water generation, so
  // a late older success can never overwrite the newer directory's carrier and a late older
  // failure can never clear a newer carrier. Different api objects never share cached ids.
  const carrierCaches = new WeakMap<object, ApiCarrierCacheState>();
  let carrierGenerationSeq = 0;

  function commitCarrier(
    state: ApiCarrierCacheState,
    generation: number,
    directoryKey: string,
    workspaceId: string,
    preferenceMatched: boolean,
  ): void {
    // Only the latest generation observed for this api may write a carrier back to the cache.
    if (state.generation !== generation) return;
    const current = state.entry;
    if (current && generation < current.generation) return;
    state.entry = { directoryKey, workspaceId, generation, preferenceMatched: preferenceMatched === true };
  }

  function invalidateCarrier(state: ApiCarrierCacheState, generation: number, expectedWorkspaceId?: string): void {
    // Invalidation is generation-guarded: an older write that settles late must not clear a newer
    // carrier. When expectedWorkspaceId is supplied, only that exact cached carrier is cleared.
    if (state.generation !== generation) return;
    const current = state.entry;
    if (!current) return;
    if (expectedWorkspaceId !== undefined && current.workspaceId !== expectedWorkspaceId) return;
    state.entry = null;
  }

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
    const generation = ++carrierGenerationSeq;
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
      let state: ApiCarrierCacheState | null = null;
      if (api && typeof api === "object") {
        const existingState = carrierCaches.get(api as object);
        if (existingState) {
          // Generation is allocated synchronously at entry, so this is the newest attempt for the api.
          existingState.generation = generation;
          state = existingState;
        } else {
          state = { generation, entry: null };
          carrierCaches.set(api as object, state);
        }
      }
      let cachedEntry = state?.entry ?? null;
      // A preferredDirectory change invalidates the previous carrier for this api immediately.
      if (cachedEntry && cachedEntry.directoryKey !== directoryKey) {
        if (state) invalidateCarrier(state, generation, cachedEntry.workspaceId);
        cachedEntry = null;
      }
      const excludedCarrierIds = new Set<string>();
      if (cachedEntry) {
        // Cache hit: BEFORE any setMetadata the cached carrier must pass the directed refresh()
        // authoritative eligibility recheck (real Paseo handle.refresh(); `get` accepted as alias).
        // This avoids full candidate reselection and repeated list pagination; the SDK's refresh
        // itself still performs a directed findWorkspace/fetchWorkspaces query by workspaceId.
        // Real Paseo 0.22.4 setMetadata only checks workspace existence, so writing an archiving/
        // archived/background/internal carrier would silently succeed while readers filter it out.
        const cachedId = cachedEntry.workspaceId;
        let wrote = false;
        let authoritativelyEligible = false;
        try {
          const handle = workspaces && typeof workspaces.ref === "function" ? workspaces.ref(cachedId) : null;
          const readSingle: (() => Promise<unknown> | unknown) | null = handle
            ? typeof handle.refresh === "function"
              ? () => handle.refresh!()
              : typeof handle.get === "function"
                ? () => handle.get!()
                : null
            : null;
          if (handle && typeof handle.setMetadata === "function" && readSingle) {
            let descriptor: unknown = null;
            try {
              descriptor = await withOptionalDeadline(options, factoryOptions.timeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS, (deadline) =>
                deadline.race(Promise.resolve().then(() => readSingle())),
              );
            } catch {
              // Missing/empty/throwing/timed-out single-workspace read: fail closed below.
              descriptor = null;
            }
            if (isAuthoritativeTelemetryCarrier(descriptor, cachedId, preferred, cachedEntry.preferenceMatched === true)) {
              authoritativelyEligible = true;
              try {
                await handle.setMetadata({ [HOST_TELEMETRY_METADATA_KEY]: parsed.data });
                wrote = true;
              } catch {
                // Eligible carrier rejected this metadata write: invalidate and fall back once.
              }
            }
          }
        } catch {
          wrote = false;
        }
        if (wrote) {
          if (state) commitCarrier(state, generation, directoryKey, cachedId, cachedEntry.preferenceMatched === true);
          return true;
        }
        // A newer write attempt for this api has superseded this one while it was awaiting the
        // authoritative refresh / metadata write. Its late failure must neither invalidate the
        // newer cache nor run a stale full-list fallback against the newer generation.
        if (state && state.generation !== generation) return false;
        // Fail-closed: this exact cached carrier is invalidated (generation-guarded), then fall back.
        if (state) invalidateCarrier(state, generation, cachedId);
        // A carrier that failed authoritative eligibility (unavailable/stale/ineligible descriptor)
        // must NEVER be written by this invocation's fallback pass, even if a stale full listing
        // still presents it as usable. A merely failed metadata write on an eligible carrier stays
        // eligible for the one reselected retry.
        if (!authoritativelyEligible) excludedCarrierIds.add(cachedId);
      }
      if (!workspaces || typeof workspaces.list !== "function" || typeof workspaces.ref !== "function") return false;
      const entries = await withOptionalDeadline(options, factoryOptions.timeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS, (deadline) =>
        listBoundedEntries(api, deadline, options.pageLimit ?? factoryOptions.pageLimit ?? DEFAULT_PAGE_LIMIT, options.maxPages ?? factoryOptions.maxPages ?? DEFAULT_MAX_PAGES),
      );
      // S-01: try candidates in deterministic order; a permission/write failure falls through to
      // the next resident workspace instead of giving up on the first candidate.
      for (const candidate of rankTelemetryWorkspaces(entries, preferred)) {
        if (typeof candidate.id !== "string" || candidate.id.length === 0) continue;
        if (excludedCarrierIds.has(candidate.id)) continue;
        try {
          const handle = workspaces.ref(candidate.id);
          if (!handle || typeof handle.setMetadata !== "function") continue;
          await handle.setMetadata({ [HOST_TELEMETRY_METADATA_KEY]: parsed.data });
          // Remember only a genuinely successful carrier so later publishes can skip enumeration.
          // preferenceMatched records whether this carrier matched the configured preferred
          // directory; a legal resident fallback is cached with false and reused stably.
          const preferenceMatched =
            typeof preferred === "string" &&
            preferred.trim().length > 0 &&
            sameDirectory(directoryOf(candidate), preferred);
          if (state) commitCarrier(state, generation, directoryKey, candidate.id, preferenceMatched);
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
