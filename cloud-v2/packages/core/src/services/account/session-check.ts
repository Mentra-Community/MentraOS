/**
 * @fileoverview Whether the session a verified token names is still open in Core's database.
 *
 * A token's signature says who it was issued to; this says whether that sign-in still stands:
 *  - a phone's access token names its session (`session_id`), one `refreshTokens` document
 *    (`verifyAccessToken` in `session.service.ts`);
 *  - a website's or the CLI's token names the grant it was issued under (`mentra_grant`), one `oidc_grant`
 *    document (`principalFromToken` in `signin/principal.service.ts`, and userinfo).
 *
 * Like `blocked-account.ts` beside it, only a clear answer refuses an ordinary request: when the database fails
 * or takes longer than {@link SESSION_CHECK_TIMEOUT_MS}, the request goes on, so an outage never signs people out.
 * Organization Admins' requests are the exception: those need an answer, and get a 503 without one.
 *
 * A token whose session does not stand is refused. Two settings, read at every request, can say otherwise: with
 * `log` the answer is recorded and the request goes on. Any other value, or none, refuses.
 *  - `CLOUD_CORE_SESSION_CHECK`: phones, and everyone else's website and CLI tokens;
 *  - `CLOUD_CORE_STAFF_SESSION_CHECK`: Organization Admins' website and CLI tokens.
 *
 * Every answer but "open" is one log line (`msg` "session check"), with the account, the session and the token's
 * ID, never the token. Nothing is cached: a session that ends is ended at the next request.
 */

import {createLogger} from "@mentra/cloud-shared"

import {RefreshTokenModel} from "../../models/refresh-token.model"
import {findGrant} from "../oidc/mongo-adapter"
import {currentCaller} from "../request-context"

const logger = createLogger("core").child({service: "session-check"})

/** How long a request waits for the database's answer. */
export const SESSION_CHECK_TIMEOUT_MS = 1_000

/**
 * `open`; `ended` (no such session, or past its end); `other_account` (it belongs to another account, tenant or
 * client); `unnamed` (the token names none); `unavailable` (the database gave no answer in time).
 */
export type SessionAnswer = "open" | "ended" | "other_account" | "unnamed" | "unavailable"
export type SessionCheckKind = "phone" | "web" | "staff"

/** What the request does next: go on, be refused, or be asked to try again (staff, without an answer). */
export type SessionDecision = {outcome: "accept" | "refuse" | "retry"; answer: SessionAnswer}

function enforced(kind: SessionCheckKind): boolean {
  const setting = kind === "staff" ? process.env.CLOUD_CORE_STAFF_SESSION_CHECK : process.env.CLOUD_CORE_SESSION_CHECK
  return setting?.trim().toLowerCase() !== "log"
}

/** A phone's session. Never rejects. */
export async function checkPhoneSession(token: {
  sessionId: string
  mentraUserId: string
  tenantId: string
  jti: string
}): Promise<SessionDecision> {
  const answer = await phoneSessionAnswer(token)
  return decide("phone", answer, {mentraUserId: token.mentraUserId, session: token.sessionId, tokenId: token.jti})
}

/** Whether a phone's session is open, whatever the settings say. Never rejects. */
export function phoneSessionAnswer(token: {
  sessionId: string
  mentraUserId: string
  tenantId: string
}): Promise<SessionAnswer> {
  return answerWithin(async () => {
    const session = await RefreshTokenModel.findOne(
      {sessionId: token.sessionId},
      {_id: 0, mentraUserId: 1, tenantId: 1, expiresAt: 1},
    )
      // A session is written just before its first token is sent: a secondary may not have it yet.
      .read("primary")
      .maxTimeMS(SESSION_CHECK_TIMEOUT_MS)
      .lean()
    if (!session || session.expiresAt.getTime() <= Date.now()) return "ended"
    return session.mentraUserId === token.mentraUserId && session.tenantId === token.tenantId ? "open" : "other_account"
  })
}

/** The grant behind a website's or the CLI's token. Never rejects. */
export async function checkGrant(
  kind: "web" | "staff",
  token: {grantId: string | null; mentraUserId: string; clientId: string; jti: string | null},
): Promise<SessionDecision> {
  const {grantId} = token
  const answer = !grantId
    ? "unnamed"
    : await answerWithin(async () => {
        const grant = await findGrant(grantId, token.mentraUserId)
        if (!grant) return "ended"
        return grant.clientId === token.clientId ? "open" : "other_account"
      })
  return decide(kind, answer, {
    mentraUserId: token.mentraUserId,
    session: grantId,
    tokenId: token.jti,
    clientId: token.clientId,
  })
}

function decide(kind: SessionCheckKind, answer: SessionAnswer, who: Record<string, string | null>): SessionDecision {
  if (answer === "open") return {outcome: "accept", answer}
  const enforce = enforced(kind)
  const outcome = !enforce ? "accept" : answer !== "unavailable" ? "refuse" : kind === "staff" ? "retry" : "accept"
  logger.warn({...who, kind, answer, outcome, mode: enforce ? "enforce" : "log", ...currentCaller()}, "session check")
  return {outcome, answer}
}

/** `ask`'s answer, or `unavailable` when it fails or outlasts the limit. */
async function answerWithin(ask: () => Promise<SessionAnswer>): Promise<SessionAnswer> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<SessionAnswer>(resolve => {
    timer = setTimeout(() => resolve("unavailable"), SESSION_CHECK_TIMEOUT_MS)
  })
  try {
    // The catch is on the lookup itself, so one that fails after the limit is not an unhandled rejection.
    return await Promise.race([ask().catch((): SessionAnswer => "unavailable"), limit])
  } finally {
    clearTimeout(timer)
  }
}
