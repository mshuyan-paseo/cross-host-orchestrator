import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import {
  DSH_POLICY_VIEW_RPC_NAME,
  summarizeDshFactsHosts,
  type DshPolicyActionInput,
  type DshPolicyState,
  type DshPolicySupplierView,
  type DshPolicyView,
} from "../shared/dsh-policy.ts";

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

export interface DshPolicyRpcBinding {
  readonly invokeView: () => Promise<DshPolicyView>;
  readonly invokeAction: (input: DshPolicyActionInput) => Promise<DshPolicyView>;
}

interface MutableBinding extends DshPolicyRpcBinding {
  serverId: string | null;
}

const DSH_POLICY_RPC_POOL_KEY: symbol = Symbol.for("paseo.plugin.cross-host-orchestrator.dsh-policy-rpc.v1");
type Pool = Map<symbol, MutableBinding>;

function ensurePool(root: Record<PropertyKey, unknown> = globalThis as unknown as Record<PropertyKey, unknown>): Pool {
  const existing = root[DSH_POLICY_RPC_POOL_KEY] as Pool | undefined;
  if (existing instanceof Map) return existing;
  const pool: Pool = new Map();
  root[DSH_POLICY_RPC_POOL_KEY] = pool;
  return pool;
}

/** Registers this connected host installation's real `client.rpc` executors (same pattern as host-resources pool). */
export function registerDshPolicyExecutor(
  invokeView: DshPolicyRpcBinding["invokeView"],
  invokeAction: DshPolicyRpcBinding["invokeAction"],
  root?: Record<PropertyKey, unknown>,
): { setServerId(serverId: string): void; unregister(): void } {
  const pool = ensurePool(root);
  const id = Symbol("dsh-policy-rpc-executor");
  const entry: MutableBinding = { serverId: null, invokeView, invokeAction };
  pool.set(id, entry);
  return {
    setServerId(serverId: string): void {
      const trimmed = typeof serverId === "string" ? serverId.trim() : "";
      if (trimmed && pool.get(id) === entry) entry.serverId = trimmed;
    },
    unregister(): void {
      pool.delete(id);
    },
  };
}

export function resolveDshPolicyBinding(hostId?: string | null, root?: Record<PropertyKey, unknown>): DshPolicyRpcBinding | null {
  const entries = [...ensurePool(root).values()];
  const wanted = typeof hostId === "string" ? hostId.trim() : "";
  if (wanted) {
    const exact = entries.find((entry) => entry.serverId === wanted);
    if (exact) return exact;
  }
  const unresolved = entries.find((entry) => entry.serverId === null);
  return unresolved ?? entries[0] ?? null;
}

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
  const [error, setError] = useState<string | null>(null);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [receivedAt, setReceivedAt] = useState(() => Date.now());
  const [nowLocal, setNowLocal] = useState(() => Date.now());
  const [busySupplier, setBusySupplier] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const binding = resolveDshPolicyBinding(hostId);
    if (!binding) {
      setLoading(false);
      setError("尚未连接可用的跨主机主控节点，暂时无法读取 DSH 供应商策略。");
      return () => { cancelled = true; };
    }
    setLoading(true);
    Promise.resolve()
      .then(() => binding.invokeView())
      .then((next) => {
        if (cancelled) return;
        setView(next);
        setReceivedAt(Date.now());
        setNowLocal(Date.now());
        setError(null);
      })
      .catch(() => {
        if (!cancelled) setError(`读取 DSH 策略视图失败（${DSH_POLICY_VIEW_RPC_NAME}），旧节点可能尚未提供该能力；可稍后重试。`);
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [hostId, refreshSeq]);

  // Keep the view live while settings stay open: background facts/policy change every 15s.
  useEffect(() => {
    const timer = setInterval(() => { setRefreshSeq((value) => value + 1); }, 15_000);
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

  const refresh = useCallback(() => { setRefreshSeq((value) => value + 1); }, []);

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
    } catch {
      toast.error("恢复可用失败，请稍后重试或检查主控节点连接。");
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
        <Text style={{ color: colors.statusSuccess, backgroundColor: tint(colors.statusSuccess), borderRadius: R.full, paddingHorizontal: S[2], paddingVertical: S[0.5], fontSize: font("sm"), fontWeight: FW.medium }}>
          可用 {counts.available}
        </Text>
        <Text style={{ color: colors.statusWarning, backgroundColor: tint(colors.statusWarning), borderRadius: R.full, paddingHorizontal: S[2], paddingVertical: S[0.5], fontSize: font("sm"), fontWeight: FW.medium }}>
          冷却 {counts.cooldown}
        </Text>
        <Text style={{ color: colors.statusDanger, backgroundColor: tint(colors.statusDanger), borderRadius: R.full, paddingHorizontal: S[2], paddingVertical: S[0.5], fontSize: font("sm"), fontWeight: FW.medium }}>
          已停用 {counts.retired}
        </Text>
        {typeof view?.degradedAgCount === "number" ? (
          <Text style={{ color: colors.foregroundMuted, backgroundColor: colors.surface2, borderRadius: R.full, paddingHorizontal: S[2], paddingVertical: S[0.5], fontSize: font("sm") }}>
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
          style={{ color: hasFactsWarning ? colors.statusWarning : colors.foregroundMuted, fontSize: font("sm"), lineHeight: lineHeight(font("sm")) }}
        >
          {factsCopy}
        </Text>
      ) : null}

      {error ? (
        <View testID="dsh-policy-error" style={{ borderColor: colors.statusDanger, borderWidth: 1, borderRadius: R.md, backgroundColor: tint(colors.statusDanger), padding: S[3] }}>
          <Text style={{ color: colors.statusDanger, fontSize: font("sm"), lineHeight: lineHeight(font("sm")) }}>{error}</Text>
        </View>
      ) : null}

      {loading && !view ? (
        <Text testID="dsh-policy-loading" style={{ color: colors.foregroundMuted, fontSize: font("base"), lineHeight: lineHeight(font("base")) }}>
          正在读取 DSH 供应商策略…
        </Text>
      ) : null}

      {view && suppliers.length === 0 && !error ? (
        <Text testID="dsh-policy-empty" style={{ color: colors.foregroundMuted, fontSize: font("base"), lineHeight: lineHeight(font("base")) }}>
          尚未收到任何 DSH 供应商事实。等待主控从在线主机的 dsh-orchestrator 采集。
        </Text>
      ) : null}

      {suppliers.map((supplier) => {
        const tone = supplierTone(supplier.state, theme);
        const remaining = supplier.state === "cooldown" ? Math.max(0, supplier.remainingMs - elapsed) : 0;
        const canRestore = isController && supplier.state !== "available";
        const busy = busySupplier === supplier.canonicalSupplierId;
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
                  color: tone,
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
              <Text style={{ color: colors.foregroundMuted, fontSize: font("sm"), lineHeight: lineHeight(font("sm")) }}>
                原因：{supplier.reason ?? "供应商暂不可用"}
                {supplier.lastProbeAt ? ` · 最近检测 ${formatClock(supplier.lastProbeAt)}${supplier.lastProbeClassification ? `（${supplier.lastProbeClassification}）` : ""}` : ""}
                {supplier.nextProbeAt ? ` · 下次自动检测 ${formatClock(supplier.nextProbeAt)}` : ""}
              </Text>
            ) : null}
            {supplier.state === "retired" ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: font("sm"), lineHeight: lineHeight(font("sm")) }}>
                原因：{supplier.reason ?? "额度耗尽"} · 停用时间 {formatClock(supplier.retiredAt)}
                {supplier.lastProbeClassification ? ` · 最近检测 ${supplier.lastProbeClassification}` : ""}
              </Text>
            ) : null}

            {canRestore ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: S[3], flexWrap: "wrap" }}>
                {/* Cooldown resolves on its own → secondary outline; retired needs a human → primary filled. */}
                <Pressable
                  testID={`dsh-policy-restore-${supplier.canonicalSupplierId}`}
                  accessibilityRole="button"
                  accessibilityLabel={`恢复可用 ${supplier.supplierId}`}
                  accessibilityState={{ disabled: busy }}
                  onPress={() => { void restore(supplier); }}
                  disabled={busy}
                  style={{
                    backgroundColor: supplier.state === "retired" ? colors.accent : "transparent",
                    borderColor: colors.accent,
                    borderWidth: 1,
                    borderRadius: R.md,
                    paddingHorizontal: S[3],
                    paddingVertical: S[1.5],
                    opacity: busy ? 0.6 : 1,
                  }}
                >
                  <Text style={{ color: supplier.state === "retired" ? colors.accentForeground : colors.accent, fontSize: font("sm"), lineHeight: lineHeight(font("sm")), fontWeight: FW.semibold }}>
                    {busy ? "正在恢复…" : "恢复可用"}
                  </Text>
                </Pressable>
                <Text style={{ color: colors.foregroundMuted, fontSize: font("sm"), lineHeight: lineHeight(font("sm")), flexShrink: 1 }}>
                  解除限制，并把临时改用 Antigravity 的会话切回 DSH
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
