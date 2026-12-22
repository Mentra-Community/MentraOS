/**
 * @fileoverview The sign-in steps of Core's sign-in server (provider
 * interactions), on the issuer's origin. They run inside the provider's own
 * application (`provider.use`), because finishing an interaction needs the
 * provider's interaction cookie and Node's request and response.
 *
 *   GET  /interaction/:uid
 *        Login, hosted Core: 303 to the sign-in page's `/login?interaction=<uid>`;
 *        when this browser's session was a company person's whose hour is over,
 *        straight back to Microsoft for them instead (below), usually silent.
 *        Login, Private Cloud: start the code flow at the customer's identity
 *        provider (rate-limited). A client's `prompt=login` ("Use another
 *        account") asks that provider to let the person choose an account.
 *        Consent: a first-party client is granted without a screen; any other
 *        client goes to the sign-in page's `/consent?interaction=<uid>`.
 *   GET  /interaction/:uid/details
 *        `{prompt, client: {name, packageName, kind}, redirectUri, scopes}` for the sign-in page, and on a login
 *        `companySignIn`: whether it offers work-email sign-in. For an AI client of
 *        the Mentra MCP (`kind: "mcp"`), the screen asks for Read, always, and Write (`services/mcp/grants.ts`).
 *   POST /interaction/:uid/supabase   (hosted)
 *        The sign-in page's hand-off: `{access_token}` of the person's Supabase
 *        session. Core verifies it, resolves `("mentra", sub)`, records the
 *        sign-in, ends that Supabase session and answers `{redirectTo}`, the
 *        provider's own continuation.
 *   POST /interaction/:uid/consent
 *        `{decision: "allow" | "deny", write?}` from the consent screen; `{redirectTo}`. An AI client is allowed Read
 *        over every miniapp the Mentra MCP lists the person, now and later, and Write too when `write` is true.
 *   GET  /interaction/:uid/microsoft?email=   (hosted, with Mentra's Microsoft app)
 *        The sign-in page's "work email" for a company that has connected: start
 *        Microsoft's sign-in (`organizations`, with `login_hint` and `domain_hint`
 *        from the email, which only routes the request), rate-limited.
 *   GET  /interaction/callback/:provider   (Private Cloud)
 *        The customer's identity provider's redirect back; finishes the login.
 *   GET  /interaction/callback/microsoft   (hosted)
 *        Microsoft's redirect back: the code is redeemed with the app's
 *        certificate, the ID token checked (`services/microsoft/tokens.ts`), and
 *        the person signed in as `(entra:<tid>, oid)` if their directory has
 *        connected, in its workspace.
 *
 * Every response is `no-store`. POSTs are same-origin only (`Origin` equal to
 * the issuer's origin, or `Sec-Fetch-Site: same-origin` without one) and
 * rate-limited per IP. Pages show fixed text and never echo request
 * parameters. The only redirect the page is ever given is the provider's
 * continuation for this interaction.
 */

import {createLogger} from "@mentra/cloud-shared"
import type Provider from "oidc-provider"

import {extendProvider} from "../../services/oidc/bridge"
import {findClient} from "../../services/oidc/clients"
import {oidcIssuer} from "../../services/oidc/config"
import {grantableScopes, recordSignIn, saveGrant, saveMcpGrant} from "../../services/oidc/interactions"
import {renderPage} from "../../services/oidc/pages"
import {
  finishUpstreamSignIn,
  upstreamAuthorizationUrl,
  upstreamRedirectUri,
  UpstreamSignInRefused,
} from "../../services/oidc/upstream"
import {
  ConfigurationError,
  findProviderBySourceId,
  signInSource as configuredSignInSource,
  type WebIdentityProvider,
} from "../../services/signin/config"
import {endSupabaseSession, IdentityProviderUnavailableError, verifySupabaseHandoffToken} from "../../services/signin/idp-tokens"
import {consumeLoginTransaction, LOGIN_TRANSACTION_TTL_MS, startLoginTransaction} from "../../services/signin/login-transaction.service"
import {s256} from "../../services/signin/random"
import {findOrCreateUser, isDeletedAccount} from "../../services/user.service"
import {MicrosoftRefused, microsoftAppConfigured, redeemCode, webSignInUrl} from "../../services/microsoft/app"
import {DeletedAccount, DirectoryNotConnected, signInFromDirectory} from "../../services/microsoft/connection.service"
import {emailDomain, isPersonalDomain} from "../../services/microsoft/discovery"
import {directoryOfTenant, MICROSOFT_SOURCE_ID, MicrosoftTokenRefused, verifyWebIdToken} from "../../services/microsoft/tokens"
import {SigninIdentityModel} from "../../models/signin-identity.model"
import {clientIp, isSameOrigin, json, readJsonBody, redirect, withinLimit, type KoaContext} from "./provider-http"

const logger = createLogger("core").child({service: "oidc-interaction"})

const HANDOFF_LIMIT_PER_MINUTE = 30
const UPSTREAM_START_LIMIT_PER_MINUTE = 20
const UPSTREAM_CALLBACK_LIMIT_PER_MINUTE = 30
const CONSENT_LIMIT_PER_MINUTE = 30
const UID = /^[A-Za-z0-9_-]{10,64}$/

function page(ctx: KoaContext, status: number, title: string, text: string): void {
  const rendered = renderPage({title, notice: text})
  ctx.status = status
  ctx.set(rendered.headers)
  ctx.body = rendered.html
}

const expiredPage = (ctx: KoaContext) =>
  page(ctx, 400, "Sign-in expired", "This sign-in has expired or was already used. Start again from the site you were using.")
const refusedPage = (ctx: KoaContext) =>
  page(ctx, 400, "Sign-in did not complete", "Your sign-in could not be completed. Start again from the site you were using.")
const unavailablePage = (ctx: KoaContext) =>
  page(ctx, 503, "Sign-in is unavailable", "The sign-in service could not be reached. Try again in a moment.")
const tooManyPage = (ctx: KoaContext) =>
  page(ctx, 429, "Too many attempts", "Too many sign-in attempts from this network. Wait a minute and try again.")
const notConfiguredPage = (ctx: KoaContext) =>
  page(ctx, 503, "Sign-in is not configured", "Sign-in is not configured on this deployment.")
const notConnectedPage = (ctx: KoaContext) =>
  page(
    ctx,
    403,
    "Your organization hasn't set up Mentra yet",
    "Your organization's Microsoft account can't sign in to Mentra until its IT team connects it. Go back and use a Mentra account, or ask your IT team to connect your organization.",
  )
const personalMicrosoftPage = (ctx: KoaContext) =>
  page(ctx, 400, "That's a personal Microsoft account", "Company sign-in takes a work or school account. Go back and use a Mentra account instead.")

function txCookieName(issuer: string): string {
  return issuer.startsWith("https:") ? "__Host-mentra_signin_tx" : "mentra_signin_tx"
}

/** The identity provider behind this Core's sign-in: Supabase (hosted) or the customer's (Private Cloud); null when neither is configured. */
function signInSource(): WebIdentityProvider | null {
  try {
    return configuredSignInSource()
  } catch (err) {
    if (err instanceof ConfigurationError) return null
    throw err
  }
}

type Details = Awaited<ReturnType<Provider["interactionDetails"]>>

/** The interaction this browser holds for `uid`, or null when it is missing, expired or another one. */
async function interactionFor(provider: Provider, ctx: KoaContext, uid: string): Promise<Details | null> {
  try {
    const details = await provider.interactionDetails(ctx.req, ctx.res)
    return details.uid === uid ? details : null
  } catch {
    return null
  }
}

// --- routes ---------------------------------------------------------------------------

async function showInteraction(provider: Provider, ctx: KoaContext, issuer: string, uid: string): Promise<void> {
  const details = await interactionFor(provider, ctx, uid)
  if (!details) return expiredPage(ctx)
  const clientId = String(details.params.client_id ?? "")
  if (details.prompt.name === "login") {
    const source = signInSource()
    if (!source) return notConfiguredPage(ctx)
    if (source.kind === "supabase") {
      const again = await companySignInAgain(details)
      if (again) return startMicrosoft(provider, ctx, issuer, uid, again)
      return redirect(ctx, `${issuer}/login?interaction=${encodeURIComponent(uid)}`)
    }
    return startUpstream(ctx, issuer, source, uid, String(details.params.prompt ?? "").split(" ").includes("login"))
  }
  if (details.prompt.name === "consent") {
    const client = await findClient(clientId)
    if (client?.firstParty && details.session?.accountId) {
      const grantId = await saveGrant(provider, details.session.accountId, clientId, grantableScopes(details.params.scope))
      const returnTo = await provider.interactionResult(ctx.req, ctx.res, {consent: {grantId}}, {mergeWithLastSubmission: true})
      return redirect(ctx, returnTo)
    }
    return redirect(ctx, `${issuer}/consent?interaction=${encodeURIComponent(uid)}`)
  }
  return refusedPage(ctx)
}

async function describeInteraction(provider: Provider, ctx: KoaContext, uid: string): Promise<void> {
  const details = await interactionFor(provider, ctx, uid)
  if (!details) return json(ctx, 400, {error: "interaction_expired"})
  const client = await findClient(String(details.params.client_id ?? ""))
  if (!client) return json(ctx, 400, {error: "interaction_expired"})
  return json(ctx, 200, {
    prompt: details.prompt.name,
    // `packageName` is set for a miniapp website: the consent screen says whose data the site will reach.
    client: {name: client.name, packageName: client.website?.packageName ?? null, kind: client.kind === "mcp" ? "mcp" : client.website ? "website" : "first_party"},
    // Where the person is sent back to. The provider has already matched it against the client's registration.
    redirectUri: String(details.params.redirect_uri ?? ""),
    scopes: grantableScopes(details.params.scope).split(" ").filter(Boolean),
    // A login on hosted Mentra with Mentra's Microsoft app: the page offers "work email" sign-in (`/interaction/:uid/microsoft`).
    ...(details.prompt.name === "login" ? {companySignIn: microsoftAppConfigured()} : {}),
  })
}

async function supabaseHandoff(provider: Provider, ctx: KoaContext, issuer: string, uid: string, body: Record<string, unknown> | null): Promise<void> {
  if (!isSameOrigin(ctx, issuer)) return json(ctx, 403, {error: "forbidden"})
  const source = signInSource()
  if (source?.kind !== "supabase") return json(ctx, 404, {error: "not_found"})
  if (!(await withinLimit(`oidc-handoff:ip:${clientIp(ctx)}`, HANDOFF_LIMIT_PER_MINUTE))) return json(ctx, 429, {error: "too_many_requests"})
  const accessToken = typeof body?.access_token === "string" ? body.access_token : ""
  if (!accessToken) return json(ctx, 400, {error: "invalid_request"})
  const details = await interactionFor(provider, ctx, uid)
  if (!details || details.prompt.name !== "login") return json(ctx, 400, {error: "interaction_expired"})

  let handoff
  try {
    handoff = await verifySupabaseHandoffToken(accessToken)
  } catch (err) {
    if (err instanceof IdentityProviderUnavailableError) return json(ctx, 503, {error: "temporarily_unavailable"})
    throw err
  }
  if (!handoff) {
    logger.warn("sign-in hand-off refused")
    return json(ctx, 401, {error: "sign_in_refused"})
  }
  const authTime = new Date()
  await recordSignIn({
    mentraUserId: handoff.mentraUserId,
    tenantId: handoff.provider.tenantId,
    sourceId: handoff.provider.sourceId,
    subject: handoff.subject,
    email: handoff.email,
    emailVerified: handoff.emailVerified,
    name: handoff.name,
    authTime,
  })
  // The token has done its job: Core ends that Supabase session, so the page keeps none.
  await endSupabaseSession(handoff.provider.issuer, accessToken)
  const redirectTo = await provider.interactionResult(
    ctx.req,
    ctx.res,
    {login: {accountId: handoff.mentraUserId, ts: Math.floor(authTime.getTime() / 1000)}},
    {mergeWithLastSubmission: false},
  )
  logger.info({mentraUserId: handoff.mentraUserId}, "signed in through the sign-in page")
  return json(ctx, 200, {redirectTo})
}

async function consentDecision(provider: Provider, ctx: KoaContext, issuer: string, uid: string, body: Record<string, unknown> | null): Promise<void> {
  if (!isSameOrigin(ctx, issuer)) return json(ctx, 403, {error: "forbidden"})
  if (!(await withinLimit(`oidc-consent:ip:${clientIp(ctx)}`, CONSENT_LIMIT_PER_MINUTE))) return json(ctx, 429, {error: "too_many_requests"})
  const decision = body?.decision
  if (decision !== "allow" && decision !== "deny") return json(ctx, 400, {error: "invalid_request"})
  const write = body?.write ?? false
  if (typeof write !== "boolean") return json(ctx, 400, {error: "invalid_request", error_description: "write must be true or false"})
  const details = await interactionFor(provider, ctx, uid)
  const accountId = details?.session?.accountId
  if (!details || details.prompt.name !== "consent" || !accountId) return json(ctx, 400, {error: "interaction_expired"})
  const clientId = String(details.params.client_id)
  let result: Record<string, unknown>
  if (decision === "deny") {
    result = {error: "access_denied", error_description: "the person declined"}
  } else if ((await findClient(clientId))?.kind === "mcp") {
    result = {consent: {grantId: await saveMcpGrant(provider, accountId, clientId, grantableScopes(details.params.scope), write)}}
  } else {
    result = {consent: {grantId: await saveGrant(provider, accountId, clientId, grantableScopes(details.params.scope))}}
  }
  const redirectTo = await provider.interactionResult(ctx.req, ctx.res, result, {mergeWithLastSubmission: true})
  return json(ctx, 200, {redirectTo})
}

async function startUpstream(ctx: KoaContext, issuer: string, source: WebIdentityProvider, uid: string, chooseAccount: boolean): Promise<void> {
  if (!(await withinLimit(`oidc-upstream-start:ip:${clientIp(ctx)}`, UPSTREAM_START_LIMIT_PER_MINUTE))) return tooManyPage(ctx)
  let authorizationUrl: URL
  let cookieValue: string
  try {
    const started = await startLoginTransaction("provider", "/", new Date(), {interactionUid: uid})
    cookieValue = started.cookieValue
    authorizationUrl = await upstreamAuthorizationUrl(source, upstreamRedirectUri(issuer, source), {
      state: started.tx.state,
      nonce: started.tx.nonce,
      codeChallenge: s256(started.tx.pkceVerifier),
      chooseAccount,
    })
  } catch (err) {
    logger.error({errorName: (err as Error)?.name}, "could not start the identity provider sign-in")
    return unavailablePage(ctx)
  }
  ctx.cookies.set(txCookieName(issuer), cookieValue, {
    httpOnly: true,
    secure: issuer.startsWith("https:"),
    sameSite: "lax",
    path: "/",
    signed: false,
    maxAge: LOGIN_TRANSACTION_TTL_MS,
    overwrite: true,
  })
  return redirect(ctx, authorizationUrl.href)
}

function microsoftRedirectUri(issuer: string): string {
  return `${issuer}/interaction/callback/${MICROSOFT_SOURCE_ID}`
}

/**
 * The sign-in name (or, for a sign-in recorded without one, the email) to send a company person back to Microsoft
 * with, when this browser's sign-in server session is theirs and has ended (their hour is over,
 * `services/oidc/account.ts`): their sign-in goes back to Microsoft, which knows them and usually answers without a
 * prompt, instead of to Mentra's sign-in page. Null otherwise, and when the site asked to choose another account.
 */
async function companySignInAgain(details: Details): Promise<string | null> {
  const accountId = details.session?.accountId
  if (!accountId || !microsoftAppConfigured() || String(details.params.prompt ?? "").split(" ").includes("login")) return null
  const identity = await SigninIdentityModel.findOne({mentraUserId: accountId}, {tenantId: 1, sourceId: 1, email: 1, signInName: 1}).lean()
  if (!identity || identity.sourceId !== MICROSOFT_SOURCE_ID || !directoryOfTenant(identity.tenantId)) return null
  // Their sign-in name, which Microsoft knows them by: someone without a mailbox has no email. The email for a
  // sign-in recorded before Core kept the name.
  return identity.signInName || identity.email || null
}

/** Hosted Mentra's company sign-in: start Microsoft's sign-in for this interaction. */
async function startMicrosoft(provider: Provider, ctx: KoaContext, issuer: string, uid: string, hint?: string): Promise<void> {
  if (signInSource()?.kind !== "supabase" || !microsoftAppConfigured()) return notConfiguredPage(ctx)
  const details = await interactionFor(provider, ctx, uid)
  if (!details || details.prompt.name !== "login") return expiredPage(ctx)
  if (!(await withinLimit(`oidc-upstream-start:ip:${clientIp(ctx)}`, UPSTREAM_START_LIMIT_PER_MINUTE))) return tooManyPage(ctx)
  const email = (hint ?? (typeof ctx.query.email === "string" ? ctx.query.email : "")).trim().toLowerCase()
  const domain = emailDomain(email)
  let authorizationUrl: URL
  let cookieValue: string
  try {
    const started = await startLoginTransaction("provider", "/", new Date(), {interactionUid: uid})
    cookieValue = started.cookieValue
    authorizationUrl = webSignInUrl({
      redirectUri: microsoftRedirectUri(issuer),
      state: started.tx.state,
      nonce: started.tx.nonce,
      codeChallenge: s256(started.tx.pkceVerifier),
      loginHint: domain && !isPersonalDomain(domain) ? email : null,
      domainHint: domain && !isPersonalDomain(domain) ? domain : null,
      chooseAccount: !domain || String(details.params.prompt ?? "").split(" ").includes("login"),
    })
  } catch (err) {
    logger.error({errorName: (err as Error)?.name}, "could not start the Microsoft sign-in")
    return unavailablePage(ctx)
  }
  ctx.cookies.set(txCookieName(issuer), cookieValue, {
    httpOnly: true,
    secure: issuer.startsWith("https:"),
    sameSite: "lax",
    path: "/",
    signed: false,
    maxAge: LOGIN_TRANSACTION_TTL_MS,
    overwrite: true,
  })
  return redirect(ctx, authorizationUrl.href)
}

/** Microsoft's redirect back to Core's sign-in server: finish the interaction as `(entra:<tid>, oid)`. */
async function microsoftCallback(provider: Provider, ctx: KoaContext, issuer: string): Promise<void> {
  if (!microsoftAppConfigured()) return refusedPage(ctx)
  try {
    if (!(await withinLimit(`oidc-upstream-callback:ip:${clientIp(ctx)}`, UPSTREAM_CALLBACK_LIMIT_PER_MINUTE))) return tooManyPage(ctx)
    const cookieValue = ctx.cookies.get(txCookieName(issuer), {signed: false})
    const state = typeof ctx.query.state === "string" ? ctx.query.state : ""
    const tx = cookieValue && state ? await consumeLoginTransaction(cookieValue, state) : null
    ctx.cookies.set(txCookieName(issuer), null, {path: "/", secure: issuer.startsWith("https:"), signed: false, overwrite: true})
    if (!tx || tx.portal !== "provider" || !tx.interactionUid) return expiredPage(ctx)
    const code = typeof ctx.query.code === "string" ? ctx.query.code : ""
    if (!code) return refusedPage(ctx)
    const idToken = await redeemCode({code, redirectUri: microsoftRedirectUri(issuer), codeVerifier: tx.pkceVerifier})
    const person = await verifyWebIdToken(idToken, tx.nonce)
    const interaction = await provider.Interaction.find(tx.interactionUid)
    if (!interaction) return expiredPage(ctx)
    const authTime = new Date()
    const {mentraUserId} = await signInFromDirectory(person, {authTime, atWebsite: true})
    interaction.result = {login: {accountId: mentraUserId, ts: Math.floor(authTime.getTime() / 1000)}}
    await interaction.save(interaction.exp - Math.floor(Date.now() / 1000))
    logger.info({mentraUserId, tid: person.tid}, "signed in with Microsoft")
    return redirect(ctx, new URL(interaction.returnTo, issuer).href)
  } catch (err) {
    if (err instanceof DirectoryNotConnected) return notConnectedPage(ctx)
    if (err instanceof MicrosoftTokenRefused && err.message === "a personal Microsoft account") return personalMicrosoftPage(ctx)
    if (err instanceof MicrosoftRefused || err instanceof MicrosoftTokenRefused || err instanceof DeletedAccount) {
      logger.warn({reason: (err as Error).message}, "Microsoft sign-in refused")
      return refusedPage(ctx)
    }
    if (err instanceof IdentityProviderUnavailableError) return unavailablePage(ctx)
    logger.error({errorName: (err as Error)?.name}, "Microsoft sign-in failed")
    return unavailablePage(ctx)
  }
}

async function upstreamCallback(provider: Provider, ctx: KoaContext, issuer: string, sourceId: string): Promise<void> {
  if (sourceId === MICROSOFT_SOURCE_ID && microsoftAppConfigured()) return microsoftCallback(provider, ctx, issuer)
  const source = findProviderBySourceId(sourceId)
  if (!source || source.kind !== "oidc_provider" || !source.browser) return refusedPage(ctx)
  try {
    if (!(await withinLimit(`oidc-upstream-callback:ip:${clientIp(ctx)}`, UPSTREAM_CALLBACK_LIMIT_PER_MINUTE))) return tooManyPage(ctx)
    const cookieValue = ctx.cookies.get(txCookieName(issuer), {signed: false})
    const state = typeof ctx.query.state === "string" ? ctx.query.state : ""
    const tx = cookieValue && state ? await consumeLoginTransaction(cookieValue, state) : null
    ctx.cookies.set(txCookieName(issuer), null, {path: "/", secure: issuer.startsWith("https:"), signed: false, overwrite: true})
    if (!tx || tx.portal !== "provider" || !tx.interactionUid) return expiredPage(ctx)

    // The callback Core verifies is its configured redirect URI with the query the provider sent.
    const callbackUrl = new URL(upstreamRedirectUri(issuer, source))
    callbackUrl.search = new URL(ctx.originalUrl, issuer).search
    const identity = await finishUpstreamSignIn(source, callbackUrl, tx)
    const user = await findOrCreateUser({tenantId: source.tenantId, tenantUserId: identity.subject})
    if (isDeletedAccount(user)) return refusedPage(ctx)

    // This browser started this sign-in from the interaction (the transaction cookie and its state prove it),
    // so the interaction is finished here; its own cookie is scoped to the interaction's path.
    const interaction = await provider.Interaction.find(tx.interactionUid)
    if (!interaction) return expiredPage(ctx)
    const authTime = new Date()
    await recordSignIn({
      mentraUserId: user.mentraUserId,
      tenantId: source.tenantId,
      sourceId: source.sourceId,
      subject: identity.subject,
      email: identity.email,
      emailVerified: identity.emailVerified,
      name: identity.name,
      authTime,
    })
    interaction.result = {login: {accountId: user.mentraUserId, ts: Math.floor(authTime.getTime() / 1000)}}
    await interaction.save(interaction.exp - Math.floor(Date.now() / 1000))
    logger.info({mentraUserId: user.mentraUserId, tenantId: source.tenantId}, "signed in through the identity provider")
    return redirect(ctx, new URL(interaction.returnTo, issuer).href)
  } catch (err) {
    if (err instanceof UpstreamSignInRefused) {
      logger.warn({reason: err.message}, "identity provider sign-in refused")
      return refusedPage(ctx)
    }
    logger.error({errorName: (err as Error)?.name}, "identity provider sign-in failed")
    return unavailablePage(ctx)
  }
}

/** Mount the sign-in steps on a provider. */
export function installInteractionRoutes(provider: Provider): void {
  provider.use(async (ctx, next) => {
    if (!ctx.path.startsWith("/interaction/")) return next()
    const issuer = oidcIssuer()
    if (!issuer) return json(ctx, 404, {error: "not_found"})
    const parts = ctx.path.split("/").slice(2)
    try {
      if (parts[0] === "callback" && parts.length === 2 && ctx.method === "GET") {
        return await upstreamCallback(provider, ctx, issuer, decodeURIComponent(parts[1]!))
      }
      const uid = parts[0] ?? ""
      if (!UID.test(uid)) return json(ctx, 404, {error: "not_found"})
      if (parts.length === 1 && ctx.method === "GET") return await showInteraction(provider, ctx, issuer, uid)
      if (parts.length === 2 && parts[1] === "details" && ctx.method === "GET") return await describeInteraction(provider, ctx, uid)
      if (parts.length === 2 && parts[1] === "microsoft" && ctx.method === "GET") return await startMicrosoft(provider, ctx, issuer, uid)
      if (ctx.method === "POST" && parts.length === 2 && (parts[1] === "supabase" || parts[1] === "consent")) {
        // The body is read in full before anything else, so every answer leaves the connection clean.
        const body = await readJsonBody(ctx.req)
        if (parts[1] === "supabase") return await supabaseHandoff(provider, ctx, issuer, uid, body)
        return await consentDecision(provider, ctx, issuer, uid, body)
      }
      return json(ctx, 404, {error: "not_found"})
    } catch (err) {
      logger.error({errorName: (err as Error)?.name}, "sign-in step failed")
      return ctx.method === "GET" ? unavailablePage(ctx) : json(ctx, 503, {error: "temporarily_unavailable"})
    }
  })
}

extendProvider(installInteractionRoutes)
