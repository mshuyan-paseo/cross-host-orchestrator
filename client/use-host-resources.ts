import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { useHosts } from "@getpaseo/plugin/client";
import {
  getSharedHostResourcesRuntime,
  HOST_RESOURCES_INTERVALS,
  type HostResourcesIntervalSec,
  type HostResourcesView,
} from "./host-resources-store.ts";
import { hostResourcesWebStorage, isWebDocumentVisible, subscribeWebVisibility } from "./web.ts";
import type { OrchestratorView, SetSchedulerControlInput } from "../shared/scheduler.ts";
import type { DshSupplierView } from "../shared/dsh-supplier-policy.ts";

export interface UseHostResourcesResult {
  readonly collapsed: boolean;
  readonly intervalSec: HostResourcesIntervalSec;
  readonly intervalOptions: readonly HostResourcesIntervalSec[];
  readonly hosts: readonly HostResourcesView[];
  readonly onlineCount: number;
  readonly peakCpuPercent: number | null;
  readonly peakMemPercent: number | null;
  readonly refreshing: boolean;
  readonly lastUpdatedAt: number | null;
  readonly foreground: boolean;
  readonly orchestratorView: OrchestratorView | null;
  readonly orchestratorLoading: boolean;
  readonly orchestratorControlPending: boolean;
  readonly dshSuppliers: readonly DshSupplierView[];
  readonly dshPolicyPending: boolean;
  readonly setCollapsed: (collapsed: boolean) => void;
  readonly setIntervalSec: (intervalSec: number) => void;
  readonly refreshNow: () => Promise<void>;
  readonly refreshOrchestratorView: () => Promise<void>;
  readonly refreshDshSupplierPolicyView: () => Promise<void>;
  readonly controlScheduler: (input: SetSchedulerControlInput) => Promise<boolean>;
  readonly restoreDshSupplier: (supplier: string) => Promise<boolean>;
  readonly setSchedulerPaused: (paused: boolean) => Promise<boolean>;
  readonly cancelDoorbell: (controllerAgentId: string, waitKey: string) => Promise<boolean>;
}

/**
 * R144 shared hook: wires useHosts() to the singleton controller and gates polling on
 * foreground visibility (AppState === "active" AND web visibilityState === "visible").
 * Every host installation's contributed sidebar item shares the same controller/preferences.
 */
export function useHostResources(): UseHostResourcesResult {
  const hosts = useHosts();
  const runtime = getSharedHostResourcesRuntime({ storage: hostResourcesWebStorage });
  const state = useSyncExternalStore(runtime.subscribe, runtime.getState, runtime.getState);
  const consumerRef = useRef<symbol | null>(null);
  if (consumerRef.current === null) consumerRef.current = Symbol("host-resources-consumer");
  const consumer = consumerRef.current;

  const [appActive, setAppActive] = useState<boolean>(() => AppState.currentState === "active");
  const [webVisible, setWebVisible] = useState<boolean>(() => isWebDocumentVisible());

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState: string) => {
      setAppActive(nextState === "active");
    });
    return () => {
      try { subscription.remove(); } catch { /* older host shape */ }
    };
  }, []);

  useEffect(() => {
    return subscribeWebVisibility(() => {
      setWebVisible(isWebDocumentVisible());
    });
  }, []);

  useEffect(() => {
    runtime.setHosts(hosts);
  }, [runtime, hosts]);

  useEffect(() => {
    runtime.attachConsumer(consumer);
    return () => { runtime.detachConsumer(consumer); };
  }, [runtime, consumer]);

  const foreground = appActive && webVisible;
  useEffect(() => {
    runtime.setConsumerForeground(consumer, foreground);
  }, [runtime, consumer, foreground]);

  return useMemo<UseHostResourcesResult>(() => ({
    collapsed: state.collapsed,
    intervalSec: state.intervalSec,
    intervalOptions: HOST_RESOURCES_INTERVALS,
    hosts: state.hosts,
    onlineCount: state.onlineCount,
    peakCpuPercent: state.peakCpuPercent,
    peakMemPercent: state.peakMemPercent,
    refreshing: state.refreshing,
    lastUpdatedAt: state.lastUpdatedAt,
    foreground: state.foreground,
    orchestratorView: state.orchestratorView,
    orchestratorLoading: state.orchestratorLoading,
    orchestratorControlPending: state.orchestratorControlPending,
    dshSuppliers: state.dshSuppliers,
    dshPolicyPending: state.dshPolicyPending,
    setCollapsed: (value: boolean) => { runtime.setCollapsed(value); },
    setIntervalSec: (value: number) => { runtime.setIntervalSec(value); },
    refreshNow: () => runtime.refresh(),
    refreshOrchestratorView: () => runtime.refreshOrchestratorView(),
    refreshDshSupplierPolicyView: () => runtime.refreshDshSupplierPolicyView(),
    controlScheduler: (input: SetSchedulerControlInput) => runtime.controlScheduler(input),
    restoreDshSupplier: (supplier: string) => runtime.restoreDshSupplier(supplier),
    setSchedulerPaused: (paused: boolean) => runtime.controlScheduler({ action: "set_paused", paused }),
    cancelDoorbell: (controllerAgentId: string, waitKey: string) => runtime.controlScheduler({ action: "cancel_doorbell", controllerAgentId, waitKey }),
  }), [runtime, state]);
}
