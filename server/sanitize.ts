/**
 * Shared error-text sanitization for plugin logs (dispatch 51-A item 8).
 *
 * One pure, zero-dependency authority used by both child-notify-recovery and notification-delivery
 * so every sanitized stderr/stdout line follows the SAME redaction + length-cap contract:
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
