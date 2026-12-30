/**
 * verify:ui fixture entry (dispatch 82-B1 + R144): mounts the REAL
 * CrossHostOrchestratorSettings inside the faithful PageLayout shell, and the REAL
 * index.client contribution (through contribute(client) per host) inside a faithful
 * desktop-sidebar / mobile host shell for the R144/R148 multi-host resource monitor.
 * R148: mobile no longer mounts the plugin header item (R149 renders the integrated bar in the
 * host sidebar view); the mobile shell proves no header/footer contribution is registered while
 * the read-only executor pool stays alive.
 * Bundled by verify-ui.mjs with react-native / @getpaseo/plugin* aliased to
 * ./browser-host.jsx (imported through the SAME aliased module the plugin uses).
 */
import React from 'react';
import { createRoot } from 'react-dom/client';
import { PageLayout, ThemeContext, CompactContext, lightTheme, darkTheme, controls, Platform, hostDirectoryStore } from 'browser-test-host';
import { CrossHostOrchestratorSettings } from '../../client/settings.tsx';
import contribute from '../../index.client.tsx';
import { registerDshPolicyExecutor } from '../../client/dsh-policy-section.tsx';

const host = { id: 'srv_local', label: '本机主控' };
let root = null;
let r144Cleanups = [];
let directPolicyRegistration = null;
let directPolicyView = null;
let directPolicyFailure = false;
let directPolicyDeferred = false;
const directPolicyPending = [];
const directPolicyActions = [];
controls.lightTheme = lightTheme;
controls.darkTheme = darkTheme;

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function emptyDshPolicyView() {
  return {
    version: 1, role: 'controller', generatedAt: Date.now(), authorityServerId: 'srv_local', authorityEpoch: 1, revision: 0,
    suppliers: [], facts: { lastRefreshedAt: null, hosts: [] }, degradedAgCount: null, pendingReminders: 0, lastRecovery: null,
  };
}

/** Mirrors the server's single manual-restore exit for browser click-flow assertions (mock only). */
function applyMockPolicyAction(view, input) {
  const next = cloneJson(view ?? emptyDshPolicyView());
  if (input?.action === 'restore') {
    const key = String(input.supplier ?? '').trim().toLowerCase();
    const supplier = (next.suppliers ?? []).find((item) => item.canonicalSupplierId === key);
    if (supplier && supplier.state !== 'available') {
      supplier.state = 'available';
      supplier.probing = false;
      supplier.reason = null;
      supplier.startedAt = null;
      supplier.until = null;
      supplier.nextProbeAt = null;
      supplier.retiredAt = null;
      supplier.holding = false;
      supplier.remainingMs = 0;
      supplier.remainingSeconds = 0;
      next.revision = (next.revision ?? 0) + 1;
      next.lastRecovery = { supplierId: supplier.canonicalSupplierId, at: next.generatedAt ?? Date.now(), source: 'manual', woken: 0, reminderScheduled: false };
    }
  }
  return next;
}

controls.r200 = {
  actions: directPolicyActions,
  setView(view) { directPolicyView = cloneJson(view); },
  setActionFailure(value) { directPolicyFailure = Boolean(value); },
  setActionDeferred(value) { directPolicyDeferred = Boolean(value); },
  releasePendingActions() {
    const pending = directPolicyPending.splice(0);
    for (const resolve of pending) resolve();
    return pending.length;
  },
  getView() { return cloneJson(directPolicyView); },
};

const R144_RUNTIME_KEY = Symbol.for('paseo.plugin.cross-host-orchestrator.host-resources-runtime.v1');
const R144_POOL_KEY = Symbol.for('paseo.plugin.cross-host-orchestrator.host-resources-pool.v1');
const R144_STORAGE_KEY = 'paseo.cross-host-orchestrator.host-resources.v1';
const R164_TOP_SLOT_KEY = Symbol.for('paseo.plugin.sidebarTopSlot.v1');
const R164_STYLE_RUNTIME_KEY = Symbol.for('paseo.plugin.cross-host-orchestrator.mobile-resource-bar-style.runtime.v1');
const R164_STYLE_STORAGE_KEY = 'paseo.cross-host-orchestrator.mobile-resource-bar-style.v1';
const R164_EMPTY_TOP_SLOTS = Object.freeze([]);
const R164_TOP_SLOT_FALLBACK = {
  subscribe: () => () => {},
  getSnapshot: () => R164_EMPTY_TOP_SLOTS,
};

function r164TopSlotRegistry() {
  const registry = globalThis[R164_TOP_SLOT_KEY];
  return registry && typeof registry.subscribe === 'function' && typeof registry.getSnapshot === 'function'
    ? registry
    : R164_TOP_SLOT_FALLBACK;
}

function R144Popover({ content: Content, theme, hostInfo, layout, close, mobile }) {
  if (!Content) return null;
  return (
    <>
      <div
        data-testid="r144-popover-backdrop"
        onClick={close}
        style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', zIndex: 20 }}
      />
      {mobile ? (
        <div
          data-testid="r144-sheet"
          style={{
            position: 'fixed', left: 0, right: 0, bottom: 0, height: '80vh', zIndex: 21,
            display: 'flex', flexDirection: 'column', background: theme.colors.surface0,
            borderTopLeftRadius: 16, borderTopRightRadius: 16, overflow: 'hidden',
            boxShadow: '0 -8px 24px rgba(0,0,0,0.22)',
          }}
        >
          <div data-r144-sheet-handle style={{ height: 18, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <div style={{ width: 36, height: 4, borderRadius: 2, background: theme.colors.border }} />
          </div>
          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
            <Content theme={theme} host={hostInfo} layout={{ compact: true, platform: 'ios' }} close={close} openScreen={() => {}} />
          </div>
        </div>
      ) : (
        <div
          data-testid="r144-popover"
          style={{
            position: 'fixed', left: 'max(0px, min(332px, calc(100vw - 548px)))', bottom: 110, zIndex: 21, width: 548, maxWidth: '100vw',
            boxSizing: 'border-box', maxHeight: 'calc(100vh - 140px)', display: 'flex', flexDirection: 'column',
            background: theme.colors.surface0, borderRadius: 12,
            border: `1px solid ${theme.colors.border}`, overflow: 'hidden',
            boxShadow: '0 12px 32px rgba(0,0,0,0.24)',
          }}
        >
          <Content theme={theme} host={hostInfo} layout={layout} close={close} openScreen={() => {}} />
        </div>
      )}
    </>
  );
}

function R144Shell({ theme, compact, mobile, selectedHost, Item, controlsRef, sidebarWidth = 320, showTopSlot = false, syncSettings = false }) {
  const [popoverContent, setPopoverContent] = React.useState(null);
  const slotRegistry = r164TopSlotRegistry();
  const topSlots = React.useSyncExternalStore(slotRegistry.subscribe, slotRegistry.getSnapshot, slotRegistry.getSnapshot);
  const layout = mobile
    ? { compact: true, platform: 'ios' }
    : { compact: Boolean(compact), platform: 'web' };
  const hostInfo = { id: selectedHost.serverId, label: selectedHost.label };
  const openPopover = React.useCallback((Content) => { setPopoverContent(() => Content); }, []);
  const close = React.useCallback(() => { setPopoverContent(null); }, []);
  const item = Item
    ? React.createElement(Item, { theme, host: hostInfo, layout, currentScreen: null, openScreen: () => {}, openPopover })
    : null;
  const topSlotNodes = showTopSlot
    ? topSlots.map((contribution) => {
      const SlotComponent = contribution.Component;
      return <SlotComponent key={contribution.id} hosts={hostDirectoryStore.get()} theme={theme} layout={layout} />;
    })
    : null;
  const settingsPanel = syncSettings ? (
    <div data-r164-sync-settings style={{ flex: 1, minWidth: 0, height: '100%', display: 'flex', flexDirection: 'column', background: theme.colors.surface0 }}>
      <PageLayout title="跨主机主控" testID="settings-detail-scroll-body">
        <CrossHostOrchestratorSettings theme={theme} host={hostInfo} layout={{ compact: false, platform: 'web' }} />
      </PageLayout>
    </div>
  ) : null;
  return (
    <ThemeContext.Provider value={theme}>
      <CompactContext.Provider value={compact}>
        <div
          data-r144-shell
          data-platform={mobile ? 'mobile' : 'desktop'}
          style={{ height: '100vh', width: '100vw', overflow: 'hidden', display: 'flex', background: theme.colors.surface0 }}
        >
          {mobile ? (
            <div data-r144-sidebar style={{ width: syncSettings ? 390 : '100%', flexShrink: 0, height: '100%', display: 'flex', flexDirection: 'column', background: theme.colors.surface1 }}>
              <div data-r144-quota style={{ height: 44, flexShrink: 0, padding: '0 14px', display: 'flex', alignItems: 'center', color: theme.colors.foregroundMuted, fontSize: 12, background: theme.colors.surface2 }}>Antigravity 额度</div>
              {showTopSlot ? <div data-r164-slot="mobile-top">{topSlotNodes}</div> : null}
              <div data-r144-section="header" style={{ padding: '6px 8px', flexShrink: 0 }}>{item}</div>
              <div data-r144-search style={{ height: 40, flexShrink: 0, margin: '4px 12px 8px', borderRadius: 8, background: theme.colors.surface2, display: 'flex', alignItems: 'center', padding: '0 12px', color: theme.colors.foregroundMuted, fontSize: 13 }}>搜索工作区…</div>
              <div data-r144-list style={{ flex: 1, minHeight: 0 }} />
            </div>
          ) : (
            <div style={{ display: 'flex', height: '100%', width: '100%' }}>
              <div data-r144-sidebar style={{ width: sidebarWidth, height: '100%', display: 'flex', flexDirection: 'column', background: theme.colors.surface1, borderRight: `1px solid ${theme.colors.border}` }}>
                <div data-r144-list style={{ flex: 1, minHeight: 0, padding: 14, color: theme.colors.foregroundMuted, fontSize: 12 }}>工作区列表</div>
                {showTopSlot ? <div data-r164-slot="desktop-top">{topSlotNodes}</div> : null}
                <div data-r144-quota style={{ height: 44, flexShrink: 0, padding: '0 14px', display: 'flex', alignItems: 'center', color: theme.colors.foregroundMuted, fontSize: 12, borderTop: `1px solid ${theme.colors.border}` }}>Antigravity 额度</div>
                <div data-r144-section="footer" style={{ padding: '8px 8px 10px', flexShrink: 0 }}>{item}</div>
              </div>
              <div data-r144-main style={{ flex: 1, background: theme.colors.surface0 }} />
            </div>
          )}
          {settingsPanel}
          <R144Popover content={popoverContent} theme={theme} hostInfo={hostInfo} layout={layout} close={close} mobile={mobile} />
        </div>
      </CompactContext.Provider>
    </ThemeContext.Provider>
  );
}

controls.r144 = {
  header: new Map(),
  footer: new Map(),
  registrations: [],
  invocations: [],
  snapshots: new Map(),
  views: new Map(),
  viewFailures: new Set(),
  controlFailures: false,
  controlCalls: [],
  policyViews: new Map(),
  policyActions: [],
  policyActionFailures: false,
  failures: new Set(),
  delays: new Map(),
  cleanups: [],
  setSnapshot(serverId, snapshot) {
    controls.r144.snapshots.set(serverId, snapshot);
  },
  setView(serverId, view) {
    if (view) controls.r144.views.set(serverId, view);
    else controls.r144.views.delete(serverId);
  },
  setHosts(next) {
    hostDirectoryStore.set(next);
  },
};
controls.r164TopSlots = () => {
  const registry = globalThis[R164_TOP_SLOT_KEY];
  const snapshot = registry && typeof registry.getSnapshot === 'function' ? registry.getSnapshot() : [];
  return snapshot.map((item) => ({ id: item.id, order: item.order, hasComponent: typeof item.Component === 'function' }));
};
controls.r164ReadStyleStorage = () => {
  try {
    const raw = window.localStorage.getItem(R164_STYLE_STORAGE_KEY);
    return raw === null ? null : JSON.parse(raw);
  } catch { return null; }
};

/**
 * Mounts the real contribute(client) once per configured host, then renders the sidebar
 * contribution selected for `selectedServerId` inside a desktop sidebar footer or a mobile
 * header (below the Antigravity quota bar, above the search box).
 */
controls.mountHostResources = async (options = {}) => {
  controls.unmount();
  const {
    mobile = false, compact = mobile, theme, themeName = 'light', hosts = [], snapshots = {},
    views = {}, viewFailures = [], controlFailures = false,
    selectedServerId = hosts[0]?.serverId, delays = {}, failures = [], sidebarWidth = 320,
    preserveStorage = false, showTopSlot = false, syncSettings = false,
    policyViews = {}, policyActionFailures = false,
  } = options;
  const resolvedTheme = theme ?? (themeName === 'dark' ? darkTheme : lightTheme);
  try { globalThis[R144_RUNTIME_KEY]?.dispose?.(); } catch { /* best effort */ }
  delete globalThis[R144_RUNTIME_KEY];
  delete globalThis[R144_POOL_KEY];
  delete globalThis[R164_STYLE_RUNTIME_KEY];
  if (!preserveStorage) {
    try { window.localStorage.removeItem(R144_STORAGE_KEY); } catch { /* best effort */ }
    try { window.localStorage.removeItem(R164_STYLE_STORAGE_KEY); } catch { /* best effort */ }
    // R253: a fresh resource-bar fixture resets the official device settings document and its
    // shared serial bridge too, so persisted style from one scenario never leaks into another.
    try { controls.stores?.delete?.("host-resources-device"); } catch { /* best effort */ }
    try {
      const syncSymbol = Symbol.for("paseo.plugin.cross-host-orchestrator.device-preferences-sync.v1");
      const holder = globalThis[syncSymbol];
      holder?.api?.dispose?.();
      delete globalThis[syncSymbol];
    } catch { /* best effort */ }
  }
  Platform.OS = mobile ? 'ios' : 'web';
  hostDirectoryStore.set(hosts);
  const r144 = controls.r144;
  r144.header = new Map();
  r144.footer = new Map();
  r144.registrations = [];
  r144.invocations = [];
  r144.snapshots = new Map(Object.entries(snapshots));
  r144.views = new Map(Object.entries(views));
  r144.viewFailures = new Set(viewFailures);
  r144.controlFailures = Boolean(controlFailures);
  r144.controlCalls = [];
  r144.policyViews = new Map(Object.entries(policyViews));
  r144.policyActions = [];
  r144.policyActionFailures = Boolean(policyActionFailures);
  r144.failures = new Set(failures);
  r144.delays = new Map(Object.entries(delays));
  r144.cleanups = [];
  r144Cleanups = r144.cleanups;
  for (const hostEntry of hosts) {
    const serverId = hostEntry.serverId;
    const client = {
      rpc: async (contract, input) => {
        const contractName = contract?.name ?? '';
        r144.invocations.push({ serverId, name: contractName });
        if (contractName === 'cross-host-orchestrator.set-scheduler-control') {
          r144.controlCalls.push({ serverId, input: JSON.parse(JSON.stringify(input ?? null)) });
          if (r144.controlFailures) throw new Error('simulated scheduler control failure');
          const current = r144.views.get(serverId) ?? [...r144.views.values()].find((view) => view?.role === 'controller');
          if (!current) throw new Error(`unknown plugin rpc on ${serverId}: no orchestrator view for control`);
          const next = JSON.parse(JSON.stringify(current));
          if (input?.action === 'set_paused') next.doorbellPaused = input.paused === true;
          if (input?.action === 'cancel_doorbell') {
            next.doorbells = (next.doorbells ?? []).filter((bell) => !(bell.controllerAgentId === input.controllerAgentId && (bell.waitKey === input.waitKey || input.waitKey === '*')));
          }
          // Mirrors the server's single-source summary formulas for browser click-flow assertions.
          const running = (next.hosts ?? []).reduce((sum, host) => sum + (typeof host.runningCount === 'number' ? host.runningCount : 0), 0);
          const waiting = (next.doorbells ?? []).length;
          next.summaryLine = next.doorbellPaused
            ? `自动唤醒已暂停 · 共 ${running} 个会话在跑${waiting > 0 ? ` · ${waiting} 项等待空位` : ''}`
            : waiting > 0
              ? `${waiting} 项任务正等主机空位 · ${running} 个会话在跑`
              : running === 0
                ? '当前无任务被主机资源卡住 · 暂无运行中会话'
                : `当前无任务被主机资源卡住 · ${running} 个会话在跑（其余受前置/同仓约束，见需求胶囊）`;
          for (const [key, value] of r144.views.entries()) {
            if (value?.role === 'controller') r144.views.set(key, JSON.parse(JSON.stringify(next)));
          }
          return JSON.parse(JSON.stringify(next));
        }
        if (contractName === 'cross-host-orchestrator.get-dsh-policy-view') {
          if (r144.failures.has(serverId)) throw new Error(`simulated failure for ${serverId}`);
          const view = r144.policyViews.get(serverId) ?? [...r144.policyViews.values()].find((candidate) => candidate?.role === 'controller') ?? emptyDshPolicyView();
          return cloneJson(view);
        }
        if (contractName === 'cross-host-orchestrator.dsh-policy-action') {
          r144.policyActions.push({ serverId, input: cloneJson(input ?? null) });
          if (r144.policyActionFailures) throw new Error('simulated dsh policy action failure');
          const current = r144.policyViews.get(serverId) ?? [...r144.policyViews.values()].find((candidate) => candidate?.role === 'controller') ?? emptyDshPolicyView();
          const next = applyMockPolicyAction(current, input);
          r144.policyViews.set(serverId, cloneJson(next));
          return cloneJson(next);
        }
        if (r144.failures.has(serverId)) throw new Error(`simulated failure for ${serverId}`);
        const delayMs = r144.delays.get(serverId) ?? 0;
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        else await Promise.resolve();
        if (contractName === 'cross-host-orchestrator.get-orchestrator-view') {
          if (r144.viewFailures.has(serverId)) throw new Error(`simulated view failure for ${serverId}`);
          const view = r144.views.get(serverId);
          if (!view) throw new Error(`unknown plugin rpc on ${serverId}: orchestrator view not installed (old endpoint)`);
          return JSON.parse(JSON.stringify(view));
        }
        const snapshot = r144.snapshots.get(serverId);
        if (!snapshot) throw new Error(`unknown plugin rpc on ${serverId}: host-resources not installed`);
        return JSON.parse(JSON.stringify(snapshot));
      },
      paseo: {
        hosts: {
          list: async () => ({
            self: { serverId, label: hostEntry.label },
            hosts: hosts.map((item) => ({ serverId: item.serverId, label: item.label, status: item.status })),
          }),
        },
      },
      addSettingsScreen: (contribution) => {
        r144.registrations.push({ kind: 'settings', serverId, id: contribution.id });
        return () => {};
      },
      addSidebarHeaderItem: (contribution) => {
        r144.registrations.push({ kind: 'header', serverId, id: contribution.id, title: contribution.title });
        r144.header.set(serverId, contribution);
        return () => { if (r144.header.get(serverId) === contribution) r144.header.delete(serverId); };
      },
      addSidebarFooterItem: (contribution) => {
        r144.registrations.push({ kind: 'footer', serverId, id: contribution.id, title: contribution.title });
        r144.footer.set(serverId, contribution);
        return () => { if (r144.footer.get(serverId) === contribution) r144.footer.delete(serverId); };
      },
    };
    const cleanup = contribute(client);
    if (typeof cleanup === 'function') r144.cleanups.push(cleanup);
  }
  // Let each host's bounded self-serverId lookup (client.paseo.hosts.list()) settle before
  // the first foreground poll, exactly like an already-connected host in Paseo.
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
  const selectedHost = hosts.find((item) => item.serverId === selectedServerId) ?? hosts[0] ?? { serverId: '', label: '' };
  const contribution = mobile ? r144.header.get(selectedHost.serverId) : r144.footer.get(selectedHost.serverId);
  const Item = contribution?.Component ?? null;
  const container = document.createElement('div');
  container.style.height = '100%';
  document.getElementById('root').replaceChildren(container);
  root = createRoot(container);
  root.render(
    <R144Shell theme={resolvedTheme} compact={compact} mobile={mobile} selectedHost={selectedHost} Item={Item} controlsRef={r144} sidebarWidth={sidebarWidth} showTopSlot={showTopSlot} syncSettings={syncSettings} />,
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
};

controls.r144SetSnapshot = (serverId, snapshot) => { controls.r144.setSnapshot(serverId, snapshot); };
controls.r144SetView = (serverId, view) => { controls.r144.setView(serverId, view); };
controls.r144SetPolicyView = (serverId, view) => { controls.r144.policyViews.set(serverId, cloneJson(view)); };
controls.r144SetHosts = (hosts) => { controls.r144.setHosts(hosts); };
controls.r144Unmount = () => { controls.unmount(); };
controls.r144PoolEntries = () => {
  const pool = globalThis[R144_POOL_KEY];
  if (!(pool instanceof Map)) return [];
  // R200 S5: policy executors share this pool but are not host-resource executors.
  return [...pool.values()].filter((entry) => typeof entry?.invoke === 'function').map((entry) => ({
    serverId: entry?.serverId ?? null,
    hasInvoke: typeof entry?.invoke === 'function',
  }));
};
controls.r144Invoke = async (serverId) => {
  const pool = globalThis[R144_POOL_KEY];
  if (!(pool instanceof Map)) throw new Error('host-resources pool is not registered');
  const entry = [...pool.values()].find((candidate) => candidate?.serverId === serverId && typeof candidate?.invoke === 'function');
  if (!entry || typeof entry.invoke !== 'function') throw new Error(`no executor bound for ${serverId}`);
  return await entry.invoke();
};

controls.mount = ({ compact = false, theme = lightTheme, policyView = null, policyActionFailure = false, policyActionDeferred = false } = {}) => {
  // Unmount the previous root FIRST so its effects never leak into the next
  // scenario.
  controls.unmount();
  Platform.OS = 'web';
  hostDirectoryStore.set([]);
  directPolicyView = policyView ? cloneJson(policyView) : emptyDshPolicyView();
  directPolicyFailure = Boolean(policyActionFailure);
  directPolicyDeferred = Boolean(policyActionDeferred);
  directPolicyPending.length = 0;
  directPolicyActions.length = 0;
  directPolicyRegistration = registerDshPolicyExecutor(
    async () => cloneJson(directPolicyView ?? emptyDshPolicyView()),
    async (input) => {
      directPolicyActions.push({ serverId: host.id, input: cloneJson(input ?? null) });
      if (directPolicyFailure) throw new Error('simulated dsh policy action failure');
      if (directPolicyDeferred) await new Promise((resolve) => { directPolicyPending.push(resolve); });
      directPolicyView = applyMockPolicyAction(directPolicyView ?? emptyDshPolicyView(), input);
      return cloneJson(directPolicyView);
    },
  );
  directPolicyRegistration.setServerId(host.id);
  // A FRESH container per mount: React 19 warns when createRoot() sees a node
  // that was already passed to createRoot() before, even after unmount().
  const container = document.createElement('div');
  container.style.height = '100%';
  document.getElementById('root').replaceChildren(container);
  root = createRoot(container);
  root.render(
    <ThemeContext.Provider value={theme}>
      <CompactContext.Provider value={compact}>
        <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
          <PageLayout title="跨主机主控" testID="settings-detail-scroll-body">
            <CrossHostOrchestratorSettings theme={theme} host={host} layout={{ compact, platform: 'web' }} />
          </PageLayout>
        </div>
      </CompactContext.Provider>
    </ThemeContext.Provider>,
  );
};
controls.unmount = () => {
  if (root) { root.unmount(); root = null; }
  if (directPolicyRegistration) { directPolicyRegistration.unregister(); directPolicyRegistration = null; }
  for (const cleanup of r144Cleanups.splice(0)) {
    try { cleanup(); } catch { /* best effort */ }
  }
  try { globalThis[R144_RUNTIME_KEY]?.dispose?.(); } catch { /* best effort */ }
};
controls.remount = (options) => { controls.unmount(); controls.mount(options); };
