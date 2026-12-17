/**
 * The BES version the BES reports once it restarted at the end of its update, as opposed to the one
 * the store still holds from the link before the restart. The native side clears the BES version
 * when the link drops, and the BES's hello sets it when the next link starts, so a version is the
 * restarted BES's only after the link went down, the store cleared it, and a value came back.
 * Until then nothing is known: a failure says the version wasn't confirmed, never the cached one.
 */
import {isGlassesConnected, useGlassesStore} from "../stores/glasses"
import {OTA_ERROR_BES_DID_NOT_COME_BACK_COPY_KEY, OTA_ERROR_ENGLISH_COPY} from "./OtaErrorMapping"

export type BesVersionAfterRestart = {
  /** The BES version reported since the restart, or null when none has been. */
  reported(): string | null
  /** True while the glasses are back on a link since the latest link loss. */
  cameBack(): boolean
  stop(): void
}

/** Start watching before the burn's Apply: the restart's link loss must be seen. */
export function watchBesVersionAfterRestart(): BesVersionAfterRestart {
  let linkLost = false
  let cleared = false
  let back = false
  const observe = () => {
    const state = useGlassesStore.getState()
    const connected = isGlassesConnected(state.connection)
    // Back means back since the latest loss: a reconnect before the restart's own loss isn't it.
    if (!connected) linkLost = true
    back = linkLost && connected
    if (linkLost && !state.besFirmwareVersion) cleared = true
  }
  const stop = useGlassesStore.subscribe(observe)
  observe()
  return {
    reported: () => (cleared && useGlassesStore.getState().besFirmwareVersion) || null,
    cameBack: () => back,
    stop,
  }
}

/** The BES update's failure against `target`, with the copy key of what a person should do. */
export class BesNotVerifiedError extends Error {
  constructor(
    message: string,
    readonly copyKey: string | null,
  ) {
    super(message)
    this.name = "BesNotVerifiedError"
  }
}

/** Why the BES update failed its check against `target`, from what the glasses did since. */
export function besNotVerified(reports: BesVersionAfterRestart, target: string): BesNotVerifiedError {
  const reported = reports.reported()
  if (reported)
    return new BesNotVerifiedError(`BES update did not take: the glasses report ${reported}, expected ${target}`, null)
  // A BES that stays silent after its Apply needs a power cycle; Retry then finds where it is.
  if (!reports.cameBack()) {
    const key = OTA_ERROR_BES_DID_NOT_COME_BACK_COPY_KEY
    return new BesNotVerifiedError(OTA_ERROR_ENGLISH_COPY[key], key)
  }
  return new BesNotVerifiedError(
    `BES update not confirmed: the BES hasn't reported its version since it restarted (expected ${target})`,
    null,
  )
}
