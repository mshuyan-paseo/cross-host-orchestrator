/**
 * Diagnostic-text sanitization for cross-host-orchestrator (dispatch 51-A item 8,
 * unified onto the fleet shared module by dispatch 144-M / CHO01).
 *
 * This module is only the repo's presentation facade over
 * `shared/private-text-redaction.ts` (synced verbatim from the master template).
 * All path / credential / e-mail rules live in that single shared authority; no
 * repo-local path or credential regex remains here.
 *
 * Repo-specific contract kept by this facade:
 *  - ALL absolute paths (mode "all"; POSIX cage/Linux forms, Windows drive, UNC,
 *    file:/, apostrophe and space paths) → `[路径已隐藏]`;
 *  - credentials → `<REDACTED>`; e-mail addresses → `<REDACTED_EMAIL>`;
 *  - redaction runs BEFORE the length cap, the truncation marker `…` is counted
 *    INSIDE the cap, so every bounded exit is strictly <= 200 chars;
 *  - `sanitizeArchiveWarning` recurses at most 4 levels with `[truncated]` for
 *    deeper values and `[circular]` for cycles, leaving non-string structure
 *    fields (code / plugin / numbers / booleans / functional ids) verbatim.
 *
 * Functional data (rootPath, cwd, workspace/session ids, status codes, archive
 * timestamps) must NOT be passed through these diagnostic helpers.
 */

import { redactPrivateText } from "../shared/private-text-redaction.ts";

/** Placeholder for every absolute path (home-class paths use the same text). */
export const CHO_PATH_PLACEHOLDER = "[路径已隐藏]";
/** Placeholder for credential material (repo's existing wording). */
export const CHO_CREDENTIAL_PLACEHOLDER = "<REDACTED>";
/** Placeholder for e-mail addresses (repo's existing wording). */
export const CHO_EMAIL_PLACEHOLDER = "<REDACTED_EMAIL>";

const DIAGNOSTIC_MAX_LENGTH = 200;
const TRUNCATION_MARKER = "…";

const REDACTION_OPTIONS = {
  mode: "all",
  placeholder: CHO_PATH_PLACEHOLDER,
  homePlaceholder: CHO_PATH_PLACEHOLDER,
  credentialPlaceholder: CHO_CREDENTIAL_PLACEHOLDER,
  redactEmails: true,
  emailPlaceholder: CHO_EMAIL_PLACEHOLDER,
} as const;

/**
 * Shared full funnel with the repo's strict bound: paths → credentials → e-mail
 * → truncation to strictly <= 200 chars with `…` counted inside the 200.
 */
function redactBounded(text: string): string {
  return redactPrivateText(String(text ?? ""), {
    ...REDACTION_OPTIONS,
    maxLength: DIAGNOSTIC_MAX_LENGTH,
    truncationMarker: TRUNCATION_MARKER,
  });
}

/**
 * Redact free-form diagnostic text through the shared authority (paths +
 * credentials + e-mail, strict <= 200). Kept as the legacy exported name used
 * by the sanitizer whitelist/tests; it is no longer credential-only.
 */
export function redactSecrets(text: string): string {
  return redactBounded(text);
}

/** Sanitized failure text: message only (no stack/objects), redacted, then bounded to strictly <= 200 chars. */
export function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactBounded(message);
}

/**
 * @deprecated 144-M / CHO01: legacy name retained for compatibility. It now runs
 * the full shared funnel (all absolute paths + credentials + e-mail, strict
 * <= 200); new code should call `sanitizeErrorText` / `describeError`.
 */
export function redactEmails(text: string): string {
  return redactBounded(text);
}

/**
 * Unified error-text exit for host-facing tool results (dispatch 106-B, shared
 * rules since 144-M / CHO01): message only (no stack/objects), all absolute
 * paths + e-mail + credentials redacted BEFORE the strict 200-char cap so a
 * secret or path straddling the slice boundary can never leak a partial token.
 */
export function sanitizeErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactBounded(message);
}

/**
 * Dispatch 109-B (F1) / 144-M: structured archive warnings are a host-facing exit too.
 * The host's `workspaces.archive` blocked/failed result carries free-form `error`
 * and `warnings[].message` / `params` strings that may embed upstream path/credential/
 * e-mail bearing failure text. `structuredContent` reaches the controller LLM context
 * and the timeline/recorder, so every string passes the SAME shared funnel as the text
 * exit before it is returned. Non-sensitive structure fields (code, plugin, ids,
 * numbers, booleans, timestamps) are preserved verbatim so the caller keeps the full
 * actionable blocking structure.
 */

/** Bounded recursion depth for pathological nesting; cycles are cut with a marker. */
const WARNING_VALUE_MAX_DEPTH = 4;

function sanitizeWarningValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === "string") return redactBounded(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  if (depth >= WARNING_VALUE_MAX_DEPTH) return "[truncated]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeWarningValue(item, depth + 1, seen));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = sanitizeWarningValue(item, depth + 1, seen);
  }
  return out;
}

/** One structured archive warning with every string redacted; structure fields intact. */
export function sanitizeArchiveWarning<T extends { message?: unknown; params?: unknown }>(warning: T): T {
  const out = { ...warning } as T & { message?: unknown; params?: unknown };
  if (typeof warning.message === "string") out.message = sanitizeErrorText(warning.message);
  if (warning.params !== undefined) out.params = sanitizeWarningValue(warning.params, 0, new WeakSet());
  return out;
}
