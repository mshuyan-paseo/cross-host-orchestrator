import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import {
  DSH_POLICY_VIEW_RPC_NAME,
  summarizeDshFactsHosts,
  type DshPolicyState,
  type DshPolicySupplierView,
  type DshPolicyView,
} from "../shared/dsh-policy.ts";
import { dshFriendlyClassification, dshFriendlyReason, dshTechnicalErrorDetail } from "./dsh-policy-copy.ts";
import { registerDshPolicyExecutor, resolveDshPolicyBinding } from "./host-resources-pool.ts";

// R200 S5: compatibility re-exports; the one shared pool owns storage/lifecycle for both RPC families.
export { registerDshPolicyExecutor, resolveDshPolicyBinding };
export type { DshPolicyRpcBinding } from "./host-resources-pool.ts";

/**
 * R200 stage 2 — DSH supplier policy section (available / cooldown / retired + 「恢复可用」).
 *
 * Visual tokens are the host's native Paseo 0.22.4 tokens, not invented values:
 *  - colors come from the host `theme.colors` prop (surface/border/foreground/accent/status*);
 *  - spacing / font sizes / radii / weights mirror the Paseo 0.22.4 web theme module
 *    (`spacing: P`, `fontSize: j`, `borderRadius: A`, `fontWeight: x`, lineHeight 1.5) shipped in
 *    the installed app-dist web bundle. The constants below are fallbacks only because the plugin
 *    theme exposes fontSize optionally and does not forward the spacing scale.
 */
export const PASEO_SPACING = { 0: 0, 0.5: 2, 1: 4, 1.5: 6, 2: 8, 3: 12, 3.5: 14, 4: 16, 6: 24, 7: 28, 8: 32, 12: 48, 16: 64, 20: 80, 24: 96, 32: 128 } as const;
export const PASEO_FONT_SIZE = { code: 12, content: 15, sm: 12, base: 14, lg: 16, xl: 18, "2xl": 20, "3xl": 22, "4xl": 26 } as const;
export const PASEO_FONT_WEIGHT = { normal: "normal", medium: "500", semibold: "600", bold: "bold" } as const;
export const PASEO_BORDER_RADIUS = { none: 0, sm: 2, base: 4, md: 6, lg: 8, xl: 12, "2xl": 16, full: 9999 } as const;
export const PASEO_LINE_HEIGHT_MULTIPLIER = 1.5;
/** Native status tint alpha suffix used by Paseo's own `status*Tint` derivation (hex + 1f). */
const PASEO_TINT_ALPHA = "1f";

type PolicyTheme = PluginSurfaceProps["theme"];

const STATE_RANK: Record<DshPolicyState, number> = { available: 0, cooldown: 1, retired: 2 };

export function dshPolicyStatusCopy(supplier: Pick<DshPolicySupplierView, "state" | "probing">): string {
  if (supplier.state === "available") return "可用";
  if (supplier.state === "retired") return "已停用（额度用完）";
  return "冷却中";
}

export function formatDshRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function formatClock(timestamp: number | null | undefined): string {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) return "暂无记录";
  try {
    return new Date(timestamp).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "暂无记录";
  }
}

function supplierTone(state: DshPolicyState, theme: PolicyTheme): string {
  if (state === "available") return theme.colors.statusSuccess;
  if (state === "retired") return theme.colors.statusDanger;
  return theme.colors.statusWarning;
}

function tint(color: string): string {
  return `${color}${PASEO_TINT_ALPHA}`;
}

function tokenLuminance(color: unknown): number | null {
  if (typeof color !== "string") return null;
  const hex = color.trim().match(/^#([0-9a-f]{6})$/i)?.[1];
  if (!hex) return null;
  const channels = [0, 2, 4].map((offset) => parseInt(hex.slice(offset, offset + 2), 16) / 255).map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

/** S2: detect light host surfaces from the host token; dark tokens remain on their original colors. */
export function isLightHostTheme(theme: PolicyTheme): boolean {
  const luminance = tokenLuminance(theme.colors.surface0);
  return luminance !== null && luminance >= 0.5;
}

/** Light warnings use the host foreground token on tinted warning surfaces; dark keeps statusWarning. */
export function warningTextColor(theme: PolicyTheme): string {
  return isLightHostTheme(theme) ? theme.colors.foreground : theme.colors.statusWarning;
}

/** Small secondary text on surface2 (e.g. the degraded-session count) needs foreground on light. */
export function surface2SecondaryTextColor(theme: PolicyTheme): string {
  return isLightHostTheme(theme) ? theme.colors.foreground : theme.colors.foregroundMuted;
}

interface PolicyInlineError {
  plain: string;
  /** Raw RPC/error detail shown only via the inline box's title tooltip. */
  technical: string;
}

export interface DshPolicySectionProps {
  theme: PolicyTheme;
  /** Paseo host id/serverId of the settings surface; selects this installation's RPC binding. */
  hostId?: string | null;
}

export function DshPolicySection({ theme, hostId }: DshPolicySectionProps) {
  const toast = useToast();
  const colors = theme.colors;
  const font = (key: "sm" | "base" | "lg" | "xl" | "2xl"): number => theme.fontSize?.[key] ?? PASEO_FONT_SIZE[key];
  const S = PASEO_SPACING;
  const R = PASEO_BORDER_RADIUS;
  const FW = PASEO_FONT_WEIGHT;
  const lineHeight = (size: number): number => Math.round(size * PASEO_LINE_HEIGHT_MULTIPLIER);

  const [view, setView] = useState<DshPolicyView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<PolicyInlineError | null>(null);
  // R202: initial open and the explicit refresh button are on-demand (forceRefresh true);
  // the 15s live poll is background cadence and must respect the server's absent-plugin cooldown.
  const [refreshRequest, setRefreshRequest] = useState<{ seq: number; forceRefresh: boolean }>({ seq: 0, forceRefresh: true });
  const [receivedAt, setReceivedAt] = useState(() => Date.now());
  const [nowLocal, setNowLocal] = useState(() => Date.now());
  const [busySupplier, setBusySupplier] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const binding = resolveDshPolicyBinding(hostId);
    if (!binding) {
      setLoading(false);
      setError({ plain: "尚未连接可用的跨主机主控节点，暂时无法读取 DSH 供应商策略。", technical: "尚未连接可用的跨主机主控节点" });
      return () => { cancelled = true; };
    }
    setLoading(true);
    Promise.resolve()
      .then(() => binding.invokeView({ forceRefresh: refreshRequest.forceRefresh }))
      .then((next) => {
        if (cancelled) return;
        setView(next);
        setReceivedAt(Date.now());
        setNowLocal(Date.now());
        setError(null);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError({
          plain: "读取 DSH 策略视图失败，旧节点可能尚未提供该能力；请稍后点击“刷新”重试。",
          technical: `${DSH_POLICY_VIEW_RPC_NAME} · ${dshTechnicalErrorDetail(cause, "视图读取失败")}`,
        });
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [hostId, refreshRequest]);

  // Keep the view live while settings stay open: background facts/policy change every 15s.
  useEffect(() => {
    const timer = setInterval(() => { setRefreshRequest((previous) => ({ seq: previous.seq + 1, forceRefresh: false })); }, 15_000);
    return () => { clearInterval(timer); };
  }, []);

  const hasCountdown = useMemo(
    () => (view?.suppliers ?? []).some((supplier) => supplier.state === "cooldown"),
    [view],
  );
  useEffect(() => {
    if (!hasCountdown) return undefined;
    const timer = setInterval(() => { setNowLocal(Date.now()); }, 1_000);
    return () => { clearInterval(timer); };
  }, [hasCountdown]);

  const refresh = useCallback(() => { setRefreshRequest((previous) => ({ seq: previous.seq + 1, forceRefresh: true })); }, []);

  const restore = useCallback(async (supplier: DshPolicySupplierView) => {
    const binding = resolveDshPolicyBinding(hostId);
    if (!binding || busySupplier !== null || view?.role !== "controller") return;
    setBusySupplier(supplier.canonicalSupplierId);
    try {
      const next = await binding.invokeAction({ action: "restore", supplier: supplier.canonicalSupplierId });
      setView(next);
      setReceivedAt(Date.now());
      setNowLocal(Date.now());
      setError(null);
      toast.show(`已将供应商 ${supplier.supplierId} 恢复为可用。`, { variant: "success" });
    } catch (cause: unknown) {
      const plain = "恢复可用失败，请稍后重试或检查主控节点连接。";
      setError({ plain, technical: `dsh-policy-action · ${dshTechnicalErrorDetail(cause, "恢复请求失败")}` });
      toast.error(plain);
    } finally {
      setBusySupplier(null);
    }
  }, [busySupplier, hostId, toast, view?.role]);

  const suppliers = useMemo(
    () => [...(view?.suppliers ?? [])].sort((a, b) => STATE_RANK[a.state] - STATE_RANK[b.state] || a.canonicalSupplierId.localeCompare(b.canonicalSupplierId)),
    [view],
  );
  const counts = useMemo(() => {
    const result: Record<DshPolicyState, number> = { available: 0, cooldown: 0, retired: 0 };
    for (const supplier of suppliers) result[supplier.state] += 1;
    return result;
  }, [suppliers]);

  const isController = view?.role === "controller";
  const factsHealth = useMemo(() => summarizeDshFactsHosts(view?.facts.hosts ?? []), [view?.facts.hosts]);
  const hasFactsWarning = factsHealth.abnormalHosts.length > 0;
  const elapsed = Math.max(0, nowLocal - receivedAt);
  const sourceCopy = !view
    ? ""
    : isController
      ? "由本机主控统一管理"
      : "由主控统一管理（本机只读）";
  const revisionHint = !view
    ? undefined
    : `修订 ${view.revision} · 权威节点 ${view.authorityServerId || "未知"} · 纪元 ${view.authorityEpoch}`;
  const factsCopy = !view
    ? ""
    : hasFactsWarning
      ? `DSH 状态来自 ${factsHealth.healthyCount} 台主机 · ${factsHealth.abnormalHosts.length} 台曾正常上报的主机当前无法连接`
      : `DSH 状态来自 ${factsHealth.reportedCount} 台主机`;

  return (
    <View
      testID="dsh-policy-section"
      style={{
        backgroundColor: colors.surface1,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: R.lg,
        padding: S[4],
        gap: S[3],
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: S[3] }}>
        <View style={{ flex: 1, minWidth: 0, gap: S[1] }}>
          <Text style={{ color: colors.foreground, fontSize: font("lg"), lineHeight: lineHeight(font("lg")), fontWeight: FW.semibold }}>
            DSH 供应商策略
          </Text>
          <Text testID="dsh-policy-meta" title={revisionHint} style={{ color: colors.foregroundMuted, fontSize: font("sm"), lineHeight: lineHeight(font("sm")) }}>
            {sourceCopy}
          </Text>
        </View>
        <Pressable
          testID="dsh-policy-refresh"
          accessibilityRole="button"
          accessibilityLabel="刷新 DSH 供应商策略"
          onPress={refresh}
          disabled={loading}
          style={{
            borderColor: colors.border,
            borderWidth: 1,
            borderRadius: R.md,
            paddingHorizontal: S[3],
            paddingVertical: S[1.5],
            backgroundColor: colors.surface0,
            opacity: loading ? 0.6 : 1,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: font("sm"), fontWeight: FW.medium }}>{loading ? "刷新中…" : "刷新"}</Text>
        </Pressable>
      </View>

      <View testID="dsh-policy-summary" style={{ flexDirection: "row", flexWrap: "wrap", gap: S[2] }}>
        <Text testID="dsh-policy-summary-available" style={{ color: colors.statusSuccess, backgroundColor: tint(colors.statusSuccess), borderRadius: R.full, paddingHorizontal: S[2], paddingVertical: S[0.5], fontSize: font("sm"), fontWeight: FW.medium }}>
          可用 {counts.available}
        </Text>
        <Text testID="dsh-policy-summary-cooldown" style={{ color: warningTextColor(theme), backgroundColor: tint(colors.statusWarning), borderRadius: R.full, paddingHorizontal: S[2], paddingVertical: S[0.5], fontSize: font("sm"), fontWeight: FW.medium }}>
          冷却 {counts.cooldown}
        </Text>
        <Text testID="dsh-policy-summary-retired" style={{ color: colors.statusDanger, backgroundColor: tint(colors.statusDanger), borderRadius: R.full, paddingHorizontal: S[2], paddingVertical: S[0.5], fontSize: font("sm"), fontWeight: FW.medium }}>
          已停用 {counts.retired}
        </Text>
        {typeof view?.degradedAgCount === "number" ? (
          <Text testID="dsh-policy-degraded-count" style={{ color: surface2SecondaryTextColor(theme), backgroundColor: colors.surface2, borderRadius: R.full, paddingHorizontal: S[2], paddingVertical: S[0.5], fontSize: font("sm") }}>
            临时改用 Antigravity 的会话 {view.degradedAgCount}
          </Text>
        ) : null}
      </View>

      {!isController && view ? (
        <Text testID="dsh-policy-readonly" style={{ color: colors.foregroundMuted, fontSize: font("sm"), lineHeight: lineHeight(font("sm")) }}>
          本机只显示主控同步过来的状态；如需手动恢复，请在主控主机操作。
        </Text>
      ) : null}

      {view && (factsHealth.reportedCount > 0 || hasFactsWarning) ? (
        <Text
          testID="dsh-policy-facts"
          title={view.facts.lastRefreshedAt ? `最近刷新 ${formatClock(view.facts.lastRefreshedAt)}` : undefined}
          style={{ color: hasFactsWarning ? warningTextColor(theme) : colors.foregroundMuted, fontSize: font("sm"), lineHeight: lineHeight(font("sm")) }}
        >
          {factsCopy}
        </Text>
      ) : null}

      {error ? (
        <View testID="dsh-policy-error" title={error.technical} style={{ borderColor: colors.statusDanger, borderWidth: 1, borderRadius: R.md, backgroundColor: tint(colors.statusDanger), padding: S[3] }}>
          <Text style={{ color: colors.statusDanger, fontSize: font("sm"), lineHeight: lineHeight(font("sm")) }}>{error.plain}</Text>
        </View>
      ) : null}

      {loading && !view ? (
        <Text testID="dsh-policy-loading" style={{ color: colors.foregroundMuted, fontSize: font("base"), lineHeight: lineHeight(font("base")) }}>
          正在读取 DSH 供应商策略…
        </Text>
      ) : null}

      {view && suppliers.length === 0 && !error ? (
        <Text testID="dsh-policy-empty" style={{ color: colors.foregroundMuted, fontSize: font("base"), lineHeight: lineHeight(font("base")) }}>
          尚未收到任何 DSH 供应商状态。主控会从在线主机自动获取，请稍候。
        </Text>
      ) : null}

      {view?.agTierCorrections ? (
        <View
          testID="dsh-policy-ag-corrections"
          style={{ backgroundColor: colors.surface0, borderColor: colors.border, borderWidth: 1, borderRadius: R.md, padding: S[3], gap: S[2] }}
        >
          <Text testID="dsh-policy-ag-correction-count" style={{ color: colors.foreground, fontSize: font("sm"), lineHeight: lineHeight(font("sm")), fontWeight: FW.semibold }}>
            已自动纠正派发会话档位 {view.agTierCorrections.count} 次 · 最近纠正 {formatClock(view.agTierCorrections.lastAt)}
          </Text>
          <Text testID="dsh-policy-ag-hint" style={{ color: colors.foregroundMuted, fontSize: font("sm"), lineHeight: lineHeight(font("sm")) }}>
            仅处理带派发标记的 Antigravity 会话；手工会话和顶层主控不会调整。
          </Text>
          {view.agTierCorrections.haltedAgents.map((halted, index) => (
            <Text
              key={`${halted.agentId}-${halted.haltedAt}-${index}`}
              testID={`dsh-policy-ag-halted-${index}`}
              title={`haltedAt=${new Date(halted.haltedAt).toISOString()} · until=${new Date(halted.until).toISOString()} · agentId=${halted.agentId}`}
              style={{
                color: warningTextColor(theme),
                backgroundColor: tint(colors.statusWarning),
                borderRadius: R.md,
                paddingHorizontal: S[2],
                paddingVertical: S[1.5],
                fontSize: font("sm"),
                lineHeight: lineHeight(font("sm")),
                fontWeight: FW.medium,
              }}
            >
              自动纠正已暂停：会话 {halted.agentId} 在 60 秒内被反复调高，已停止自动改回；等待窗口重置（约 {formatClock(halted.until)} 后），请手动检查该会话档位。
            </Text>
          ))}
        </View>
      ) : null}

      {view?.manualClearHosts && view.manualClearHosts.length > 0 ? (
        <View
          testID="dsh-policy-manual-clear"
          style={{ backgroundColor: tint(colors.statusWarning), borderColor: colors.statusWarning, borderWidth: 1, borderRadius: R.md, padding: S[3], gap: S[2] }}
        >
          <Text testID="dsh-policy-manual-clear-title" style={{ color: warningTextColor(theme), fontSize: font("sm"), lineHeight: lineHeight(font("sm")), fontWeight: FW.semibold }}>
            旧版工作机需手动清除熔断
          </Text>
          {view.manualClearHosts.map((host) => (
            <Text
              key={host.serverId}
              testID={`dsh-policy-manual-clear-${host.serverId}`}
              title={`serverId=${host.serverId} · suppliers=${host.suppliers.join(",")}`}
              style={{ color: warningTextColor(theme), fontSize: font("sm"), lineHeight: lineHeight(font("sm")) }}
            >
              {host.label}（{host.suppliers.join("、")}）：该主机的旧版熔断需手动清除，请升级 dsh-orchestrator 或在该主机手动清除。
            </Text>
          ))}
        </View>
      ) : null}

      {suppliers.map((supplier) => {
        const tone = supplierTone(supplier.state, theme);
        const statusTextTone = supplier.state === "cooldown" ? warningTextColor(theme) : tone;
        const reasonCopy = supplier.state === "available" ? null : dshFriendlyReason(supplier.state, supplier.reason, supplier.lastProbeClassification);
        const remaining = supplier.state === "cooldown" ? Math.max(0, supplier.remainingMs - elapsed) : 0;
        const canRestore = isController && supplier.state !== "available";
        const busy = busySupplier === supplier.canonicalSupplierId;
        const restoringOther = busySupplier !== null && !busy;
        const restoreDisabled = busy || restoringOther;
        const restoreHint = busy
          ? "正在恢复中，请稍候…"
          : restoringOther
            ? "正在恢复另一个供应商，请等待其完成后再操作"
            : "解除限制，并把临时改用 Antigravity 的会话切回 DSH";
        const restoreHintTitle = restoringOther ? "正在恢复另一个供应商，恢复完成后才能操作" : busy ? "恢复请求正在处理中，请稍候" : undefined;
        return (
          <View
            key={supplier.canonicalSupplierId}
            testID={`dsh-policy-supplier-${supplier.canonicalSupplierId}`}
            style={{
              backgroundColor: colors.surface0,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: R.md,
              padding: S[3],
              gap: S[2],
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: S[2], flexWrap: "wrap" }}>
              <View style={{ width: 8, height: 8, borderRadius: R.full, backgroundColor: tone }} />
              <Text testID={`dsh-policy-supplier-name-${supplier.canonicalSupplierId}`} style={{ color: colors.foreground, fontSize: font("base"), lineHeight: lineHeight(font("base")), fontWeight: FW.semibold, flexShrink: 1 }}>
                {supplier.supplierId}
              </Text>
              <Text
                testID={`dsh-policy-status-${supplier.canonicalSupplierId}`}
                style={{
                  color: statusTextTone,
                  backgroundColor: tint(tone),
                  borderRadius: R.full,
                  paddingHorizontal: S[2],
                  paddingVertical: S[0.5],
                  fontSize: font("sm"),
                  lineHeight: lineHeight(font("sm")),
                  fontWeight: FW.medium,
                  overflow: "hidden",
                }}
              >
                {dshPolicyStatusCopy(supplier)}
              </Text>
              <Text testID={`dsh-policy-probing-${supplier.canonicalSupplierId}`} style={{ color: supplier.probing ? colors.accent : colors.foregroundMuted, fontSize: font("sm"), lineHeight: lineHeight(font("sm")) }}>
                {supplier.state === "cooldown"
                  ? supplier.probing
                    ? "正在自动检测，确认正常前继续暂停派发"
                    : supplier.holding
                      ? "等待下次自动检测"
                      : `剩余 ${formatDshRemaining(remaining)}`
                  : supplier.state === "retired"
                    ? "需手动恢复"
                    : supplier.lastSuccessAt !== null
                      ? `最近成功 ${formatClock(supplier.lastSuccessAt)}`
                      : "正常可派发"}
              </Text>
            </View>

            {supplier.state === "cooldown" ? (
              <Text
                testID={`dsh-policy-reason-${supplier.canonicalSupplierId}`}
                title={reasonCopy?.title}
                style={{ color: colors.foregroundMuted, fontSize: font("sm"), lineHeight: lineHeight(font("sm")) }}
              >
                原因：{reasonCopy?.text ?? "供应商暂时不可用"}
                {supplier.lastProbeAt ? ` · 最近检测 ${formatClock(supplier.lastProbeAt)}${supplier.lastProbeClassification ? `（${dshFriendlyClassification(supplier.lastProbeClassification)}）` : ""}` : ""}
                {supplier.nextProbeAt ? ` · 下次自动检测 ${formatClock(supplier.nextProbeAt)}` : ""}
              </Text>
            ) : null}
            {supplier.state === "retired" ? (
              <Text
                testID={`dsh-policy-reason-${supplier.canonicalSupplierId}`}
                title={reasonCopy?.title}
                style={{ color: colors.foregroundMuted, fontSize: font("sm"), lineHeight: lineHeight(font("sm")) }}
              >
                原因：{reasonCopy?.text ?? "额度用完"} · 停用时间 {formatClock(supplier.retiredAt)}
                {supplier.lastProbeClassification ? ` · 最近检测（${dshFriendlyClassification(supplier.lastProbeClassification)}）` : ""}
              </Text>
            ) : null}

            {canRestore ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: S[3], flexWrap: "wrap" }}>
                {/* Cooldown resolves on its own → secondary outline; retired needs a human → primary filled. */}
                <Pressable
                  testID={`dsh-policy-restore-${supplier.canonicalSupplierId}`}
                  accessibilityRole="button"
                  accessibilityLabel={restoringOther ? `${supplier.supplierId} 的恢复可用暂不可用：正在恢复另一个供应商，请等待其完成后再操作` : `恢复可用 ${supplier.supplierId}`}
                  accessibilityState={{ disabled: restoreDisabled }}
                  onPress={() => { void restore(supplier); }}
                  disabled={restoreDisabled}
                  title={busy ? restoreHintTitle : restoringOther ? restoreHintTitle : undefined}
                  style={{
                    backgroundColor: restoreDisabled ? colors.surface1 : supplier.state === "retired" ? colors.accent : "transparent",
                    borderColor: restoreDisabled ? colors.border : colors.accent,
                    borderWidth: 1,
                    borderRadius: R.md,
                    paddingHorizontal: S[3],
                    paddingVertical: S[1.5],
                  }}
                >
                  <Text style={{ color: restoreDisabled ? colors.foregroundMuted : supplier.state === "retired" ? colors.accentForeground : colors.accent, fontSize: font("sm"), lineHeight: lineHeight(font("sm")), fontWeight: FW.semibold }}>
                    {busy ? "正在恢复…" : "恢复可用"}
                  </Text>
                </Pressable>
                <Text
                  testID={`dsh-policy-restore-hint-${supplier.canonicalSupplierId}`}
                  title={restoreHintTitle}
                  style={{ color: colors.foregroundMuted, fontSize: font("sm"), lineHeight: lineHeight(font("sm")), flexShrink: 1 }}
                >
                  {restoreHint}
                </Text>
              </View>
            ) : null}
          </View>
        );
      })}

      {view?.lastRecovery ? (
        <Text testID="dsh-policy-last-recovery" style={{ color: colors.foregroundMuted, fontSize: font("sm"), lineHeight: lineHeight(font("sm")) }}>
          最近恢复：{view.lastRecovery.supplierId} {view.lastRecovery.source === "probe" ? "检测正常" : view.lastRecovery.source === "manual" ? "已手动恢复" : "已自动恢复"}，已通知 {view.lastRecovery.woken} 个会话切回
          {view.pendingReminders > 0 ? ` · 90 秒后待补发一次提醒（${view.pendingReminders}）` : ""}
        </Text>
      ) : null}
    </View>
  );
}
