/** How far down the results go, under the person's finger, before the keyboard steps aside. */
export const SCROLL_DISMISS_PX = 12
/** The results count as back at the top within this much of it. */
export const AT_TOP_PX = 1

/** What the search keyboard has been through while the results scroll. */
export interface ScrollKeyboard {
  /** Scrolling took the keyboard away, and it hasn't come back since. */
  dismissed: boolean
  lastY: number
}

export interface ScrollMoment {
  y: number
  contentHeight: number
  viewportHeight: number
  /** A finger is on the list, or its fling is still going. */
  byPerson: boolean
  keyboardUp: boolean
}

/**
 * What the keyboard does as the results scroll: it goes once the person scrolls down past a bounce, and comes back
 * only when they scroll back up to the very top. A list that merely stops being long enough to scroll (as the window
 * grows when the keyboard goes) doesn't bring it back, nor does anything the person didn't scroll.
 */
export function keyboardOnScroll(state: ScrollKeyboard, at: ScrollMoment): "dismiss" | "show" | null {
  const wasY = state.lastY
  state.lastY = at.y
  if (!at.byPerson) return null
  if (!state.dismissed && at.keyboardUp && at.y > SCROLL_DISMISS_PX && at.y > wasY) {
    state.dismissed = true
    return "dismiss"
  }
  if (state.dismissed && at.y <= AT_TOP_PX && at.y < wasY && at.contentHeight > at.viewportHeight + AT_TOP_PX) {
    state.dismissed = false
    return "show"
  }
  return null
}
