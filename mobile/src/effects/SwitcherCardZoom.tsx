/**
 * SwitcherCardZoom — a miniapp opened from the app switcher's card: the card's screenshot is blown up to fill the
 * screen, then the capsule shows on it, and the live page replaces it, with a hard cut, once the page has drawn.
 *
 * The screenshot moves as one transform on the UI thread: a window-sized clip scaled and moved from the card's frame to
 * the window, its corners going from the card's radius to square, and the screenshot in it scaled back so it is never
 * squashed (it covers the clip, as on the card). The Compositor owns the timing (`progress`, 0 at the card, 1 the
 * whole screen) and starts it once the screenshot has been drawn here at the card (`onReady`).
 */
import {useEffect, useRef} from "react"
import type {ImageStyle, LayoutChangeEvent, ViewStyle} from "react-native"
import {Image} from "expo-image"
import Animated, {useAnimatedStyle, useSharedValue, type SharedValue} from "react-native-reanimated"

import {CapsuleOnly} from "@/effects/CapsuleMenu"
import {SWITCHER_CARD_RADIUS, type SwitcherCard} from "@/stores/miniappLaunch"
import {cardZoomFrame} from "@/stores/miniappZoom"

/** Longest the zoom waits for the screenshot to be drawn before it starts anyway. */
const DISPLAY_WAIT_MS = 400

export function SwitcherCardZoom({
  card,
  progress,
  onReady,
  onClose,
  onMinimize,
}: {
  card: SwitcherCard
  progress: SharedValue<number>
  /** The screenshot is drawn at the card, and the layer knows the window's size: the zoom can start. */
  onReady: () => void
  onClose: () => void
  onMinimize: () => void
}) {
  const window = useSharedValue({width: 0, height: 0})
  const laidOut = useRef(false)
  const displayed = useRef(false)
  const readied = useRef(false)
  const onReadyRef = useRef(onReady)
  onReadyRef.current = onReady

  const ready = () => {
    if (readied.current || !laidOut.current || !displayed.current) return
    readied.current = true
    // A frame after the screenshot first shows at the card, so its first draw is never a frame of the motion.
    requestAnimationFrame(() => onReadyRef.current())
  }
  useEffect(() => {
    const timer = setTimeout(() => {
      displayed.current = true
      ready()
    }, DISPLAY_WAIT_MS)
    return () => clearTimeout(timer)
  }, [])

  const onLayout = (event: LayoutChangeEvent) => {
    const {width, height} = event.nativeEvent.layout
    window.value = {width, height}
    laidOut.current = true
    ready()
  }
  // Drawn only once the screenshot is: its first frame is the card's, pixel for pixel, never an empty frame.
  const imageShown = useSharedValue(0)
  const onDisplay = () => {
    imageShown.value = 1
    displayed.current = true
    ready()
  }

  const clipStyle = useAnimatedStyle(() => {
    const w = window.value
    // Not drawn until it knows the window: a guessed size would show a frame in the wrong place.
    if (w.width <= 0) return {opacity: 0}
    const frame = cardZoomFrame(progress.value, card.rect, w)
    return {opacity: imageShown.value, borderRadius: frame.radius, transform: frame.clip}
  })
  const imageStyle = useAnimatedStyle(() => {
    const w = window.value
    if (w.width <= 0) return {}
    return {transform: cardZoomFrame(progress.value, card.rect, w).image}
  })
  // The card's swipe handle, on its screenshot as on the card, gone within the first stretch of the motion.
  const handleStyle = useAnimatedStyle(() => {
    const p = progress.value
    const r = card.rect
    const w = window.value
    // The card's own scale: its radius over the card radius it has at full size.
    const s = r.radius / SWITCHER_CARD_RADIUS
    const x = r.x * (1 - p) + (r.width + (w.width - r.width) * p) / 2
    const bottom = r.y * (1 - p) + r.height + (w.height - r.height) * p
    return {
      opacity: imageShown.value * Math.max(0, 1 - p * 5),
      transform: [
        {translateX: x - HANDLE_WIDTH / 2},
        {translateY: bottom - (HANDLE_BOTTOM + HANDLE_HEIGHT / 2) * s - HANDLE_HEIGHT / 2},
        {scale: s},
      ],
    }
  })
  // The capsule shows the moment the screenshot fills the screen, on its own place, with no fade.
  const capsuleStyle = useAnimatedStyle(() => ({opacity: progress.value >= 1 ? 1 : 0}))

  return (
    <Animated.View style={$layer} onLayout={onLayout} pointerEvents="box-none" testID="miniapp-switcher-zoom">
      <Animated.View style={[$clip, clipStyle]}>
        <Animated.View style={[$fill, imageStyle]}>
          <Image
            source={{uri: card.screenshot}}
            style={$image}
            contentFit="cover"
            transition={null}
            onDisplay={onDisplay}
          />
        </Animated.View>
      </Animated.View>
      <Animated.View style={[$handle, handleStyle]} pointerEvents="none" />
      <Animated.View style={[$fill, capsuleStyle]} pointerEvents="box-none">
        <CapsuleOnly onClose={onClose} onMinimize={onMinimize} />
      </Animated.View>
    </Animated.View>
  )
}

const $fill: ViewStyle = {position: "absolute", left: 0, top: 0, right: 0, bottom: 0}
const $layer: ViewStyle = {...$fill, zIndex: 20}
const $image: ImageStyle = {width: "100%", height: "100%"}
const $clip: ViewStyle = {...$fill, overflow: "hidden"}
// The switcher card's swipe handle (AppSwitcher's SwipeIndicator): 96 x 5, 8 above the screenshot's bottom.
const HANDLE_WIDTH = 96
const HANDLE_HEIGHT = 5
const HANDLE_BOTTOM = 8
const $handle: ViewStyle = {
  position: "absolute",
  left: 0,
  top: 0,
  width: HANDLE_WIDTH,
  height: HANDLE_HEIGHT,
  borderRadius: HANDLE_HEIGHT / 2,
  backgroundColor: "rgba(255, 255, 255, 0.3)",
}
