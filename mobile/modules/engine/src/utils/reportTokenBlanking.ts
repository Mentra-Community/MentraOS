import {BgTimer} from "./timers"

/**
 * Blanks login tokens in what a report sends: Bearer values, JWTs, and values
 * of fields whose name ends in "token" or "jwt". Nothing else is changed.
 *
 * Every pattern consumes what it matched or gives up after a bounded number of
 * characters, so the time grows only with the length of the text.
 */

const BLANKED = "[REDACTED]"
/** Stands in for text that could not be checked; the original is never sent. */
export const UNCHECKED_PLACEHOLDER = "[Removed: could not be checked for login tokens]"
/** How long blanking may hold the JS thread before other work gets its turn. */
const MAX_STEP_MS = 8
/** Shorter values (`token: missing`, `Bearer realm`) are words, not tokens. */
const VALUE = String.raw`[^\s"'\\,;&<>(){}[\]]{16,}`

const BEARER = new RegExp(String.raw`(bearer(?:\s|%20|\+){1,4})${VALUE}`, "gi")
/** Takes any run that starts like a JWT, so a run without dots is not scanned again. */
const JWT_LIKE = /eyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+){0,4}/g
/** `name: value`, `name=value` and JSON, also when the JSON is escaped inside another string. */
const NAMED_VALUE = new RegExp(
  String.raw`((?:token|jwt|authorization)\\{0,8}["']?\s{0,4}(?:[:=]|%3D)\s{0,4}\\{0,8}["']?(?:(?:basic|token)\s)?)${VALUE}`,
  "gi",
)
const TOKEN_FIELD = /(?:token|jwt)$/i

/** Plain searches, much faster than the patterns: most log lines hold none of these. */
const HINTS = ["oken", "OKEN", "eyJ", "earer", "EARER", "jwt", "JWT", "Jwt", "uthorization", "UTHORIZATION"]

function blankText(text: string): string {
  if (!HINTS.some((hint) => text.includes(hint))) return text
  return text
    .replace(BEARER, `$1${BLANKED}`)
    .replace(JWT_LIKE, (run) => (run.includes(".") ? BLANKED : run))
    .replace(NAMED_VALUE, `$1${BLANKED}`)
}

function blankField(key: string, value: unknown): unknown {
  if (typeof value !== "string") return value
  if (value && TOKEN_FIELD.test(key)) return BLANKED
  try {
    return blankText(value)
  } catch {
    return UNCHECKED_PLACEHOLDER
  }
}

/** Blanks one part of a report body. An object comes back as the copy JSON would have sent anyway. */
function blankPart(key: string, value: unknown): unknown {
  if (value === null || typeof value !== "object") return blankField(key, value)
  try {
    return JSON.parse(JSON.stringify(value, blankField))
  } catch {
    return UNCHECKED_PLACEHOLDER
  }
}

/** Blanks every part of a report's details, feedback or context; a part that fails is replaced alone. */
export function blankTokensInReportData<T extends string | object>(data: T): T {
  if (typeof data === "string") return blankField("", data) as T
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, blankPart(key, value)])) as T
}

/** Blanks log entries in short steps, so a full log does not freeze the app. */
export async function blankTokensInLogs<T extends {message: string}>(entries: readonly T[]): Promise<T[]> {
  const blanked: T[] = []
  let stepStartedAt = Date.now()
  for (const entry of entries) {
    if (Date.now() - stepStartedAt >= MAX_STEP_MS) {
      await new Promise<void>((resolve) => BgTimer.setTimeout(resolve, 0))
      stepStartedAt = Date.now()
    }
    blanked.push(blankTokensInReportData(entry))
  }
  return blanked
}
