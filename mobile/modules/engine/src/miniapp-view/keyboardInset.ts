/**
 * How much of a miniapp's web view the keyboard covers, from the two frames the host knows: the web view's in the
 * window, and the keyboard's (React Native's `endCoordinates`). No React Native here, so it is tested on its own.
 */

/** The web view's frame in the window: its top and height, in points (the page's CSS pixels). */
export interface ViewFrame {
  y: number
  height: number
}

/** The keyboard's frame as the system gives it: its top (`screenY`) and height, in points. */
export interface KeyboardFrame {
  screenY: number
  height: number
}

/**
 * The strip at the bottom of the view the keyboard covers, in points, rounded: 0 with no keyboard, with one off the
 * view, or with one that doesn't reach the view's bottom edge (iPad's floating or split keyboard), which leaves no
 * strip to keep clear of.
 */
export function keyboardInset(view: ViewFrame, keyboard: KeyboardFrame | null): number {
  if (!keyboard) return 0
  const values = [view.y, view.height, keyboard.screenY, keyboard.height]
  if (!values.every(Number.isFinite) || keyboard.height <= 0 || view.height <= 0) return 0
  const viewBottom = view.y + view.height
  if (keyboard.screenY + keyboard.height < viewBottom - 1) return 0
  return Math.round(Math.min(view.height, Math.max(0, viewBottom - keyboard.screenY)))
}
