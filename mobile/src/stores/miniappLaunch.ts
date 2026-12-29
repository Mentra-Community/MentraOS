import {create} from "zustand"

/**
 * `zoom`: the launcher zoom from the icon tapped (stores/miniappZoom.ts), every open's. `expand`: the app switcher's
 * card, its screenshot blown up to fill the screen (`SwitcherCard`). `none`: the miniapp appears in place, over a
 * screen already up (MiniappOpenWait's, a link's, or the miniapp that opened it).
 */
export type MiniappOpeningAnimation = "zoom" | "expand" | "none"

/** The corner radius of a switcher card's screenshot at the card's full size. */
export const SWITCHER_CARD_RADIUS = 32

/** The app switcher's card tapped: its screenshot, and where that is on screen (window coordinates). */
export interface SwitcherCard {
  screenshot: string
  rect: {x: number; y: number; width: number; height: number; radius: number}
}

/** Presentation only: runtime startup does not wait on this state. */
export const useMiniappPresentationStore = create<{
  replacementGenerations: Record<string, number>
  replaceSurface: (packageName: string) => void
  revealedPackageName: string | null
  setRevealedPackageName: (packageName: string | null) => void
  closingPackageName: string | null
  setClosingPackageName: (packageName: string | null) => void
}>((set) => ({
  replacementGenerations: {},
  replaceSurface: (packageName) =>
    set((state) => ({
      replacementGenerations: {
        ...state.replacementGenerations,
        [packageName]: (state.replacementGenerations[packageName] ?? 0) + 1,
      },
    })),
  revealedPackageName: null,
  setRevealedPackageName: (revealedPackageName) => set({revealedPackageName}),
  closingPackageName: null,
  setClosingPackageName: (closingPackageName) => set({closingPackageName}),
}))

let pending: {packageName: string; animation: MiniappOpeningAnimation; card?: SwitcherCard} | null = null

/** Set immediately before foregrounding; consumed once by the mounted overlay. `expand` needs its card (else: zoom). */
export function setMiniappOpeningAnimation(
  packageName: string,
  animation: MiniappOpeningAnimation,
  card?: SwitcherCard,
): void {
  pending = {packageName, animation, card}
}

/**
 * A miniapp taking the front from another miniapp (`session.miniapps.open`, a deep link) opens like a link: in place,
 * with no animation, unless whatever opened it chose one.
 */
export function openInPlaceUnlessChosen(packageName: string): void {
  if (pending?.packageName !== packageName) pending = {packageName, animation: "none"}
}

/** The animation the next open of `packageName` will play, without taking it. */
export function peekMiniappOpeningAnimation(packageName: string): MiniappOpeningAnimation {
  return peekMiniappOpening(packageName).animation
}

export function consumeMiniappOpeningAnimation(packageName: string): MiniappOpeningAnimation {
  return consumeMiniappOpening(packageName).animation
}

/** The next open of `packageName`, without taking it: its animation, and for `expand` the switcher card it grows from. */
export function peekMiniappOpening(packageName: string): {
  animation: MiniappOpeningAnimation
  card: SwitcherCard | null
} {
  const mine = pending?.packageName === packageName ? pending : null
  if (mine?.animation === "expand" && mine.card) return {animation: "expand", card: mine.card}
  return {animation: mine && mine.animation !== "expand" ? mine.animation : "zoom", card: null}
}

/** The next open of `packageName`, taken once (see `peekMiniappOpening`). */
export function consumeMiniappOpening(packageName: string): ReturnType<typeof peekMiniappOpening> {
  const opening = peekMiniappOpening(packageName)
  pending = null
  return opening
}

/**
 * Opens wait for the keyboard: a miniapp opened from search with the keyboard up starts its zoom only once the keyboard
 * has gone, so nothing moves while the keyboard does (Android holds the app's frames while the keyboard hides).
 * The open's own work (reading, installing, starting) goes on meanwhile.
 */
export const useOpensHeldStore = create<{held: boolean}>(() => ({held: false}))
let opensGate: Promise<void> | null = null

/** Hold every miniapp screen off the screen until `done` settles. */
export function holdOpensUntil(done: Promise<unknown>): void {
  const gate: Promise<void> = done.then(
    () => undefined,
    () => undefined,
  )
  opensGate = gate
  useOpensHeldStore.setState({held: true})
  void gate.then(() => {
    if (opensGate !== gate) return
    opensGate = null
    useOpensHeldStore.setState({held: false})
  })
}

/** Resolves once no open is held. */
export function whenOpensReleased(): Promise<void> {
  return opensGate ?? Promise.resolve()
}
