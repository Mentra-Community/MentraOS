/**
 * MiniappZoom — draws the surface a miniapp's screen opens and closes with (stores/miniappZoom.ts): a plain rounded
 * light grey rectangle (the same for every miniapp, like a browser's blank tab, with nothing drawn on it) that grows from
 * the icon tapped to the whole screen, carrying the capsule on its top-right corner. It sits under the screens it opens
 * (zIndex 9), which stay hidden until it fills the screen.
 *
 * Everything moves on the UI thread with transforms only: the rectangle is two scaled bars and four scaled circles
 * (its corners), so its corners stay round at every size, which a non-uniformly scaled view's borderRadius would not.
 */
import {useEffect} from "react"
import type {LayoutChangeEvent, ViewStyle} from "react-native"
import Animated, {interpolate, useAnimatedStyle} from "react-native-reanimated"

import {CapsuleOnly} from "@/effects/CapsuleMenu"
import {
  useMiniappZoomStore,
  zoomColor,
  zoomFrom,
  zoomOwner,
  zoomPhase,
  zoomProgress,
  zoomRectAt,
  zoomWindow,
  type ZoomOwner,
  type ZoomRect,
} from "@/stores/miniappZoom"

/** Every piece is this size, scaled to its place. */
const UNIT = 100
const noop = () => undefined
/** A screen's opacity while the zoom waits to start: drawn, but not visibly (1/255). */
const WARM_OPACITY = 0.004

type Piece = "h" | "v" | "tl" | "tr" | "bl" | "br"

/** Where one piece of the rounded rectangle goes, as a box. */
function pieceBox(piece: Piece, r: ZoomRect): {x: number; y: number; width: number; height: number} {
  "worklet"
  const radius = Math.max(0, Math.min(r.radius, r.width / 2, r.height / 2))
  const d = radius * 2
  switch (piece) {
    case "h":
      return {x: r.x, y: r.y + radius, width: r.width, height: r.height - d}
    case "v":
      return {x: r.x + radius, y: r.y, width: r.width - d, height: r.height}
    case "tl":
      return {x: r.x, y: r.y, width: d, height: d}
    case "tr":
      return {x: r.x + r.width - d, y: r.y, width: d, height: d}
    case "bl":
      return {x: r.x, y: r.y + r.height - d, width: d, height: d}
    default:
      return {x: r.x + r.width - d, y: r.y + r.height - d, width: d, height: d}
  }
}

function usePieceStyle(piece: Piece) {
  return useAnimatedStyle(() => {
    const phase = zoomPhase.value
    const squareOff = phase === "closing" || phase === "closed"
    const box = pieceBox(piece, zoomRectAt(zoomProgress.value, zoomFrom.value, zoomWindow.value, squareOff))
    return {
      backgroundColor: zoomColor.value,
      transform: [
        {translateX: box.x + box.width / 2 - UNIT / 2},
        {translateY: box.y + box.height / 2 - UNIT / 2},
        {scaleX: Math.max(box.width, 0) / UNIT},
        {scaleY: Math.max(box.height, 0) / UNIT},
      ],
    }
  })
}

export function MiniappZoomSurface() {
  const id = useMiniappZoomStore((state) => state.id)
  const started = useMiniappZoomStore((state) => state.started)

  // A zoom starts once its screen has mounted and the surface has been drawn, all but invisibly, at its first place
  // (two frames): started at once, its first frame showed the surface black, before its colour had reached the screen.
  useEffect(() => {
    if (!started) return
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(started)
    })
    return () => cancelAnimationFrame(frame)
  }, [started, id])

  const onLayout = (event: LayoutChangeEvent) => {
    const {width, height} = event.nativeEvent.layout
    zoomWindow.value = {width, height}
  }

  const containerStyle = useAnimatedStyle(() => {
    // Read here, not in a helper: a style updates on the shared values its own closure reads.
    const phase = zoomPhase.value
    // Drawn, all but invisibly, while the zoom waits to start, so its first frame of motion isn't its first draw.
    if (phase === "pending") return {opacity: WARM_OPACITY}
    const shown = phase === "opening" || phase === "open" || phase === "closing" || phase === "closed"
    return {opacity: shown ? surfaceOpacity(phase, zoomProgress.value, zoomFrom.value.width > 0) : 0}
  })
  const h = usePieceStyle("h")
  const v = usePieceStyle("v")
  const tl = usePieceStyle("tl")
  const tr = usePieceStyle("tr")
  const bl = usePieceStyle("bl")
  const br = usePieceStyle("br")
  // The capsule is part of the surface: in its top-right corner, scaled and moved with it (the surface is the window
  // scaled and moved), opaque from the first frame, to its own place on the screen, where the screen's own capsule
  // takes over. Closing, it shrinks back into the icon with the surface, under the page's own capsule
  // (useMiniappZoomContentStyle), which is on the same spot. At full size the transform is the identity, so it lands
  // on the screen's capsule exactly.
  const capsuleStyle = useAnimatedStyle(() => {
    const phase = zoomPhase.value
    // Drawn, all but invisibly, while the zoom waits to start, so its first draw isn't a frame of the motion.
    if (phase === "pending") return {opacity: WARM_OPACITY}
    const shown = phase === "opening" || phase === "open" || phase === "closing" || phase === "closed"
    if (!shown) return {opacity: 0}
    const p = zoomProgress.value
    const window = zoomWindow.value
    const from = zoomFrom.value
    const squareOff = phase === "closing" || phase === "closed"
    return {
      opacity: surfaceOpacity(phase, p, from.width > 0),
      transform: topRightPinned(zoomRectAt(p, from, window, squareOff), window),
    }
  })

  return (
    <Animated.View pointerEvents="none" collapsable={false} onLayout={onLayout} style={$surface} testID="miniapp-zoom">
      <Animated.View style={[$fill, containerStyle]}>
        <Animated.View style={[$piece, h]} />
        <Animated.View style={[$piece, v]} />
        <Animated.View style={[$piece, $corner, tl]} />
        <Animated.View style={[$piece, $corner, tr]} />
        <Animated.View style={[$piece, $corner, bl]} />
        <Animated.View style={[$piece, $corner, br]} />
      </Animated.View>
      {/* No hardware layer: a window-sized one draws its first frame of motion as a black page. */}
      <Animated.View style={[$fill, capsuleStyle]}>
        <CapsuleOnly onClose={noop} onMinimize={noop} decorative />
      </Animated.View>
    </Animated.View>
  )
}

/**
 * The style of a screen that opens and closes with the zoom: hidden until the surface fills the screen, then drawn
 * over it from that frame; closing, it shrinks toward the icon with the surface and fades onto it.
 */
export function useMiniappZoomContentStyle(owner: ZoomOwner) {
  return useAnimatedStyle(() => {
    const identity = [{translateX: 0}, {translateY: 0}, {scale: 1}]
    if (zoomOwner.value !== owner) return {opacity: 1, transform: identity}
    const phase = zoomPhase.value
    // Drawn all but invisibly while the zoom waits and plays: its first draw (textures, glyphs, images) lands before
    // anything moves, and showing it once the surface fills the screen is only a change of opacity.
    if (phase === "pending" || phase === "opening") return {opacity: WARM_OPACITY, transform: identity}
    if (phase === "closed") return {opacity: 0, transform: identity}
    if (phase !== "closing") return {opacity: 1, transform: identity}
    const p = zoomProgress.value
    const window = zoomWindow.value
    const r = zoomRectAt(p, zoomFrom.value, window, true)
    return {
      // Never quite 1, so the page is drawn the same way (through a layer) from the frame before it moves.
      opacity: Math.min(0.999, interpolate(p, [0.3, 0.8], [0, 1], "clamp")),
      // On the surface, as the surface's capsule is, so the page's capsule stays on it as it fades.
      transform: topRightPinned(r, window),
    }
  })
}

/**
 * The surface's opacity (and its capsule's): opaque, growing from an icon, from the first frame; closing, it fades as
 * it lands on the icon, so the icon itself is what is left. Without an icon it fades in (and out) as it grows (shrinks).
 */
function surfaceOpacity(phase: string, p: number, fromIcon: boolean): number {
  "worklet"
  if (phase === "closed") return 0
  if (!fromIcon) return interpolate(p, [0, 0.4], [0, 1], "clamp")
  if (phase === "closing") return interpolate(p, [0, 0.12], [0, 1], "clamp")
  return 1
}

/**
 * The transform that puts a window-sized view on `r`: one scale for both axes (the rectangle's width over the window's,
 * so nothing is squashed), its top-right corner on the rectangle's. The identity when `r` is the window.
 */
export function topRightPinned(r: ZoomRect, window: {width: number; height: number}) {
  "worklet"
  const s = window.width > 0 ? r.width / window.width : 1
  // A transform scales about the view's centre: move that centre so the scaled top-right corner lands on r's.
  return [
    {translateX: r.x + r.width - window.width / 2 - (s * window.width) / 2},
    {translateY: r.y - window.height / 2 + (s * window.height) / 2},
    {scale: s},
  ]
}

const $fill: ViewStyle = {position: "absolute", left: 0, top: 0, right: 0, bottom: 0}
const $surface: ViewStyle = {...$fill, zIndex: 9}
const $piece: ViewStyle = {position: "absolute", left: 0, top: 0, width: UNIT, height: UNIT}
const $corner: ViewStyle = {borderRadius: UNIT / 2}
