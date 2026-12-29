import type {
  DshPolicyDocument,
  DshPolicyRecoverySummary,
  DshPolicySupplierRecord,
  DshPolicyView,
  DshSupplierFailureFact,
  DshSupplierHealthProbeResult,
} from "../shared/dsh-policy.ts";
import type {
  AuthorityTuple,
  DegradedAgInventory,
  DegradedAgSession,
  DshPolicyServiceOptions,
  HostFactsStatus,
  PaseoApi,
  PendingRecoveryTask,
  PollTarget,
  ReminderBatch,
  SupplierFactsCacheEntry,
  WorkerSyncState,
} from "./dsh-policy-service.ts";

export interface DshPolicyNoticeInput {
  kind: "recovered" | "reminder";
  supplierId: string;
  source?: "probe" | "manual" | "natural";
  /** R2-03: internal receipt hook invoked only when that owner's queued notice was accepted. */
  onOwnerDelivered?: (ownerAgentId: string) => void;
}

export interface DshPolicyRecoveryHints {
  probeResult?: DshSupplierHealthProbeResult;
  inventory?: DegradedAgInventory;
}

/** R3-S1: bounded-backoff state for one supported host whose targeted breaker clear failed. */
export interface ManualClearRetryState {
  failedAt: number;
  /** Total targeted clear placements including the initial failure (1..4 = initial + 3 retries). */
  attempts: number;
  /** Due time for the next retry, or null once the 3-retry budget is exhausted. */
  nextRetryAt: number | null;
}

export interface ManualClearHostEntry {
  label: string;
  suppliers: Set<string>;
  /** Per-supplier retry records; absent for legacy/unsupported entries (manual-only, never retried with {}). */
  failures: Map<string, ManualClearRetryState>;
}

/** Shared runtime assembled once by dsh-policy-service.ts; modules only touch these explicit members. */
export interface DshPolicyRuntime {
  readonly options: DshPolicyServiceOptions;
  readonly nowFn: () => number;
  readonly log: (line: string) => void;
  readonly isAuthority: () => boolean;
  readonly reminderDelayMs: number;
  readonly breakerCapabilityTtlMs: number;
  /**
   * r217 D-A3: the only PaseoApi used by policy work (background tick, facts refresh, AG inventory,
   * cooldown recovery, reminders/actions). Resolves the plugin-scope service identity: fixed
   * `server.paseo` on 0.23.0+, single lazy legacy capture on 0.22.4. Never an RPC caller scope.
   */
  readonly servicePaseo: () => PaseoApi | null;
  disposed: boolean;
  timer: ReturnType<typeof setInterval> | null;
  authority: DshPolicyDocument;
  mirror: DshPolicyDocument | null;
  probing: Set<string>;
  lastManualProbeAt: Map<string, number>;
  probeHostCursor: Map<string, number>;
  transitionGen: Map<string, number>;
  factsCache: Map<string, SupplierFactsCacheEntry>;
  lastLogAt: Map<string, number>;
  hostStatuses: Map<string, HostFactsStatus>;
  /** A3: supplier key -> host ids that have EVER successfully reported that supplier in facts. */
  everReportedSupplierHosts: Map<string, Set<string>>;
  /** A3/R2-S2: per-host capability cache with probe timestamp; TTL and reconnect/failure invalidation. */
  breakerCapabilities: Map<string, { supported: boolean; checkedAt: number }>;
  /** Last online state seen per target, so offline→online reconnect can invalidate capability knowledge. */
  lastTargetOnline: Map<string, boolean>;
  /** A3/R3-S1: controller-side hosts/suppliers whose breaker still needs clearing, with failed retry state. */
  manualClearHosts: Map<string, ManualClearHostEntry>;
  agTierCorrectionCount: number;
  agTierCorrectionLastAt: number | null;
  agTierHaltedAgents: Map<string, { haltedAt: number; until: number }>;
  lastRefreshedAt: number | null;
  lastAgInventory: DegradedAgInventory | null;
  reminderBatches: ReminderBatch[];
  reminderSequence: number;
  pendingRecoveryTasks: PendingRecoveryTask[];
  pendingRecoverySequence: number;
  lastRecovery: DshPolicyRecoverySummary | null;
  workerSyncStates: Map<string, WorkerSyncState>;
  lastWorkerDirectorySignature: string;
  factsInFlight: Promise<void> | null;
  tickInFlight: Promise<void> | null;
  probeInFlight: boolean;
  lastFactsAttemptAt: number;
  logThrottled: (key: string, line: string) => void;
  bumpTransition: (key: string) => number;
  sessionKey: (session: Pick<DegradedAgSession, "serverId" | "agentId">) => string;
  persistAuthorityDocument: (candidate: DshPolicyDocument) => boolean;
  commitAuthority: (candidate: DshPolicyDocument) => boolean;
  persistMirrorDocument: (candidate: DshPolicyDocument) => boolean;
  refreshAgInventory: (apiArg?: PaseoApi | null) => Promise<DegradedAgInventory | null>;
  scanAgentsForHosts: (api: PaseoApi, hostIds: readonly string[]) => Promise<DegradedAgInventory>;
  deliverNotice: (api: PaseoApi, sessions: readonly DegradedAgSession[], input: DshPolicyNoticeInput) => Promise<number>;
  resolvePollTargets: (api: PaseoApi) => Promise<{ selfId: string; targets: PollTarget[] } | null>;
  refreshFacts: (apiArg?: PaseoApi | null, refreshOptions?: { manual?: boolean }) => Promise<void>;
  /** R202: settings change clears the long absent-plugin probe cooldown and lets the next tick probe. */
  resetFactsProbeBackoff: () => void;
  refreshHotPath: (apiArg?: PaseoApi | null) => Promise<void>;
  reconcileAuthority: (api: PaseoApi, now: number, force: boolean, preResolved?: { selfId: string; targets: PollTarget[] } | null) => Promise<void>;
  broadcastAuthority: (api: PaseoApi) => Promise<void>;
  clearBreakers: (api: PaseoApi, supplierId: string) => Promise<void>;
  retryManualBreakerClears: (api: PaseoApi, now: number, targets?: readonly PollTarget[]) => Promise<void>;
  scheduleInconclusiveRetry: (canonical: string, now: number) => boolean;
  pickProbeHost: (canonical: string, api: PaseoApi) => Promise<string | null>;
  runProbe: (canonical: string, api: PaseoApi | null, now: number, manual: boolean) => Promise<void>;
  processDueCooldowns: (api: PaseoApi, now: number) => Promise<void>;
  renewProbeLeases: (api: PaseoApi, now: number) => Promise<void>;
  addReminderBatch: (canonical: string, recoveredAt: number, sessions: readonly DegradedAgSession[], forceEmpty?: boolean) => number | null;
  onDshAvailable: (canonical: string, now: number, source: "probe" | "manual" | "natural", api: PaseoApi | null, hints?: DshPolicyRecoveryHints) => Promise<void>;
  processDueReminders: (api: PaseoApi, now: number) => Promise<void>;
  buildAuthorityView: (now: number) => DshPolicyView;
  buildWorkerView: (now: number) => DshPolicyView;
  tupleToRecord?: never;
}

export type RuntimeTuple = AuthorityTuple;
export type RuntimeRecord = DshPolicySupplierRecord;
export type RuntimeFacts = DshSupplierFailureFact;
export type RuntimeProbeResult = DshSupplierHealthProbeResult;
