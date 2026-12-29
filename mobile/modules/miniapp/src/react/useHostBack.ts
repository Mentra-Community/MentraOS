/**
 * @fileoverview useHostBack — Back for a header of the page's own.
 *
 * `MiniappHeader` does this itself (`onBack`). A page that draws its own header declares Back here, so the Mentra App
 * can draw it where its screen puts it, and learns whether it did:
 *
 *   const hostDrawsBack = useHostBack(() => setPage("home"))
 *   return <header>{hostDrawsBack ? null : <MyBackButton />}…</header>
 *
 * It is true on a screen with its status in a column at the side, where the app draws Back under its capsule. Pass
 * `null` on a screen that doesn't go back.
 */
import {useEffect, useRef} from "react"

import {declareChrome, retractChrome} from "../chrome"
import {useHostDrawsChrome} from "./useChrome"
import {useSafeArea} from "./useSafeArea"

export function useHostBack(onBack: (() => void) | null | undefined): boolean {
  const owner = useRef({}).current
  const latest = useRef(onBack)
  latest.current = onBack
  const hasBack = !!onBack
  useEffect(() => {
    if (!hasBack) return undefined
    declareChrome("back", owner, () => latest.current?.())
    return () => retractChrome("back", owner)
  }, [owner, hasBack])
  const hostDraws = useHostDrawsChrome()
  const {sideColumn} = useSafeArea()
  return hasBack && hostDraws && sideColumn !== null
}
