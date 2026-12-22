import EntraAuth, {
  type EntraAccount,
  type EntraConfiguration,
  type EntraSignInHints,
  type EntraTokenResult,
} from "@mentra/entra-auth"

import {microsoftSource} from "@/services/deployment/authSources"
import type {DeploymentManifest, MicrosoftEntraAuthConfig} from "@/services/deployment/types"
import {
  SignInChangedError,
  type DeploymentAuthProvider,
  type DeploymentAuthSession,
  type SignInHints,
  type WorkspaceIdentity,
  type WorkspaceTokenRequest,
} from "./DeploymentAuthProvider"

interface NativeEntraAuth {
  getAccount(configuration: EntraConfiguration): Promise<EntraAccount | null>
  signIn(configuration: EntraConfiguration, scopes: string[], hints?: EntraSignInHints): Promise<EntraTokenResult>
  acquireToken(configuration: EntraConfiguration, scopes: string[], forceRefresh?: boolean): Promise<EntraTokenResult>
  signOut(configuration: EntraConfiguration): Promise<void>
}

/**
 * Whether a token request failed because the person's directory hasn't approved the scopes: Microsoft's
 * AADSTS65001 (no consent), 65004 (consent declined), 90094 or 90095 (an admin has to approve). `entra-auth` reports
 * these as `ENTRA_CONSENT_REQUIRED`; the message check covers a build of it that predates that code.
 */
export function isMicrosoftConsentRequired(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const {code, message} = error as {code?: unknown; message?: unknown}
  if (code === "ENTRA_CONSENT_REQUIRED") return true
  return typeof message === "string" && /\bAADSTS(65001|65004|90094|90095)\b|consent_required/i.test(message)
}

/** Authorities that take any work account (Mentra's multitenant app) rather than one directory's. */
const MULTITENANT_AUTHORITIES = new Set(["organizations", "common"])

/**
 * Core ends a session from a Microsoft token when the token expires, or an hour after Microsoft issued it if that is
 * sooner, and refuses a token with under five minutes of that left. A session token closer to it than this is
 * replaced with a fresh one from MSAL before Core sees it.
 */
const MIN_SESSION_TOKEN_LIFETIME_MS = 10 * 60_000
const SESSION_FROM_TOKEN_MAX_MS = 60 * 60_000

/** How long a session from this Microsoft token would last at Core, from now. */
export function sessionTokenTimeLeft(token: Pick<EntraTokenResult, "accessToken" | "expiresAt">, now = Date.now()) {
  const issuedAt = jwtIssuedAt(token.accessToken)
  const end =
    issuedAt === null ? token.expiresAt : Math.min(token.expiresAt, issuedAt * 1000 + SESSION_FROM_TOKEN_MAX_MS)
  return end - now
}

/** The token's `iat`, in seconds, if it is a JWT that has one. Unverified: Core verifies it. */
function jwtIssuedAt(token: string): number | null {
  const payload = token.split(".")[1]
  if (!payload) return null
  try {
    const base64 = payload.replace(/-/g, "+").replace(/_/g, "/")
    const claims = JSON.parse(atob(base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "="))) as {
      iat?: unknown
    }
    return typeof claims.iat === "number" && Number.isFinite(claims.iat) ? claims.iat : null
  } catch {
    return null
  }
}

/**
 * The Microsoft sign-in source of a deployment: a Private Cloud's own tenant, or, for hosted Mentra's company
 * sign-in, Mentra's multitenant app at the `organizations` authority. One MSAL setup (`@mentra/entra-auth`) for both.
 */
export class MicrosoftEntraDeploymentAuthProvider implements DeploymentAuthProvider {
  private readonly listeners = new Set<(session: DeploymentAuthSession | null) => void>()
  private readonly auth: MicrosoftEntraAuthConfig
  private readonly native: NativeEntraAuth

  constructor(
    private readonly deployment: {manifest: DeploymentManifest},
    native: NativeEntraAuth | null = EntraAuth,
  ) {
    const auth = microsoftSource(deployment.manifest)
    if (!auth) throw new Error("MicrosoftEntraDeploymentAuthProvider requires microsoft-entra auth")
    if (!native) throw new Error("Microsoft Entra authentication is unavailable in this Mentra App build")
    this.auth = auth
    this.native = native
  }

  async getSession(): Promise<DeploymentAuthSession | null> {
    const account = await this.native.getAccount(this.configuration())
    if (!account) return null
    try {
      const token = await this.native.acquireToken(this.configuration(), this.auth.sessionScopes, false)
      return this.session(token, token.accessToken)
    } catch {
      // The cached account is still useful for showing the correct workspace
      // sign-in screen. An interactive request will satisfy MFA or Conditional
      // Access when silent acquisition cannot.
      return this.session(account)
    }
  }

  async signIn(hints?: SignInHints): Promise<DeploymentAuthSession> {
    const nativeHints: EntraSignInHints = {
      ...(hints?.loginHint ? {loginHint: hints.loginHint} : {}),
      ...(hints?.domainHint ? {domainHint: hints.domainHint} : {}),
      ...(hints?.prompt ? {prompt: hints.prompt} : {}),
    }
    const result = await this.native.signIn(this.configuration(), this.auth.sessionScopes, nativeHints)
    const session = this.session(result, result.accessToken)
    this.emit(session)
    return session
  }

  /**
   * Mint a workspace access token for one declared scope set.
   *
   * The ACS Teams scope set is the only native-meeting capability the app can
   * exercise today, so it is the enforcement point for
   * `features.nativeMeetings`: a workspace that turns the feature off cannot
   * obtain a Teams token even though its manifest still declares the scopes.
   */
  async getAccessToken(request: WorkspaceTokenRequest): Promise<string> {
    const scopes = request.scopes.length > 0 ? request.scopes : this.auth.sessionScopes
    const uniqueScopes = new Set(scopes)
    const matches = (declared: string[]) =>
      declared.length > 0 && uniqueScopes.size === scopes.length && scopes.every((scope) => declared.includes(scope))
    if (matches(this.auth.teamsScopes) && !this.deployment.manifest.features.nativeMeetings) {
      throw new Error("Native meetings are disabled by this deployment")
    }
    if (
      !matches(this.auth.sessionScopes) &&
      !matches(this.auth.teamsScopes) &&
      !matches(this.auth.directoryScopes ?? [])
    ) {
      throw new Error("Requested Microsoft scopes are not declared by this organization")
    }
    let result = await this.native.acquireToken(this.configuration(), scopes, request.forceRefresh)
    // MSAL hands back its cached token until it expires, but Core refuses one near the end of its session.
    if (
      !request.forceRefresh &&
      matches(this.auth.sessionScopes) &&
      sessionTokenTimeLeft(result) < MIN_SESSION_TOKEN_LIFETIME_MS
    ) {
      const minutesLeft = (token: EntraTokenResult) => Math.round(sessionTokenTimeLeft(token) / 60_000)
      console.log(
        `ENTRA: the cached token has ${minutesLeft(result)} min of Core's session left; asking for a fresh one`,
      )
      result = await this.native.acquireToken(this.configuration(), scopes, true)
      console.log(`ENTRA: the fresh token has ${minutesLeft(result)} min of Core's session left`)
    }
    return result.accessToken
  }

  async confirmSignIn(): Promise<string> {
    const account = await this.native.getAccount(this.configuration())
    if (!account) throw new Error("No Microsoft account is signed in")
    const result = await this.native.signIn(this.configuration(), this.auth.sessionScopes, {
      ...(account.username ? {loginHint: account.username} : {}),
      prompt: "login",
    })
    // MSAL keeps only the account that signed in, so another one has replaced the person's sign-in on this phone:
    // the caller signs out.
    if (result.subject !== account.subject || result.tenantId !== account.tenantId) throw new SignInChangedError()
    return result.accessToken
  }

  async signOut(): Promise<void> {
    try {
      await this.native.signOut(this.configuration())
    } finally {
      // The local session ends even when MSAL can't clear its cache.
      this.emit(null)
    }
  }

  onStateChange(listener: (session: DeploymentAuthSession | null) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private configuration(): EntraConfiguration {
    return {authorityUrl: this.auth.authorityUrl, clientId: this.auth.clientId}
  }

  private session(account: EntraAccount, accessToken?: string): DeploymentAuthSession {
    return {
      identity: this.identity(account),
      ...(accessToken ? {accessToken} : {}),
    }
  }

  private identity(account: EntraAccount): WorkspaceIdentity {
    return {
      deploymentId: this.deployment.manifest.deploymentId,
      issuer: this.issuer(account),
      subject: account.subject,
      ...(account.username ? {email: account.username} : {}),
      ...(account.displayName ? {displayName: account.displayName} : {}),
    }
  }

  /**
   * A one-directory authority is the issuer, as it always was (Private Cloud identities stay the same). At a
   * multitenant authority the person's own directory is: Microsoft's issuer for it.
   */
  private issuer(account: EntraAccount): string {
    const authority = this.auth.authorityUrl.replace(/\/$/, "")
    const tenant = new URL(authority).pathname.split("/").filter(Boolean)[0] ?? ""
    if (!MULTITENANT_AUTHORITIES.has(tenant.toLowerCase())) return authority
    if (!account.tenantId) throw new Error("Microsoft returned an account without its directory")
    return `${new URL(authority).origin}/${account.tenantId}/v2.0`
  }

  private emit(session: DeploymentAuthSession | null): void {
    for (const listener of this.listeners) listener(session)
  }
}
