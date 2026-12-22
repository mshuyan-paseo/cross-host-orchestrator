/**
 * Shared error-text sanitization for plugin logs (dispatch 51-A item 8).
 *
 * One pure, zero-dependency authority used by notification-delivery (the retired relay-recovery
 * module no longer exists) so every sanitized stderr/stdout line follows the SAME redaction + length-cap contract:
 * redact credentials BEFORE truncating to 200 characters, so a secret straddling the slice boundary
 * can never leak a partial token. Mirrors the archived-session-cleanup `sanitizeAuditError` rule set
 * (Bearer, URL-embedded credentials, credential key=value pairs, long secret-like runs).
 */

/** Redact credential material from free-form error text (no length cap here). */
export function redactSecrets(text: string): string {
  let clean = text;
  // URL-embedded credentials `scheme://user:pass@host` — redact the userinfo, keep the host.
  clean = clean.replace(/:\/\/[^/\s:@]+:[^/\s@]+@/g, "://<REDACTED>@");
  // Bearer tokens.
  clean = clean.replace(/\bbearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <REDACTED>");
  // Explicit credential key=value / key: value pairs. `authorization` is intentionally excluded:
  // its value is usually a Bearer/Basic token already handled above, and matching it here would
  // swallow the `Bearer` scheme word and leave the token exposed.
  clean = clean.replace(
    /\b(api[_-]?key|apikey|token|access[_-]?token|refresh[_-]?token|secret|password|passwd)\s*[=:]\s*\S+/gi,
    "$1=<REDACTED>",
  );
  // Long secret-like runs (hex/base64 tokens, hashes) — never human diagnostics.
  clean = clean.replace(/\b[A-Za-z0-9+/_-]{32,}={0,2}\b/g, "<REDACTED>");
  return clean;
}

/** Sanitized failure text: message only (no stack/objects), redacted, then bounded to 200 chars. */
export function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const redacted = redactSecrets(message);
  return redacted.length > 200 ? `${redacted.slice(0, 200)}…` : redacted;
}

/**
 * Redact email addresses (PII) from free-form text. Dispatch 106-B: host-facing tool error
 * exits must not echo user emails that may appear in upstream failure messages.
 */
export function redactEmails(text: string): string {
  return text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<REDACTED_EMAIL>");
}

/**
 * Unified error-text exit for host-facing tool results (dispatch 106-B): message only
 * (no stack/objects), emails + credentials redacted BEFORE the 200-char cap so a secret
 * straddling the slice boundary can never leak a partial token. Composes the same
 * redactSecrets authority used by the log sanitizers; kept separate from describeError
 * so the existing log contract stays byte-identical.
 */
export function sanitizeErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const redacted = redactSecrets(redactEmails(message));
  return redacted.length > 200 ? `${redacted.slice(0, 200)}…` : redacted;
}

/**
 * Dispatch 109-B (F1): structured archive warnings are a host-facing exit too.
 * The host's `workspaces.archive` blocked/failed result carries free-form `error`
 * and `warnings[].message` / `params` strings that may embed upstream failure text
 * (check errors, plugin messages, git stderr with credential-bearing URLs, emails).
 * `structuredContent` reaches the controller LLM context and the timeline/recorder,
 * so every string must pass the SAME redaction authority as the text exit before it
 * is returned. Non-sensitive structure fields (code, plugin, numbers, booleans) are
 * preserved verbatim so the caller keeps the full actionable blocking structure.
 */

/** Bounded recursion depth for pathological nesting; cycles are cut with a marker. */
const WARNING_VALUE_MAX_DEPTH = 4;

function sanitizeWarningValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === "string") {
    const redacted = redactSecrets(redactEmails(value));
    return redacted.length > 200 ? `${redacted.slice(0, 200)}…` : redacted;
  }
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
