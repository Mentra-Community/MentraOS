/**
 * @fileoverview The sign-in steps of Core's sign-in server (provider
 * interactions), on the issuer's origin. They run inside the provider's own
 * application (`provider.use`), because finishing an interaction needs the
 * provider's interaction cookie and Node's request and response.
 *
 *   GET  /interaction/:uid
 *        Login, hosted Core: 303 to the sign-in page's `/login?interaction=<uid>`;
 *        when this browser's session was a company person's whose hour is over,
 *        straight back to Microsoft for them instead (`companySignInAgain`), usually silent;
 *        and when a Mentra site names a connected company's work email (`login_hint`),
 *        straight to Microsoft for that one (`namedCompanyAccount`).
 *        Login, Private Cloud: start the code flow at the customer's identity
 *        provider (rate-limited). A client's `prompt=login` ("Use another
 *        account") asks that provider to let the person choose an account, and so
 *        does `?account=choose`, the same button on the pages below, which goes on
 *        with this sign-in and so to the site it is for.
 *        Consent: a first-party client is granted without a screen; any other
 *        client goes to the sign-in page's `/consent?interaction=<uid>`.
 *   GET  /interaction/:uid/details
 *        `{prompt, client: {name, packageName, kind}, redirectUri, scopes}` for the sign-in page, and on a login
 *        `companySignIn`: whether it offers work-email sign-in, and `companyNotConnected`: this browser was signed in
 *        with a company that is no longer connected (`{domain, connectUrl}`), else null. For an AI client of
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
 * parameters (a company's domain is from Microsoft's checked token), and each
 * has a button that goes on: this sign-in with another account or another try,
 * or the portal once the sign-in is gone. The only redirect the page is
 * ever given is the provider's continuation for this interaction.
 */

import {createLogger} from "@mentra/cloud-shared"
import type Provider from "oidc-provider"

import {extendProvider} from "../../services/oidc/bridge"
import {findClient} from "../../services/oidc/clients"
import {oidcIssuer} from "../../services/oidc/config"
import {grantableScopes, recordSignIn, saveGrant, saveMcpGrant} from "../../services/oidc/interactions"
import {htmlEscape, renderPage} from "../../services/oidc/pages"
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
import {portalSite} from "../../services/signin/portal-signin.service"
import {s256} from "../../services/signin/random"
import {findOrCreateUser, isDeletedAccount} from "../../services/user.service"
import {MicrosoftRefused, microsoftAppConfigured, redeemCode, webSignInUrl} from "../../services/microsoft/app"
import {DeletedAccount, DirectoryNotConnected, signInFromDirectory} from "../../services/microsoft/connection.service"
import {isDirectoryConnected} from "../../services/microsoft/directory-access"
import {emailDomain, isPersonalDomain} from "../../services/microsoft/discovery"
import {connectUrl, findCompany} from "../../services/microsoft/find-company.service"
import {
  directoryOfTenant,
  displayAddress,
  MICROSOFT_SOURCE_ID,
  type MicrosoftPerson,
  MicrosoftTokenRefused,
  verifyWebIdToken,
} from "../../services/microsoft/tokens"
import {SigninIdentityModel} from "../../models/signin-identity.model"
import {clientIp, isSameOrigin, json, readJsonBody, redirect, withinLimit, type KoaContext} from "./provider-http"

const logger = createLogger("core").child({service: "oidc-interaction"})

const HANDOFF_LIMIT_PER_MINUTE = 30
const UPSTREAM_START_LIMIT_PER_MINUTE = 20
const UPSTREAM_CALLBACK_LIMIT_PER_MINUTE = 30
const CONSENT_LIMIT_PER_MINUTE = 30
const UID = /^[A-Za-z0-9_-]{10,64}$/

interface Action {
  label: string
  href: string
}

/** A fixed-text page with its ways forward as buttons, the first one the main one. */
function page(ctx: KoaContext, status: number, title: string, text: string, actions: Action[] = []): void {
  const buttons = actions.map(
    ({label, href}, i) => `<a class="button ${i === 0 ? "button-primary" : "button-secondary"}" href="${htmlEscape(href)}">${htmlEscape(label)}</a>`,
  )
  const rendered = renderPage({title, paragraphs: [text], ...(buttons.length ? {bodyHtml: `<div class="stack">${buttons.join("")}</div>`} : {})})
  ctx.status = status
  ctx.set(rendered.headers)
  ctx.body = rendered.html
}

/** Go on with sign-in `uid` as someone else, for the same site. */
const useAnotherAccount = (uid: string): Action => ({label: "Use another account", href: `/interaction/${encodeURIComponent(uid)}?account=choose`})
const tryAgain = (uid: string): Action => ({label: "Try again", href: `/interaction/${encodeURIComponent(uid)}`})
/** Where to go once the sign-in, and with it the site it was for, is gone: Mentra Portal, or a Private Cloud's admin portal. */
function startOver(): Action[] {
  const portal = portalSite("portal")
  const site = portal ?? portalSite("admin")
  return site ? [{label: portal ? "Go to Mentra Portal" : "Go to Mentra Admin", href: `${site.origin}/`}] : []
}

// `uid` is the sign-in under way, or null when it isn't known.
const expiredPage = (ctx: KoaContext) =>
  page(ctx, 400, "Sign-in expired", "Go back to the site you were using and sign in again.", startOver())
const refusedPage = (ctx: KoaContext, uid: string | null) =>
  page(ctx, 400, "Sign-in did not complete", "We couldn't sign you in with that account.", uid ? [useAnotherAccount(uid)] : startOver())
const unavailablePage = (ctx: KoaContext, uid: string | null) =>
  page(ctx, 503, "Sign-in is unavailable", "Try again in a moment.", uid ? [tryAgain(uid), useAnotherAccount(uid)] : startOver())
const tooManyPage = (ctx: KoaContext, uid: string | null) =>
  page(ctx, 429, "Too many attempts", "Wait a minute, then try again.", uid ? [tryAgain(uid), useAnotherAccount(uid)] : startOver())
const notConfiguredPage = (ctx: KoaContext) =>
  page(ctx, 503, "Sign-in is not configured", "Sign-in is not configured on this deployment.")
/** `address` is the person's own, from Microsoft's token: its domain names the company, and the connect page starts with it. */
function notConnectedPage(ctx: KoaContext, uid: string, address: string | null): void {
  const connect = connectUrl(address)
  page(
    ctx,
    403,
    `${emailDomain(address) ?? "Your organization"} isn't connected to Mentra`,
    "Use another account, or connect it if you're an IT admin.",
    [useAnotherAccount(uid), ...(connect ? [{label: "Connect your organization", href: connect}] : [])],
  )
}
const personalMicrosoftPage = (ctx: KoaContext, uid: string) =>
  page(ctx, 400, "That's a personal Microsoft account", "Use a work or school account, or a Mentra account.", [useAnotherAccount(uid)])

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
    const anotherAccount = ctx.query.account === "choose"
    if (source.kind === "supabase") {
      // "Use another account" never goes straight to Microsoft, whoever the session or the site names.
      const account = anotherAccount ? null : ((await companySignInAgain(ctx, issuer, details)) ?? (await namedCompanyAccount(details)))
      if (account) return startMicrosoft(provider, ctx, issuer, uid, account)
      return redirect(ctx, `${issuer}/login?interaction=${encodeURIComponent(uid)}`)
    }
    return startUpstream(ctx, issuer, source, uid, anotherAccount || asksToChooseAccount(details))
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
  return refusedPage(ctx, null)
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
    ...(details.prompt.name === "login"
      ? {companySignIn: microsoftAppConfigured(), companyNotConnected: await disconnectedCompany(details)}
      : {}),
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
  if (!(await withinLimit(`oidc-upstream-start:ip:${clientIp(ctx)}`, UPSTREAM_START_LIMIT_PER_MINUTE))) return tooManyPage(ctx, uid)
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
    return unavailablePage(ctx, uid)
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

/** The site asked for the person to sign in again, as whoever they choose ("Use another account"). */
const asksToChooseAccount = (details: Details): boolean => String(details.params.prompt ?? "").split(" ").includes("login")

/**
 * The company person this browser's sign-in server session is, or was until it ended: their directory, and the sign-in
 * name Microsoft knows them by (someone without a mailbox has no email), or the email for a sign-in recorded before Core
 * kept the name. Null for anyone else, and for someone who deleted their Mentra data, whose sign-in record is gone.
 */
async function companySession(details: Details): Promise<{tid: string; address: string | null} | null> {
  const accountId = details.session?.accountId
  if (!accountId || !microsoftAppConfigured()) return null
  const identity = await SigninIdentityModel.findOne({mentraUserId: accountId}, {tenantId: 1, sourceId: 1, email: 1, signInName: 1}).lean()
  const tid = identity?.sourceId === MICROSOFT_SOURCE_ID ? directoryOfTenant(identity.tenantId) : null
  return tid ? {tid, address: identity!.signInName || identity!.email || null} : null
}

/**
 * The address to send a company person back to Microsoft with, when their session has ended (their hour is over,
 * `services/oidc/account.ts`): Microsoft knows them and usually answers without a prompt, instead of Mentra's sign-in
 * page. Null when the site asked to choose another account, and when Microsoft wouldn't get them in, since every site
 * they open would send them there again:
 *   - their directory isn't connected (the page says so, `disconnectedCompany`);
 *   - their last trip to Microsoft never came back, so this browser still holds its transaction: Microsoft keeps
 *     someone their company disabled, or didn't assign to Mentra, on an error page of its own.
 */
async function companySignInAgain(ctx: KoaContext, issuer: string, details: Details): Promise<string | null> {
  if (asksToChooseAccount(details)) return null
  const company = await companySession(details)
  if (!company?.address || ctx.cookies.get(txCookieName(issuer), {signed: false})) return null
  return (await isDirectoryConnected(company.tid)) ? company.address : null
}

/**
 * For the sign-in page: this browser was signed in with a company that isn't connected any more, which is why the
 * person is asked to sign in. Null otherwise, and for someone who asked to use another account.
 */
async function disconnectedCompany(details: Details): Promise<{domain: string | null; connectUrl: string | null} | null> {
  if (asksToChooseAccount(details)) return null
  const company = await companySession(details)
  if (!company || (await isDirectoryConnected(company.tid))) return null
  return {domain: emailDomain(company.address), connectUrl: connectUrl(company.address)}
}

/**
 * The work email one of Mentra's own sites asked to sign in with (`login_hint`: the Portal's connect page, for a company
 * that has connected already), so the person doesn't type it again. Null for an email of no connected company, which
 * gets the sign-in page as usual, and for anyone else's site: there the person chooses how to sign in.
 */
async function namedCompanyAccount(details: Details): Promise<string | null> {
  const hint = typeof details.params.login_hint === "string" ? details.params.login_hint : ""
  if (!hint || !microsoftAppConfigured()) return null
  if (!(await findClient(String(details.params.client_id ?? "")))?.firstParty) return null
  return (await findCompany(hint)).result === "connected" ? hint : null
}

/**
 * Hosted Mentra's company sign-in: start Microsoft's sign-in for this interaction, for `hint` when Core knows the
 * account already, else for the email typed on the sign-in page.
 */
async function startMicrosoft(provider: Provider, ctx: KoaContext, issuer: string, uid: string, hint?: string): Promise<void> {
  if (signInSource()?.kind !== "supabase" || !microsoftAppConfigured()) return notConfiguredPage(ctx)
  const details = await interactionFor(provider, ctx, uid)
  if (!details || details.prompt.name !== "login") return expiredPage(ctx)
  if (!(await withinLimit(`oidc-upstream-start:ip:${clientIp(ctx)}`, UPSTREAM_START_LIMIT_PER_MINUTE))) return tooManyPage(ctx, uid)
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
      // A known account needs no picker, even when the site asked for another one than this browser's.
      chooseAccount: !domain || (!hint && asksToChooseAccount(details)),
    })
  } catch (err) {
    logger.error({errorName: (err as Error)?.name}, "could not start the Microsoft sign-in")
    return unavailablePage(ctx, uid)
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
  if (!microsoftAppConfigured()) return refusedPage(ctx, null)
  // The sign-in this answers, once its transaction says which: the pages go on with it.
  let uid: string | null = null
  let person: MicrosoftPerson | undefined
  try {
    if (!(await withinLimit(`oidc-upstream-callback:ip:${clientIp(ctx)}`, UPSTREAM_CALLBACK_LIMIT_PER_MINUTE))) return tooManyPage(ctx, uid)
    const cookieValue = ctx.cookies.get(txCookieName(issuer), {signed: false})
    const state = typeof ctx.query.state === "string" ? ctx.query.state : ""
    const tx = cookieValue && state ? await consumeLoginTransaction(cookieValue, state) : null
    ctx.cookies.set(txCookieName(issuer), null, {path: "/", secure: issuer.startsWith("https:"), signed: false, overwrite: true})
    if (!tx || tx.portal !== "provider" || !tx.interactionUid) return expiredPage(ctx)
    uid = tx.interactionUid
    const code = typeof ctx.query.code === "string" ? ctx.query.code : ""
    if (!code) return refusedPage(ctx, uid)
    const idToken = await redeemCode({code, redirectUri: microsoftRedirectUri(issuer), codeVerifier: tx.pkceVerifier})
    person = await verifyWebIdToken(idToken, tx.nonce)
    const interaction = await provider.Interaction.find(tx.interactionUid)
    if (!interaction) return expiredPage(ctx)
    const authTime = new Date()
    const {mentraUserId} = await signInFromDirectory(person, {authTime, atWebsite: true})
    interaction.result = {login: {accountId: mentraUserId, ts: Math.floor(authTime.getTime() / 1000)}}
    await interaction.save(interaction.exp - Math.floor(Date.now() / 1000))
    logger.info({mentraUserId, tid: person.tid}, "signed in with Microsoft")
    return redirect(ctx, new URL(interaction.returnTo, issuer).href)
  } catch (err) {
    if (uid && err instanceof DirectoryNotConnected) return notConnectedPage(ctx, uid, person ? displayAddress(person) : null)
    if (uid && err instanceof MicrosoftTokenRefused && err.message === "a personal Microsoft account") return personalMicrosoftPage(ctx, uid)
    if (err instanceof MicrosoftRefused || err instanceof MicrosoftTokenRefused || err instanceof DeletedAccount) {
      logger.warn({reason: (err as Error).message}, "Microsoft sign-in refused")
      return refusedPage(ctx, uid)
    }
    if (err instanceof IdentityProviderUnavailableError) return unavailablePage(ctx, uid)
    logger.error({errorName: (err as Error)?.name}, "Microsoft sign-in failed")
    return unavailablePage(ctx, uid)
  }
}

async function upstreamCallback(provider: Provider, ctx: KoaContext, issuer: string, sourceId: string): Promise<void> {
  if (sourceId === MICROSOFT_SOURCE_ID && microsoftAppConfigured()) return microsoftCallback(provider, ctx, issuer)
  const source = findProviderBySourceId(sourceId)
  if (!source || source.kind !== "oidc_provider" || !source.browser) return refusedPage(ctx, null)
  // The sign-in this answers, once its transaction says which: the pages go on with it.
  let uid: string | null = null
  try {
    if (!(await withinLimit(`oidc-upstream-callback:ip:${clientIp(ctx)}`, UPSTREAM_CALLBACK_LIMIT_PER_MINUTE))) return tooManyPage(ctx, uid)
    const cookieValue = ctx.cookies.get(txCookieName(issuer), {signed: false})
    const state = typeof ctx.query.state === "string" ? ctx.query.state : ""
    const tx = cookieValue && state ? await consumeLoginTransaction(cookieValue, state) : null
    ctx.cookies.set(txCookieName(issuer), null, {path: "/", secure: issuer.startsWith("https:"), signed: false, overwrite: true})
    if (!tx || tx.portal !== "provider" || !tx.interactionUid) return expiredPage(ctx)
    uid = tx.interactionUid

    // The callback Core verifies is its configured redirect URI with the query the provider sent.
    const callbackUrl = new URL(upstreamRedirectUri(issuer, source))
    callbackUrl.search = new URL(ctx.originalUrl, issuer).search
    const identity = await finishUpstreamSignIn(source, callbackUrl, tx)
    const user = await findOrCreateUser({tenantId: source.tenantId, tenantUserId: identity.subject})
    if (isDeletedAccount(user)) return refusedPage(ctx, uid)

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
      return refusedPage(ctx, uid)
    }
    logger.error({errorName: (err as Error)?.name}, "identity provider sign-in failed")
    return unavailablePage(ctx, uid)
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
      return ctx.method === "GET" ? unavailablePage(ctx, null) : json(ctx, 503, {error: "temporarily_unavailable"})
    }
  })
}

extendProvider(installInteractionRoutes)
