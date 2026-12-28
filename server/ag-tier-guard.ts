import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  AG_REASON_LABEL,
  PARENT_AGENT_LABEL,
  REQUIREMENT_LABEL,
  hasDispatchLabel,
  isAntigravityProvider,
  isAntigravityThinkingRejected,
  normalizeThinkingOptionId,
} from "../shared/dsh-policy.ts";

/**
 * R200 I2 — stateless hard upper bound for dispatched Antigravity sessions.
 *
 * Own module + own `server.addHook("agent.create.before")` registration (P1-10 boundary): never
 * shares a handler body with lease guards or any other policy logic. The guard is synchronous
 * pure computation (well under 30 seconds) and fail-closed on every unexpected error.
 *
 * Paseo 0.22.4 reality (verified in the installed host source): `agent.create.before` receives
 * `config/env/metadata/workspaceId` but NOT the label map, while `agent.open.before` receives the
 * real `labels` but not `config.thinkingOptionId`. The create hook therefore rejects immediately
 * when dispatch labels are already visible AND stamps its own namespaced metadata marker on an AG
 * create whose thinking level is xhigh/max or higher. The open hook then rejects exactly the
 * stamped sessions that carry a real dispatch label; manual AG sessions (no dispatch label) pass.
 */

export const AG_TIER_INTERNAL_ERROR_MESSAGE =
  "[R200-I2] Antigravity 档位守卫内部异常，已按 fail-closed 拒绝放行；请稍后重试或联系维护者。";
export const AG_TIER_PENDING_METADATA_KEY = "cross-host-orchestrator.ag-tier-pending";
const SUSPECT_KEY_MAX_CHARS = 32;

export interface AgTierCreateDecision {
  block: boolean;
  message?: string;
  /** Only present when the create request must be returned with the private pending marker. */
  result?: Record<string, unknown>;
}

export interface AgTierOpenDecision {
  block: boolean;
  message?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Collect dispatch labels from every shape the host/tests may expose without trusting raw text. */
export function visibleDispatchLabels(request: unknown): Record<string, unknown> {
  const req = asRecord(request);
  const out: Record<string, unknown> = {};
  if (!req) return out;
  const pick = (source: unknown): void => {
    const record = asRecord(source);
    if (!record) return;
    for (const key of [PARENT_AGENT_LABEL, REQUIREMENT_LABEL, AG_REASON_LABEL]) {
      if (out[key] === undefined && record[key] !== undefined) out[key] = record[key];
    }
  };
  // S8: only explicit authoritative label containers count. Never infer dispatch status from
  // arbitrary caller metadata (e.g. metadata.requirement / metadata.labels are not CHO markers).
  pick(req.labels);
  pick(asRecord(req.config)?.labels);
  return out;
}

function rejectionMessage(thinking: string, where: "create" | "open"): string {
  const safe = normalizeThinkingOptionId(thinking).slice(0, SUSPECT_KEY_MAX_CHARS);
  const tail = safe ? `（收到：${safe}）` : "";
  return where === "create"
    ? `[R200-I2] 派发到 Antigravity 的降级会话推理档位仅允许 none/minimal/low/medium/high 或省略，其他档位一律视为超过上限，已硬拒 ${tail}；请改传 high 或更低档位后重试。`
    : `[R200-I2] 派发到 Antigravity 的降级会话禁止使用白名单（none/minimal/low/medium/high）以外的推理档位，已硬拒 ${tail}；请改传 high 或更低档位后重试。`;
}

export function inspectAgTierCreateBefore(request: unknown): AgTierCreateDecision {
  const req = asRecord(request);
  const config = asRecord(req?.config);
  if (!config) return { block: false };
  if (!isAntigravityProvider(config.provider)) return { block: false };
  const rawThinking = config.thinkingOptionId;
  if (rawThinking === undefined || rawThinking === null) return { block: false };
  if (!isAntigravityThinkingRejected(rawThinking)) return { block: false };
  const thinking = normalizeThinkingOptionId(rawThinking);
  const labels = visibleDispatchLabels(req);
  if (hasDispatchLabel(labels)) return { block: true, message: rejectionMessage(thinking, "create") };
  // Manual AG with a high tier: allowed. Stamp the private marker so the open hook can still
  // distinguish this exact create once the host attaches its authoritative labels.
  const metadata = asRecord(req?.metadata) ?? {};
  if (req?.metadata !== undefined && req.metadata !== null && asRecord(req.metadata) === null) {
    throw new Error("invalid create metadata");
  }
  return {
    block: false,
    result: {
      ...req,
      metadata: { ...metadata, [AG_TIER_PENDING_METADATA_KEY]: thinking },
    },
  };
}

export function inspectAgTierOpenBefore(request: unknown): AgTierOpenDecision {
  const req = asRecord(request);
  if (!req) return { block: false };
  if (!isAntigravityProvider(req.provider)) return { block: false };
  const metadata = asRecord(req.metadata);
  const marker = metadata?.[AG_TIER_PENDING_METADATA_KEY];
  if (typeof marker !== "string" || marker.length === 0) return { block: false };
  const labels = visibleDispatchLabels({ labels: req.labels, metadata: null });
  if (!hasDispatchLabel(labels)) return { block: false }; // I1: manual session / top-level controller never blocked.
  return { block: true, message: rejectionMessage(marker, "open") };
}

export function registerAgTierGuard(registration: Pick<PluginServerContext, "addHook">): () => void {
  const removers: Array<() => void> = [];
  removers.push(
    registration.addHook("agent.create.before", async ({ request }) => {
      let decision: AgTierCreateDecision;
      try {
        decision = inspectAgTierCreateBefore(request);
      } catch {
        throw new Error(AG_TIER_INTERNAL_ERROR_MESSAGE);
      }
      if (decision.block) throw new Error(decision.message ?? rejectionMessage("", "create"));
      return decision.result as never;
    }),
  );
  removers.push(
    registration.addHook("agent.open.before", async ({ request }) => {
      let decision: AgTierOpenDecision;
      try {
        decision = inspectAgTierOpenBefore(request);
      } catch {
        throw new Error(AG_TIER_INTERNAL_ERROR_MESSAGE);
      }
      if (decision.block) throw new Error(decision.message ?? rejectionMessage("", "open"));
      return undefined;
    }),
  );
  return () => {
    for (const remove of removers.splice(0)) {
      try { remove(); } catch { /* host already torn down */ }
    }
  };
}
