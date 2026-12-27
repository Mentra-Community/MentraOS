/**
 * @fileoverview Whether the sign-in behind a subject token still stands when
 * the token is exchanged for a phone session (`createSession` in
 * `session.service.ts`).
 *
 * A subject token outlives the session it came from, by up to an hour for
 * Supabase's. The exchange gives a session that renews itself, so it applies
 * the rule the sign-in page's hand-off applies (`signin/idp-tokens.ts`): a
 * session that has ended, or that began before the person's
 * `webSignInsRevokedAt`, opens no new one.
 *
 *  - A Supabase token: Supabase says whether its session exists. The session's
 *    start (`amr`) is compared with `webSignInsRevokedAt` as well. Supabase and
 *    Core have their own clocks and `amr` counts whole seconds, so a start
 *    up to CLOCK_MARGIN_MS before the revocation is Supabase's to decide, once
 *    the revocation has ended the person's sessions there
 *    (`idpSessionsEndedFor`). Until then, and when Supabase gives no answer,
 *    the phone is asked to try again (503), which signs nobody out. A sign-in
 *    from after the revocation is let in at once, answer or not.
 *  - Core's own subject token (`/api/account/subject-token`) names the phone
 *    session that asked for it, which must still be open.
 *  - A legacy mentra-core token has only its issue time to compare.
 *
 * Core's own sign-ins (`account.service.ts`) check the credentials themselves
 * and note when they began: `requireNoRevocationSince`.
 */

import {createLogger} from "@mentra/cloud-shared"

import {InvalidGrant, OauthError} from "../../types/oauth.types"
import {findSupabaseSession} from "./gotrue.client"
import {passwordUnsettled, type PasswordChange} from "./password-unsettled"
import {phoneSessionAnswer} from "./session-check"

const logger = createLogger("core").child({service: "subject-session"})

/** How far apart Supabase's and Core's clocks may be. */
const CLOCK_MARGIN_MS = 30_000

/** What a verified subject token says about the sign-in it came from. */
export type SubjectSession =
  | {kind: "supabase"; token: string; startedAtSec: number | null; sessionId: string | null}
  | {kind: "legacy"; issuedAtSec: number | null}
  | {kind: "phone"; sessionId: string}

type Person = {
  mentraUserId: string
  tenantId: string
  webSignInsRevokedAt?: Date | null
  idpSessionsEndedFor?: Date | null
}

/** Throws `InvalidGrant` when the sign-in no longer stands, and a 503 when nobody can say. */
export async function requireStandingSignIn(session: SubjectSession, person: Person): Promise<void> {
  if (session.kind === "phone") {
    const answer = await phoneSessionAnswer({...person, sessionId: session.sessionId})
    if (answer === "unavailable") throw tryAgain()
    if (answer !== "open") throw refused(session.kind, answer, person)
    return
  }

  const revokedAt = person.webSignInsRevokedAt?.getTime() ?? null
  if (session.kind === "legacy") {
    // Issued somewhere within its second: count from that second's end.
    const issuedBy = session.issuedAtSec === null ? -Infinity : (session.issuedAtSec + 1) * 1000
    if (revokedAt !== null && issuedBy <= revokedAt) throw refused(session.kind, "revoked", person)
    return
  }
  const startedAt = session.startedAtSec === null ? -Infinity : session.startedAtSec * 1000
  if (revokedAt !== null && startedAt < revokedAt - CLOCK_MARGIN_MS - 1000) throw refused(session.kind, "revoked", person)
  const mayPrecedeRevocation = revokedAt !== null && startedAt < revokedAt

  const exists = session.sessionId ? await findSupabaseSession(session.token) : "unknown"
  if (exists === "ended") throw refused(session.kind, "ended", person)
  if (exists === "open") {
    if (mayPrecedeRevocation && person.idpSessionsEndedFor?.getTime() !== revokedAt) throw tryAgain()
    return
  }
  logger.warn({mentraUserId: person.mentraUserId}, "could not check whether the Supabase session still exists")
  if (mayPrecedeRevocation) throw tryAgain()
}

/** Throws a 503 when the person's sign-ins were revoked since `startedAt`: the credentials checked then may be old ones. */
export function requireNoRevocationSince(startedAt: Date, person: Person): void {
  if (person.webSignInsRevokedAt && person.webSignInsRevokedAt >= startedAt) throw tryAgain()
}

/** Throws a 503 for a new sign-in while `passwordUnsettled`. */
export function requireSettledPassword(person: PasswordChange): void {
  if (passwordUnsettled(person)) throw tryAgain()
}

function refused(kind: SubjectSession["kind"], reason: string, person: Person): InvalidGrant {
  logger.warn({mentraUserId: person.mentraUserId, kind, reason}, "subject token refused: its sign-in has ended")
  return new InvalidGrant("subject_token session has ended")
}

function tryAgain(): OauthError {
  return new OauthError("server_error", "temporarily_unavailable", 503)
}
