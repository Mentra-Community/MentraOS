import {NativeModule, requireOptionalNativeModule} from "expo"

export interface EntraConfiguration {
  authorityUrl: string
  clientId: string
}

/** Sent with an interactive sign-in only: Microsoft's `login_hint` and `domain_hint`. */
export interface EntraSignInHints {
  loginHint?: string
  domainHint?: string
}

export interface EntraAccount {
  accountId: string
  subject: string
  tenantId: string
  username: string | null
  displayName: string | null
}

export interface EntraTokenResult extends EntraAccount {
  accessToken: string
  expiresAt: number
  scopes: string[]
}

/**
 * Managed app configuration for company sign-in, set by the company's device management: Android's app
 * restrictions, iOS's `com.apple.configuration.managed`. Every field is absent when nothing is set.
 */
export interface ManagedSignInConfiguration {
  /** The person's work email (Intune fills in `{{UserPrincipalName}}`): treated as if they had typed it. */
  workEmail?: string
  /** A Private Cloud's organization address: the app opens on that organization. */
  organizationAddress?: string
  /** Offer only company sign-in, not Mentra accounts. */
  hidePersonalSignIn?: boolean
}

declare class MentraEntraAuthModule extends NativeModule {
  getManagedSignInConfiguration(): Promise<ManagedSignInConfiguration>
  getAccount(configuration: EntraConfiguration): Promise<EntraAccount | null>
  signIn(configuration: EntraConfiguration, scopes: string[], hints?: EntraSignInHints): Promise<EntraTokenResult>
  acquireToken(configuration: EntraConfiguration, scopes: string[], forceRefresh?: boolean): Promise<EntraTokenResult>
  signOut(configuration: EntraConfiguration): Promise<void>
}

export default requireOptionalNativeModule<MentraEntraAuthModule>("MentraEntraAuth")
