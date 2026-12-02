/**
 * The update offer for a running miniapp.
 *
 * When another release is available for a miniapp the person is running, the
 * engine never stops it on its own and never asks: it offers the update, which
 * the host shows discreetly (an Update button beside the miniapp's close
 * button), and the update waits without downloading. Ignored, it installs once
 * the miniapp stops, or before its next start, silently. When the person
 * chooses Update, the updaters run again for that miniapp, which then installs
 * the release and restarts the miniapp on it.
 *
 * An offer lasts while the miniapp runs: it goes when the miniapp stops, when
 * its release installs, or when the session ends.
 */
import {miniappRunningRegistry} from "./MiniappRunningRegistry"

export interface RunningUpdateOffer {
  packageName: string
  /** The offered release's version. */
  version: string
}

export interface RunningUpdateFailure {
  packageName: string
  displayName: string
  /** The version the user keeps running. */
  installedVersion: string
}

interface OfferState {
  version: string
  /** The person chose Update for this version: the next install attempt stops the miniapp and installs it. */
  accepted: boolean
  /** Accepted, but the release can't start with the glasses paired now: not offered again until the miniapp stops. */
  refused: boolean
}

const offers = new Map<string, OfferState>()
const changeListeners = new Set<() => void>()
const acceptedListeners = new Set<(packageName: string) => void>()
const failureListeners = new Set<(failure: RunningUpdateFailure) => void>()
let unsubscribeRegistry: (() => void) | null = null

function notifyChanged(): void {
  for (const listener of [...changeListeners]) {
    try {
      listener()
    } catch (error) {
      console.warn("Update offer listener threw", error)
    }
  }
}

/** An offer lasts while its miniapp runs. */
function dropStopped(): void {
  let changed = false
  for (const packageName of [...offers.keys()]) {
    if (miniappRunningRegistry.has(packageName)) continue
    offers.delete(packageName)
    changed = true
  }
  if (offers.size === 0) {
    unsubscribeRegistry?.()
    unsubscribeRegistry = null
  }
  if (changed) notifyChanged()
}

/**
 * A release is available for `offer.packageName`, which is running. True when the person already chose Update for
 * this version: install it now, restarting the miniapp. Otherwise the update is offered, and the caller defers it
 * without downloading.
 */
export function offerRunningUpdate(offer: RunningUpdateOffer): boolean {
  const current = offers.get(offer.packageName)
  if (current?.version === offer.version) return current.accepted && !current.refused
  if (!miniappRunningRegistry.has(offer.packageName)) return false
  offers.set(offer.packageName, {version: offer.version, accepted: false, refused: false})
  unsubscribeRegistry ??= miniappRunningRegistry.subscribe(dropStopped)
  notifyChanged()
  return false
}

/** The update offered for `packageName`, or null when none is: what the host shows. */
export function runningUpdateOffer(packageName: string): RunningUpdateOffer | null {
  const offer = offers.get(packageName)
  if (!offer || offer.accepted || offer.refused) return null
  return {packageName, version: offer.version}
}

/** The person chose Update: the updaters listening with {@link onRunningUpdateAccepted} install it now. */
export function acceptRunningUpdate(packageName: string): void {
  const offer = offers.get(packageName)
  if (!offer || offer.accepted || offer.refused) return
  offer.accepted = true
  notifyChanged()
  for (const listener of [...acceptedListeners]) {
    try {
      listener(packageName)
    } catch (error) {
      console.warn("Update accepted listener threw", error)
    }
  }
}

/** Whether the person chose Update on the offer for `packageName`, and it hasn't installed or failed yet. */
export function isRunningUpdateChosen(packageName: string): boolean {
  const offer = offers.get(packageName)
  return offer?.accepted === true && !offer.refused
}

/** The accepted release can't start with the glasses paired now: it installs once the miniapp stops, unoffered. */
export function refuseRunningUpdate(packageName: string): void {
  const offer = offers.get(packageName)
  if (!offer) return
  offer.refused = true
  notifyChanged()
}

/** The offered update installed, failed after Update, or isn't wanted any more: a later one is offered afresh. */
export function clearRunningUpdateOffer(packageName: string): void {
  if (!offers.delete(packageName)) return
  notifyChanged()
}

/** The session that offered ends (sign-out or a deployment switch): every offer goes. */
export function clearRunningUpdateOffers(): void {
  if (offers.size === 0) return
  offers.clear()
  notifyChanged()
}

/** Host UI: called whenever an offer appears or goes. Returns an unsubscribe. */
export function onRunningUpdateOffersChanged(listener: () => void): () => void {
  changeListeners.add(listener)
  return () => {
    changeListeners.delete(listener)
  }
}

/** Updaters: called with a running miniapp whose offered update the person chose. Returns an unsubscribe. */
export function onRunningUpdateAccepted(listener: (packageName: string) => void): () => void {
  acceptedListeners.add(listener)
  return () => {
    acceptedListeners.delete(listener)
  }
}

/** Host UI: an accepted update failed and the existing version runs again. */
export function onRunningUpdateFailed(listener: (failure: RunningUpdateFailure) => void): () => void {
  failureListeners.add(listener)
  return () => {
    failureListeners.delete(listener)
  }
}

export function emitRunningUpdateFailed(failure: RunningUpdateFailure): void {
  for (const listener of [...failureListeners]) {
    try {
      listener(failure)
    } catch (error) {
      console.warn("Update failure listener threw", error)
    }
  }
}

/** Tests only. */
export function resetRunningUpdateOffersForTests(): void {
  offers.clear()
  changeListeners.clear()
  acceptedListeners.clear()
  failureListeners.clear()
  unsubscribeRegistry?.()
  unsubscribeRegistry = null
}
