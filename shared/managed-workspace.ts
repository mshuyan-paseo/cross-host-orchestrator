/**
 * R252 (REQ-38) — shared managed-workspace metadata contract.
 *
 * Pure, zero-runtime-dependency helpers used by the target-host reclaim engine (server), the
 * controller-side cross-host tagger (server) and the prompt/docs contract. Paseo stores plugin
 * data on workspaces under caller-chosen top-level metadata keys and never interprets it; this
 * plugin owns exactly one key (`cross-host-orchestrator`) and treats every malformed shape as
 * "not managed" / "not opted out" so a corrupt marker can never authorize an automatic archive.
 */

export const MANAGED_WORKSPACE_METADATA_KEY = "cross-host-orchestrator";

const SOURCES = ["hook-local", "controller-timeline", "explicit-metadata"] as const;
export type ManagedWorkspaceSource = (typeof SOURCES)[number];

export interface ManagedWorkspaceMetadata {
  managed: true;
  version: 1;
  reclaimPolicy: "when-empty";
  createdByAgentId?: string;
  createdByServerId?: string;
  createdAt?: string;
  source: ManagedWorkspaceSource;
}

export interface BuildManagedWorkspaceMetadataInput {
  source: ManagedWorkspaceSource;
  createdByAgentId?: string;
  createdByServerId?: string;
  createdAt?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

function nonBlankString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function innerMarker(metadata: unknown): Record<string, unknown> | null {
  const record = isPlainObject(metadata) ? metadata : null;
  if (!record) return null;
  const inner = record[MANAGED_WORKSPACE_METADATA_KEY];
  return isPlainObject(inner) ? inner : null;
}

/**
 * Strict managed-marker check: the metadata container and the plugin-owned value must both be
 * plain non-array objects, `managed` must be strictly `true`, and an absent reclaimPolicy is the
 * only other accepted value besides the exact `"when-empty"` policy.
 */
export function isManagedWorkspaceMetadata(metadata: unknown): boolean {
  const inner = innerMarker(metadata);
  if (!inner) return false;
  if (inner.managed !== true) return false;
  return inner.reclaimPolicy === undefined || inner.reclaimPolicy === "when-empty";
}

/**
 * Explicit opt-out: `managed: false` or `reclaimPolicy: "keep"`. Only a plain inner object can
 * opt out; malformed values never count as an opt-out and are never treated as managed either.
 */
export function isManagedWorkspaceOptOut(metadata: unknown): boolean {
  const inner = innerMarker(metadata);
  if (!inner) return false;
  return inner.managed === false || inner.reclaimPolicy === "keep";
}

/** Build the canonical JSON-safe marker, dropping blank/non-string optional fields. */
export function buildManagedWorkspaceMetadata(input: BuildManagedWorkspaceMetadataInput): ManagedWorkspaceMetadata {
  const raw: Record<string, unknown> = isPlainObject(input as unknown) ? (input as unknown as Record<string, unknown>) : {};
  const source: ManagedWorkspaceSource =
    typeof raw.source === "string" && (SOURCES as readonly string[]).includes(raw.source)
      ? (raw.source as ManagedWorkspaceSource)
      : "explicit-metadata";
  const metadata: ManagedWorkspaceMetadata = {
    managed: true,
    version: 1,
    reclaimPolicy: "when-empty",
    source,
  };
  const createdAt = nonBlankString(raw.createdAt);
  if (createdAt !== undefined) metadata.createdAt = createdAt;
  const createdByAgentId = nonBlankString(raw.createdByAgentId);
  if (createdByAgentId !== undefined) metadata.createdByAgentId = createdByAgentId;
  const createdByServerId = nonBlankString(raw.createdByServerId);
  if (createdByServerId !== undefined) metadata.createdByServerId = createdByServerId;
  return metadata;
}

const DIRECT_CREATE_WORKSPACE_NAME_RE = /^(?:(?:mcp__)?paseo(?:__|:|\.))?create_workspace$/i;
const FORBIDDEN_ID_CHARS_RE = /[\p{White_Space}\p{Cf}\p{Cc}\u180E]/u;
const STANDARD_WORKSPACE_ID_RE = /^wks_[a-f0-9]{16}$/;

/** Strict workspace id check: non-empty `wks_`-prefixed id without whitespace/format chars. */
export function isValidManagedWorkspaceId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length <= 4) return false;
  if (value !== value.trim()) return false;
  if (!value.startsWith("wks_")) return false;
  if (STANDARD_WORKSPACE_ID_RE.test(value)) return true;
  if (FORBIDDEN_ID_CHARS_RE.test(value)) return false;
  return value.slice(4).length > 0;
}

export interface ExtractedCreateWorkspaceCall {
  callId: string;
  serverId: string | null;
  explicitMetadata: unknown;
  workspaceId: string;
}

function parseRecord(value: unknown, depth = 0): Record<string, unknown> | null {
  if (isPlainObject(value)) return value;
  if (typeof value === "string" && depth < 4) {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    try {
      return parseRecord(JSON.parse(trimmed), depth + 1);
    } catch {
      return null;
    }
  }
  return null;
}

function extractWorkspaceIdFromOutput(output: unknown, depth = 0): string | null {
  if (depth > 6) return null;
  if (typeof output === "string") {
    const trimmed = output.trim();
    if (trimmed.length === 0) return null;
    try {
      return extractWorkspaceIdFromOutput(JSON.parse(trimmed), depth + 1);
    } catch {
      return null;
    }
  }
  const record = isPlainObject(output) ? output : null;
  if (!record) return null;
  if (Object.prototype.hasOwnProperty.call(record, "workspaceId")) {
    return isValidManagedWorkspaceId(record.workspaceId) ? record.workspaceId : null;
  }
  if (Object.prototype.hasOwnProperty.call(record, "structuredContent")) {
    const direct = extractWorkspaceIdFromOutput(record.structuredContent, depth + 1);
    if (direct) return direct;
  }
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      if (!isPlainObject(part) || typeof part.text !== "string") continue;
      const fromText = extractWorkspaceIdFromOutput(part.text, depth + 1);
      if (fromText) return fromText;
    }
  }
  return null;
}

/**
 * Extract a successfully completed `create_workspace` Paseo tool call from a timeline item.
 *
 * Accepted shapes:
 *  - MCP identity `mcp: { server: "paseo", tool: "create_workspace" }`;
 *  - direct tool names `create_workspace`, `paseo__create_workspace`, `mcp__paseo__create_workspace`,
 *    `paseo:create_workspace`, `paseo.create_workspace` (case-insensitive);
 *  - the generic `call_mcp_tool` wrapper whose `detail.input` names ServerName=paseo,
 *    ToolName=create_workspace and carries the real arguments in `detail.input.Arguments`.
 *
 * Output may be a direct object, `{ structuredContent }`, a JSON string, or MCP content text
 * containing JSON. Any malformed/partial shape returns `null` (fail closed, never a guess).
 */
export function extractCreateWorkspaceCall(item: unknown): ExtractedCreateWorkspaceCall | null {
  const record = isPlainObject(item) ? item : null;
  if (!record) return null;
  if (record.type !== "tool_call" || record.status !== "completed") return null;
  const callId = nonBlankString(record.callId);
  if (!callId) return null;
  const name = typeof record.name === "string" ? record.name : "";
  const mcp = isPlainObject(record.mcp) ? record.mcp : null;
  const mcpHasIdentity = mcp !== null && (typeof mcp.server === "string" || typeof mcp.tool === "string");
  const mcpMatch = mcp?.server === "paseo" && mcp?.tool === "create_workspace";
  const directNameMatch = DIRECT_CREATE_WORKSPACE_NAME_RE.test(name);
  const detail = isPlainObject(record.detail) ? record.detail : null;
  if (!detail) return null;

  let input: Record<string, unknown> | null = null;
  if (mcpMatch) {
    input = parseRecord(detail.input) ?? {};
  } else if (name === "call_mcp_tool") {
    const wrapperInput = parseRecord(detail.input);
    if (!wrapperInput || wrapperInput.ServerName !== "paseo" || wrapperInput.ToolName !== "create_workspace") {
      return null;
    }
    input = parseRecord(wrapperInput.Arguments) ?? {};
  } else if (mcpHasIdentity) {
    // An explicit non-Paseo MCP identity never falls back to bare tool-name matching.
    return null;
  } else if (directNameMatch) {
    input = parseRecord(detail.input) ?? {};
  } else {
    return null;
  }

  const workspaceId = extractWorkspaceIdFromOutput(detail.output);
  if (!workspaceId) return null;
  const serverId = nonBlankString(input.serverId) ?? null;
  const explicitMetadata = Object.prototype.hasOwnProperty.call(input, "metadata") ? input.metadata : undefined;
  return { callId, serverId, explicitMetadata, workspaceId };
}
