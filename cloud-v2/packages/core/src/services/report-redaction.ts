/**
 * @fileoverview Removes sign-in credentials from bug reports before they are stored.
 *
 * Reports describe a problem; nobody needs a credential to read one.
 */

const REDACTED = '[REDACTED]'
const CREDENTIAL_FIELD = /token|secret|password|authorization|cookie|credential|private[_-]?key|api[_-]?key/i

/** Replace credential-shaped text (bearer values, JWTs, prefixed keys) and keep everything around it. */
export function redactReportText(text: string): string {
  return text
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{16,}/gi, `$1 ${REDACTED}`)
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, REDACTED)
    .replace(/\b(?:msk_|xox[baprs]-|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{10,}/g, REDACTED)
}

/**
 * Copy a JSON value with the contents of credential fields and credential-shaped text replaced.
 * Flags, numbers, nulls and empty strings in such fields stay: they say whether a credential was
 * present, not what it was.
 */
export function redactReportValue<T>(value: T): T {
  return redact(value, false) as T
}

function redact(value: unknown, credential: boolean): unknown {
  if (typeof value === 'string') return credential && value ? REDACTED : redactReportText(value)
  if (Array.isArray(value)) return value.map(item => redact(item, credential))
  if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype)
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item, credential || CREDENTIAL_FIELD.test(key))]))
  return value
}
