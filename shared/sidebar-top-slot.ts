/**
 * R164 — generic sidebar top slot contract shared by plugin repositories.
 *
 * cross-host-orchestrator publishes its mobile resource bar through this registry; a thin
 * remote-workspaces-sidebar shell can later consume it without importing any CHO code. The
 * contract is deliberately tiny and import-free so every plugin bundle (client and the host's
 * shared server bundle) evaluates the same pure TypeScript module without pulling in React.
 */
/**
 * Structural React component shape without importing "react": the host compiler bundles this
 * shared module into the server bundle and forbids client-only imports there. Every React
 * function/forwardRef component is assignable to the callable arm, and class components to the
 * constructable arm.
 */
export type SidebarTopSlotComponentType<Props> =
  | ((props: Props) => unknown)
  | (new (props: Props) => { render(): unknown });

export interface SidebarTopSlotProps {
  readonly hosts: readonly { readonly serverId: string; readonly label: string; readonly status: string }[];
  readonly theme: any;
  readonly layout?: { readonly compact?: boolean; readonly platform?: string };
}

export interface SidebarTopSlotContribution {
  readonly id: string;
  readonly order?: number;
  readonly Component: SidebarTopSlotComponentType<SidebarTopSlotProps>;
}

export interface SidebarTopSlotRegistry {
  register(item: SidebarTopSlotContribution): () => void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): readonly SidebarTopSlotContribution[];
}

/** Single global registry key: every plugin bundle shares one registry on globalThis. */
export const SIDEBAR_TOP_SLOT_KEY: symbol = Symbol.for("paseo.plugin.sidebarTopSlot.v1");

type RootObject = Record<PropertyKey, unknown>;

interface MutableEntry {
  item: SidebarTopSlotContribution;
  token: symbol;
  sequence: number;
}

function isRegistry(value: unknown): value is SidebarTopSlotRegistry {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<SidebarTopSlotRegistry>;
  return typeof candidate.register === "function" && typeof candidate.subscribe === "function" && typeof candidate.getSnapshot === "function";
}

function effectiveOrder(item: SidebarTopSlotContribution): number {
  return typeof item.order === "number" && Number.isFinite(item.order) ? item.order : 0;
}

function createRegistry(): SidebarTopSlotRegistry {
  const entries = new Map<string, MutableEntry>();
  const listeners = new Set<() => void>();
  let nextSequence = 0;
  let snapshot: readonly SidebarTopSlotContribution[] = Object.freeze([]);

  const publish = (): void => {
    const ordered = [...entries.values()].sort((left, right) => {
      const delta = effectiveOrder(left.item) - effectiveOrder(right.item);
      return delta !== 0 ? delta : left.sequence - right.sequence;
    });
    snapshot = Object.freeze(ordered.map((entry) => entry.item));
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* an observer must never break registration or other observers */ }
    }
  };

  return {
    register(item: SidebarTopSlotContribution): () => void {
      if (!item || typeof item !== "object" || typeof item.id !== "string" || item.id.trim().length === 0) {
        throw new TypeError("sidebar top slot contribution needs a non-empty string id");
      }
      if (item.Component === null || item.Component === undefined) {
        throw new TypeError(`sidebar top slot ${item.id} needs a Component`);
      }
      const token = Symbol(item.id);
      const existing = entries.get(item.id);
      if (existing && existing.item === item) {
        // Re-registering the identical reference is not a snapshot change, but the old cleanup
        // token is superseded so it can never unregister the newer active registration.
        existing.token = token;
      } else {
        const sequence = existing ? existing.sequence : nextSequence++;
        entries.set(item.id, { item, token, sequence });
        publish();
      }
      let cleaned = false;
      return () => {
        if (cleaned) return;
        cleaned = true;
        const current = entries.get(item.id);
        if (!current || current.token !== token) return;
        entries.delete(item.id);
        publish();
      };
    },
    subscribe(listener: () => void): () => void {
      if (typeof listener !== "function") return () => {};
      listeners.add(listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        listeners.delete(listener);
      };
    },
    getSnapshot(): readonly SidebarTopSlotContribution[] {
      return snapshot;
    },
  };
}

/** Idempotently fetch/create the one registry object stored under the Symbol.for global key. */
export function getSidebarTopSlotRegistry(root: RootObject = globalThis as unknown as RootObject): SidebarTopSlotRegistry {
  const existing = root[SIDEBAR_TOP_SLOT_KEY];
  if (isRegistry(existing)) return existing;
  const registry = createRegistry();
  root[SIDEBAR_TOP_SLOT_KEY] = registry;
  return registry;
}

export const getSidebarTopSlot = getSidebarTopSlotRegistry;

export function registerSidebarTopSlot(
  item: SidebarTopSlotContribution,
  root: RootObject = globalThis as unknown as RootObject,
): () => void {
  return getSidebarTopSlotRegistry(root).register(item);
}

export function subscribeSidebarTopSlot(
  listener: () => void,
  root: RootObject = globalThis as unknown as RootObject,
): () => void {
  return getSidebarTopSlotRegistry(root).subscribe(listener);
}

export function getSidebarTopSlotSnapshot(
  root: RootObject = globalThis as unknown as RootObject,
): readonly SidebarTopSlotContribution[] {
  return getSidebarTopSlotRegistry(root).getSnapshot();
}
