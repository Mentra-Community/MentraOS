/**
 * The BES version the glasses report once their BES restarted at the end of its update, as opposed
 * to the one the store still holds from the link before the restart. The native side clears the
 * glasses' versions when the next session is ready and then reports them fresh, so a version is
 * the glasses' answer only after the link went down, the store cleared it, and a value came back.
 * Until then nothing is known: a failure says the version wasn't confirmed, never the cached one.
 */
import {isGlassesConnected, useGlassesStore} from "../stores/glasses"

export type BesVersionAfterRestart = {
  /** The BES version reported since the restart, or null when none has been. */
  reported(): string | null
  stop(): void
}

/** Start watching before the burn's Apply: the restart's link loss must be seen. */
export function watchBesVersionAfterRestart(): BesVersionAfterRestart {
  let linkLost = false
  let cleared = false
  const observe = () => {
    const state = useGlassesStore.getState()
    if (!isGlassesConnected(state.connection)) linkLost = true
    if (linkLost && !state.besFirmwareVersion) cleared = true
  }
  const stop = useGlassesStore.subscribe(observe)
  observe()
  return {
    reported: () => (cleared && useGlassesStore.getState().besFirmwareVersion) || null,
    stop,
  }
}

/** Why the BES update failed its check against `target`, from what the glasses reported since. */
export function besNotVerifiedMessage(reported: string | null, target: string): string {
  return reported
    ? `BES update did not take: the glasses report ${reported}, expected ${target}`
    : `BES update not confirmed: the glasses haven't reported their BES version since it restarted (expected ${target})`
}
