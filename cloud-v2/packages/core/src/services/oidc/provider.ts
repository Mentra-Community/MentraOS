/**
 * @fileoverview Core's sign-in server: an OpenID Connect provider on panva's
 * `oidc-provider` (pinned exactly in package.json).
 *
 * Profile:
 * - Issuer `CLOUD_CORE_OIDC_ISSUER`; every endpoint is a fixed path under it
 *   (`config.ts`). Discovery names Core's key set as `jwks_uri`.
 * - The authorization code flow only, with S256 PKCE required for every client
 *   and exact redirect URIs. No implicit or hybrid flow, no device or
 *   client-credentials grant, no PAR or DPoP. The provider's own dynamic
 *   registration is off: AI clients of the Mentra MCP register through Core
 *   (`mcp-clients.service.ts`), and discovery names that endpoint.
 * - AI clients get access tokens for the Mentra MCP alone (`aud` `mcpResource()`,
 *   never for Core's API), and every other client the reverse. An AI client's
 *   consent screen runs at every authorization, so a person can add or remove
 *   miniapps each time they connect.
 * - Every access token names the grant it was issued under (`mentra_grant`).
 * - Refresh tokens go to clients registered for them (Mentra Console
 *   and the CLI). They rotate; reusing a spent one fails and ends its grant.
 *   They do not end with the sign-in site's session.
 * - A company person (`entra:<tid>`, signed in with Microsoft) is accepted
 *   for an hour after that sign-in (`account.ts`), as on the phone: the
 *   session then asks for a new sign-in, which goes straight back to
 *   Microsoft (`interaction.api.ts`), usually without a prompt. Their refresh
 *   tokens are refused, as the phone's are: the site signs in again.
 * - Access tokens are JWTs for Core's API (`aud` `urn:mentra:core`, `typ`
 *   `at+jwt`) and carry `client_id`; ID tokens carry the client in `aud` and
 *   the person's `email`, `email_verified` and `name`. Both are signed with
 *   Core's key under `kid` `mentra-oidc-1`.
 * - `sub` is the person's `mentraUserId`. `findAccount` refuses a deleted
 *   account, one blocked in Supabase (when tokens are issued or refreshed), a
 *   sign-in from before the person's `webSignInsRevokedAt`, and a
 *   person whose sign-in source is no longer configured.
 * - Revocation and RP-initiated logout (end-session) are on. Userinfo is
 *   served by Core itself (`api/oidc/oidc.api.ts`), because the library's
 *   userinfo refuses JWT access tokens.
 * - End-session from a registered client that names a registered
 *   `post_logout_redirect_uri` (the portals' sign-out) signs the person out
 *   of the sign-in server at once and returns them there; the page only
 *   submits itself. A request that names no client or no return address (a
 *   bare link, the sign-in site's `/signout`) asks the person to confirm.
 * - The provider's own cookies are signed with `CLOUD_CORE_OIDC_COOKIE_KEYS`,
 *   `__Host-`/`__Secure-` prefixed on HTTPS, and authenticate nothing outside
 *   the provider.
 */

import {createLogger} from "@mentra/cloud-shared"
import type {KoaContextWithOIDC} from "oidc-provider"
import Provider, {errors, interactionPolicy} from "oidc-provider"

import {directoryOfTenant} from "../microsoft/tokens"
import {isBlockedAccount} from "../account/blocked-account"
import {loadAccount} from "./account"
import {findClient} from "./clients"
import {isMcpClientId} from "./mcp-clients.service"
import {CORE_API_RESOURCE, GRANTABLE_SCOPES, MCP_REGISTRATION_PATH, MCP_SCOPE, mcpResource, OIDC_ROUTES, OIDC_SCOPES} from "./config"
import {OIDC_TOKEN_ALG, oidcSigningJwk} from "./keys"
import {listGrants, MongoAdapter} from "./mongo-adapter"
import {cspOrigin, renderPage} from "./pages"

const logger = createLogger("core").child({service: "oidc-provider"})

const ACCESS_TOKEN_TTL_SEC = 60 * 60
const ID_TOKEN_TTL_SEC = 60 * 60
const AUTHORIZATION_CODE_TTL_SEC = 60
const INTERACTION_TTL_SEC = 60 * 60
const SESSION_TTL_SEC = 14 * 24 * 60 * 60
const GRANT_TTL_SEC = 30 * 24 * 60 * 60
const REFRESH_TOKEN_TTL_SEC = 30 * 24 * 60 * 60

export interface ProviderSettings {
  issuer: string
  cookieKeys: string[]
}

function authTimeOf(ctx: KoaContextWithOIDC | undefined, token: unknown): number | undefined {
  const fromToken = (token as {authTime?: unknown} | undefined)?.authTime
  if (typeof fromToken === "number") return fromToken
  const session = ctx?.oidc?.session as {authTime?: () => number | undefined} | undefined
  return session?.authTime?.()
}

function isRefreshGrant(ctx: KoaContextWithOIDC | undefined): boolean {
  return ctx?.oidc?.route === "token" && ctx.oidc.params?.grant_type === "refresh_token"
}

const ERROR_TEXT: Record<string, string> = {
  invalid_client: "This site is not registered to sign in with Mentra.",
  invalid_redirect_uri: "This site is not registered to sign in with Mentra.",
  invalid_request: "The sign-in request was not valid. Start again from the site you were using.",
  session_not_found: "This sign-in has expired. Start again from the site you were using.",
}

/**
 * The end-session page for a signed-in person. `form` is the provider's
 * `op.logoutForm` (its XSRF token); its button signs the person out of the
 * whole sign-in server session (`logout=yes`).
 *
 * The provider has already checked that a named client is registered and
 * that its `post_logout_redirect_uri` is one the client registered. When the
 * request names both, a registered site is signing the person out and asks to
 * have them back: the page submits itself, and the button is only the
 * fallback when script does not run. Otherwise (a bare link, which anyone can
 * send) it asks the person to confirm.
 */
export function logoutPage(ctx: KoaContextWithOIDC, form: string) {
  const returnTo = typeof ctx.oidc.params?.post_logout_redirect_uri === "string" ? ctx.oidc.params.post_logout_redirect_uri : undefined
  const returnOrigin = ctx.oidc.client && returnTo ? cspOrigin(returnTo) : null
  if (returnOrigin) {
    return renderPage({
      title: "Signing you out…",
      bodyHtml: `${form}<div class="stack"><button class="button button-primary" id="auto-submit" type="submit" form="op.logoutForm" name="logout" value="yes">Sign out</button></div>`,
      autoSubmit: {redirectsTo: returnOrigin},
    })
  }
  return renderPage({
    title: "Sign out of Mentra?",
    paragraphs: ["You will need to sign in again the next time a Mentra site asks. Sites where you are signed in stay signed in until you sign out of them."],
    bodyHtml: `${form}<div class="stack"><button class="button button-primary" type="submit" form="op.logoutForm" name="logout" value="yes" autofocus>Sign out</button><a class="button button-secondary" href="/">Stay signed in</a></div>`,
  })
}


/**
 * The grant for this authorization.
 *  - A grant this browser's session already holds for the client is reused.
 *  - A first-party client is granted the scopes it asked for without a consent screen.
 *  - A miniapp website is granted them without a screen only when the person has already allowed that
 *    website everything it asks for now, in any browser: consent is the person's, not the browser's. Each
 *    sign-in gets a grant of its own, so one ending (a replayed refresh token) leaves the others.
 *  - Otherwise there is no grant, and the consent prompt runs.
 */
export async function grantForAuthorization(ctx: KoaContextWithOIDC) {
  const {oidc} = ctx
  const clientId = oidc.client!.clientId
  const consented = (oidc.result?.consent as {grantId?: string} | undefined)?.grantId
  // An AI client's grant comes only from this authorization's consent screen, where the person chooses Read or Read/Write.
  if (isMcpClientId(clientId)) return consented ? ((await oidc.provider.Grant.find(consented)) ?? undefined) : undefined
  const existingId = consented || oidc.session!.grantIdFor(clientId)
  if (existingId) {
    const existing = await oidc.provider.Grant.find(existingId)
    if (existing) return existing
  }
  const accountId = oidc.session?.accountId
  const client = await findClient(clientId)
  if (!client || !accountId) return undefined
  const requested = String(oidc.params?.scope ?? "")
    .split(" ")
    .filter(scope => GRANTABLE_SCOPES.has(scope))
  if (!client.firstParty) {
    const allowed = new Set((await listGrants(accountId, clientId)).flatMap(grant => grant.scopes))
    if (allowed.size === 0 || !requested.every(scope => allowed.has(scope))) return undefined
  }
  const grant = new oidc.provider.Grant({accountId, clientId})
  if (requested.length) {
    grant.addOIDCScope(requested.join(" "))
    grant.addResourceScope(CORE_API_RESOURCE, requested.join(" "))
  }
  await grant.save()
  return grant
}

/**
 * Whether ending a token ends its grant as well.
 *
 * A website's grants are also the record of what the person allowed it (`grantForAuthorization` reads them
 * to skip the consent screen). A site that revokes its refresh token is signing the person out, not taking
 * their consent back, so the grant is kept: the provider still ends every token issued under it, and the
 * grant stays until the person revokes the site under Connected apps or it expires.
 *
 * It is kept whatever other grants exist. Keeping only the last one would mean deciding from a count that two
 * sign-outs at the same moment could both read before either had removed anything, and then both would go.
 * A browser that signs in again reuses its grant, so what is left behind is one small record for each
 * browser the person used, for the grant's lifetime.
 *
 * Everything else is the provider's default: a replayed refresh token or a signed-out session ends the grant,
 * revoking an access token never does, and first-party clients, which need no consent, are unchanged.
 */
export async function revokeGrantWithToken(ctx: KoaContextWithOIDC): Promise<boolean> {
  if (ctx.oidc.route !== "revocation") return true
  if (ctx.oidc.entities.AccessToken) return false
  const clientId = ctx.oidc.client?.clientId
  const client = clientId ? await findClient(clientId) : undefined
  return !client || client.firstParty
}

/** The provider's configuration (exported for tests that inspect it). */
export async function providerConfiguration(settings: ProviderSettings) {
  const policy = interactionPolicy.base()
  // A provider session whose person Core no longer accepts (revoked, deleted, source removed) asks for a new sign-in.
  policy.get("login")!.checks.add(
    new interactionPolicy.Check("account_unavailable", "the signed-in person is no longer accepted", ctx =>
      ctx.oidc.session?.accountId && !ctx.oidc.account ? interactionPolicy.Check.REQUEST_PROMPT : interactionPolicy.Check.NO_NEED_TO_PROMPT,
    ),
  )
  const secure = settings.issuer.startsWith("https:")

  return {
    adapter: MongoAdapter,
    clients: [],
    clientDefaults: {
      grant_types: ["authorization_code"],
      id_token_signed_response_alg: OIDC_TOKEN_ALG,
      response_types: ["code"],
      token_endpoint_auth_method: "client_secret_post",
    },
    clientAuthMethods: ["client_secret_post", "none"],
    responseTypes: ["code"],
    pkce: {required: () => true},
    allowOmittingSingleRegisteredRedirectUri: false,
    conformIdTokenClaims: false,
    claims: {openid: ["sub"], email: ["email", "email_verified"], profile: ["name"]},
    scopes: [...OIDC_SCOPES],
    jwks: {keys: [await oidcSigningJwk()]},
    enabledJWA: {idTokenSigningAlgValues: [OIDC_TOKEN_ALG]},
    cookies: {
      keys: settings.cookieKeys,
      names: secure
        ? {session: "__Host-mentra_oidc_session", interaction: "__Secure-mentra_oidc_interaction", resume: "__Secure-mentra_oidc_resume"}
        : {session: "mentra_oidc_session", interaction: "mentra_oidc_interaction", resume: "mentra_oidc_resume"},
      long: {httpOnly: true, sameSite: "lax", signed: true},
      short: {httpOnly: true, sameSite: "lax", signed: true},
    },
    routes: {...OIDC_ROUTES},
    discovery: {
      userinfo_endpoint: `${settings.issuer}${OIDC_ROUTES.userinfo}`,
      registration_endpoint: `${settings.issuer}${MCP_REGISTRATION_PATH}`,
    },
    features: {
      devInteractions: {enabled: false},
      dPoP: {enabled: false},
      pushedAuthorizationRequests: {enabled: false},
      registration: {enabled: false},
      registrationManagement: {enabled: false},
      clientCredentials: {enabled: false},
      deviceFlow: {enabled: false},
      introspection: {enabled: false},
      // Core serves userinfo itself, for its JWT access tokens.
      userinfo: {enabled: false},
      revocation: {
        enabled: true,
        // A client revokes only its own tokens.
        allowedPolicy: async (_ctx: unknown, client: {clientId: string}, token: {clientId?: string}) => token.clientId === client.clientId,
      },
      rpInitiatedLogout: {
        enabled: true,
        logoutSource: async (ctx: KoaContextWithOIDC, form: string) => {
          const page = logoutPage(ctx, form)
          ctx.set(page.headers)
          ctx.body = page.html
        },
        postLogoutSuccessSource: async (ctx: KoaContextWithOIDC) => {
          const page = renderPage({
            title: "Signed out of Mentra",
            paragraphs: ["You are signed out of your Mentra account on this browser. You can close this tab."],
          })
          ctx.set(page.headers)
          ctx.body = page.html
        },
      },
      resourceIndicators: {
        enabled: true,
        // An AI client's tokens are for the Mentra MCP, everyone else's for Core's API.
        defaultResource: async (_ctx: unknown, client: {clientId: string}) =>
          isMcpClientId(client.clientId) ? mcpResource()! : CORE_API_RESOURCE,
        useGrantedResource: async () => true,
        getResourceServerInfo: async (_ctx: unknown, resource: string, client: {clientId: string}) => {
          const mcp = isMcpClientId(client.clientId)
          if (mcp && resource === mcpResource()) {
            return {
              scope: MCP_SCOPE,
              audience: resource,
              accessTokenFormat: "jwt",
              accessTokenTTL: ACCESS_TOKEN_TTL_SEC,
              jwt: {sign: {alg: OIDC_TOKEN_ALG}},
            }
          }
          if (mcp || resource !== CORE_API_RESOURCE) throw new errors.InvalidTarget()
          return {
            scope: "openid email profile",
            audience: CORE_API_RESOURCE,
            accessTokenFormat: "jwt",
            accessTokenTTL: ACCESS_TOKEN_TTL_SEC,
            jwt: {sign: {alg: OIDC_TOKEN_ALG}},
          }
        },
      },
    },
    loadExistingGrant: grantForAuthorization,
    revokeGrantPolicy: revokeGrantWithToken,
    rotateRefreshToken: true,
    issueRefreshToken: async (_ctx: unknown, client: {grantTypeAllowed(type: string): boolean}) => client.grantTypeAllowed("refresh_token"),
    // Refresh tokens outlive the sign-in site's session: signing out there leaves every site and the CLI signed in.
    expiresWithSession: async () => false,
    extraTokenClaims: async (_ctx: unknown, token: {clientId?: string; grantId?: string}) => {
      if (!token.clientId) return undefined
      // The Mentra MCP reads the grant at every call: what the person allowed, and whether they still do. Core's API
      // reads it to know whether the sign-in still stands.
      return {client_id: token.clientId, ...(token.grantId ? {mentra_grant: token.grantId} : {})}
    },
    findAccount: async (ctx: KoaContextWithOIDC, sub: string, token?: unknown) => {
      const identity = await loadAccount(sub, authTimeOf(ctx, token))
      if (!identity) return undefined
      // Asked only at the token endpoint, for a code and for every refresh: not at each use of a token.
      if (ctx?.oidc?.route === "token") {
        const {tenantId, subject} = identity
        if (await isBlockedAccount({mentraUserId: sub, tenantId, supabaseUserId: subject})) return undefined
      }
      // A company person's sign-in renews only through Microsoft, never with a refresh token (invalid_grant).
      if (isRefreshGrant(ctx) && directoryOfTenant(identity.tenantId)) return undefined
      return {
        accountId: sub,
        claims: async () => ({
          sub,
          email: identity.email ?? undefined,
          email_verified: identity.email ? identity.emailVerified : undefined,
          name: identity.name ?? undefined,
        }),
      }
    },
    interactions: {
      policy,
      url: async (_ctx: unknown, interaction: {uid: string}) => `/interaction/${interaction.uid}`,
    },
    ttl: {
      AccessToken: ACCESS_TOKEN_TTL_SEC,
      AuthorizationCode: AUTHORIZATION_CODE_TTL_SEC,
      IdToken: ID_TOKEN_TTL_SEC,
      Interaction: INTERACTION_TTL_SEC,
      Session: SESSION_TTL_SEC,
      Grant: GRANT_TTL_SEC,
      RefreshToken: REFRESH_TOKEN_TTL_SEC,
    },
    renderError: async (ctx: KoaContextWithOIDC, out: {error?: string}) => {
      const page = renderPage({
        title: "Sign-in did not complete",
        notice: ERROR_TEXT[out.error ?? ""] ?? "Something went wrong. Start again from the site you were using.",
      })
      ctx.set(page.headers)
      ctx.body = page.html
    },
  }
}

/** Build the provider. Its Koa app runs on Core's internal listener (`bridge.ts`). */
export async function createOidcProvider(settings: ProviderSettings): Promise<Provider> {
  const configuration = await providerConfiguration(settings)
  // The configuration's shape is checked by oidc-provider at construction.
  const provider = new Provider(settings.issuer, configuration as never)
  // Core's bridge sets Host and X-Forwarded-Proto from the configured issuer, never from the client.
  provider.proxy = true
  // Errors are reported through Core's logger without request details; Koa's own stderr logging is off.
  provider.app.silent = true
  provider.on("server_error", (_ctx: unknown, err: Error) => logger.error({errorName: err?.name}, "sign-in server error"))
  return provider
}
