/**
 * R144: resolves this host plugin installation's own serverId for the cross-host RPC pool.
 * Paseo's `client.paseo.hosts.list()` is host-bound and exposes `self.serverId`; it can reject
 * briefly while a daemon starts, so attempts are bounded and cancellable on plugin cleanup.
 * Pure TypeScript — safe in the React Native bundle and under `node --test`.
 */
export const DEFAULT_HOST_RESOURCES_SERVER_ID_RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 5000];

export interface ServerIdResolverOptions {
  fetchSelfServerId: () => Promise<string | null | undefined>;
  onResolved: (serverId: string) => void;
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface ServerIdResolver {
  start(): void;
  refresh(): void;
  cancel(): void;
  isResolved(): boolean;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeServerId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

export function createServerIdResolver(options: ServerIdResolverOptions): ServerIdResolver {
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_HOST_RESOURCES_SERVER_ID_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? defaultSleep;
  let resolved = false;
  let cancelled = false;
  let running = false;
  const controller = new AbortController();

  const run = async (): Promise<void> => {
    if (running || resolved || cancelled) return;
    running = true;
    try {
      for (let attempt = 0; ; attempt += 1) {
        let serverId: string | null = null;
        try {
          serverId = normalizeServerId(await options.fetchSelfServerId());
        } catch {
          // indistinguishable from "not available yet"
        }
        if (resolved || cancelled) return;
        if (serverId) {
          resolved = true;
          options.onResolved(serverId);
          return;
        }
        if (attempt >= retryDelaysMs.length) return;
        await sleep(retryDelaysMs[attempt] as number, controller.signal);
        if (resolved || cancelled) return;
      }
    } finally {
      running = false;
    }
  };

  return {
    start() { void run(); },
    refresh() { void run(); },
    cancel() {
      cancelled = true;
      controller.abort();
    },
    isResolved() { return resolved; },
  };
}
