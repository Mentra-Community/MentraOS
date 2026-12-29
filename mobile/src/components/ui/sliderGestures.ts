import {useCallback, useRef} from "react"
import {LayoutChangeEvent} from "react-native"
import {Gesture} from "react-native-gesture-handler"
import {runOnJS} from "react-native-reanimated"

/**
 * Where a finger is along a slider, from 0 (start) to 1 (end), from its x within the slider's own view. `inset` is
 * how far from each end the thumb's centre stops: a finger there or beyond is at that end.
 */
export function sliderPosition(x: number, width: number, inset = 0): number {
  const travel = width - 2 * inset
  if (!Number.isFinite(x) || !(travel > 0)) return 0
  return Math.max(0, Math.min(1, (x - inset) / travel))
}

/**
 * Follows a finger along a slider, Gesture Handler's pan, which leaves vertical drags to the
 * page's scroll view, and its tap. Reports the position under the finger from 0 to 1: while it moves, when it
 * lifts, and when the touch turns out to be something else (a scroll).
 *
 * The position comes from the touch's x within the slider's own view, never from its x in the window less a
 * measured offset: a slider on a page that is moved by a transform (the gallery's pager, a sheet) is measured where
 * its page was, not where it is, and every touch then lands at one end.
 */
export function useSliderGestures(
  {
    onDrag,
    onRelease,
    onCancel,
  }: {onDrag: (position: number) => void; onRelease: (position: number) => void; onCancel: () => void},
  enabled: boolean,
  inset = 0,
) {
  const width = useRef(0)
  const handlers = useRef({onDrag, onRelease, onCancel})
  handlers.current = {onDrag, onRelease, onCancel}

  const onLayout = useCallback((event: LayoutChangeEvent) => {
    width.current = event.nativeEvent.layout.width
  }, [])
  const drag = useCallback((x: number) => handlers.current.onDrag(sliderPosition(x, width.current, inset)), [inset])
  const release = useCallback(
    (x: number) => handlers.current.onRelease(sliderPosition(x, width.current, inset)),
    [inset],
  )
  const cancel = useCallback(() => handlers.current.onCancel(), [])

  const pan = Gesture.Pan()
    .enabled(enabled)
    .onBegin((event) => {
      runOnJS(drag)(event.x)
    })
    .onUpdate((event) => {
      runOnJS(drag)(event.x)
    })
    .onEnd((event) => {
      runOnJS(release)(event.x)
    })
    .onFinalize((_event, success) => {
      if (!success) runOnJS(cancel)()
    })
    .activeOffsetX([-5, 5])
    .failOffsetY([-20, 20])
  const tap = Gesture.Tap()
    .enabled(enabled)
    .onEnd((event, success) => {
      if (success) runOnJS(release)(event.x)
    })
  return {onLayout, pan, tap}
}
