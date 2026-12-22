import {NativeModule, requireOptionalNativeModule} from "expo"

export interface EntraConfiguration {
  authorityUrl: string
  clientId: string
}

/** Sent with an interactive sign-in only: Microsoft's `login_hint`, `domain_hint` and `prompt`. */
export interface EntraSignInHints {
  loginHint?: string
  domainHint?: string
  /** `login`: Microsoft asks the person to sign in again, even with an account signed in, to confirm it's them. */
  prompt?: "login"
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

/** Intune app protection for the signed-in Microsoft account. */
export interface AppProtection {
  /** Whether this build has Microsoft's Intune App SDK. */
  sdk: boolean
  /** Whether the company manages the app for this account with an app protection policy. */
  managed: boolean
  /**
   * The account's enrollment, or null. On Android as Microsoft names it (`ENROLLMENT_SUCCEEDED`, `NOT_LICENSED`...); on
   * iOS `enrolled`, or the number of the SDK's last result since the app started (`IntuneMAMEnrollmentStatusCode`).
   */
  enrollment: string | null
  /** Whether Company Portal, through which Intune applies policy on Android, is on the phone. False on iOS. */
  companyPortal: boolean
}

declare class MentraEntraAuthModule extends NativeModule {
  getManagedSignInConfiguration(): Promise<ManagedSignInConfiguration>
  getAccount(configuration: EntraConfiguration): Promise<EntraAccount | null>
  signIn(configuration: EntraConfiguration, scopes: string[], hints?: EntraSignInHints): Promise<EntraTokenResult>
  acquireToken(configuration: EntraConfiguration, scopes: string[], forceRefresh?: boolean): Promise<EntraTokenResult>
  signOut(configuration: EntraConfiguration): Promise<void>
  getAppProtection(configuration: EntraConfiguration): Promise<AppProtection>
  /** False when the company's policy keeps work data out of the photo library. */
  isSaveToPhotoLibraryAllowed(): Promise<boolean>
  /**
   * False when the company's policy keeps files from `location` out of the app ("Open data into org documents"):
   * `files`, the phone's own storage; `camera`, the phone's camera.
   */
  isOpenFromAllowed(location: "files" | "camera"): Promise<boolean>
  /** Microsoft's message for a save, an open or a share the policy blocked. */
  showSharingBlockedDialog(): Promise<void>
}

export default requireOptionalNativeModule<MentraEntraAuthModule>("MentraEntraAuth")
