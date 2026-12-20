import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

const targetHostSchema = z.object({
  label: z.string().trim().min(1).max(80),
  serverId: z.string().trim().min(1).max(120),
  os: z.enum(["windows", "linux", "macos"]),
  hostname: z.string().trim().max(120).default(""),
  dshPermissionNote: z.string().trim().max(600).default(""),
  fallbackProjectDir: z.string().trim().max(260).default(""),
});

const pathMappingSchema = z.object({
  localPrefix: z.string().trim().min(1).max(200),
  remoteHostLabel: z.string().trim().min(1).max(80),
  remotePrefix: z.string().trim().min(1).max(200),
});

export const crossHostOrchestratorSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  controllerLabel: z.string().max(120).default(""),
  controllerNodeHint: z.string().max(200).default(""),
  localHostPathStyle: z.enum(["posix", "windows"]).default("posix"),
  controllerFallbackProjectDir: z.string().trim().max(260).default(""),
  enforceLocalReportPaths: z.boolean().default(true),
  targetHosts: z.array(targetHostSchema).max(20).default([]),
  pathMappings: z.array(pathMappingSchema).max(20).default([]),
  extraNotes: z.string().max(4000).default(""),
  notificationDeliveryEnabled: z.boolean().default(true),
  notificationForceWaitSeconds: z.number().int().min(10).max(3600).default(120),
  // Relay-recovery redelivery of child finish notices lost during a host outage.
  // Cross-disable-window Td semantics (dispatch 51-A G1-09): while this switch is OFF the plugin does
  // no background hosts.list polling and clears any pending episode. If an outage STRADDLES the
  // disabled window (host went offline while OFF and is still offline when re-enabled), the new
  // episode's Td is the RE-ENABLE time, not the original outage start — children that completed
  // before re-enable are classified D (log-only, never delivered) rather than A (redeliver result).
  // Turning the switch off therefore forfeits recovery for outages wholly or partly inside the disabled window.
  childNotifyRecoveryEnabled: z.boolean().default(true),
  childNotifyRecoveryMergeWindowSeconds: z.number().int().min(5).max(600).default(30),
  childNotifyRecoveryPollSeconds: z.number().int().min(5).max(15).default(10),
});

export const crossHostOrchestratorSettings = defineSettings({
  id: "config",
  scope: "host",
  version: 1,
  schema: crossHostOrchestratorSettingsSchema,
});

export type CrossHostOrchestratorSettingsValues = z.output<typeof crossHostOrchestratorSettingsSchema>;

export const DEFAULT_CROSS_HOST_SETTINGS = crossHostOrchestratorSettingsSchema.parse({});

export interface CrossHostSettingsDraftErrors {
  targetHosts?: { index: number; field: keyof z.input<typeof targetHostSchema>; message: string }[];
  pathMappings?: { index: number; field: keyof z.input<typeof pathMappingSchema>; message: string }[];
  /** Scalar/array-level problems (overlong text, too many rows) that do not belong to one row. */
  general?: { field: string; message: string }[];
}

function isBlank(value: string | undefined | null): boolean {
  return typeof value !== "string" || value.trim().length === 0;
}

function hasHostContent(host: Partial<z.input<typeof targetHostSchema>>): boolean {
  return (
    !isBlank(host.label) ||
    !isBlank(host.serverId) ||
    !isBlank(host.hostname) ||
    !isBlank(host.dshPermissionNote) ||
    !isBlank(host.fallbackProjectDir)
  );
}

function hasMappingContent(mapping: Partial<z.input<typeof pathMappingSchema>>): boolean {
  return !isBlank(mapping.localPrefix) || !isBlank(mapping.remoteHostLabel) || !isBlank(mapping.remotePrefix);
}

/** Chinese display names for every settings field, used to translate schema issues. */
const FIELD_LABELS: Record<string, string> = {
  controllerLabel: "本机主控标识",
  controllerNodeHint: "本机节点提示",
  controllerFallbackProjectDir: "本机兜底「杂项」目录",
  localHostPathStyle: "本机路径风格",
  extraNotes: "补充环境约定",
  targetHosts: "目标执行主机",
  pathMappings: "共享目录路径映射",
  label: "目标主机名称",
  serverId: "serverId",
  os: "操作系统类型",
  hostname: "主机名",
  dshPermissionNote: "DSH 权限说明",
  fallbackProjectDir: "兜底「杂项」目录",
  localPrefix: "本机前缀",
  remoteHostLabel: "目标主机标签",
  remotePrefix: "远端前缀",
  notificationDeliveryEnabled: "子会话结果及时投递",
  notificationForceWaitSeconds: "强制投递等待秒数",
  childNotifyRecoveryEnabled: "中继恢复补发子会话通知",
  childNotifyRecoveryMergeWindowSeconds: "重复合并窗口秒数",
  childNotifyRecoveryPollSeconds: "主机状态轮询间隔秒数",
};

/** Integer-second fields with a min/max range, for precise validation messages. */
const SECOND_RANGE_FIELDS: Record<string, { min: number; max: number }> = {
  notificationForceWaitSeconds: { min: 10, max: 3600 },
  childNotifyRecoveryMergeWindowSeconds: { min: 5, max: 600 },
  childNotifyRecoveryPollSeconds: { min: 5, max: 15 },
};

interface DraftIssue {
  code: string;
  path: PropertyKey[];
  maximum?: unknown;
  minimum?: unknown;
}

/**
 * Translates a schema issue into a precise Chinese message. The schema is the single
 * authority for required/length/enum rules, so there is no parallel hand-written check.
 */
function describeIssue(issue: DraftIssue): string {
  const key = String(issue.path[issue.path.length - 1] ?? "");
  const label = FIELD_LABELS[key] ?? key;
  const range = SECOND_RANGE_FIELDS[key];
  if (range) {
    switch (issue.code) {
      case "too_small":
        return `${label}不能小于 ${String(issue.minimum ?? range.min)} 秒`;
      case "too_big":
        return `${label}不能大于 ${String(issue.maximum ?? range.max)} 秒`;
      default:
        return `${label}必须是 ${String(range.min)}–${String(range.max)} 的整数秒数`;
    }
  }
  switch (issue.code) {
    case "too_small":
      return `${label}不能为空`;
    case "too_big":
      return `${label}长度不能超过 ${String(issue.maximum)} 个字符`;
    case "invalid_value":
      return `${label}取值无效`;
    default:
      return `${label}格式不正确`;
  }
}

export interface CrossHostSettingsValidateOptions {
  /**
   * CH-L3: the last valid persisted force-wait seconds. When delivery is disabled and the draft's
   * wait input is blank/invalid, this value is saved instead so turning delivery off never blocks
   * on the disabled input and never loses the user's previous valid configuration.
   */
  fallbackForceWaitSeconds?: number;
  /**
   * 89-A R3-G1-02: the last valid persisted recovery merge-window / poll seconds. Same CH-L3
   * contract as the delivery wait: when recovery is disabled, ANY invalid/out-of-range value in
   * the disabled inputs is repaired to these persisted values (else the schema default) so turning
   * recovery off never blocks on a disabled input and never loses the previous valid configuration.
   */
  fallbackRecoveryMergeWindowSeconds?: number;
  fallbackRecoveryPollSeconds?: number;
}

/**
 * Validate a settings draft.
 * - Fully blank new rows are ignored.
 * - Every field-level rule (required, length, enum) is enforced once by the schema via
 *   safeParse and translated into precise Chinese messages; overlong scalars no longer throw.
 * - Duplicate serverIds are rejected (a cross-row rule the schema cannot express).
 * - CH-L3: with notificationDeliveryEnabled === false, an invalid force-wait input is replaced by
 *   the last valid persisted value (or the schema default 120s) instead of blocking the save;
 *   with delivery enabled the strict 10–3600 integer-second rule still applies.
 */
export function validateCrossHostSettingsDraft(
  draft: Partial<CrossHostOrchestratorSettingsValues>,
  options: CrossHostSettingsValidateOptions = {},
): { values: CrossHostOrchestratorSettingsValues; errors: CrossHostSettingsDraftErrors | null } {
  const rawTargetHosts = draft.targetHosts ?? [];
  const rawPathMappings = draft.pathMappings ?? [];

  let effectiveDraft = draft;
  if (draft.notificationDeliveryEnabled === false) {
    // The schema stays the single authority for the range/default; only the draft value is repaired.
    const waitSchema = crossHostOrchestratorSettingsSchema.shape.notificationForceWaitSeconds;
    if (!waitSchema.safeParse(draft.notificationForceWaitSeconds).success) {
      const fallback = waitSchema.safeParse(options.fallbackForceWaitSeconds);
      effectiveDraft = {
        ...draft,
        notificationForceWaitSeconds: fallback.success ? fallback.data : waitSchema.parse(undefined),
      };
    }
  }
  // 89-A R3-G1-02: recovery off repairs ANY invalid/out-of-range window/poll value, exactly the
  // CH-L3 contract above (last valid persisted value wins, else the schema default). The schema
  // remains the single range/default authority; only the disabled draft inputs are repaired so
  // saving "off" never blocks on a disabled input. Enabled recovery still validates strictly.
  if (draft.childNotifyRecoveryEnabled === false) {
    const windowSchema = crossHostOrchestratorSettingsSchema.shape.childNotifyRecoveryMergeWindowSeconds;
    const pollSchema = crossHostOrchestratorSettingsSchema.shape.childNotifyRecoveryPollSeconds;
    let window = effectiveDraft.childNotifyRecoveryMergeWindowSeconds;
    let poll = effectiveDraft.childNotifyRecoveryPollSeconds;
    if (!windowSchema.safeParse(window).success) {
      const fallback = windowSchema.safeParse(options.fallbackRecoveryMergeWindowSeconds);
      window = fallback.success ? fallback.data : windowSchema.parse(undefined);
    }
    if (!pollSchema.safeParse(poll).success) {
      const fallback = pollSchema.safeParse(options.fallbackRecoveryPollSeconds);
      poll = fallback.success ? fallback.data : pollSchema.parse(undefined);
    }
    effectiveDraft = {
      ...effectiveDraft,
      childNotifyRecoveryMergeWindowSeconds: window,
      childNotifyRecoveryPollSeconds: poll,
    };
  }

  const targetHostsErrors: NonNullable<CrossHostSettingsDraftErrors["targetHosts"]> = [];
  const pathMappingsErrors: NonNullable<CrossHostSettingsDraftErrors["pathMappings"]> = [];
  const generalErrors: NonNullable<CrossHostSettingsDraftErrors["general"]> = [];

  // Keep only rows with any content, remembering each kept row's original UI index so a
  // schema issue maps back to the right row even after blank rows are dropped.
  const targetHosts: Partial<z.input<typeof targetHostSchema>>[] = [];
  const hostOriginalIndex: number[] = [];
  const seenServerIds = new Set<string>();
  for (let index = 0; index < rawTargetHosts.length; index++) {
    const host = (rawTargetHosts[index] ?? {}) as Partial<z.input<typeof targetHostSchema>>;
    if (!hasHostContent(host)) continue;
    hostOriginalIndex.push(index);
    targetHosts.push(host);
    const serverId = typeof host.serverId === "string" ? host.serverId.trim() : "";
    if (serverId) {
      if (seenServerIds.has(serverId)) {
        targetHostsErrors.push({ index, field: "serverId", message: `serverId "${serverId}" 重复` });
      } else {
        seenServerIds.add(serverId);
      }
    }
  }

  const pathMappings: Partial<z.input<typeof pathMappingSchema>>[] = [];
  const mappingOriginalIndex: number[] = [];
  for (let index = 0; index < rawPathMappings.length; index++) {
    const mapping = (rawPathMappings[index] ?? {}) as Partial<z.input<typeof pathMappingSchema>>;
    if (!hasMappingContent(mapping)) continue;
    mappingOriginalIndex.push(index);
    pathMappings.push(mapping);
  }

  const parsed = crossHostOrchestratorSettingsSchema.safeParse({
    ...effectiveDraft,
    targetHosts,
    pathMappings,
  });

  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = issue.path;
      const message = describeIssue(issue);
      if (path[0] === "targetHosts" && typeof path[1] === "number" && path.length >= 3) {
        const original = hostOriginalIndex[path[1]];
        if (original !== undefined) {
          targetHostsErrors.push({
            index: original,
            field: String(path[2]) as keyof z.input<typeof targetHostSchema>,
            message,
          });
        }
      } else if (path[0] === "pathMappings" && typeof path[1] === "number" && path.length >= 3) {
        const original = mappingOriginalIndex[path[1]];
        if (original !== undefined) {
          pathMappingsErrors.push({
            index: original,
            field: String(path[2]) as keyof z.input<typeof pathMappingSchema>,
            message,
          });
        }
      } else if (path[0] === "targetHosts" && path.length === 1) {
        generalErrors.push({ field: "targetHosts", message: "目标执行主机最多 20 台" });
      } else if (path[0] === "pathMappings" && path.length === 1) {
        generalErrors.push({ field: "pathMappings", message: "共享目录路径映射最多 20 条" });
      } else {
        generalErrors.push({ field: String(path[0] ?? ""), message });
      }
    }
  }

  const values = parsed.success ? parsed.data : DEFAULT_CROSS_HOST_SETTINGS;
  const errors: CrossHostSettingsDraftErrors | null =
    targetHostsErrors.length > 0 || pathMappingsErrors.length > 0 || generalErrors.length > 0
      ? {
          targetHosts: targetHostsErrors.length > 0 ? targetHostsErrors : undefined,
          pathMappings: pathMappingsErrors.length > 0 ? pathMappingsErrors : undefined,
          general: generalErrors.length > 0 ? generalErrors : undefined,
        }
      : null;

  return { values, errors };
}
