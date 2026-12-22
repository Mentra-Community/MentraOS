/**
 * @fileoverview Mentra's multitenant Microsoft app, as Core uses it: one app
 * registration that every company's Microsoft directory approves when it
 * connects (`deploy/azure/hosted-app/register.ts` registers it).
 *
 * Configuration (Doppler `cloud-v2`):
 *   CLOUD_CORE_MICROSOFT_APP_CLIENT_ID    the app's client ID; unset turns Microsoft sign-in off
 *   CLOUD_CORE_MICROSOFT_APP_CERTIFICATE  its certificate, PEM, as uploaded to the app registration
 *   CLOUD_CORE_MICROSOFT_APP_PRIVATE_KEY  the certificate's private key, PEM (PKCS#8)
 *
 * Core is a confidential client of the app with the certificate alone
 * (`private_key_jwt`, RFC 7523): no client secret exists. Every request to
 * Microsoft's token endpoint carries a fresh client assertion
 * (`@mentra/cloud-shared/client-certificate`, which a Private Cloud's sign-in
 * and Runtime's Graph app use too).
 *
 * Core gets two kinds of token here:
 *   - an app token (client credentials) for the app in one directory, whose
 *     `roles` say what that directory's admin approved: the `Connect` role is
 *     the proof that an admin connected the directory (`connect.service.ts`);
 *   - a person's tokens from a website sign-in's authorization code
 *     (`redeemCode`), verified by `tokens.ts`.
 */

import {COMPANY_INTUNE_PERMISSION, INTUNE_MAM_APP_ID} from "@mentra/cloud-protocol/company-sign-in"
import {ClientCertificateError, clientAssertionFields, loadClientCertificate, resetClientCertificates, type ClientCertificate} from "@mentra/cloud-shared/client-certificate"

import {ConfigurationError} from "../signin/config"
import {IdentityProviderUnavailableError} from "../signin/idp-tokens"

/** Microsoft's sign-in host for the commercial cloud; the only one Mentra's app is registered in. */
export const MICROSOFT_LOGIN_ORIGIN = "https://login.microsoftonline.com"
/** Microsoft's signing keys for every directory's v2.0 tokens. */
export const MICROSOFT_JWKS_URL = `${MICROSOFT_LOGIN_ORIGIN}/common/discovery/v2.0/keys`
/** The scope the Mentra App asks Microsoft for; a phone token without it is not for Mentra. */
export const SESSION_SCOPE = "mentra.session"
/** The app role an admin grants by approving Mentra for their directory. */
export const CONNECT_ROLE = "Connect"
/** The website sign-in's scopes: the person's identity only. */
export const WEB_SIGNIN_SCOPES = "openid profile email"

const REQUEST_TIMEOUT_MS = 10_000

export interface MicrosoftApp {
  clientId: string
  credential: ClientCertificate
}

function clean(value: string | undefined): string {
  return (value ?? "").trim()
}

/** Whether Mentra's Microsoft app is configured on this Core (hosted Mentra). */
export function microsoftAppConfigured(): boolean {
  return clean(process.env.CLOUD_CORE_MICROSOFT_APP_CLIENT_ID) !== ""
}

/** The app's client ID, or null when Microsoft sign-in is off here. */
export function microsoftClientId(): string | null {
  return clean(process.env.CLOUD_CORE_MICROSOFT_APP_CLIENT_ID) || null
}

/** The configured app. Throws ConfigurationError when it is incomplete. */
export function microsoftApp(): MicrosoftApp {
  const clientId = clean(process.env.CLOUD_CORE_MICROSOFT_APP_CLIENT_ID)
  const certificate = clean(process.env.CLOUD_CORE_MICROSOFT_APP_CERTIFICATE)
  const privateKey = clean(process.env.CLOUD_CORE_MICROSOFT_APP_PRIVATE_KEY)
  if (!clientId) throw new ConfigurationError("CLOUD_CORE_MICROSOFT_APP_CLIENT_ID is not set")
  if (!certificate) throw new ConfigurationError("CLOUD_CORE_MICROSOFT_APP_CERTIFICATE is not set")
  if (!privateKey) throw new ConfigurationError("CLOUD_CORE_MICROSOFT_APP_PRIVATE_KEY is not set")
  try {
    return {clientId, credential: loadClientCertificate({certificate, privateKey}, "CLOUD_CORE_MICROSOFT_APP_CERTIFICATE and _PRIVATE_KEY")}
  } catch (err) {
    if (err instanceof ClientCertificateError) throw new ConfigurationError(err.message)
    throw err
  }
}

/** Forget the parsed app (tests, and a changed configuration). */
export function resetMicrosoftApp(): void {
  resetClientCertificates()
}

/** A directory ID: Microsoft's tenant IDs are GUIDs. */
export function isDirectoryId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
}

/** The token endpoint for a directory, or for `organizations` (any work or school directory). */
export function tokenEndpoint(tenant: string): string {
  return `${MICROSOFT_LOGIN_ORIGIN}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`
}

/** The authorization endpoint for a directory, or for `organizations`. */
export function authorizationEndpoint(tenant: string): string {
  return `${MICROSOFT_LOGIN_ORIGIN}/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize`
}

/** The v2.0 issuer of a directory's tokens. */
export function directoryIssuer(tid: string): string {
  return `${MICROSOFT_LOGIN_ORIGIN}/${tid}/v2.0`
}

/** Microsoft refused the request (a protocol error), as opposed to being unreachable. */
export class MicrosoftRefused extends Error {
  override name = "MicrosoftRefused"
  constructor(
    message: string,
    /** Microsoft's `error`, e.g. `invalid_grant`, `unauthorized_client`. */
    readonly error: string | null,
    /** The AADSTS codes in Microsoft's answer, e.g. [700016] for an app unknown in the directory. */
    readonly codes: number[],
  ) {
    super(message)
  }
}

async function postToken(tenant: string, form: Record<string, string>): Promise<Record<string, unknown>> {
  const app = microsoftApp()
  const body = new URLSearchParams({...form, ...(await clientAssertionFields({clientId: app.clientId, tokenEndpoint: tokenEndpoint(tenant), credential: app.credential}))})
  let response: Response
  try {
    response = await fetch(tokenEndpoint(tenant), {
      method: "POST",
      headers: {"content-type": "application/x-www-form-urlencoded", accept: "application/json"},
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch {
    throw new IdentityProviderUnavailableError("Microsoft's token endpoint could not be reached")
  }
  let payload: Record<string, unknown> = {}
  try {
    payload = (await response.json()) as Record<string, unknown>
  } catch {
    // A body that isn't JSON is answered by its status below.
  }
  if (response.status >= 500) throw new IdentityProviderUnavailableError(`Microsoft's token endpoint answered ${response.status}`)
  if (!response.ok) {
    const codes = Array.isArray(payload.error_codes) ? payload.error_codes.filter((c): c is number => typeof c === "number") : []
    throw new MicrosoftRefused(
      `Microsoft refused the token request (${response.status})`,
      typeof payload.error === "string" ? payload.error : null,
      codes,
    )
  }
  return payload
}

/** An app token for Mentra's own app in directory `tid`: `api://<clientId>/.default`, so its `roles` are the app's own. */
export async function ownAppToken(tid: string): Promise<string> {
  if (!isDirectoryId(tid)) throw new MicrosoftRefused("not a directory ID", "invalid_request", [])
  const payload = await postToken(tid, {grant_type: "client_credentials", scope: `api://${microsoftApp().clientId}/.default`})
  const token = payload.access_token
  if (typeof token !== "string" || !token) throw new MicrosoftRefused("no access token in Microsoft's answer", null, [])
  return token
}

/** Redeem a website sign-in's authorization code (PKCE) at the `organizations` endpoint. Returns the ID token. */
export async function redeemCode(args: {code: string; redirectUri: string; codeVerifier: string}): Promise<string> {
  const payload = await postToken("organizations", {
    grant_type: "authorization_code",
    code: args.code,
    redirect_uri: args.redirectUri,
    code_verifier: args.codeVerifier,
    scope: WEB_SIGNIN_SCOPES,
  })
  const idToken = payload.id_token
  if (typeof idToken !== "string" || !idToken) throw new MicrosoftRefused("no ID token in Microsoft's answer", null, [])
  return idToken
}

/**
 * Microsoft's authorization URL for a website sign-in at `organizations`: code flow, S256 PKCE, `nonce`, `state`,
 * `response_mode=query`. `loginHint` and `domainHint` route the person to their own directory's sign-in and fill in
 * their address; `chooseAccount` asks for Microsoft's account picker.
 */
export function webSignInUrl(args: {
  redirectUri: string
  state: string
  nonce: string
  codeChallenge: string
  loginHint?: string | null
  domainHint?: string | null
  chooseAccount?: boolean
}): URL {
  const url = new URL(authorizationEndpoint("organizations"))
  url.searchParams.set("client_id", microsoftApp().clientId)
  url.searchParams.set("response_type", "code")
  url.searchParams.set("response_mode", "query")
  url.searchParams.set("redirect_uri", args.redirectUri)
  url.searchParams.set("scope", WEB_SIGNIN_SCOPES)
  url.searchParams.set("state", args.state)
  url.searchParams.set("nonce", args.nonce)
  url.searchParams.set("code_challenge", args.codeChallenge)
  url.searchParams.set("code_challenge_method", "S256")
  if (args.loginHint) url.searchParams.set("login_hint", args.loginHint)
  if (args.domainHint) url.searchParams.set("domain_hint", args.domainHint)
  if (args.chooseAccount) url.searchParams.set("prompt", "select_account")
  return url
}

/**
 * Microsoft's admin approval page for Mentra's app in the admin's directory: it grants every permission on the app
 * registration, the `Connect` role included, for the whole directory. The answer comes back to `redirectUri` with
 * `state`; its `tenant` and `admin_consent` are never trusted (the app token's `roles` are).
 */
export function adminConsentUrl(args: {tid: string; redirectUri: string; state: string}): URL {
  const url = new URL(`${MICROSOFT_LOGIN_ORIGIN}/${encodeURIComponent(args.tid)}/adminconsent`)
  url.searchParams.set("client_id", microsoftApp().clientId)
  url.searchParams.set("redirect_uri", args.redirectUri)
  url.searchParams.set("state", args.state)
  return url
}

const INTUNE_SCOPE = `${INTUNE_MAM_APP_ID}/${COMPANY_INTUNE_PERMISSION}`

/**
 * Microsoft's admin approval page for the Intune permission alone. The v2.0 page asks for the `scope` it is given, not
 * for what the app registration lists, so only a company that uses Intune is ever asked. The answer comes back to
 * `redirectUri` as `adminConsentUrl`'s does.
 */
export function intuneConsentUrl(args: {tid: string; redirectUri: string; state: string}): URL {
  const url = new URL(`${MICROSOFT_LOGIN_ORIGIN}/${encodeURIComponent(args.tid)}/v2.0/adminconsent`)
  url.searchParams.set("client_id", microsoftApp().clientId)
  url.searchParams.set("scope", INTUNE_SCOPE)
  url.searchParams.set("redirect_uri", args.redirectUri)
  url.searchParams.set("state", args.state)
  return url
}

/**
 * Asks Microsoft whether directory `tid` has approved the Intune permission: a sign-in for that permission with
 * `prompt=none`, so Microsoft shows no page and answers at once, with a code when it is approved and `consent_required`
 * when it isn't. Core never redeems the code, so it never holds a token for Intune.
 */
export function intuneCheckUrl(args: {tid: string; redirectUri: string; state: string; nonce: string; codeChallenge: string; loginHint: string | null}): URL {
  const url = new URL(authorizationEndpoint(args.tid))
  url.searchParams.set("client_id", microsoftApp().clientId)
  url.searchParams.set("response_type", "code")
  url.searchParams.set("response_mode", "query")
  url.searchParams.set("redirect_uri", args.redirectUri)
  url.searchParams.set("scope", INTUNE_SCOPE)
  url.searchParams.set("state", args.state)
  url.searchParams.set("nonce", args.nonce)
  url.searchParams.set("code_challenge", args.codeChallenge)
  url.searchParams.set("code_challenge_method", "S256")
  url.searchParams.set("prompt", "none")
  if (args.loginHint) url.searchParams.set("login_hint", args.loginHint)
  return url
}
