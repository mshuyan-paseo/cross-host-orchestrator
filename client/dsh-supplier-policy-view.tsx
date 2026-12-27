import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { SettingsAction, SettingsCard, SettingsRow, useToast } from "@getpaseo/plugin/client/ui";
import {
  formatDshSupplierRemaining,
  type DshSupplierView,
} from "../shared/dsh-supplier-policy.ts";

/**
 * R200 — shared DSH supplier policy UI for the settings screen and scheduler detail popover.
 * R200 r2: the authoritative list comes from the dedicated get-dsh-supplier-policy-view RPC; every
 * item exposes a one-click 「恢复可用」 button bound to the dedicated restore-dsh-supplier RPC.
 */

export interface DshSupplierPolicyResources {
  readonly dshSuppliers: readonly DshSupplierView[];
  readonly dshPolicyPending: boolean;
  readonly restoreDshSupplier: (supplier: string) => Promise<boolean>;
}

function supplierSlug(key: string): string {
  return key.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "supplier";
}

function useNowTick(views: readonly DshSupplierView[] | undefined, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  // S-04: only run the 1s countdown ticker while at least one cooldown is actually active.
  const hasActiveCooldown = (views ?? []).some((view) =>
    view.state === "cooldown"
    && (typeof view.cooldownUntil === "number" && Number.isFinite(view.cooldownUntil)
      ? view.cooldownUntil > now
      : view.remainingMs > 0));
  useEffect(() => {
    if (!hasActiveCooldown) return;
    const timer = setInterval(() => { setNow(Date.now()); }, intervalMs);
    return () => { clearInterval(timer); };
  }, [hasActiveCooldown, intervalMs]);
  return now;
}

function formatRetiredAt(timestamp: number | null | undefined): string {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp < 0) return "未知";
  try {
    return new Date(timestamp).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
  } catch {
    return "未知";
  }
}

interface ActiveSupplierInfo {
  view: DshSupplierView;
  statusLabel: string;
  detailText: string;
}

function activeSupplierInfos(views: readonly DshSupplierView[] | undefined, now: number): ActiveSupplierInfo[] {
  const out: ActiveSupplierInfo[] = [];
  for (const view of views ?? []) {
    if (view.state === "retired") {
      out.push({
        view,
        statusLabel: "已退役（额度耗尽）",
        detailText: `原因：${view.reason || "额度耗尽"} · 退役时间：${formatRetiredAt(view.retiredAt ?? view.since)} · 充值/续期后请手动恢复`,
      });
      continue;
    }
    if (view.state === "cooldown") {
      const deadline = typeof view.cooldownUntil === "number" && Number.isFinite(view.cooldownUntil)
        ? view.cooldownUntil
        : now + Math.max(0, view.remainingMs);
      const remainingMs = deadline - now;
      if (!(remainingMs > 0)) continue;
      out.push({
        view,
        statusLabel: "冷却中",
        detailText: `原因：${view.reason || "非额度故障"} · 剩余 ${formatDshSupplierRemaining(remainingMs)}，到期后自动恢复可派发`,
      });
    }
  }
  return out;
}

function useDshSupplierRestore(resources: DshSupplierPolicyResources) {
  const toast = useToast();
  const [pendingSupplier, setPendingSupplier] = useState<string | null>(null);
  const restore = async (supplier: string): Promise<void> => {
    if (pendingSupplier || resources.dshPolicyPending) return;
    setPendingSupplier(supplier);
    try {
      const ok = await resources.restoreDshSupplier(supplier);
      if (ok) toast.show(`已恢复 DSH 供应商「${supplier}」为可用。`, { variant: "success" });
      else toast.error(`恢复 DSH 供应商「${supplier}」失败，请稍后重试。`);
    } catch {
      toast.error(`恢复 DSH 供应商「${supplier}」失败，请稍后重试。`);
    } finally {
      setPendingSupplier(null);
    }
  };
  return { pendingSupplier, restore };
}

/** Settings screen cards. Must be rendered directly inside SettingsSection (fragment of sibling cards). */
export function DshSupplierSettingsCards({ resources }: { resources: DshSupplierPolicyResources }) {
  const now = useNowTick(resources.dshSuppliers);
  const { pendingSupplier, restore } = useDshSupplierRestore(resources);
  const active = activeSupplierInfos(resources.dshSuppliers, now);
  const disabled = pendingSupplier !== null || resources.dshPolicyPending;
  return (
    <>
      <SettingsCard testID="dsh-supplier-policy-summary-card">
        <SettingsRow
          label="DSH 供应商冷却与退役"
          testID="dsh-supplier-policy-summary"
          hint={
            active.length === 0
              ? "当前无冷却中或已退役的 DSH 供应商，全部可用。非额度故障由 Antigravity 接替后仅冷却 5 分钟；额度耗尽才退役，需手动恢复。"
              : `当前 ${active.length} 家 DSH 供应商受限：冷却中满 5 分钟自动恢复；已退役供应商在充值/续期后可点击「恢复可用」立即恢复派发。`
          }
        />
      </SettingsCard>
      {active.map(({ view, statusLabel, detailText }) => {
        const slug = supplierSlug(view.key);
        return (
          <SettingsCard key={view.key} testID={`dsh-supplier-card-${slug}`}>
            <SettingsRow
              label={`DSH 供应商：${view.supplier}`}
              testID={`dsh-supplier-row-${slug}`}
              hint={`${statusLabel} · ${detailText}`}
            />
            <SettingsAction
              label={`恢复供应商：${view.supplier}`}
              hint={view.state === "cooldown" ? "等待到期自动恢复，或提前手动恢复可用。" : "确认已充值/续期后点击右侧按钮恢复可用。"}
              actionLabel={pendingSupplier === view.supplier ? "正在恢复…" : "恢复可用"}
              onPress={() => { void restore(view.supplier); }}
              disabled={disabled}
            />
          </SettingsCard>
        );
      })}
    </>
  );
}

/** Compact scheduler detail popover section; returns null when no supplier is currently restricted. */
export function DshSupplierDetailSection({
  resources,
  theme,
}: {
  resources: DshSupplierPolicyResources;
  theme: any;
}) {
  const now = useNowTick(resources.dshSuppliers);
  const { pendingSupplier, restore } = useDshSupplierRestore(resources);
  const active = activeSupplierInfos(resources.dshSuppliers, now);
  if (active.length === 0) return null;
  const colors = theme?.colors ?? {};
  const disabled = pendingSupplier !== null || resources.dshPolicyPending;
  return (
    <View
      testID="dsh-supplier-detail-panel"
      style={{
        paddingHorizontal: 20,
        paddingVertical: 10,
        gap: 6,
        borderBottomWidth: 1,
        borderBottomColor: colors.border ?? "#e4e4e7",
        backgroundColor: colors.surface1 ?? "transparent",
      }}
    >
      <Text testID="dsh-supplier-detail-title" style={{ fontSize: 12, lineHeight: 16, fontWeight: "600", color: colors.foreground ?? "#1a1a1e" }}>
        DSH 供应商冷却与退役
      </Text>
      {active.map(({ view, statusLabel, detailText }) => {
        const slug = supplierSlug(view.key);
        const restoring = pendingSupplier === view.supplier;
        return (
          <View
            key={view.key}
            testID={`dsh-supplier-detail-${slug}`}
            style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10, paddingVertical: 3 }}
          >
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text
                testID={`dsh-supplier-detail-${slug}-status`}
                style={{ fontSize: 12, lineHeight: 16, fontWeight: "600", color: colors.foreground ?? "#1a1a1e" }}
              >
                {`${view.supplier} · ${statusLabel}`}
              </Text>
              <Text style={{ fontSize: 11, lineHeight: 15, color: colors.foregroundMuted ?? "#6b6b73" }}>
                {detailText}
              </Text>
            </View>
            <Pressable
              testID={`dsh-supplier-detail-restore-${slug}`}
              accessibilityRole="button"
              accessibilityLabel={`恢复可用：${view.supplier}`}
              accessibilityState={{ disabled }}
              disabled={disabled}
              onPress={() => { void restore(view.supplier); }}
              style={{
                minHeight: 30,
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: colors.borderAccent ?? colors.border ?? "#d4d4d8",
                alignItems: "center",
                justifyContent: "center",
                opacity: disabled ? 0.5 : 1,
              }}
            >
              <Text style={{ fontSize: 12, lineHeight: 16, fontWeight: "500", color: colors.foreground ?? "#1a1a1e" }}>
                {restoring ? "正在恢复…" : "恢复可用"}
              </Text>
            </Pressable>
          </View>
        );
      })}
    </View>
  );
}
