import type { PluginLifecycleRegistration } from "@getpaseo/plugin/server";
import type { DoorbellScheduler } from "./doorbell-scheduler.ts";

/**
 * R151 layer 3 — observe-only lifecycle wiring for the doorbell scheduler.
 *
 * Controller roots feed the idle>=2s delivery gate; every non-controller local session
 * end/close/archive is a target capacity edge that triggers immediate re-evaluation. These hooks
 * never return prompt content and never mutate a turn or metadata.
 */
export interface SchedulerLifecycle {
  remove(): void;
  onPaseo(paseo: unknown): void;
  noteControllerRoot(agentId: string, title?: string | null): void;
}

export function registerSchedulerLifecycle(
  server: Pick<PluginLifecycleRegistration, "addHook">,
  scheduler: Pick<DoorbellScheduler, "attachPaseo" | "noteControllerSeen" | "noteControllerTurnStarted" | "noteControllerTurnEnded" | "noteControllerGone" | "noteTargetEdge" | "hasDoorbellsForOwner">,
  onPaseoObserved?: (paseo: unknown) => void,
): SchedulerLifecycle {
  const roots = new Set<string>();
  let disposed = false;
  const trackPaseo = (paseo: unknown) => {
    onPaseoObserved?.(paseo);
    scheduler.attachPaseo(paseo as never);
  };
  const noteControllerRoot = (agentId: string, title?: string | null) => {
    if (disposed || typeof agentId !== "string" || agentId.trim().length === 0) return;
    roots.add(agentId);
    scheduler.noteControllerSeen(agentId, title ?? null);
  };
  const removeBefore = server.addHook("agent.turn.before", async ({ agent }, context) => {
    trackPaseo(context?.paseo);
    if (!agent || typeof agent.id !== "string" || agent.id.length === 0) return;
    if (!roots.has(agent.id) && !agent.background && !agent.parentAgentId) {
      roots.add(agent.id);
      scheduler.noteControllerSeen(agent.id, agent.title ?? null);
    }
    if (roots.has(agent.id)) scheduler.noteControllerTurnStarted(agent.id, agent.title ?? null);
  });
  const removeAfter = server.addHook("agent.turn.after", async ({ agent }, context) => {
    trackPaseo(context?.paseo);
    if (!agent || typeof agent.id !== "string" || agent.id.length === 0) return;
    if (roots.has(agent.id)) scheduler.noteControllerTurnEnded(agent.id, agent.title ?? null);
    else scheduler.noteTargetEdge();
  });
  const removeClose = server.addHook("agent.close.after", async ({ agent }, context) => {
    trackPaseo(context?.paseo);
    if (!agent || typeof agent.id !== "string" || agent.id.length === 0) return;
    // r2 M-04: authoritative ownership lives in the scheduler's live doorbell storage, which
    // includes owners restored from disk; never rely solely on this process's `roots` set.
    if (roots.has(agent.id) || scheduler.hasDoorbellsForOwner(agent.id)) {
      roots.delete(agent.id);
      scheduler.noteControllerGone(agent.id);
    } else {
      scheduler.noteTargetEdge();
    }
  });
  const removeArchive = server.addHook("agent.archive.after", async ({ agent }, context) => {
    trackPaseo(context?.paseo);
    if (!agent || typeof agent.id !== "string" || agent.id.length === 0) return;
    // r2 M-04: query doorbell storage directly for every archive event. A restored persisted owner
    // is absent from `roots`, yet still owns active bells and MUST be cleaned silently right now
    // (no future capacity wake and no +60min timeout notice may ever be sent to it).
    if (roots.has(agent.id) || scheduler.hasDoorbellsForOwner(agent.id)) {
      roots.delete(agent.id);
      scheduler.noteControllerGone(agent.id);
    } else {
      scheduler.noteTargetEdge();
    }
  });
  return {
    onPaseo(paseo) {
      trackPaseo(paseo);
    },
    noteControllerRoot,
    remove() {
      if (disposed) return;
      disposed = true;
      for (const remove of [removeBefore, removeAfter, removeClose, removeArchive]) {
        try { remove(); } catch { /* best effort */ }
      }
      roots.clear();
    },
  };
}
