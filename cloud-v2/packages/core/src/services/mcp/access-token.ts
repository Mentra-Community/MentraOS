/**
 * @fileoverview The caller behind a Mentra MCP request: an AI client's access token from Core's sign-in server, and the
 * grant it was issued under.
 *
 * `mcpCaller` accepts a token only when all of these hold:
 * - the header is `alg` EdDSA, `typ` `at+jwt` and `kid` `mentra-oidc-1`, and Core's own key verifies it;
 * - `iss` is this Core's issuer and `aud` is the Mentra MCP (`mcpResource()`: its own origin, or `<issuer>/mcp`): a token for Core's API, a phone's,
 *   a miniapp's or a website's never passes;
 * - `client_id` is a registered AI client that hasn't expired;
 * - the person exists, isn't deleted, and wasn't signed out everywhere after the token was issued;
 * - its grant (`mentra_grant`) still exists, is the person's and the client's: revoking it under Connected apps stops
 *   the next call, though the token itself lives an hour.
 */

import * as jose from "jose"

import {loadAccount} from "../oidc/account"
import {findClient} from "../oidc/clients"
import {mcpResource, oidcIssuer} from "../oidc/config"
import {OIDC_TOKEN_ALG, OIDC_TOKEN_KID, oidcVerificationKey} from "../oidc/keys"
import {noteSession} from "../request-context"
import {findGrant} from "../oidc/mongo-adapter"
import type {McpCaller} from "./catalog"
import {grantedAccessOf} from "./grants"

const ACCESS_TOKEN_TYP = "at+jwt"
const CLOCK_TOLERANCE_SEC = 30

function stringClaim(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 256 ? value : null
}

/** The caller a bearer token stands for, or null for any token the Mentra MCP doesn't accept. */
export async function mcpCaller(token: string, now = new Date()): Promise<McpCaller | null> {
  const issuer = oidcIssuer()
  const audience = mcpResource()
  if (!issuer || !audience || !token) return null
  let header: jose.ProtectedHeaderParameters
  try {
    header = jose.decodeProtectedHeader(token)
  } catch {
    return null
  }
  const typ: unknown = header.typ
  if (header.alg !== OIDC_TOKEN_ALG || header.kid !== OIDC_TOKEN_KID || typeof typ !== "string" || typ.toLowerCase() !== ACCESS_TOKEN_TYP) return null
  let payload: jose.JWTPayload
  try {
    ;({payload} = await jose.jwtVerify(token, await oidcVerificationKey(), {
      issuer,
      audience,
      algorithms: [OIDC_TOKEN_ALG],
      typ: ACCESS_TOKEN_TYP,
      clockTolerance: CLOCK_TOLERANCE_SEC,
      currentDate: now,
      requiredClaims: ["sub", "iat", "exp", "client_id", "mentra_grant"],
    }))
  } catch {
    return null
  }
  const subject = stringClaim(payload.sub)
  const clientId = stringClaim(payload.client_id)
  const grantId = stringClaim(payload.mentra_grant)
  if (!subject || !clientId || !grantId || typeof payload.iat !== "number") return null
  const client = await findClient(clientId)
  if (client?.kind !== "mcp") return null
  const identity = await loadAccount(subject, payload.iat)
  if (!identity) return null
  const grant = await findGrant(grantId, subject)
  if (!grant || grant.clientId !== clientId) return null
  noteSession(grantId)
  return {
    mentraUserId: subject,
    tenantId: identity.tenantId,
    clientId,
    grantId,
    access: grantedAccessOf(grant.resources[audience] ?? []),
  }
}
