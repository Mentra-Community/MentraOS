import {createContext, useContext, useEffect, useRef, useState} from "react"

import {useColumnEdge, useSideColumnStore} from "@/stores/sideColumn"

/**
 * The screen a Header is on, as the Screen around it tells it, for a screen with its status in a column at the side
 * (iPhone Duo folded, or opened in landscape). The system puts an app's Back in that column, so the Header gives its
 * Back to the system's bar there (`SideColumnBar`) while its screen is the focused one, and draws no chevron. Null
 * outside a Screen: the Header then keeps its chevron.
 */
export interface ColumnScreen {
  /** The screen is its navigator's focused one, and so is every screen around it. */
  focused: boolean
  /** The screen is inside a miniapp's host, over the app's own screens (`OverAppContext`). */
  over: boolean
}

export const ColumnBackContext = createContext<ColumnScreen | null>(null)

/** True inside a miniapp's host, which shows over the app's own screens: the Compositor. */
export const OverAppContext = createContext(false)

/**
 * A screen's Back, `onPress`: on a screen with its status in a column at the side, the system's bar there shows it while
 * this screen is the focused one, and this returns true, so the screen draws no Back of its own. Everywhere else, or
 * with `wanted` false, it returns false and the screen draws its own.
 */
export function useColumnBack(onPress: (() => void) | undefined, wanted = true): boolean {
  const columnScreen = useContext(ColumnBackContext)
  const inColumn = useColumnEdge() !== null && columnScreen !== null && wanted && !!onPress
  const onPressRef = useRef(onPress)
  onPressRef.current = onPress
  const [owner] = useState(() => ({}))
  const give = inColumn && !!columnScreen?.focused
  const over = columnScreen?.over ?? false
  useEffect(() => {
    if (!give) return undefined
    const {setBack} = useSideColumnStore.getState()
    setBack(owner, {onPress: () => onPressRef.current?.(), over})
    return () => setBack(owner, null)
  }, [give, over, owner])
  return inColumn
}
