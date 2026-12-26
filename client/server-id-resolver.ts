/**
 * R144 r2 M-06: resolves this host plugin installation's own serverId for the cross-host RPC pool.
 *
 * Paseo's `client.paseo.hosts.list()` is host-bound and exposes `self.serverId`; it can reject or
 * omit self while a daemon/directory is starting or reconnecting. The resolver therefore never
 * gives up permanently after the initial short retry schedule: it keeps retrying forever at a
 * bounded capped delay (default 5s after `[1s,2s,5s]`) until resolved or cancelled, and `refresh()`
 * wakes a sleeping backoff immediately for host-directory change events (one bounded retry, no
 * overlapping loops / no storm). Pure TypeScript — safe in React Native and `node --test`.
 */
export const DEFAULT_HOST_RESOURCES_SERVER_ID_RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 5000];
export const DEFAULT_HOST_RESOURCES_SERVER_ID_MAX_RETRY_DELAY_MS = 5000;

export interface ServerIdResolverOptions {
  fetchSelfServerId: () => Promise<string | null | undefined>;
  onResolved: (serverId: string) => void;
  /** Initial bounded backoff schedule; after exhaustion retries repeat at `maxRetryDelayMs`. */
  retryDelaysMs?: readonly number[];
  /** Cap for the perpetual bounded retry cadence after the initial schedule is exhausted. */
  maxRetryDelayMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface ServerIdResolver {
  start(): void;
  /** Wake the current backoff for one immediate retry (directory recovery/change event). */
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

function normalizedDelay(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

export function createServerIdResolver(options: ServerIdResolverOptions): ServerIdResolver {
  const retryDelaysMs = (options.retryDelaysMs ?? DEFAULT_HOST_RESOURCES_SERVER_ID_RETRY_DELAYS_MS)
    .map((value) => normalizedDelay(value, 1000));
  const lastInitialDelay = retryDelaysMs.length > 0 ? (retryDelaysMs[retryDelaysMs.length - 1] as number) : DEFAULT_HOST_RESOURCES_SERVER_ID_MAX_RETRY_DELAY_MS;
  const maxRetryDelayMs = normalizedDelay(options.maxRetryDelayMs, lastInitialDelay);
  const sleep = options.sleep ?? defaultSleep;
  let resolved = false;
  let cancelled = false;
  let running = false;
  let wakeRequested = false;
  let wakeController: AbortController | null = null;

  const run = async (): Promise<void> => {
    if (running || resolved || cancelled) return;
    running = true;
    try {
      for (let attempt = 0; ; attempt += 1) {
        if (cancelled || resolved) return;
        let serverId: string | null = null;
        try {
          serverId = normalizeServerId(await options.fetchSelfServerId());
        } catch {
          // A rejected lookup is indistinguishable from "not available yet".
        }
        if (resolved || cancelled) return;
        if (serverId) {
          resolved = true;
          options.onResolved(serverId);
          return;
        }
        // A directory-change wake-up arrived while the lookup was in flight: retry immediately
        // once (bounded by this single coalesced flag), without adding another sleep.
        if (wakeRequested) {
          wakeRequested = false;
          continue;
        }
        const delayMs = attempt < retryDelaysMs.length
          ? (retryDelaysMs[attempt] as number)
          : maxRetryDelayMs;
        const controller = new AbortController();
        wakeController = controller;
        try {
          await sleep(delayMs, controller.signal);
        } catch {
          // Custom sleep failures are treated like an elapsed backoff and retried next iteration.
        }
        if (wakeController === controller) wakeController = null;
        if (resolved || cancelled) return;
        if (controller.signal.aborted) wakeRequested = false;
        // The for-loop advances to the next bounded attempt; after the initial schedule the
        // attempt index clamps to maxRetryDelayMs forever (no permanent stop, no hot spin).
      }
    } finally {
      running = false;
      wakeController = null;
    }
  };

  return {
    start() { void run(); },
    refresh() {
      if (resolved || cancelled) return;
      if (running) {
        wakeRequested = true;
        try { wakeController?.abort(); } catch { /* already aborted */ }
        return;
      }
      void run();
    },
    cancel() {
      cancelled = true;
      try { wakeController?.abort(); } catch { /* already aborted */ }
    },
    isResolved() { return resolved; },
  };
}
