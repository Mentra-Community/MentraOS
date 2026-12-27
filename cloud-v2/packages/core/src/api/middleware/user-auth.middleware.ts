/**
 * @fileoverview User auth — Mentra access-token middleware.
 *
 * Applied to routes that require an authenticated end-user (mobile client).
 * Reads `Authorization: Bearer <jwt>`, verifies the token via
 * `session.service.verifyAccessToken`, and exposes the identity at
 * `c.var.user` for downstream handlers.
 *
 * Verification covers:
 *   - signature against Mentra's public key
 *   - audience + issuer
 *   - expiry
 *   - revocation blacklist (`revokedJtis`)
 *   - the session it names is still open (`services/account/session-check.ts`)
 *
 * Any failure surfaces as the same `InvalidGrant` error the token endpoints
 * use, translated by the global error handler in `api/app.ts` to the RFC
 * shape. Missing or malformed Authorization headers surface as
 * `InvalidRequest`.
 */

import {createMiddleware} from "hono/factory"
import {InvalidRequest} from "../../types/oauth.types"
import {verifyAccessToken, type VerifiedAccessToken} from "../../services/session.service"
import {noteSession} from "../../services/request-context"
import type {AppEnv} from "../../types/hono.types"

const BEARER_PREFIX = "Bearer "

const phoneAuth = (verify: (token: string) => Promise<VerifiedAccessToken>) => createMiddleware<AppEnv>(async (c, next) => {
  const header = c.req.header("authorization")
  if (!header || !header.startsWith(BEARER_PREFIX)) {
    throw new InvalidRequest("missing or malformed Authorization header")
  }
  const token = header.slice(BEARER_PREFIX.length).trim()
  if (!token) {
    throw new InvalidRequest("Authorization header has empty bearer token")
  }

  const verified = await verify(token)
  noteSession(verified.sessionId)

  c.set("user", {
    mentraUserId: verified.mentraUserId,
    tenantId: verified.tenantId,
    sessionId: verified.sessionId,
    accessTokenJti: verified.jti,
    accessTokenExpiresAt: verified.exp,
    ...(verified.federatedIdentity ? {federatedIdentity: verified.federatedIdentity} : {}),
  })

  await next()
})

/** The gate of every phone route. */
export const userAuth = phoneAuth(token => verifyAccessToken(token))

/** The sign-out route's: a session that has already ended may still be signed out of, so the app's sign-out succeeds. */
export const signOutAuth = phoneAuth(token => verifyAccessToken(token, {signingOut: true}))
