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

/** Shared runtime assembled once by dsh-policy-service.ts; modules only touch these explicit members. */
export interface DshPolicyRuntime {
  readonly options: DshPolicyServiceOptions;
  readonly nowFn: () => number;
  readonly log: (line: string) => void;
  readonly isAuthority: () => boolean;
  readonly reminderDelayMs: number;
  readonly breakerCapabilityTtlMs: number;
  disposed: boolean;
  paseo: PaseoApi | null;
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
  /** A3: controller-side hosts/suppliers whose breaker could not be cleared automatically. */
  manualClearHosts: Map<string, { label: string; suppliers: Set<string> }>;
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
  refreshFacts: (apiArg?: PaseoApi | null) => Promise<void>;
  refreshHotPath: (apiArg?: PaseoApi | null) => Promise<void>;
  reconcileAuthority: (api: PaseoApi, now: number, force: boolean, preResolved?: { selfId: string; targets: PollTarget[] } | null) => Promise<void>;
  broadcastAuthority: (api: PaseoApi) => Promise<void>;
  clearBreakers: (api: PaseoApi, supplierId: string) => Promise<void>;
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
