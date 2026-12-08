import {useRef, useState} from "react"
import {StyleProp, View, ViewStyle} from "react-native"
import {Gesture, GestureDetector} from "react-native-gesture-handler"

import {useSliderGestures} from "@/components/ui/sliderGestures"

interface VideoScrubberProps {
  value: number
  minimumValue: number
  maximumValue: number
  disabled?: boolean
  /** The finger is down on the scrubber. */
  onSlidingStart?: () => void
  /** The value under the finger while it is down. */
  onValueChange?: (value: number) => void
  /** The finger lifted, or the track was tapped: the value to seek to. */
  onSlidingComplete: (value: number) => void
  /** The touch turned out to be something else, and nothing is to be sought. */
  onSlidingCancel?: () => void
  style?: StyleProp<ViewStyle>
}

// 48 tall so that the touch target is a full finger's height; the track and thumb drawn in it are what show.
const SCRUBBER = {height: 48, track: 4, thumb: 16} as const

/**
 * The video viewer's scrubber. The viewer's pages sit inside the gallery's own gestures (swipe between items,
 * pinch, double tap), which are Gesture Handler's, and a native slider under them never receives its touches. This
 * one is drawn in views and follows the finger with Gesture Handler's pan and tap, which settle with the gallery's:
 * a drag that starts on it is the scrubber's, and the gallery's swipe gives way. It can be dragged, and tapped
 * anywhere on its track.
 */
export function VideoScrubber({
  value,
  minimumValue,
  maximumValue,
  disabled = false,
  onSlidingStart,
  onValueChange,
  onSlidingComplete,
  onSlidingCancel,
  style,
}: VideoScrubberProps) {
  const span = maximumValue - minimumValue
  const valueAt = (position: number) => minimumValue + position * span
  // The thumb follows the finger; when it lifts, the thumb shows the player's position again.
  const [dragged, setDragged] = useState<number | null>(null)
  const sliding = useRef(false)

  const {onLayout, pan, tap} = useSliderGestures(
    {
      onDrag: (position) => {
        if (!sliding.current) {
          sliding.current = true
          onSlidingStart?.()
        }
        setDragged(valueAt(position))
        onValueChange?.(valueAt(position))
      },
      onRelease: (position) => {
        sliding.current = false
        setDragged(null)
        onSlidingComplete(valueAt(position))
      },
      onCancel: () => {
        // A tap ends the pan unsuccessfully as well as ending the tap: only a touch that was never released on the
        // scrubber is cancelled.
        if (!sliding.current) return
        sliding.current = false
        setDragged(null)
        onSlidingCancel?.()
      },
    },
    !disabled && span > 0,
    // The thumb's centre runs between half a thumb from each end, as it is drawn: a touch maps to where it shows.
    SCRUBBER.thumb / 2,
  )

  const shown = dragged ?? value
  const position = span > 0 ? Math.max(0, Math.min(1, (shown - minimumValue) / span)) : 0

  return (
    <GestureDetector gesture={Gesture.Race(pan, tap)}>
      <View
        onLayout={onLayout}
        testID="video-scrubber"
        style={[$scrubber, disabled && $disabled, style]}
        accessible
        accessibilityRole="adjustable"
        accessibilityValue={{min: Math.round(minimumValue), max: Math.round(maximumValue), now: Math.round(shown)}}
        accessibilityState={{disabled}}>
        <View style={$travel} pointerEvents="none">
          <View style={$track} />
          <View style={[$fill, {width: `${position * 100}%`}]} />
          <View style={[$thumbRail, {left: `${position * 100}%`}]}>
            <View style={$thumb} />
          </View>
        </View>
      </View>
    </GestureDetector>
  )
}

const $scrubber: ViewStyle = {
  height: SCRUBBER.height,
  justifyContent: "center",
}

const $disabled: ViewStyle = {opacity: 0.4}

// The thumb's centre runs between half a thumb from each end, so the thumb stays inside the scrubber.
const $travel: ViewStyle = {
  marginHorizontal: SCRUBBER.thumb / 2,
  height: SCRUBBER.thumb,
  justifyContent: "center",
}

const $track: ViewStyle = {
  height: SCRUBBER.track,
  borderRadius: SCRUBBER.track / 2,
  backgroundColor: "rgba(255,255,255,0.3)",
}

const $fill: ViewStyle = {
  position: "absolute",
  left: 0,
  height: SCRUBBER.track,
  borderRadius: SCRUBBER.track / 2,
  backgroundColor: "#FFFFFF",
}

const $thumbRail: ViewStyle = {
  position: "absolute",
  top: 0,
  width: 0,
  height: SCRUBBER.thumb,
  alignItems: "center",
}

const $thumb: ViewStyle = {
  width: SCRUBBER.thumb,
  height: SCRUBBER.thumb,
  borderRadius: SCRUBBER.thumb / 2,
  backgroundColor: "#FFFFFF",
}
