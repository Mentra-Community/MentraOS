export interface MentraAccountAuthConfig {
  mode: "mentra-account"
}

export interface MicrosoftEntraAuthConfig {
  mode: "microsoft-entra"
  authorityUrl: string
  clientId: string
  sessionScopes: string[]
  teamsScopes: string[]
  /**
   * Microsoft Graph scopes for the person's work directory and presence (`session.contacts`). Absent or empty: the
   * Mentra App searches no directory.
   */
  directoryScopes?: string[]
}

/** One way to sign in to a deployment. */
export type DeploymentAuthConfig = MentraAccountAuthConfig | MicrosoftEntraAuthConfig

export interface DeploymentManagedMiniapp {
  packageName: string
  version: string
  bundleUrl: string
  sha256: string
}

export type DeploymentMiniappConfiguration = Record<string, Record<string, unknown>>

export interface DeploymentManifest {
  schemaVersion: 1
  deploymentId: string
  displayName: string
  branding?: {
    logoUrls: {
      light: string
      dark: string
    }
  }
  services: {
    coreUrl: string | null
    runtimeUrl: string | null
  }
  /**
   * The sign-in sources, in the order the sign-in screen offers them. A manifest may give one source as an object
   * (schema v1's shape); it is read as a list of one.
   */
  auth: DeploymentAuthConfig[]
  artifacts: {
    mentraLiveOtaManifestUrl: string | null
    sttModelBaseUrl: string | null
    ttsModelBaseUrl: string | null
    /** Where Mentra hosts its own miniapps; bundled miniapps update from it. Absent or null pins them. */
    firstPartyMiniappsUrl?: string | null
    /**
     * The directory's API base (the Mentra Miniapp Store backend, which serves `/api/directory/…`). Package links look
     * their miniapp up there; absent or null, they open the directory website in the browser.
     */
    directoryUrl?: string | null
  }
  appUpdates: {
    mode: "store" | "managed"
    storeUrls: {
      android: string | null
      ios: string | null
    }
    reviewUrls: {
      android: string | null
      ios: string | null
    }
  }
  content: {
    wallpaperUrls: string[]
  }
  links: {
    privacyPolicyUrl: string
    termsOfServiceUrl: string
    documentationUrl: string | null
    supportUrl: string | null
  }
  systemMiniapps: {
    approvedPackageNamesOverride: string[] | null
  }
  miniapps: {
    managed: DeploymentManagedMiniapp[]
    /**
     * Packages every phone of this deployment gets: each installs from `<firstPartyMiniappsUrl><packageName>/` when
     * missing, and updates from there. Mentra's own deployments get theirs from Core (`defaultMiniapps.ts`).
     */
    defaults: string[]
    configuration: DeploymentMiniappConfiguration
  }
  glasses: {
    allowedModelsOverride: string[] | null
  }
  features: {
    runtimeRealtimeSession: boolean
    managedStreams: boolean
    nativeMeetings: boolean
    cloudSpeech: boolean
    onDeviceSpeech: boolean
    navigation: boolean
  }
  telemetry: boolean
}

export interface WorkspaceDeployment {
  kind: "workspace"
  source: "manual"
  workspaceOrigin: string
  manifestUrl: string
  manifest: DeploymentManifest
  activatedAt: string
}

/**
 * A company sign-in on hosted Mentra: the person signed in with their company's Microsoft account through the
 * official manifest's Microsoft source, not with a Mentra account.
 */
export interface CompanySignIn {
  source: "microsoft"
  /** The work email the person signed in with, which Microsoft's sign-in is hinted with again. */
  email: string
}

export interface ConsumerDeployment {
  kind: "consumer"
  source: "embedded"
  manifest: DeploymentManifest
  /** Present while the person is signed in with their company instead of a Mentra account. */
  companySignIn?: CompanySignIn
}

export type ActiveDeployment = ConsumerDeployment | WorkspaceDeployment

export interface DeploymentCandidate {
  workspaceOrigin: string
  manifestUrl: string
  manifest: DeploymentManifest
}
