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

/**
 * Validate a settings draft.
 * - Fully blank new rows are ignored.
 * - Partially filled rows return precise Chinese error messages.
 * - Duplicate serverIds are rejected.
 */
export function validateCrossHostSettingsDraft(
  draft: Partial<CrossHostOrchestratorSettingsValues>,
): { values: CrossHostOrchestratorSettingsValues; errors: CrossHostSettingsDraftErrors | null } {
  const rawTargetHosts = draft.targetHosts ?? [];
  const rawPathMappings = draft.pathMappings ?? [];

  const targetHostsErrors: NonNullable<CrossHostSettingsDraftErrors["targetHosts"]> = [];
  const seenServerIds = new Set<string>();
  const targetHosts: z.input<typeof targetHostSchema>[] = [];

  for (let index = 0; index < rawTargetHosts.length; index++) {
    const host = rawTargetHosts[index] ?? ({} as z.input<typeof targetHostSchema>);
    if (!hasHostContent(host)) continue;

    const labelBlank = isBlank(host.label);
    const serverIdBlank = isBlank(host.serverId);
    const osBlank = isBlank(host.os);

    if (labelBlank) {
      targetHostsErrors.push({ index, field: "label", message: "目标主机名称不能为空" });
    }
    if (serverIdBlank) {
      targetHostsErrors.push({ index, field: "serverId", message: "serverId 不能为空" });
    } else if (seenServerIds.has(host.serverId.trim())) {
      targetHostsErrors.push({ index, field: "serverId", message: `serverId "${host.serverId.trim()}" 重复` });
    } else if (!labelBlank) {
      seenServerIds.add(host.serverId.trim());
    }
    if (osBlank) {
      targetHostsErrors.push({ index, field: "os", message: "操作系统类型不能为空" });
    }

    if (!labelBlank && !serverIdBlank && !osBlank) {
      targetHosts.push({
        label: (host.label ?? "").trim(),
        serverId: (host.serverId ?? "").trim(),
        os: host.os,
        hostname: (host.hostname ?? "").trim(),
        dshPermissionNote: (host.dshPermissionNote ?? "").trim(),
        fallbackProjectDir: (host.fallbackProjectDir ?? "").trim(),
      });
    }
  }

  const pathMappingsErrors: NonNullable<CrossHostSettingsDraftErrors["pathMappings"]> = [];
  const pathMappings: z.input<typeof pathMappingSchema>[] = [];

  for (let index = 0; index < rawPathMappings.length; index++) {
    const mapping = rawPathMappings[index] ?? ({} as z.input<typeof pathMappingSchema>);
    if (!hasMappingContent(mapping)) continue;

    const localPrefixBlank = isBlank(mapping.localPrefix);
    const remoteHostLabelBlank = isBlank(mapping.remoteHostLabel);
    const remotePrefixBlank = isBlank(mapping.remotePrefix);

    if (localPrefixBlank) {
      pathMappingsErrors.push({ index, field: "localPrefix", message: "本机前缀不能为空" });
    }
    if (remoteHostLabelBlank) {
      pathMappingsErrors.push({ index, field: "remoteHostLabel", message: "目标主机标签不能为空" });
    }
    if (remotePrefixBlank) {
      pathMappingsErrors.push({ index, field: "remotePrefix", message: "远端前缀不能为空" });
    }

    if (!localPrefixBlank && !remoteHostLabelBlank && !remotePrefixBlank) {
      pathMappings.push({
        localPrefix: (mapping.localPrefix ?? "").trim(),
        remoteHostLabel: (mapping.remoteHostLabel ?? "").trim(),
        remotePrefix: (mapping.remotePrefix ?? "").trim(),
      });
    }
  }

  const parsed = crossHostOrchestratorSettingsSchema.parse({
    ...draft,
    controllerFallbackProjectDir: (draft.controllerFallbackProjectDir ?? "").trim(),
    targetHosts,
    pathMappings,
  });

  const errors: CrossHostSettingsDraftErrors | null =
    targetHostsErrors.length > 0 || pathMappingsErrors.length > 0
      ? { targetHosts: targetHostsErrors.length > 0 ? targetHostsErrors : undefined, pathMappings: pathMappingsErrors.length > 0 ? pathMappingsErrors : undefined }
      : null;

  return { values: parsed, errors };
}
