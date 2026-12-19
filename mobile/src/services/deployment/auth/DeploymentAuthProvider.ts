export interface WorkspaceIdentity {
  deploymentId: string
  issuer: string
  subject: string
  email?: string
  displayName?: string
}

export interface WorkspaceTokenRequest {
  scopes: string[]
  forceRefresh?: boolean
}

/** Who is signing in, so Microsoft's page opens on the right account and company. */
export interface SignInHints {
  /** The work email typed, as Microsoft's `login_hint`. */
  loginHint?: string
  /** Its domain, as Microsoft's `domain_hint`: a federated company goes straight to its own sign-in page. */
  domainHint?: string
}

export interface DeploymentAuthSession {
  identity: WorkspaceIdentity
  accessToken?: string
}

export interface DeploymentAuthProvider {
  getSession(): Promise<DeploymentAuthSession | null>
  signIn(hints?: SignInHints): Promise<DeploymentAuthSession>
  getAccessToken(request: WorkspaceTokenRequest): Promise<string>
  signOut(): Promise<void>
  onStateChange(listener: (session: DeploymentAuthSession | null) => void): () => void
}

/** The app's user id for a Microsoft identity: account settings and Engine's user id both key on it. */
export function microsoftUserId(identity: WorkspaceIdentity): string {
  return `workspace:${identity.deploymentId}:${encodeURIComponent(identity.issuer)}:${identity.subject}`
}
