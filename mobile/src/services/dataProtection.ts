import EntraAuth from "@mentra/entra-auth"
import type {DataOpenLocation, IslandDataProtection} from "@mentra/engine"

/** `@mentra/entra-auth`'s checks. A build without Microsoft's Intune App SDK allows everything. */
export interface IntunePolicySource {
  isSaveToPhotoLibraryAllowed(): Promise<boolean>
  isOpenFromAllowed(location: DataOpenLocation): Promise<boolean>
  showSharingBlockedDialog(): Promise<void>
}

/**
 * The Mentra App's data protection: Intune app protection, when a company's policy manages the signed-in work
 * account. The SDK answers for the policy as it is now, and without a policy (a personal account, a build without
 * the SDK) everything is allowed. Copy and paste, screen capture, sharing to other apps and the PIN
 * the SDK enforces by itself.
 */
export function appDataProtection(source: IntunePolicySource | null = EntraAuth): IslandDataProtection {
  return {
    canSaveToPhotoLibrary: async () => (source ? source.isSaveToPhotoLibraryAllowed() : true),
    canOpenFrom: async (location) => (source ? source.isOpenFromAllowed(location) : true),
    // Microsoft's own message, which the SDK asks apps to show whenever a save or an open is blocked.
    showBlocked: async () => {
      await source?.showSharingBlockedDialog()
    },
  }
}
