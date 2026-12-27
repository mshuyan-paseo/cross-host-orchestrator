import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  crossHostOrchestratorSettings,
  type CrossHostOrchestratorSettingsValues,
  type CrossHostSettingsDraftErrors,
  validateCrossHostSettingsDraft,
} from "../shared/settings.ts";
import { buildCrossHostPrompt, renderHostEnvironmentBlock } from "../shared/prompt.ts";
import { formatHostRoleOptionLabel, HOST_ROLE_PROFILES, type HostRole } from "../shared/scheduler-policy.ts";
import {
  MOBILE_RESOURCE_BAR_STYLE_OPTIONS,
  setMobileResourceBarStyle,
  useMobileResourceBarStyle,
} from "./mobile-resource-bar-style.ts";
import { useHostResources } from "./use-host-resources.ts";
import { DshSupplierSettingsCards } from "./dsh-supplier-policy-view.tsx";

type TargetHost = CrossHostOrchestratorSettingsValues["targetHosts"][number];
type PathMapping = CrossHostOrchestratorSettingsValues["pathMappings"][number];

/** R178: settings copy is rendered from the single HOST_ROLE_PROFILES authority, never local numbers. */
const HOST_ROLE_OPTIONS: ReadonlyArray<{ label: string; value: HostRole }> = (["interactive", "worker"] as const).map((role) => ({
  label: formatHostRoleOptionLabel(role, HOST_ROLE_PROFILES[role]),
  value: role,
}));

interface HostRow extends TargetHost {
  key: number;
}

interface MappingRow extends PathMapping {
  key: number;
}

let nextKey = 0;

function toHostRows(hosts: readonly TargetHost[]): HostRow[] {
  return hosts.map((host) => ({ ...host, key: nextKey++ }));
}

function toMappingRows(mappings: readonly PathMapping[]): MappingRow[] {
  return mappings.map((mapping) => ({ ...mapping, key: nextKey++ }));
}

function emptyHost(): HostRow {
  return { label: "", serverId: "", os: "linux", hostname: "", dshPermissionNote: "", fallbackProjectDir: "", key: nextKey++ };
}

function emptyMapping(): MappingRow {
  return { localPrefix: "", remoteHostLabel: "", remotePrefix: "", key: nextKey++ };
}

interface KeyedSettingsErrors {
  general?: CrossHostSettingsDraftErrors["general"];
  targetHosts: Map<number, Partial<Record<keyof TargetHost, string>>>;
  pathMappings: Map<number, Partial<Record<keyof PathMapping, string>>>;
}

function toKeyedErrors(
  raw: CrossHostSettingsDraftErrors,
  targetHosts: readonly HostRow[],
  pathMappings: readonly MappingRow[],
): KeyedSettingsErrors {
  const hostMap = new Map<number, Partial<Record<keyof TargetHost, string>>>();
  for (const err of raw.targetHosts ?? []) {
    const key = targetHosts[err.index]?.key;
    if (key === undefined) continue;
    hostMap.set(key, { ...hostMap.get(key), [err.field]: err.message });
  }
  const mappingMap = new Map<number, Partial<Record<keyof PathMapping, string>>>();
  for (const err of raw.pathMappings ?? []) {
    const key = pathMappings[err.index]?.key;
    if (key === undefined) continue;
    mappingMap.set(key, { ...mappingMap.get(key), [err.field]: err.message });
  }
  return {
    ...(raw.general?.length ? { general: raw.general } : {}),
    targetHosts: hostMap,
    pathMappings: mappingMap,
  };
}

function hasAnyKeyedError(next: KeyedSettingsErrors): boolean {
  return Boolean(next.general?.length || next.targetHosts.size > 0 || next.pathMappings.size > 0);
}

export function CrossHostOrchestratorSettings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(crossHostOrchestratorSettings);
  const toast = useToast();
  // R164: per-device visual style for the mobile top resource bar. This preference lives in
  // CHO's own client store (not the host settings document) so settings and the drawer switch
  // stay in realtime bidirectional sync without requiring a settings save.
  const mobileResourceBarStyle = useMobileResourceBarStyle();
  const resources = useHostResources();
  const [enabled, setEnabled] = useState(false);
  const [controllerLabel, setControllerLabel] = useState("");
  const [controllerNodeHint, setControllerNodeHint] = useState("");
  const [localHostPathStyle, setLocalHostPathStyle] = useState<CrossHostOrchestratorSettingsValues["localHostPathStyle"]>("posix");
  const [controllerFallbackProjectDir, setControllerFallbackProjectDir] = useState("");
  const [enforceLocalReportPaths, setEnforceLocalReportPaths] = useState(true);
  const [targetHosts, setTargetHosts] = useState<HostRow[]>([]);
  const [pathMappings, setPathMappings] = useState<MappingRow[]>([]);
  const [extraNotes, setExtraNotes] = useState("");
  const [notificationDeliveryEnabled, setNotificationDeliveryEnabled] = useState(true);
  const [forceWaitText, setForceWaitText] = useState("120");
  const [hostRole, setHostRole] = useState<CrossHostOrchestratorSettingsValues["hostRole"]>("interactive");
  const [paused, setPaused] = useState(false);
  const [preferredTargetHost, setPreferredTargetHost] = useState("");
  const [errors, setErrors] = useState<KeyedSettingsErrors | null>(null);
  const [notice, setNotice] = useState("");
  // The revision whose values have actually been hydrated into the draft state. SettingsInput is
  // uncontrolled (initialValue only applies at mount), so keying it by the raw `revision` would
  // remount inputs on the FIRST ready frame — before the hydration effect ran — leaving them
  // showing empty/stale defaults, and would never remount after reset()/CH-L3 fallback hydration.
  // Keying by hydratedRevision remounts exactly once, AFTER the state reflects the new snapshot.
  const [hydratedRevision, setHydratedRevision] = useState<string | null>(null);

  const revision = settings.status === "ready" ? settings.revision : null;

  useEffect(() => {
    // R200 r2: load controller view (which also loads the dedicated policy view) on open, then
    // refresh the dedicated policy-view RPC periodically and on focus/visibility regain.
    void resources.refreshOrchestratorView();
    const timer = setInterval(() => { void resources.refreshDshSupplierPolicyView(); }, 10_000);
    const focusTarget = (globalThis as { window?: { addEventListener?: (type: string, listener: () => void) => void; removeEventListener?: (type: string, listener: () => void) => void } }).window;
    const documentTarget = (globalThis as { document?: { visibilityState?: string; addEventListener?: (type: string, listener: () => void) => void; removeEventListener?: (type: string, listener: () => void) => void } }).document;
    const onFocus = () => { void resources.refreshDshSupplierPolicyView(); };
    const onVisibility = () => {
      if (documentTarget?.visibilityState === "visible") void resources.refreshDshSupplierPolicyView();
    };
    try { focusTarget?.addEventListener?.("focus", onFocus); } catch { /* non-browser host */ }
    try { documentTarget?.addEventListener?.("visibilitychange", onVisibility); } catch { /* non-browser host */ }
    return () => {
      clearInterval(timer);
      try { focusTarget?.removeEventListener?.("focus", onFocus); } catch { /* best effort */ }
      try { documentTarget?.removeEventListener?.("visibilitychange", onVisibility); } catch { /* best effort */ }
    };
  }, []);

  useEffect(() => {
    if (settings.status === "ready") {
      const values = settings.values;
      setEnabled(values.enabled);
      setControllerLabel(values.controllerLabel);
      setControllerNodeHint(values.controllerNodeHint);
      setLocalHostPathStyle(values.localHostPathStyle);
      setControllerFallbackProjectDir(values.controllerFallbackProjectDir);
      setEnforceLocalReportPaths(values.enforceLocalReportPaths);
      setTargetHosts(toHostRows(values.targetHosts));
      setPathMappings(toMappingRows(values.pathMappings));
      setExtraNotes(values.extraNotes);
      setNotificationDeliveryEnabled(values.notificationDeliveryEnabled);
      setForceWaitText(String(values.notificationForceWaitSeconds));
      setHostRole(values.hostRole);
      setPaused(values.paused);
      setPreferredTargetHost(values.preferredTargetHost);
      setErrors(null);
      setNotice("");
      setHydratedRevision(revision);
    }
  }, [revision]);

  // Single source for the settings draft, shared by the live preview and save so the
  // row-stripping logic is not duplicated.
  const draft = useMemo<CrossHostOrchestratorSettingsValues>(() => ({
    enabled,
    controllerLabel,
    controllerNodeHint,
    localHostPathStyle,
    controllerFallbackProjectDir,
    enforceLocalReportPaths,
    targetHosts: targetHosts.map(({ label, serverId, os, hostname, dshPermissionNote, fallbackProjectDir }) => ({
      label,
      serverId,
      os,
      hostname,
      dshPermissionNote,
      fallbackProjectDir,
    })),
    pathMappings: pathMappings.map(({ localPrefix, remoteHostLabel, remotePrefix }) => ({
      localPrefix,
      remoteHostLabel,
      remotePrefix,
    })),
    extraNotes,
    notificationDeliveryEnabled,
    notificationForceWaitSeconds: forceWaitText.trim() === "" ? Number.NaN : Number(forceWaitText),
    hostRole,
    paused,
    preferredTargetHost,
  }), [
    enabled,
    controllerLabel,
    controllerNodeHint,
    localHostPathStyle,
    controllerFallbackProjectDir,
    enforceLocalReportPaths,
    targetHosts,
    pathMappings,
    extraNotes,
    notificationDeliveryEnabled,
    forceWaitText,
    hostRole,
    paused,
    preferredTargetHost,
  ]);

  const preview = useMemo(() => ({
    environmentBlock: renderHostEnvironmentBlock(draft),
    fullPrompt: buildCrossHostPrompt(draft),
  }), [draft]);

  if (settings.status === "loading") {
    // P5 (canonical-v3 runtime U2): a host row must sit in a card slot / section, never bare at
    // the surface root — same chrome as the invalid branch below.
    return (
      <SettingsSection title="跨主机主控">
        <SettingsCard>
          <SettingsRow label="正在读取跨主机主控设置…" />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status !== "ready") {
    return (
      <SettingsSection title="跨主机主控">
        <SettingsCard>
          <SettingsRow label="暂时无法读取设置" hint="读取失败期间，插件不会注入系统提示词。" />
          <SettingsAction label="重新读取" actionLabel="重试" onPress={() => { void settings.reload(); }} />
          {settings.status === "invalid" && (
            <SettingsAction label="恢复默认设置" hint="清空所有设置并恢复默认值" actionLabel="恢复默认" onPress={() => { void reset(); }} />
          )}
        </SettingsCard>
      </SettingsSection>
    );
  }

  const save = async () => {
    // CH-L3: when delivery is disabled, an empty/invalid wait input must not block saving "off";
    // the last valid persisted value (or the 120s default) is kept instead.
    const result = validateCrossHostSettingsDraft(draft, {
      fallbackForceWaitSeconds: settings.values.notificationForceWaitSeconds,
    });
    if (result.errors) {
      setErrors(toKeyedErrors(result.errors, targetHosts, pathMappings));
      setNotice("有设置项需要修改，未保存。");
      return;
    }
    setErrors(null);
    const saved = await settings.save(result.values, settings.revision);
    // A successful save bumps the revision, whose hydration effect clears `notice` in the same
    // commit — an inline notice would be erased before the user sees it. Toasts live outside the
    // settings state, so the confirmation survives hydration (and reset/CH-L3 fallback).
    if (saved) {
      toast.show("已保存，立即生效。", { variant: "success" });
    } else {
      toast.error("未保存：设置已在别处修改，请重新读取后再试。");
    }
  };

  const reset = async () => {
    setNotice("");
    setErrors(null);
    const ok = await settings.reset();
    if (ok) {
      toast.show("已恢复默认设置。", { variant: "success" });
    } else {
      toast.error("未恢复默认：设置已在别处修改，请重新读取后再试。");
    }
  };

  const updateHost = (key: number, field: keyof TargetHost, value: string) => {
    setNotice("");
    setTargetHosts((current) =>
      current.map((row) => {
        if (row.key !== key) return row;
        if (field === "os") return { ...row, [field]: value as TargetHost["os"] };
        return { ...row, [field]: value };
      }),
    );
  };

  const updateMapping = (key: number, field: keyof PathMapping, value: string) => {
    setNotice("");
    setPathMappings((current) => current.map((row) => (row.key === key ? { ...row, [field]: value } : row)));
  };

  const hostErrorFor = (key: number, field: keyof TargetHost) =>
    errors?.targetHosts.get(key)?.[field] ?? null;

  const mappingErrorFor = (key: number, field: keyof PathMapping) =>
    errors?.pathMappings.get(key)?.[field] ?? null;

  const removeHostError = (key: number) => {
    setErrors((current) => {
      if (!current || !current.targetHosts.has(key)) return current;
      const targetHostsMap = new Map(current.targetHosts);
      targetHostsMap.delete(key);
      const next: KeyedSettingsErrors = { ...current, targetHosts: targetHostsMap };
      return hasAnyKeyedError(next) ? next : null;
    });
  };

  const removeMappingError = (key: number) => {
    setErrors((current) => {
      if (!current || !current.pathMappings.has(key)) return current;
      const pathMappingsMap = new Map(current.pathMappings);
      pathMappingsMap.delete(key);
      const next: KeyedSettingsErrors = { ...current, pathMappings: pathMappingsMap };
      return hasAnyKeyedError(next) ? next : null;
    });
  };

  const generalErrorText = errors?.general?.length ? errors.general.map((e) => e.message).join(`；`) : null;

  return (
    <SettingsSection title="跨主机主控">
      <SettingsCard>
        <SettingsSwitch
          label="启用注入"
          hint="开启后，向当前主控主机上的交互根会话自动注入跨主机统筹规则。"
          value={enabled}
          onValueChange={setEnabled}
          disabled={settings.saving}
        />
      </SettingsCard>

      <DshSupplierSettingsCards resources={resources} />

      <SettingsCard>
        <SettingsRow
          label="资源条样式（PC 与移动端同步）"
          hint="保存在本设备并实时生效，PC 侧栏底栏、PC「主机资源与调度」面板与移动端抽屉/手机顶部资源条共用同一偏好、双向同步。竖柱为双竖立柱（左 CPU、右内存）+ 百分比；圆环为双同心圆环（外环 CPU、内环内存）+ 百分比。"
        >
          <View
            testID="mobile-resource-bar-style-control"
            accessibilityRole="radiogroup"
            accessibilityLabel="资源条样式（PC 与移动端同步）"
            style={{ alignItems: "flex-start", gap: 6 }}
          >
            {MOBILE_RESOURCE_BAR_STYLE_OPTIONS.map((option) => {
              const selected = option.value === mobileResourceBarStyle;
              return (
                <Pressable
                  key={option.value}
                  testID={`mobile-resource-bar-style-${option.value}`}
                  accessibilityRole="radio"
                  accessibilityLabel={option.settingsLabel}
                  accessibilityState={{ checked: selected }}
                  aria-checked={selected}
                  onPress={() => { setMobileResourceBarStyle(option.value); }}
                  style={{
                    minHeight: 40,
                    paddingHorizontal: 11,
                    paddingVertical: 7,
                    borderRadius: 8,
                    borderWidth: 1,
                    alignItems: "flex-start",
                    justifyContent: "center",
                    maxWidth: "100%",
                    borderColor: selected ? theme.colors.foregroundMuted : theme.colors.border,
                    backgroundColor: selected ? theme.colors.surface2 : "transparent",
                  }}
                >
                  <Text
                    style={{
                      fontSize: 12.5,
                      lineHeight: 18,
                      fontWeight: selected ? "600" : "400",
                      color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                    }}
                  >
                    {option.settingsLabel}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </SettingsRow>
      </SettingsCard>

      {/* R124: one-click DND directly bound to the existing paused field (no parallel switch). */}
      <SettingsCard>
        <SettingsSwitch
          label="勿扰 / 暂不接单"
          hint="一键开启后，本机作为目标机立即上报 paused，不再接新派单（已在跑任务不受影响）；关闭并保存后立即恢复接单。"
          value={paused}
          onValueChange={(value) => {
            setNotice("");
            setPaused(value);
          }}
          disabled={settings.saving}
        />
        <SettingsRow
          label="当前勿扰状态"
          testID="dnd-status"
          hint={
            paused
              ? paused === settings.values.paused
                ? "当前状态：勿扰中（暂不接单）· 已生效。本机立即上报 paused，不再接收新派单；已在跑任务不受影响。"
                : "当前状态：勿扰中（暂不接单）· 待保存。点击下方「保存」后本机立即上报 paused，不再接收新派单；已在跑任务不受影响。"
              : paused === settings.values.paused
                ? "当前状态：正常接单。本机按角色画像与硬件余量正常上报容量，可承接新派单。"
                : "当前状态：正常接单（待保存）。点击下方「保存」后本机立即恢复接单。"
          }
        />
      </SettingsCard>

      <SettingsCard>
        <SettingsSwitch
          label="启用子会话结果及时投递"
          hint="主控回合运行中时，尽快把排队的子会话完成/报错通知送入主控：支持插入的执行器直接并入当前回合；不支持的在工具调用间隙打断，超过等待秒数则立即打断。关闭后完全不干预排队。"
          value={notificationDeliveryEnabled}
          onValueChange={setNotificationDeliveryEnabled}
          disabled={settings.saving}
        />
        <SettingsInput
          key={`${hydratedRevision ?? "init"}-notificationForceWaitSeconds`}
          label="强制投递等待秒数"
          placeholder="例如：120"
          initialValue={forceWaitText}
          error={errors?.general?.find((e) => e.field === "notificationForceWaitSeconds")?.message ?? null}
          onChangeText={setForceWaitText}
          disabled={settings.saving || !notificationDeliveryEnabled}
        />
      </SettingsCard>

      <SettingsCard>
        <SettingsInput
          key={`${hydratedRevision ?? "init"}-controllerLabel`}
          label="本机主控标识"
          placeholder="例如：main-controller"
          initialValue={controllerLabel}
          onChangeText={setControllerLabel}
          disabled={settings.saving}
        />
        <SettingsInput
          key={`${hydratedRevision ?? "init"}-controllerNodeHint`}
          label="本机节点提示"
          placeholder="例如：node-01 / srv_xxx"
          initialValue={controllerNodeHint}
          onChangeText={setControllerNodeHint}
          disabled={settings.saving}
        />
        <SettingsSelect
          label="本机路径风格"
          value={localHostPathStyle}
          options={[
            { label: "POSIX (/e/ai-workspace/...)", value: "posix" },
            { label: "Windows (E:\\ai-workspace\\...)", value: "windows" },
          ]}
          onValueChange={(value) => setLocalHostPathStyle(value as CrossHostOrchestratorSettingsValues["localHostPathStyle"])}
          disabled={settings.saving}
        />
        <SettingsInput
          key={`${hydratedRevision ?? "init"}-controllerFallbackProjectDir`}
          label="本机兜底「杂项」目录（可选）"
          placeholder="例如：/e/ai-workspace/杂项"
          initialValue={controllerFallbackProjectDir}
          onChangeText={setControllerFallbackProjectDir}
          disabled={settings.saving}
        />
        <SettingsSwitch
          label="强制本机路径汇报规范"
          hint="向用户汇报或给出文件路径时使用本机路径写法。"
          value={enforceLocalReportPaths}
          onValueChange={setEnforceLocalReportPaths}
          disabled={settings.saving}
        />
        <SettingsSelect
          label="本机角色画像"
          value={hostRole}
          options={HOST_ROLE_OPTIONS.map((option) => ({ ...option }))}
          onValueChange={(value) => setHostRole(value as CrossHostOrchestratorSettingsValues["hostRole"])}
          disabled={settings.saving}
        />
        <SettingsInput
          key={`${hydratedRevision ?? "init"}-preferredTargetHost`}
          label="首选执行主机 serverId（可选）"
          placeholder="例如：srv_home_pc"
          initialValue={preferredTargetHost}
          onChangeText={setPreferredTargetHost}
          disabled={settings.saving}
        />
      </SettingsCard>

      {/* U4: group header card + sibling per-host cards; no SettingsCard nesting. */}
      <SettingsCard>
        <SettingsRow label="目标执行主机" hint="按 serverId 匹配在线主机，作为执行器派单目标。" />
        <SettingsAction
          label="添加目标主机"
          hint={targetHosts.length >= 20 ? "最多 20 台" : undefined}
          actionLabel="添加"
          onPress={() => setTargetHosts((current) => [...current, emptyHost()])}
          disabled={settings.saving || targetHosts.length >= 20}
        />
      </SettingsCard>
      {targetHosts.map((host) => (
        <SettingsCard key={host.key}>
          <SettingsInput
            label="名称"
            placeholder="例如：node-01 / srv_xxx"
            initialValue={host.label}
            error={hostErrorFor(host.key, "label")}
            onChangeText={(text) => updateHost(host.key, "label", text)}
            disabled={settings.saving}
          />
          <SettingsInput
            label="serverId"
            placeholder="例如：srv_xxx"
            initialValue={host.serverId}
            error={hostErrorFor(host.key, "serverId")}
            onChangeText={(text) => updateHost(host.key, "serverId", text)}
            disabled={settings.saving}
          />
          <SettingsSelect
            label="操作系统"
            value={host.os}
            options={[
              { label: "Windows", value: "windows" },
              { label: "Linux", value: "linux" },
              { label: "macOS", value: "macos" },
            ]}
            onValueChange={(value) => updateHost(host.key, "os", value)}
            disabled={settings.saving}
          />
          <SettingsInput
            label="主机名（可选）"
            placeholder="例如：win-host"
            initialValue={host.hostname}
            onChangeText={(text) => updateHost(host.key, "hostname", text)}
            disabled={settings.saving}
          />
          <SettingsInput
            label="DSH 权限说明（可选）"
            placeholder="例如：danger-full-access / never"
            initialValue={host.dshPermissionNote}
            onChangeText={(text) => updateHost(host.key, "dshPermissionNote", text)}
            disabled={settings.saving}
          />
          <SettingsInput
            label="兜底「杂项」目录（可选）"
            placeholder="例如：E:\\ai-workspace\\杂项"
            initialValue={host.fallbackProjectDir}
            onChangeText={(text) => updateHost(host.key, "fallbackProjectDir", text)}
            disabled={settings.saving}
          />
          <SettingsAction
            label="删除这台主机"
            actionLabel="删除"
            onPress={() => {
              setNotice("");
              removeHostError(host.key);
              setTargetHosts((current) => current.filter((item) => item.key !== host.key));
            }}
            disabled={settings.saving}
          />
        </SettingsCard>
      ))}

      {/* U3/U4: the sync notice lives in the group header's hint (meaningful label); the group
          header card carries the add action, and each mapping is a sibling card. */}
      <SettingsCard>
        <SettingsRow
          label="共享目录路径映射"
          hint="配置本机路径前缀与远端主机路径前缀的换算关系。修改共享目录映射时，请同步更新对应 Windows 宿主机上 ctrl-click-explorer 插件的 Linux 路径映射设置。"
        />
        <SettingsAction
          label="添加路径映射"
          hint={pathMappings.length >= 20 ? "最多 20 条" : undefined}
          actionLabel="添加"
          onPress={() => setPathMappings((current) => [...current, emptyMapping()])}
          disabled={settings.saving || pathMappings.length >= 20}
        />
      </SettingsCard>
      {pathMappings.map((mapping) => (
        <SettingsCard key={mapping.key}>
          <SettingsInput
            label="本机前缀"
            placeholder="例如：E:\\ai-workspace\\"
            initialValue={mapping.localPrefix}
            error={mappingErrorFor(mapping.key, "localPrefix")}
            onChangeText={(text) => updateMapping(mapping.key, "localPrefix", text)}
            disabled={settings.saving}
          />
          <SettingsInput
            label="目标主机标签"
            placeholder="例如：node-01 / srv_xxx"
            initialValue={mapping.remoteHostLabel}
            error={mappingErrorFor(mapping.key, "remoteHostLabel")}
            onChangeText={(text) => updateMapping(mapping.key, "remoteHostLabel", text)}
            disabled={settings.saving}
          />
          <SettingsInput
            label="远端前缀"
            placeholder="例如：/mnt/host-e/ai-workspace/"
            initialValue={mapping.remotePrefix}
            error={mappingErrorFor(mapping.key, "remotePrefix")}
            onChangeText={(text) => updateMapping(mapping.key, "remotePrefix", text)}
            disabled={settings.saving}
          />
          <SettingsAction
            label="删除这条映射"
            actionLabel="删除"
            onPress={() => {
              setNotice("");
              removeMappingError(mapping.key);
              setPathMappings((current) => current.filter((item) => item.key !== mapping.key));
            }}
            disabled={settings.saving}
          />
        </SettingsCard>
      ))}

      <SettingsCard>
        <SettingsInput
          key={`${hydratedRevision ?? "init"}-extraNotes`}
          label="补充环境约定"
          placeholder="额外的主机环境或协作约定…"
          initialValue={extraNotes}
          onChangeText={setExtraNotes}
          disabled={settings.saving}
        />
      </SettingsCard>

      <SettingsCard>
        <SettingsAction
          label="保存设置"
          hint={generalErrorText || notice || (settings.saveError ? "上次保存失败，请重新读取后再试。" : undefined)}
          actionLabel={settings.saving ? "正在保存…" : "保存"}
          onPress={() => { void save(); }}
          disabled={settings.saving}
        />
        <SettingsAction
          label="恢复默认设置"
          hint="清空所有设置并恢复默认值"
          actionLabel="恢复默认"
          onPress={() => { void reset(); }}
          disabled={settings.saving}
        />
      </SettingsCard>

      <SettingsCard>
        <SettingsRow label="实时预览" hint={`总字符数：${preview.fullPrompt.length}`} />
        <SettingsRow label="环境块摘要" hint={preview.environmentBlock || "（当前无本机环境信息）"} />
        <SettingsAction
          label="复制完整渲染 Prompt"
          actionLabel="复制"
          onPress={() => {
            // copyText rejects when the clipboard is unavailable/denied; give explicit feedback
            // for both outcomes instead of silently swallowing the failure.
            void copyText(preview.fullPrompt).then(
              () => toast.show("已复制完整渲染 Prompt。", { variant: "success" }),
              () => toast.error("复制失败：无法访问剪贴板，请手动选择预览文本复制。"),
            );
          }}
          disabled={settings.saving}
        />
      </SettingsCard>
    </SettingsSection>
  );
}
